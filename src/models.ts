import type { Upstream } from './types';
import { listHealthyUpstreams } from './db';

type ModelDTO = {
  id: string;
  object: string;
  created: number;
  owned_by: string;
};

type CachedEntry = {
  data: ModelDTO[];
  expiry: number;
};

const cache = new Map<string, CachedEntry>();
const CACHE_TTL = 30_000;

const UPSTREAM_FETCH_TIMEOUT = 5_000;

export async function getAggregatedModels(group: string): Promise<Response> {
  const cacheKey = `models:${group}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() < cached.expiry) {
    return modelsResponse(cached.data);
  }

  const upstreams = listHealthyUpstreams(group);
  if (upstreams.length === 0) {
    return modelsResponse([]);
  }

  const results = await Promise.allSettled(
    upstreams.map(u => fetchUpstreamModels(u)),
  );

  const merged = mergeModels(results, upstreams);
  cache.set(cacheKey, { data: merged, expiry: Date.now() + CACHE_TTL });
  return modelsResponse(merged);
}

export function invalidateGroupCache(group: string): void {
  cache.delete(`models:${group}`);
}

export function clearAllCache(): void {
  cache.clear();
}

function modelsResponse(data: ModelDTO[]): Response {
  return new Response(JSON.stringify({ object: 'list', data }), {
    headers: { 'content-type': 'application/json' },
  });
}

async function fetchUpstreamModels(
  upstream: Upstream,
  fetchFn: typeof fetch = fetch,
): Promise<ModelDTO[]> {
  const url = new URL('/v1/models', upstream.base_url);
  const headers = new Headers();
  if (upstream.api_key) {
    headers.set('authorization', `Bearer ${upstream.api_key}`);
  }

  const resp = await fetchFn(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(UPSTREAM_FETCH_TIMEOUT),
  });

  if (!resp.ok) return [];

  const body = await resp.json() as { data?: ModelDTO[] };
  return body.data ?? [];
}

function mergeModels(
  results: PromiseSettledResult<ModelDTO[]>[],
  upstreams: Upstream[],
): ModelDTO[] {
  const seen = new Set<string>();
  const merged: ModelDTO[] = [];

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (!result || result.status === 'rejected') continue;

    const upstream = upstreams[i]!;
    for (const model of result.value) {
      if (seen.has(model.id)) {
        const safeName = upstream.name.replace(/[^a-zA-Z0-9_-]/g, '_');
        const taggedId = `${model.id}@${safeName}`;
        merged.push({ ...model, id: taggedId });
      } else {
        seen.add(model.id);
        merged.push(model);
      }
    }
  }

  return merged;
}
