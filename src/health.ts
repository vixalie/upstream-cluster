import {
  listAllActiveUpstreams,
  markUpstreamHealth,
  updateSuccessCountAtomic,
  resetAllConsecutiveSuccess,
  update404CountAtomic,
  getUpstream,
} from './db';
import { invalidateGroupCache } from './models';
import * as logger from './logger';
import type { Upstream } from './types';

const INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '15000');
const TIMEOUT = parseInt(process.env.HEALTH_CHECK_TIMEOUT || '5000');
// ponytail: recovery threshold 改为每次读取，支持测试动态调整
const getRecoveryThreshold = () => parseInt(process.env.RECOVERY_THRESHOLD || '3');
// ponytail: 404 阈值动态读取——0=禁用降级，恢复旧行为（单次 404 立即标记 unhealthy）
const getFailure404Threshold = () => parseInt(process.env.FAILURE_404_THRESHOLD || '3');

let resolveFirstCheck: () => void;
export const firstCheckDone: Promise<void> = new Promise(resolve => {
  resolveFirstCheck = resolve;
});
export let firstCheckResolved = false;

export function startHealthCheckLoop(): void {
  resetAllConsecutiveSuccess();

  const runOnce = async () => {
    try {
      const upstreams = listAllActiveUpstreams();
      await Promise.allSettled(upstreams.map(u => checkUpstream(u)));
    } catch (err) {
      logger.error('health', 'Health check cycle error', { error: err instanceof Error ? err.message : String(err) });
    }

    if (resolveFirstCheck) {
      firstCheckResolved = true;
      resolveFirstCheck();
      resolveFirstCheck = undefined as unknown as () => void;
    }

    setTimeout(runOnce, INTERVAL);
  };

  runOnce();
}

export async function checkUpstream(
  upstream: Upstream,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const url = new URL(upstream.health_check_path || '/v1/models', upstream.base_url);
  const headers = new Headers();
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  }

  const threshold = getFailure404Threshold();

  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TIMEOUT),
    });

    if (resp.ok) {
      // 200：重置 404 计数 + 递增 success 计数（封装在单条 SQL 保证原子性）
      const newCount = upstream.consecutive_success + 1;
      if (newCount >= getRecoveryThreshold()) {
        if (!upstream.healthy) {
          invalidateGroupCache(upstream.group);
        }
        markUpstreamHealth(upstream.id, true);
      } else {
        updateSuccessCountAtomic(upstream.id);
      }
    } else if (resp.status === 404 && threshold > 0) {
      // 404：原子自增 + reset consecutive_success；仅在阈值达到时标记 unhealthy
      const newCount = update404CountAtomic(upstream.id);
      if (newCount >= threshold) {
        if (upstream.healthy) {
          invalidateGroupCache(upstream.group);
        }
        markUpstreamHealth(upstream.id, false, `连续 ${newCount} 次 404`);
      } else {
        logger.warn('health', 'transient 404, below threshold', {
          upstream: upstream.name,
          consecutive_404: newCount,
          threshold,
        });
      }
    } else {
      // 其他 HTTP 错误：维持原行为，立即标记 unhealthy；404 但阈值=0 也走这里（兼容旧行为）
      if (upstream.healthy) {
        invalidateGroupCache(upstream.group);
      }
      markUpstreamHealth(upstream.id, false, `HTTP ${resp.status}`);
    }
  } catch (err) {
    if (upstream.healthy) {
      invalidateGroupCache(upstream.group);
    }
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
