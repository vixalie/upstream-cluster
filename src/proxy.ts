import type { Upstream } from './types';
import { markUpstreamHealth } from './db';
import * as logger from './logger';

const STRIP_RESPONSE_HEADERS = new Set([
  'transfer-encoding',
  'connection',
  'keep-alive',
  'trailer',
  'upgrade',
  'set-cookie',
  'server',
  'x-powered-by',
]);

const PASS_THROUGH_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'cache-control',
]);

export async function forwardRequest(
  req: Request,
  upstream: Upstream,
  groupName?: string,
  requestTimeoutMs = 60_000,
  degraded = false,
): Promise<Response> {
  const url = new URL(req.url);
  // ponytail: 分组路由 (/:group/v1/*) 需要 strip group 段再拼到 upstream.base_url
  // default 组 (groupName === 'default') 时不做 strip
  const path = groupName && groupName !== 'default'
    ? url.pathname.replace(new RegExp(`^/${groupName}(/v1/.*)$`), '$1')
    : url.pathname;
  const upstreamUrl = new URL(path + url.search, upstream.base_url);

  const headers = buildRequestHeaders(req, upstream);
  const controller = new AbortController();
  req.signal.addEventListener('abort', () => controller.abort(), { once: true });
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body;

  const start = Date.now();
  logger.info('proxy', `→ ${req.method} ${url.pathname}`, {
    method: req.method,
    path: url.pathname,
    upstream: upstream.name,
    base_url: upstream.base_url,
    degraded,
  });

  try {
    const resp = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body,
      signal,
    });
    const duration = Date.now() - start;
    logger.info('proxy', `← ${resp.status} (${duration}ms)` , {
      method: req.method,
      path: url.pathname,
      upstream: upstream.name,
      status: resp.status,
      duration,
      degraded,
    });
    const responseHeaders = filterResponseHeaders(resp.headers);
    if (degraded) {
      responseHeaders.set('X-Upstream-Degraded', 'true');
    }
    return new Response(resp.body, {
      status: resp.status,
      headers: responseHeaders,
    });
  } catch (err) {
    const duration = Date.now() - start;
    if (err instanceof Error && err.name === 'AbortError') {
      logger.info('proxy', `× abort (${duration}ms)`, {
        method: req.method,
        path: url.pathname,
        upstream: upstream.name,
        duration,
      });
      return new Response(null, { status: 502 });
    }
    logger.error('proxy', `× error (${duration}ms)`, {
      method: req.method,
      path: url.pathname,
      upstream: upstream.name,
      duration,
      error: err instanceof Error ? err.message : String(err),
    });
    // 被动健康检查：网络错误时立即标记不健康
    // ponytail: 仅网络错误触发，HTTP 4xx/5xx 不触发——防止 rate limit 等瞬时问题导致抖动
    markUpstreamHealth(upstream.id, false, err instanceof Error ? err.message : String(err));
    return new Response(
      JSON.stringify({ error: { message: 'Upstream error', type: 'proxy_error', code: 502 } }),
      { status: 502, headers: { 'content-type': 'application/json' } },
    );
  }
}

function buildRequestHeaders(req: Request, upstream: Upstream): Headers {
  const headers = new Headers();
  for (const [name, value] of req.headers) {
    const lower = name.toLowerCase();
    if (
      lower === 'content-type' ||
      lower === 'accept' ||
      lower === 'authorization' ||
      lower.startsWith('x-')
    ) {
      headers.set(name, value);
    }
  }
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  } else {
    // ponytail: upstream 无 api_key 时移除 Authorization，不透传 group key
    headers.delete('authorization');
  }
  return headers;
}

function filterResponseHeaders(src: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of src) {
    const lower = name.toLowerCase();
    if (STRIP_RESPONSE_HEADERS.has(lower)) continue;
    if (
      PASS_THROUGH_RESPONSE_HEADERS.has(lower) ||
      lower.startsWith('x-')
    ) {
      headers.set(name, value);
    }
  }
  return headers;
}
