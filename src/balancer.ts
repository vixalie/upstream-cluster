import { listHealthyUpstreams, listDegradedCandidates } from './db';
import type { Upstream } from './types';

export function selectUpstream(group: string): Upstream | null {
  const upstreams = listHealthyUpstreams(group);
  if (upstreams.length === 0) return null;

  const maxPriority = upstreams[0]!.priority;
  const topTier = upstreams.filter((u) => u.priority === maxPriority);

  return selectWeighted(topTier);
}

export function selectDegradedUpstream(group: string, graceMs: number): Upstream | null {
  const candidates = listDegradedCandidates(group, graceMs);
  return candidates[0] ?? null;
}

function selectWeighted(upstreams: Upstream[]): Upstream {
  const total = upstreams.reduce((sum, u) => sum + u.weight, 0);
  let rand = Math.random() * total;
  for (const u of upstreams) {
    rand -= u.weight;
    if (rand <= 0) return u;
  }
  return upstreams[upstreams.length - 1]!;
}
