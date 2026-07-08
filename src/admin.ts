import { requireAdminApiAuth } from './auth';
import {
  getUpstream,
  listUpstreams,
  createUpstream,
  updateUpstream,
  deleteUpstream,
  getGroup,
  listGroups,
  createGroup,
  updateGroup,
  deleteGroup,
  countGroupUpstreams,
} from './db';
import { manualCheck } from './health';
import type { Upstream, Group } from './types';
import * as logger from './logger';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorResponse(message: string, code: number, type: string): Response {
  return jsonResponse({ error: { message, type, code } }, code);
}

const badRequest = (msg: string) => errorResponse(msg, 400, 'invalid_request');
const conflict = (msg: string) => errorResponse(msg, 409, 'conflict');
const methodNotAllowed = () => errorResponse('Method not allowed', 405, 'invalid_request');
const notFound = () => errorResponse('Not Found', 404, 'not_found');

async function readJsonBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    return await req.json() as Record<string, unknown>;
  } catch {
    return null;
  }
}

function upstreamView(u: Upstream) {
  return {
    id: u.id,
    name: u.name,
    group: u.group,
    base_url: u.base_url,
    api_key: u.api_key,
    weight: u.weight,
    priority: u.priority,
    is_active: u.is_active,
    healthy: u.healthy,
    health_check_path: u.health_check_path,
    consecutive_success: u.consecutive_success,
    consecutive_404: u.consecutive_404,
    unhealthy_at: u.unhealthy_at,
    last_health_check: u.last_health_check,
    last_error: u.last_error,
    created_at: u.created_at,
    updated_at: u.updated_at,
  };
}

function groupView(g: Group) {
  const count = countGroupUpstreams(g.name);
  return {
    name: g.name,
    has_key: g.api_key !== '',
    description: g.description,
    upstream_count: count.total,
    healthy_count: count.healthy,
    created_at: g.created_at,
    updated_at: g.updated_at,
  };
}

function groupViewWithKey(g: Group) {
  return { ...groupView(g), api_key: g.api_key };
}

