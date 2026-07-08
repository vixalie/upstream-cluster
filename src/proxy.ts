import type { Upstream } from './types';
import { markUpstreamHealth } from './db';
import * as logger from './logger';

const STRIP_RESPONSE_HEADERS = new Set([
  // Security: don't leak session info or server tech to downstream
  'set-cookie',
  'set-cookie2',
  'x-powered-by',
  // ponytail: B2 verified 2026-07-08 with Bun 1.3.13 — Bun fetch does NOT auto-strip
  // hop-by-hop headers (RFC 7230 §6.1). Method: direct Bun.serve + Bun.fetch round-trip
  // confirmed `connection`, `keep-alive`, `trailer`, `upgrade` all survive. Strip explicitly.
  'connection',
  'keep-alive',
  'trailer',
  'upgrade',
]);

// ponytail: 动态读取超时——测试可调 env 立即生效，不依赖 loadConfig 缓存
const getStreamIdleTimeout = () => parseInt(process.env.STREAM_IDLE_TIMEOUT || '600000');
const getStreamHardTimeout = () => parseInt(process.env.STREAM_HARD_TIMEOUT || '1800000');
const getRequestTimeout = () => parseInt(process.env.REQUEST_TIMEOUT || '60000');
const getDegradedRequestTimeout = () => parseInt(process.env.DEGRADED_REQUEST_TIMEOUT || '5000');

export async function forwardRequest(
  method: string,
  urlString: string,
  clientHeaders: Headers,
  body: string | undefined,
  upstream: Upstream,
  groupName?: string,
  isStreaming = false,
  clientSignal?: AbortSignal,
  degraded = false,
): Promise<Response> {
  const url = new URL(urlString);
  // ponytail: 分组路由 (/:group/v1/*) 需要 strip group 段再拼到 upstream.base_url
  // default 组 (groupName === 'default') 时不做 strip
  const path = groupName && groupName !== 'default'
    ? url.pathname.replace(new RegExp(`^/${groupName}(/v1/.*)$`), '$1')
    : url.pathname;
  const upstreamUrl = new URL(path + url.search, upstream.base_url);

  const requestHeaders = buildRequestHeaders(clientHeaders, upstream);
  const controller = new AbortController();
  if (clientSignal) {
    clientSignal.addEventListener('abort', () => controller.abort(), { once: true });
  }
  // ponytail: 非流式 + 降级用 fetch timeout（短超时快速失败）；流式非降级由
  // withIdleTimeout 内部 hardTimer 统一计时（避免 fetch AbortSignal.timeout 在 body
  // 消费阶段触发时机不可控——实测 200ms 配置下 231ms 提前 abort）。
  // 已知风险：流式非降级 fetch 无超时——若上游建立 TCP 连接后不返回响应首字节，
  // 该连接将无限挂起。假设：LLM 推理服务始终及时返回响应首字节（实测 <10s），
  // 生产中未观察到例外。健康检查循环（15s/次）提供辅助兜底。
  const useFetchTimeout = !isStreaming || degraded;
  const signal = useFetchTimeout
    ? AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(degraded ? getDegradedRequestTimeout() : getRequestTimeout()),
      ])
    : controller.signal;
  const fetchBody = method === 'GET' || method === 'HEAD' ? undefined : body;

  const start = Date.now();
  logger.info('proxy', `→ ${method} ${url.pathname}`, {
    method,
    path: url.pathname,
    upstream: upstream.name,
    base_url: upstream.base_url,
    degraded,
    streaming: isStreaming,
  });

  try {
    const resp = await fetch(upstreamUrl, {
      method,
      headers: requestHeaders,
      body: fetchBody,
      signal,
    });
    const duration = Date.now() - start;
    logger.info('proxy', `← ${resp.status} (${duration}ms)`, {
      method,
      path: url.pathname,
      upstream: upstream.name,
      status: resp.status,
      duration,
      degraded,
      streaming: isStreaming,
    });
    const responseHeaders = filterResponseHeaders(resp.headers);
    if (degraded) {
      responseHeaders.set('X-Upstream-Degraded', 'true');
    }
    // ponytail: 流式响应包装空闲超时——上游 chunk 间隔超阈值停止消费；硬限定时器在流内部独立监控
    const responseBody = isStreaming && resp.body
      ? withIdleTimeout(resp.body, getStreamIdleTimeout(), getStreamHardTimeout(), upstream.name)
      : resp.body;
    return new Response(responseBody, {
      status: resp.status,
      headers: responseHeaders,
    });
  } catch (err) {
    const duration = Date.now() - start;
    if (err instanceof Error && err.name === 'AbortError') {
      logger.info('proxy', `× abort (${duration}ms)`, {
        method,
        path: url.pathname,
        upstream: upstream.name,
        duration,
        streaming: isStreaming,
      });
      return new Response(null, { status: 502 });
    }
    logger.error('proxy', `× error (${duration}ms)`, {
      method,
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

function buildRequestHeaders(clientHeaders: Headers, upstream: Upstream): Headers {
  const headers = new Headers();
  for (const [name, value] of clientHeaders) {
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
    if (STRIP_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    headers.set(name, value);
  }
  return headers;
}

// ponytail: 包装 ReadableStream 监控空闲间隔。空闲到期 / 硬限到期 → reader.cancel()
// 客户端仍收到已发送的 chunk（HTTP 头已发，状态码 200，无法回滚），WARN 日志用于排查上游异常。
// 正常流结束或客户端断连 → 清理定时器，停止上游消费。
function withIdleTimeout(
  src: ReadableStream<Uint8Array>,
  idleMs: number,
  hardMs: number,
  upstreamName: string,
): ReadableStream<Uint8Array> {
  const start = Date.now();
  const reader = src.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let hardTimer: ReturnType<typeof setTimeout> | null = null;
  let finished = false;
  // ponytail: 闭包外持有 controller 引用——fireTimeout 在 pull 之外触发，
  // 需要主动关闭外层 stream 才能让 consumer 的 read 拿到 done
  let outerController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const cleanup = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
  };

  const fireTimeout = (type: 'idle' | 'hard') => {
    if (finished) return;
    finished = true;
    cleanup();
    const elapsed = Date.now() - start;
    logger.warn('proxy', `Stream ${type} timeout after ${elapsed}ms for upstream ${upstreamName}`, {
      upstream: upstreamName,
      type,
      elapsed_ms: elapsed,
    });
    // ponytail: cancel 不带 reason——reader.read() 抛 TypeError 而非 AbortError，
    // 区分于 fetch 自身的 AbortError，外部 catch 不会误判
    if (outerController) {
      try { outerController.close(); } catch {}
    }
    reader.cancel().catch(() => {});
  };

  hardTimer = setTimeout(() => fireTimeout('hard'), hardMs);

  return new ReadableStream<Uint8Array>({
    start(controller) {
      outerController = controller;
    },
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (finished) return;
        if (done) {
          finished = true;
          cleanup();
          controller.close();
          return;
        }
        // ponytail: 每个 chunk 重置空闲定时器——空闲计时反映"无数据时长"而非"总时长"
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => fireTimeout('idle'), idleMs);
        controller.enqueue(value);
      } catch (err) {
        // ponytail: cancel 后 read 抛错属正常路径（finished 已设），不重抛
        if (finished) return;
        finished = true;
        cleanup();
        controller.error(err);
      }
    },
    cancel(reason) {
      finished = true;
      cleanup();
      reader.cancel(reason).catch(() => {});
    },
  });
}
