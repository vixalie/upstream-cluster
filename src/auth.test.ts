// 设置测试环境变量 — 使用动态 import 确保 env var 在模块加载前生效
process.env.ADMIN_TOKEN = 'test-admin-token-123456';
process.env.ADMIN_PASSWORD = 'test-admin-password-123456';
process.env.DB_PATH = ':memory:';

import { describe, it, expect, beforeAll } from 'bun:test';

// 延迟类型导入（只用于类型标注，不用于值）
import type { Group } from './types';

// 运行时动态导入（env 已在模块求值前设置）
let auth: typeof import('./auth');

beforeAll(async () => {
  auth = await import('./auth');
});

function makeReq(authHeader?: string, cookie?: string, ipHeaders?: Record<string, string>): Request {
  const headers: Record<string, string> = {};
  if (authHeader) headers['authorization'] = authHeader;
  if (cookie) headers['cookie'] = cookie;
  if (ipHeaders) Object.assign(headers, ipHeaders);
  return new Request('http://localhost/admin', { headers });
}

function makeGroup(apiKey = ''): Group {
  return {
    name: 'test-group',
    api_key: apiKey,
    description: '',
    created_at: '',
    updated_at: '',
  };
}

// ── extractBearer ──

describe('extractBearer', () => {
  it('extracts token from valid Bearer header', () => {
    const req = makeReq('Bearer my-token-123');
    expect(auth.extractBearer(req)).toBe('my-token-123');
  });

  it('returns null when no Authorization header', () => {
    const req = makeReq();
    expect(auth.extractBearer(req)).toBeNull();
  });

  it('returns null when scheme is not Bearer', () => {
    const req = makeReq('Basic dXNlcjpwYXNz');
    expect(auth.extractBearer(req)).toBeNull();
  });

  it('returns null when token is empty after Bearer', () => {
    const req = makeReq('Bearer ');
    expect(auth.extractBearer(req)).toBeNull();
  });

  it('handles case-insensitive bearer scheme', () => {
    const req = makeReq('bearer token-lowercase');
    expect(auth.extractBearer(req)).toBe('token-lowercase');
  });
});

// ── requireAdminAuth ──

describe('requireAdminAuth', () => {
  it('returns null for valid ADMIN_TOKEN', () => {
    const req = makeReq('Bearer test-admin-token-123456');
    expect(auth.requireAdminAuth(req)).toBeNull();
  });

  it('returns 401 for missing token', () => {
    const req = makeReq();
    const resp = auth.requireAdminAuth(req);
    expect(resp?.status).toBe(401);
  });

  it('returns 401 for wrong token', () => {
    const req = makeReq('Bearer wrong-token');
    const resp = auth.requireAdminAuth(req);
    expect(resp?.status).toBe(401);
  });
});

// ── requireAdminApiAuth (session cookie OR Bearer) ──

describe('requireAdminApiAuth', () => {
  it('returns null for valid ADMIN_TOKEN Bearer', () => {
    const req = makeReq('Bearer test-admin-token-123456');
    expect(auth.requireAdminApiAuth(req)).toBeNull();
  });

  it('returns 401 for missing credentials', () => {
    const req = makeReq();
    const resp = auth.requireAdminApiAuth(req);
    expect(resp?.status).toBe(401);
  });

  it('returns null for valid session cookie', () => {
    const ip = '127.0.0.1';
    const req = makeReq(undefined, `admin_session=${auth.signSession(ip)}`, { 'x-real-ip': ip });
    expect(auth.requireAdminApiAuth(req)).toBeNull();
  });

  it('returns 401 for expired/invalid session cookie', () => {
    const req = makeReq(undefined, 'admin_session=invalid.xxxxx');
    const resp = auth.requireAdminApiAuth(req);
    expect(resp?.status).toBe(401);
  });
});

// ── requireGroupAccess ──

describe('requireGroupAccess', () => {
  it('returns null for ADMIN_TOKEN', () => {
    const req = makeReq('Bearer test-admin-token-123456');
    const group = makeGroup();
    expect(auth.requireGroupAccess(req, group)).toBeNull();
  });

  it('returns null for matching group api_key', () => {
    const req = makeReq('Bearer group-key-abc');
    const group = makeGroup('group-key-abc');
    expect(auth.requireGroupAccess(req, group)).toBeNull();
  });

  it('returns 401 for wrong api_key', () => {
    const req = makeReq('Bearer wrong-key');
    const group = makeGroup('group-key-abc');
    const resp = auth.requireGroupAccess(req, group);
    expect(resp?.status).toBe(401);
  });

  it('returns 401 when group has no api_key and token is not ADMIN_TOKEN', () => {
    const req = makeReq('Bearer some-token');
    const group = makeGroup('');
    const resp = auth.requireGroupAccess(req, group);
    expect(resp?.status).toBe(401);
  });

  it('returns 401 for missing Authorization header', () => {
    const req = makeReq();
    const group = makeGroup('group-key-abc');
    const resp = auth.requireGroupAccess(req, group);
    expect(resp?.status).toBe(401);
  });
});