function normalizeBaseUrl(input: string): string | null {
  try {
    return new URL(input).toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

const GROUP_NAME_REGEX = /^[a-zA-Z0-9_-]+$/;

export function handleAdminRequest(req: Request, url: URL): Promise<Response> | Response {
  const authErr = requireAdminApiAuth(req);
  if (authErr) return authErr;

  // /admin 无尾斜杠的情况在 index.ts 层已统一补全
  const path = url.pathname.slice('/admin'.length);
  const method = req.method;

  // /admin/health
  if (path === '/health' || path === '/health/') {
    if (method === 'GET') return handleHealthOverview(url);
    return methodNotAllowed();
  }

  // /admin/groups 集合
  if (path === '/groups' || path === '/groups/') {
    if (method === 'GET') return handleListGroups();
    if (method === 'POST') return handleCreateGroup(req);
    return methodNotAllowed();
  }

  // /admin/groups/:name
  const groupDetailMatch = /^\/groups\/([^/]+)$/.exec(path);
  if (groupDetailMatch) {
    const name = groupDetailMatch[1]!;
    if (method === 'GET') return handleGetGroup(name);
    if (method === 'PATCH') return handleUpdateGroup(req, name);
    if (method === 'DELETE') return handleDeleteGroup(name);
    return methodNotAllowed();
  }

  // /admin/upstreams/:id/check
  const checkMatch = /^\/upstreams\/([^/]+)\/check$/.exec(path);
  if (checkMatch && method === 'POST') {
    return handleManualCheckRoute(checkMatch[1]!);
  }

  // /admin/upstreams/:id
  const detailMatch = /^\/upstreams\/([^/]+)$/.exec(path);
  if (detailMatch) {
    const id = detailMatch[1]!;
    if (method === 'GET') return handleGetUpstream(id);
    if (method === 'PATCH') return handleUpdateUpstreamRoute(req, id);
    if (method === 'DELETE') return handleDeleteUpstream(id);
    return methodNotAllowed();
  }

  // /admin/upstreams 集合
  if (path === '/upstreams' || path === '/upstreams/') {
    if (method === 'GET') return handleListUpstreams(url);
    if (method === 'POST') return handleCreateUpstream(req);
    return methodNotAllowed();
  }

  return notFound();
}

// ── /admin/health ──

function handleHealthOverview(url: URL): Response {
  const groupFilter = url.searchParams.get('group') || undefined;
  const all = listUpstreams(groupFilter);
  const total = all.length;
  const healthy = all.filter(u => u.healthy === 1).length;
  const unhealthy = all.filter(u => u.healthy === 0);
  const groups = listGroups().map(g => {
    const count = countGroupUpstreams(g.name);
    return { name: g.name, ...count };
  });

  return jsonResponse({
    total,
    healthy,
    unhealthy: total - healthy,
    groups,
    unhealthy_upstreams: groupFilter ? unhealthy.map(u => ({
      id: u.id,
      name: u.name,
      last_error: u.last_error,
      last_health_check: u.last_health_check,
    })) : undefined,
  });
}

// ── /admin/upstreams ──

function handleListUpstreams(url: URL): Response {
  const groupFilter = url.searchParams.get('group') || undefined;
  const all = listUpstreams(groupFilter);
  return jsonResponse(all.map(upstreamView));
}

async function handleCreateUpstream(req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  if (!body) return badRequest('Invalid JSON body');

  if (!body.name || typeof body.name !== 'string') return badRequest('name is required');
  if (!body.base_url || typeof body.base_url !== 'string') return badRequest('base_url is required');

  const baseUrl = normalizeBaseUrl(body.base_url);
  if (!baseUrl) return badRequest('base_url is not a valid URL');

  const group = (body.group as string) || 'default';
  if (!GROUP_NAME_REGEX.test(group)) return badRequest('group must match [a-zA-Z0-9_-]');

  if (!getGroup(group)) {
    createGroup(group);
  }

  const upstream: Upstream = {
    id: crypto.randomUUID(),
    name: body.name,
    group,
    base_url: baseUrl,
    api_key: (body.api_key as string) || '',
    weight: typeof body.weight === 'number' ? body.weight : 1,
    priority: typeof body.priority === 'number' ? body.priority : 0,
    is_active: 1,
    healthy: 0,
    health_check_path: (body.health_check_path as string) || '/v1/models',
    consecutive_success: 0,
    consecutive_404: 0,
    unhealthy_at: null,
    last_health_check: null,
    last_error: '',
    deleted_at: null,
    created_at: '',
    updated_at: '',
  };

  const created = createUpstream(upstream);
  return jsonResponse(upstreamView(created), 201);
}

function handleGetUpstream(id: string): Response {
  const u = getUpstream(id);
  if (!u) return notFound();
  return jsonResponse(upstreamView(u));
}

async function handleUpdateUpstreamRoute(req: Request, id: string): Promise<Response> {
  const body = await readJsonBody(req);
  if (!body) return badRequest('Invalid JSON body');

  if ('group' in body && typeof body.group === 'string' && !GROUP_NAME_REGEX.test(body.group)) {
    return badRequest('group must match [a-zA-Z0-9_-]');
  }
  if ('base_url' in body && typeof body.base_url === 'string') {
    const normalized = normalizeBaseUrl(body.base_url);
    if (!normalized) return badRequest('base_url is not a valid URL');
    body.base_url = normalized;
  }

  let updated: Upstream | null;
  try {
    updated = updateUpstream(id, body as Partial<Upstream>);
  } catch (err) {
    return badRequest(err instanceof Error ? err.message : 'Invalid update');
  }
  if (!updated) return notFound();
  return jsonResponse(upstreamView(updated));
}

function handleDeleteUpstream(id: string): Response {
  const ok = deleteUpstream(id);
  if (!ok) return notFound();
  return new Response(null, { status: 204 });
}

async function handleManualCheckRoute(id: string): Promise<Response> {
  const u = getUpstream(id);
  if (!u) return notFound();
  const result = await manualCheck(id);
  return jsonResponse(result);
}

// ── /admin/groups ──

function handleListGroups(): Response {
  return jsonResponse(listGroups().map(groupView));
}

async function handleCreateGroup(req: Request): Promise<Response> {
  const body = await readJsonBody(req);
  if (!body) return badRequest('Invalid JSON body');
  if (!body.name || typeof body.name !== 'string') return badRequest('name is required');
  if (!GROUP_NAME_REGEX.test(body.name)) return badRequest('name must match [a-zA-Z0-9_-]');

  if (getGroup(body.name)) {
    return conflict('group already exists');
  }

  const apiKey = typeof body.api_key === 'string' ? body.api_key : '';
  const description = typeof body.description === 'string' ? body.description : '';
  const g = createGroup(body.name, apiKey, description);

  if (apiKey === '') {
    logger.warn('admin', 'Group created without api_key', { group: g.name });
  }

  return jsonResponse(groupViewWithKey(g), 201);
}

function handleGetGroup(name: string): Response {
  const g = getGroup(name);
  if (!g) return notFound();
  return jsonResponse(groupViewWithKey(g));
}

async function handleUpdateGroup(req: Request, name: string): Promise<Response> {
  const body = await readJsonBody(req);
  if (!body) return badRequest('Invalid JSON body');
  const g = updateGroup(name, {
    api_key: typeof body.api_key === 'string' ? body.api_key : undefined,
    description: typeof body.description === 'string' ? body.description : undefined,
  });
  if (!g) return notFound();
  return jsonResponse(groupViewWithKey(g));
}

function handleDeleteGroup(name: string): Response {
  const { total } = countGroupUpstreams(name);
  if (total > 0) {
    return conflict(`group "${name}" still has ${total} upstream(s); remove them first`);
  }
  const ok = deleteGroup(name);
  if (!ok) return notFound();
  return new Response(null, { status: 204 });
}
