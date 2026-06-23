import { listUpstreams, listGroups, countGroupUpstreams } from './db';
import type { Upstream } from './types';
import {
  checkPassword,
  getClientIp,
  isLocked,
  recordFail,
  resetFail,
  signSession,
  sleep,
} from './auth';
import path from 'path';

const UI_DIR = path.join(import.meta.dir, 'admin-ui');
const VENDOR_DIR = path.join(UI_DIR, 'vendor');

const pageCache = new Map<string, string>();
const staticCache = new Map<string, { body: Uint8Array; contentType: string }>();
// ponytail: 启动时一次性读入内存。HTML 文件 < 5KB，vendor JS < 50KB，无须流式。

export async function loadAdminUiAssets(): Promise<void> {
  const pages = ['login.html', 'dashboard.html', 'upstreams.html', 'upstream-form.html'];
  for (const name of pages) {
    const text = await Bun.file(path.join(UI_DIR, name)).text();
    pageCache.set(name, text);
  }

  const statics: Array<{ name: string; src: string; contentType: string }> = [
    { name: 'style.css', src: path.join(UI_DIR, 'style.css'), contentType: 'text/css; charset=utf-8' },
    { name: 'alpine.min.js', src: path.join(VENDOR_DIR, 'alpine.min.js'), contentType: 'application/javascript; charset=utf-8' },
    { name: 'htmx.min.js', src: path.join(VENDOR_DIR, 'htmx.min.js'), contentType: 'application/javascript; charset=utf-8' },
  ];
  for (const item of statics) {
    const buf = new Uint8Array(await Bun.file(item.src).arrayBuffer());
    staticCache.set(item.name, { body: buf, contentType: item.contentType });
  }
}

// ── Static / page serving ──

export function serveStatic(name: string): Response {
  const file = staticCache.get(name);
  if (!file) return new Response('Not Found', { status: 404 });
  return new Response(file.body, {
    headers: { 'content-type': file.contentType, 'cache-control': 'public, max-age=3600' },
  });
}

