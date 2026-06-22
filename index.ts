import { initDb, migrateGroups, getGroup } from './src/db';
import { startHealthCheckLoop } from './src/health';
import { selectUpstream } from './src/balancer';
import { forwardRequest } from './src/proxy';
import { handleAdminRequest } from './src/admin';
import { requireGroupAccess } from './src/auth';

const PORT = parseInt(process.env.PORT || '8000');

function main() {
  const adminToken = process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD;
  if (!adminToken) {
    console.error('✗ ADMIN_TOKEN or ADMIN_PASSWORD must be set. Refusing to start.');
    process.exit(1);
  }

  try {
    initDb();
  } catch (err) {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  }

  migrateGroups();
  startHealthCheckLoop();

  const server = Bun.serve({
    port: PORT,
    async fetch(req: Request): Promise<Response> {
      try {
        return await handleRequest(req);
      } catch (err) {
        console.error('Unhandled error:', err);
        return new Response(
          JSON.stringify({ error: { message: 'Internal server error', type: 'proxy_error', code: 500 } }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        );
      }
    },
  });

  console.log(`↑ LLM Upstream Proxy running on http://localhost:${PORT}`);

  process.on('SIGTERM', () => {
    console.log('Shutting down gracefully...');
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
    return handleAdminRequest(req, url);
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

  if (req.method !== 'POST') {
    return new Response(
      JSON.stringify({ error: { message: 'Method not allowed', type: 'invalid_request', code: 405 } }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    );
  }

  const upstream = selectUpstream(groupName);
  if (!upstream) {
    return new Response(
      JSON.stringify({ error: { message: 'No healthy upstream', type: 'server_error', code: 503 } }),
      { status: 503, headers: { 'content-type': 'application/json' } },
    );
  }

  return await forwardRequest(req, upstream, groupName);
}
