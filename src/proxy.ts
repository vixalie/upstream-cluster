import type { Upstream } from './types';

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

export async function forwardRequest(req: Request, upstream: Upstream): Promise<Response> {
  const url = new URL(req.url);
  const upstreamUrl = new URL(url.pathname + url.search, upstream.base_url);

  const headers = buildRequestHeaders(req, upstream);
  const controller = new AbortController();
  req.signal.addEventListener('abort', () => controller.abort(), { once: true });
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body;

  const start = Date.now();
  console.log(`→ ${req.method} ${url.pathname} → ${upstream.name} (${upstream.base_url})`);

  try {
    const resp = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body,
      signal,
    });
    const duration = Date.now() - start;
    console.log(`← ${resp.status} (${duration}ms) upstream: ${upstream.name}`);
    return new Response(resp.body, {
      status: resp.status,
      headers: filterResponseHeaders(resp.headers),
    });
  } catch (err) {
    const duration = Date.now() - start;
    if (err instanceof Error && err.name === 'AbortError') {
      console.log(`× abort (${duration}ms) upstream: ${upstream.name}`);
      return new Response(null, { status: 502 });
    }
    console.error(`× error (${duration}ms) upstream: ${upstream.name}:`, err);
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