function servePage(name: string): Response {
  const html = pageCache.get(name);
  if (!html) return new Response('Not Found', { status: 404 });
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

export function serveLoginPage(): Response {
  return servePage('login.html');
}

// ── HTML rendering helpers ──

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusClass(u: Upstream): string {
  if (u.healthy === 1) return 'online';
  if (u.is_active === 0) return 'degraded';
  return 'offline';
}

function statusText(u: Upstream): string {
  if (u.healthy === 1) return '健康';
  if (u.is_active === 0) return '禁用';
  return '异常';
}

function upstreamCard(u: Upstream): string {
  const cls = statusClass(u);
  const errSpan = u.healthy === 0 && u.is_active === 1
    ? `<span>错误: <span style="color:var(--danger)">${escapeHtml(u.last_error || '超时')}</span></span>`
    : '';
  return `<div class="upstream-card" id="card-${escapeHtml(u.id)}">
    <div class="card-top">
      <span class="card-name">${escapeHtml(u.name)}</span>
      <span class="status-badge ${cls}">
        <span class="status-dot ${cls}"></span>
        <span>${statusText(u)}</span>
      </span>
    </div>
    <div class="card-url">${escapeHtml(u.base_url)}</div>
    <div class="card-stats">
      <span>权重 <strong>${u.weight}</strong></span>
      <span>优先级 <strong>${u.priority}</strong></span>
      ${errSpan}
    </div>
  </div>`;
}

// ── Fragment renderers ──

export function renderStats(): string {
  const all = listUpstreams();
  const total = all.length;
  const healthy = all.filter(u => u.healthy === 1).length;
  const unhealthy = all.filter(u => u.healthy === 0 && u.is_active === 1).length;
  const disabled = all.filter(u => u.is_active === 0).length;
  return `<div class="stat-card stat-total">
    <div class="stat-label">Upstreams 总数</div>
    <div class="stat-value">${total}</div>
    <div class="stat-sub">已注册节点</div>
  </div>
  <div class="stat-card stat-healthy">
    <div class="stat-label">健康</div>
    <div class="stat-value">${healthy}</div>
    <div class="stat-sub"><span class="status-dot online"></span> 响应正常</div>
  </div>
  <div class="stat-card stat-unhealthy">
    <div class="stat-label">异常</div>
    <div class="stat-value">${unhealthy}</div>
    <div class="stat-sub"><span class="status-dot offline"></span> 需关注</div>
  </div>
  <div class="stat-card stat-warn">
    <div class="stat-label">已禁用</div>
    <div class="stat-value">${disabled}</div>
    <div class="stat-sub">手动关闭</div>
  </div>`;
}

export function renderGroupTabs(): string {
  const groups = listGroups();
  return groups.map(g => {
    const c = countGroupUpstreams(g.name);
    return `<button type="button" class="group-tab" data-group="${escapeHtml(g.name)}"
      @click="selectedGroup = '${escapeHtml(g.name)}'; $el.parentElement.querySelectorAll('.group-tab').forEach(b=>b.classList.remove('active')); $el.classList.add('active'); htmx.ajax('GET', '/admin/_/upstream-table?group=${encodeURIComponent(g.name)}', { target: '#upstream-tbody', swap: 'innerHTML' })">
      ${escapeHtml(g.name)} <span style="opacity:0.6">${c.healthy}/${c.total}</span>
    </button>`;
  }).join('');
}

export function renderUpstreamTable(group?: string): string {
  const upstreams = listUpstreams(group);
  if (upstreams.length === 0) {
    return `<tr><td colspan="8" style="text-align:center;padding:40px;color:var(--muted);">没有匹配的 upstream</td></tr>`;
  }
  return upstreams.map(u => {
    const cls = statusClass(u);
    return `<tr id="row-${escapeHtml(u.id)}">
      <td><strong>${escapeHtml(u.name)}</strong></td>
      <td><span class="mono">${escapeHtml(u.group)}</span></td>
      <td><span class="mono" style="word-break:break-all;max-width:260px;display:inline-block;">${escapeHtml(u.base_url)}</span></td>
      <td>
        <span class="status-badge ${cls}">
          <span class="status-dot ${cls}"></span>
          <span>${statusText(u)}</span>
        </span>
      </td>
      <td class="mono">${u.weight}</td>
      <td class="mono">${u.priority}</td>
      <td><span class="mono">${u.last_health_check ?? '—'}</span></td>
      <td>
        <div class="actions">
          <a href="/admin/upstreams/new?id=${encodeURIComponent(u.id)}" title="编辑">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            <span class="action-label">编辑</span>
          </a>
          <button type="button" title="删除" @click="confirmDelete('${escapeHtml(u.id)}', '${escapeHtml(u.name)}')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>
            <span class="action-label">删除</span>
          </button>
          <button type="button" title="健康检查" @click="checkSingle('${escapeHtml(u.id)}')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
            <span class="action-label">检查</span>
          </button>
          <button type="button" :title="toggleLabel(${u.is_active})" @click="toggleActive('${escapeHtml(u.id)}', ${u.is_active === 1 ? 0 : 1})">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18.36 6.64a9 9 0 11-12.73 0M12 2v10"/></svg>
            <span class="action-label" x-text="toggleLabel(${u.is_active})"></span>
          </button>
        </div>
      </td>
    </tr>`;
  }).join('\n');
}

export function renderDashboardBody(): string {
  const all = listUpstreams();
  const groups = listGroups();

  const panels = groups.map(g => {
    const members = all.filter(u => u.group === g.name);
    if (members.length === 0) return '';
    const healthyCount = members.filter(u => u.healthy === 1).length;
    const activeCount = members.filter(u => u.is_active === 1).length;
    let dotClass = 'degraded';
    if (healthyCount === activeCount && activeCount > 0) dotClass = 'online';
    else if (healthyCount === 0) dotClass = 'offline';

    return `<div class="group-panel">
      <div class="group-panel-header">
        <h3>
          <span class="status-dot ${dotClass}"></span>
          <span>${escapeHtml(g.name)}</span>
        </h3>
        <span class="group-meta">${healthyCount}/${members.length} 健康</span>
      </div>
      <div class="group-cards">
        ${members.map(upstreamCard).join('\n')}
      </div>
    </div>`;
  }).join('\n');

  return `<div class="stat-row">${renderStats()}</div>
${panels || '<div style="text-align:center;color:var(--muted);padding:var(--space-8);">暂无 upstream</div>'}`;
}

// ── Fragment dispatch ──

export function handleFragmentRequest(req: Request, url: URL): Response {
  const path = url.pathname.slice('/admin/_/'.length);
  const htmlHeaders = { 'content-type': 'text/html; charset=utf-8' };

  switch (path) {
    case 'stats':
      return new Response(renderStats(), { headers: htmlHeaders });
    case 'dashboard-body':
      return new Response(renderDashboardBody(), { headers: htmlHeaders });
    case 'upstream-table': {
      const group = url.searchParams.get('group') ?? undefined;
      return new Response(renderUpstreamTable(group), { headers: htmlHeaders });
    }
    case 'group-tabs':
      return new Response(renderGroupTabs(), { headers: htmlHeaders });
    case 'upstream-list': {
      // ponytail: 内部 JSON 端点，供 Alpine.js fetch 拿原始数据。
      // 浏览器地址栏 GET /admin/upstreams 返回 HTML 页面（页面路由优先），
      // 这里给 JS 调用方提供 JSON 入口。
      const group = url.searchParams.get('group') ?? undefined;
      return new Response(JSON.stringify(listUpstreams(group)), {
        headers: { 'content-type': 'application/json' },
      });
    }
  }
  return new Response('Not Found', { status: 404 });
}

// ── Page dispatch ──

export function handlePageRequest(url: URL): Response | null {
  const path = url.pathname;
  if (path === '/admin/' || path === '/admin') return servePage('dashboard.html');
  if (path === '/admin/upstreams') return servePage('upstreams.html');
  if (path === '/admin/upstreams/new') return servePage('upstream-form.html');
  if (path === '/admin/login') return servePage('login.html');
  return null;
}

// ── Login handler ──

export async function handleLogin(req: Request): Promise<Response> {
  const ip = getClientIp(req);
  const jsonHeaders = { 'content-type': 'application/json' };

  if (isLocked(ip)) {
    return new Response(
      JSON.stringify({ error: { message: '尝试次数过多，请稍后重试', type: 'rate_limited', code: 429 } }),
      { status: 429, headers: jsonHeaders },
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json() as Record<string, unknown>;
  } catch {
    await sleep(1000);
    return new Response(
      JSON.stringify({ error: { message: '请求格式错误', type: 'invalid_request', code: 400 } }),
      { status: 400, headers: jsonHeaders },
    );
  }

  await sleep(1000);
  const password = typeof body.password === 'string' ? body.password : '';

  if (!checkPassword(password)) {
    recordFail(ip);
    return new Response(
      JSON.stringify({ error: { message: '密码错误', type: 'authentication_error', code: 401 } }),
      { status: 401, headers: jsonHeaders },
    );
  }

  resetFail(ip);
  const session = signSession(ip);
  return new Response(
    JSON.stringify({ ok: true }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'set-cookie': `admin_session=${session}; HttpOnly; SameSite=Lax; Path=/admin; Max-Age=86400`,
      },
    },
  );
}