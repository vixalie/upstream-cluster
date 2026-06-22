import type { Group } from './types';

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || process.env.ADMIN_PASSWORD)!;
// ponytail: main() 已校验 ADMIN_TOKEN 非空，否则不会启动。

function unauthorizedResponse(): Response {
  return new Response(
    JSON.stringify({ error: { message: 'Unauthorized', type: 'authentication_error', code: 401 } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  );
}

function extractBearer(req: Request): string | null {
  const auth = req.headers.get('authorization');
  if (!auth) return null;
  const [scheme, token] = auth.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

export function requireAdminAuth(req: Request): Response | null {
  const token = extractBearer(req);
  if (!token || token !== ADMIN_TOKEN) return unauthorizedResponse();
  return null;
}

export function requireGroupAccess(req: Request, group: Group): Response | null {
  const token = extractBearer(req);
  if (!token) return unauthorizedResponse();

  // Master Key 放行
  if (token === ADMIN_TOKEN) return null;

  // Group 设了 key → 校验
  if (group.api_key) {
    if (token === group.api_key) return null;
    return unauthorizedResponse();
  }

  // 空 key group → 必须用 Master Key（已失败）
  return unauthorizedResponse();
}
