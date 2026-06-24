import type { Group } from './types';
import crypto from 'crypto';

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD)!;
// ponytail: main() 已校验 ADMIN_TOKEN 非空，否则不会启动。

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_PASSWORD_HASH = ADMIN_PASSWORD
  ? crypto.createHash('sha256').update(ADMIN_PASSWORD).digest('hex')
  : null;
// ponytail: Password 仅用于登录页 hash 比对；Bearer 仍走明文 ADMIN_TOKEN。

const SESSION_SECRET = crypto.randomUUID();
// ponytail: 启动时随机生成，重启后所有 session 自动失效。

const SESSION_TTL_MS = 86_400_000;

type FailState = { count: number; lockUntil: number; lockDuration: number };
const failStates = new Map<string, FailState>();
const MAX_ATTEMPTS = 3;
const BASE_LOCK_MS = 30_000;
// ponytail: 同 IP 失败 3 次锁定 30s，连续锁定周期指数递增（30s → 60s → 120s）。

function unauthorizedResponse(): Response {
  return new Response(
    JSON.stringify({ error: { message: 'Unauthorized', type: 'authentication_error', code: 401 } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );
}

export function extractBearer(req: Request): string | null {
  const auth = req.headers.get('authorization');
  if (!auth) return null;
  const [scheme, token] = auth.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

function isAdminSessionValid(req: Request): boolean {
  const token = extractBearer(req);
  if (token && token === ADMIN_TOKEN) return true;

  const cookies = parseCookie(req.headers.get('cookie'));
  const session = cookies.admin_session;
  return !!(session && verifySession(session, getClientIp(req)));
}

export function requireAdminAuth(req: Request): Response | null {
  const token = extractBearer(req);
  if (!token || token !== ADMIN_TOKEN) return unauthorizedResponse();
  return null;
}

export function requireAdminApiAuth(req: Request): Response | null {
  return isAdminSessionValid(req) ? null : unauthorizedResponse();
}

export function requireGroupAccess(req: Request, group: Group): Response | null {
  const token = extractBearer(req);
  if (!token) return unauthorizedResponse();

  if (token === ADMIN_TOKEN) return null;

  if (group.api_key) {
    if (token === group.api_key) return null;
    return unauthorizedResponse();
  }

  return unauthorizedResponse();
}

// ── Session cookie ──

export function signSession(ip: string): string {
  const expiry = Date.now() + SESSION_TTL_MS;
  const payload = `${ip}|${expiry}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  return Buffer.from(payload).toString('base64url') + '.' + Buffer.from(sig).toString('base64url');
}

export function verifySession(cookie: string, ip: string): boolean {
  const [payloadB64, sigB64] = cookie.split('.');
  if (!payloadB64 || !sigB64) return false;

  let payload: string;
  let storedIp: string;
  let expiry: number;
  try {
    payload = Buffer.from(payloadB64, 'base64url').toString();
    const parts = payload.split('|');
    if (parts.length !== 2) return false;
    storedIp = parts[0]!;
    expiry = Number(parts[1]);
    if (!storedIp || !Number.isFinite(expiry)) return false;
  } catch {
    return false;
  }

  if (Date.now() > expiry) return false;
  if (storedIp !== ip) return false;

  try {
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
    const decodedSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== decodedSig.length) return false;
    return crypto.timingSafeEqual(expectedSig, decodedSig);
  } catch {
    return false;
  }
}

// ── Cookie / IP helpers ──

export function parseCookie(header: string | null): Record<string, string> {
  if (!header) return {};
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) result[key] = decodeURIComponent(val);
  }
  return result;
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]!.trim();
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf;
  return req.headers.get('x-real-ip') || '127.0.0.1';
}

// ── Brute-force protection ──

export function isLocked(ip: string): boolean {
  const state = failStates.get(ip);
  return state ? Date.now() < state.lockUntil : false;
}

export function recordFail(ip: string): void {
  let state = failStates.get(ip);
  if (!state) {
    state = { count: 0, lockUntil: 0, lockDuration: BASE_LOCK_MS };
    failStates.set(ip, state);
  }
  state.count++;
  if (state.count >= MAX_ATTEMPTS) {
    state.lockUntil = Date.now() + state.lockDuration;
    state.lockDuration *= 2;
    state.count = 0;
  }
}

export function resetFail(ip: string): void {
  failStates.delete(ip);
}

// ── Page auth (cookie + Bearer; 302 on failure) ──

export function requireAdminPage(req: Request): Response | null {
  return isAdminSessionValid(req) ? null : new Response(null, {
    status: 302,
    headers: { Location: '/admin/login' },
  });
}

// ── Password check (used by login handler) ──

export function checkPassword(input: string): boolean {
  if (!ADMIN_PASSWORD_HASH) return false;
  const inputHash = crypto.createHash('sha256').update(input).digest('hex');
  try {
    return crypto.timingSafeEqual(
      Buffer.from(inputHash, 'hex'),
      Buffer.from(ADMIN_PASSWORD_HASH, 'hex'),
    );
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}