// ── Session sign / verify ──

describe('signSession / verifySession', () => {
  it('signs and verifies a session for the same IP', () => {
    const cookie = auth.signSession('10.0.0.1');
    expect(auth.verifySession(cookie, '10.0.0.1')).toBe(true);
  });

  it('rejects session from a different IP', () => {
    const cookie = auth.signSession('10.0.0.1');
    expect(auth.verifySession(cookie, '10.0.0.2')).toBe(false);
  });

  it('rejects tampered payload', () => {
    const cookie = auth.signSession('10.0.0.1');
    const [payload, sig] = cookie.split('.');
    const tampered = payload + '.tampered' + sig!.slice(7);
    expect(auth.verifySession(tampered, '10.0.0.1')).toBe(false);
  });

  it('rejects garbage cookie format', () => {
    expect(auth.verifySession('not-a-valid-cookie', '127.0.0.1')).toBe(false);
  });

  it('rejects cookie with missing parts', () => {
    expect(auth.verifySession('only-payload', '127.0.0.1')).toBe(false);
  });
});

// ── parseCookie ──

describe('parseCookie', () => {
  it('parses a single cookie', () => {
    const result = auth.parseCookie('admin_session=abc123');
    expect(result).toEqual({ admin_session: 'abc123' });
  });

  it('parses multiple cookies', () => {
    const result = auth.parseCookie('a=1; b=2; c=3');
    expect(result).toEqual({ a: '1', b: '2', c: '3' });
  });

  it('handles whitespace around cookie pairs', () => {
    const result = auth.parseCookie('  a=1 ; b=2  ');
    expect(result).toEqual({ a: '1', b: '2' });
  });

  it('decodes URI-encoded values', () => {
    const result = auth.parseCookie('session=hello%20world');
    expect(result).toEqual({ session: 'hello world' });
  });

  it('returns empty object for null header', () => {
    expect(auth.parseCookie(null)).toEqual({});
  });

  it('skips entries without equals sign', () => {
    const result = auth.parseCookie('a=1; justtext; b=2');
    expect(result).toEqual({ a: '1', b: '2' });
  });
});

// ── getClientIp ──

describe('getClientIp', () => {
  it('returns x-forwarded-for when present', () => {
    const req = makeReq(undefined, undefined, { 'x-forwarded-for': '203.0.113.1' });
    expect(auth.getClientIp(req)).toBe('203.0.113.1');
  });

  it('takes first IP from x-forwarded-for list', () => {
    const req = makeReq(undefined, undefined, { 'x-forwarded-for': '203.0.113.1, 10.0.0.1, 192.168.1.1' });
    expect(auth.getClientIp(req)).toBe('203.0.113.1');
  });

  it('returns cf-connecting-ip when x-forwarded-for absent', () => {
    const req = makeReq(undefined, undefined, { 'cf-connecting-ip': '198.51.100.1' });
    expect(auth.getClientIp(req)).toBe('198.51.100.1');
  });

  it('returns x-real-ip when others absent', () => {
    const req = makeReq(undefined, undefined, { 'x-real-ip': '192.168.1.100' });
    expect(auth.getClientIp(req)).toBe('192.168.1.100');
  });

  it('falls back to 127.0.0.1 when no IP headers', () => {
    const req = makeReq();
    expect(auth.getClientIp(req)).toBe('127.0.0.1');
  });
});

// ── Brute-force protection ──

describe('brute-force protection (isLocked / recordFail / resetFail)', () => {
  it('starts unlocked for a new IP', () => {
    expect(auth.isLocked('10.0.0.99')).toBe(false);
  });

  it('locks after 3 failures', () => {
    const ip = '10.0.0.100';
    auth.recordFail(ip);
    auth.recordFail(ip);
    auth.recordFail(ip);
    expect(auth.isLocked(ip)).toBe(true);
  });

  it('does not lock before reaching threshold', () => {
    const ip = '10.0.0.101';
    auth.recordFail(ip);
    auth.recordFail(ip);
    expect(auth.isLocked(ip)).toBe(false);
  });

  it('resetFail clears lock state', () => {
    const ip = '10.0.0.102';
    auth.recordFail(ip);
    auth.recordFail(ip);
    auth.recordFail(ip);
    expect(auth.isLocked(ip)).toBe(true);
    auth.resetFail(ip);
    expect(auth.isLocked(ip)).toBe(false);
  });
});

// ── checkPassword ──

describe('checkPassword', () => {
  it('returns true for correct password', () => {
    expect(auth.checkPassword('test-admin-password-123456')).toBe(true);
  });

  it('returns false for incorrect password', () => {
    expect(auth.checkPassword('wrong-password')).toBe(false);
  });
});
