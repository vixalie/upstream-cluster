import {
  listAllActiveUpstreams,
  markUpstreamHealth,
  updateSuccessCountAtomic,
  resetAllConsecutiveSuccess,
  getUpstream,
} from './db';
import { invalidateGroupCache } from './models';
import * as logger from './logger';
import type { Upstream } from './types';

const INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '15000');
const TIMEOUT = parseInt(process.env.HEALTH_CHECK_TIMEOUT || '5000');
// ponytail: recovery threshold 改为每次读取，支持测试动态调整
const getRecoveryThreshold = () => parseInt(process.env.RECOVERY_THRESHOLD || '3');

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

  try {
    const resp = await fetchFn(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(TIMEOUT),
    });

    if (resp.ok) {
      const newCount = upstream.consecutive_success + 1;
      if (newCount >= getRecoveryThreshold()) {
        if (!upstream.healthy) {
          invalidateGroupCache(upstream.group);
        }
        markUpstreamHealth(upstream.id, true);
      } else {
        updateSuccessCountAtomic(upstream.id);
      }
    } else {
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
