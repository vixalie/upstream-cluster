import {
  listAllActiveUpstreams,
  markUpstreamHealth,
  updateSuccessCountAtomic,
  resetAllConsecutiveSuccess,
  getUpstream,
} from './db';
import type { Upstream } from './types';

const INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '15000');
const TIMEOUT = 5_000;
const RECOVERY_THRESHOLD = 3;

export async function startHealthCheckLoop(): Promise<void> {
  // 重启后归零所有 upstream 的连续成功计数，避免过时状态影响路由决策。
  // (healthy 保持不变——第一轮检查后会覆盖，归零确保恢复门限重新积累)
  resetAllConsecutiveSuccess();

  const runOnce = async () => {
    try {
      const upstreams = listAllActiveUpstreams();
      await Promise.allSettled(upstreams.map(u => checkUpstream(u)));
    } catch (err) {
      console.error('Health check cycle error:', err);
    }
    setTimeout(runOnce, INTERVAL);
  };

  // ponytail: 启动时立即跑第一轮，不等待。upstream 初始 healthy=0，
  // 第一轮完成前请求会返回 503，是一种合理降级。
  runOnce();
}

// ponytail: checkUpstream 导出便于单元测试，fetchFn 参数支持 DI mock。
export async function checkUpstream(
  upstream: Upstream,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(upstream.health_check_path || '/v1/models', upstream.base_url);
  const headers = new Headers();
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  }

  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TIMEOUT),
    });

    if (resp.ok) {
      const newCount = upstream.consecutive_success + 1;
      if (newCount >= RECOVERY_THRESHOLD) {
        markUpstreamHealth(upstream.id, true);
      } else {
        // ponytail: 使用原子 SQL 递增避免并发覆盖
        updateSuccessCountAtomic(upstream.id);
      }
    } else {
      markUpstreamHealth(upstream.id, false, `HTTP ${resp.status}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markUpstreamHealth(upstream.id, false, msg);
  }
}

export async function manualCheck(upstreamId: string): Promise<{ healthy: boolean; error?: string }> {
  const upstream = getUpstream(upstreamId);
  if (!upstream) return { healthy: false, error: 'Upstream not found' };

  await checkUpstream(upstream);
  const updated = getUpstream(upstreamId);
  return { healthy: updated?.healthy === 1, error: updated?.last_error };
}
