// Upstream Cluster - LLM Upstream Proxy entrypoint
// Licensed under the Apache License, Version 2.0. See LICENSE for details.
import { initDb, migrateGroups, getGroup } from './src/db';
import { startHealthCheckLoop, firstCheckDone, firstCheckResolved } from './src/health';
import { selectUpstream, selectDegradedUpstream } from './src/balancer';
import { forwardRequest } from './src/proxy';
import { handleAdminRequest } from './src/admin';
import { requireGroupAccess, requireAdminPage } from './src/auth';
import {
  handleFragmentRequest,
  handleLogin,
  handlePageRequest,
  loadAdminUiAssets,
  serveLoginPage,
  serveStatic,
} from './src/admin-ui';
import { getAggregatedModels } from './src/models';
import * as logger from './src/logger';
import { loadConfig } from './src/config';

async function main() {
  const config = loadConfig();

  try {
    initDb();
  } catch (err) {
    logger.error('db', 'Failed to initialize database', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }

  try {
    await loadAdminUiAssets();
  } catch (err) {
    logger.error('admin-ui', 'Failed to load admin UI assets', { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  }

  migrateGroups();
  startHealthCheckLoop();

  if (config.startupCheckTimeout > 0) {
    await Promise.race([
      firstCheckDone,
      new Promise(resolve => setTimeout(resolve, config.startupCheckTimeout)),
    ]);
    if (firstCheckResolved) {
      logger.info('main', 'Startup self-check completed');
    } else {
      logger.info('main', 'Startup self-check timed out', { timeout: config.startupCheckTimeout });
    }
  }

  const server = Bun.serve({
    port: config.port,
    async fetch(req: Request): Promise<Response> {
      try {
        return await handleRequest(req);
      } catch (err) {
        logger.error('main', 'Unhandled request error', { error: err instanceof Error ? err.message : String(err) });
        return new Response(
          JSON.stringify({ error: { message: 'Internal server error', type: 'proxy_error', code: 500 } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
    },
  });

  logger.info('main', 'Upstream Cluster started', { port: config.port });

  process.on('SIGTERM', () => {
    logger.info('main', 'Shutting down gracefully...');
    server.stop();
    process.exit(0);
  });
  process.on('SIGINT', () => process.emit('SIGTERM'));
}

main();

async function handleRequest(req: Request): Promise<Response> {
  const url = new URL(req.url);

  if (url.pathname === '/health' && req.method === 'GET') {
    return new Response(JSON.stringify({ status: 'ok' }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    if (url.pathname === '/admin') {
      url.pathname = '/admin/';
    }
    return handleAdminRoute(req, url);
  }

  const groupMatch = url.pathname.match(/^\/([a-zA-Z0-9_-]+)\/v1\//);
  if (groupMatch) {
    return handleGroupRoute(req, url, groupMatch[1]!);
  }

  if (url.pathname.startsWith('/v1/')) {
    return handleGroupRoute(req, url, 'default');
  }

  return new Response(
    JSON.stringify({ error: { message: 'Not Found', type: 'not_found', code: 404 } }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  );
}

async function handleAdminRoute(req: Request, url: URL): Promise<Response> {
  const method = req.method;

  if (url.pathname.startsWith('/admin/static/')) {
    return serveStatic(url.pathname.slice('/admin/static/'.length));
  }

  if (url.pathname === '/admin/login') {
    if (method === 'GET') return serveLoginPage();
    if (method === 'POST') return handleLogin(req);
    return methodNotAllowedJson();
  }

  const authErr = requireAdminPage(req);
  if (authErr) return authErr;

  if (url.pathname.startsWith('/admin/_/')) {
    return handleFragmentRequest(req, url);
  }

  if (method === 'GET') {
    const page = handlePageRequest(url);
    if (page) return page;
  }

  return handleAdminRequest(req, url);
}

function methodNotAllowedJson(): Response {
  return new Response(
    JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request', code: 405 } }),
    { status: 405, headers: { 'content-type': 'application/json' } },
  );
}

async function handleGroupRoute(req: Request, url: URL, groupName: string): Promise<Response> {
  const group = getGroup(groupName);
  if (!group) {
    return new Response(
      JSON.stringify({ error: { message: 'Not Found', type: 'not_found', code: 404 } }),
      { status: 404, headers: { 'content-type': 'application/json' } },
    );
  }

  const authErr = requireGroupAccess(req, group);
  if (authErr) return authErr;

  if (req.method === 'GET') {
    if (url.pathname.endsWith('/v1/models')) {
      return await getAggregatedModels(groupName);
    }
    return new Response(
      JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request', code: 405 } }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    );
  }

  if (req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request', code: 405 } }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    );
  }

  const config = loadConfig();

  // ponytail: 预读 body 以识别流式请求。LLM 请求 body 一次发送（非流式上传），
  // 用 text() 消费一次即可；JSON 解析失败默认非流式，避免静默掩盖上游错误
  let isStreaming = false;
  let bodyText: string | undefined;
  try {
    bodyText = await req.text();
    if (bodyText.length > 1024 * 1024) {
      logger.warn('proxy', 'Large request body', { bytes: bodyText.length });
    }
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed === 'object' && parsed.stream === true) {
        isStreaming = true;
      }
    } catch {
      logger.warn('proxy', 'Failed to parse request body as JSON, defaulting to non-streaming');
    }
  } catch (err) {
    logger.warn('proxy', 'Failed to read request body', {
      error: err instanceof Error ? err.message : String(err),
    });
    bodyText = undefined;
  }

  const upstream = selectUpstream(groupName);
  if (upstream) {
    return await forwardRequest(req.method, req.url, req.headers, bodyText, upstream, groupName, isStreaming, req.signal);
  }

  // ponytail: 所有 healthy 都不可用时尝试降级——宽限期内转发到最近变 unhealthy 的上游
  const degraded = selectDegradedUpstream(groupName, config.degradeGraceMs);
  if (degraded) {
    logger.warn('proxy', 'degraded routing', {
      upstream: degraded.name,
      group: groupName,
      grace_ms: config.degradeGraceMs,
    });
    return await forwardRequest(req.method, req.url, req.headers, bodyText, degraded, groupName, false, req.signal, true);
  }

  return new Response(
    JSON.stringify({ error: { message: 'No healthy upstream', type: 'server_error', code: 503 } }),
    { status: 503, headers: { 'content-type': 'application/json' } },
  );
}