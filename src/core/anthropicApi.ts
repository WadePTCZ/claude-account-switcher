/**
 * Calls to Anthropic's OAuth endpoints, using each account's own Claude Code token.
 * These endpoints are undocumented and may change; every caller treats failure as "no data".
 */
import { headerValue, httpRequest } from './http';
import { normalizeApiUsage, NormalizedUsage } from './usage';
import { AccountIdentity, identityFromProfileResponse } from './accountInfo';
import { OAuthTokens } from './credentials';

export const API_BASE = 'https://api.anthropic.com';
export const OAUTH_BETA = 'oauth-2025-04-20';
export const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
export const TOKEN_URLS = ['https://platform.claude.com/v1/oauth/token', 'https://console.anthropic.com/v1/oauth/token'];

let userAgent = 'claude-account-switcher (vscode-extension)';
export function setUserAgent(ua: string): void {
  userAgent = ua;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
  }
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }
  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'anthropic-beta': OAUTH_BETA,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': userAgent,
  };
}

function retryAfter(h: Record<string, any>): number | undefined {
  const v = headerValue(h, 'retry-after');
  if (!v) return undefined;
  const s = Number(v);
  if (Number.isFinite(s)) return s * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}

function describe(status: number, body: string): string {
  let msg = '';
  try {
    const j = JSON.parse(body);
    msg = j?.error?.message ?? j?.message ?? '';
  } catch {
    msg = body.slice(0, 200);
  }
  const hint =
    status === 401 ? 'Token 已失效或過期' : status === 403 ? '權限不足（scope 不含 user:profile / user:inference？）' : status === 429 ? '查詢太頻繁，稍後再試' : `HTTP ${status}`;
  return msg ? `${hint}：${msg}` : hint;
}

export async function fetchUsage(accessToken: string): Promise<{ usage: NormalizedUsage; raw: any }> {
  const res = await httpRequest(`${API_BASE}/api/oauth/usage`, { headers: authHeaders(accessToken) });
  if (res.status !== 200) throw new ApiError(describe(res.status, res.body), res.status, retryAfter(res.headers));
  let raw: any;
  try {
    raw = JSON.parse(res.body);
  } catch {
    throw new ApiError('用量 API 回傳了無法解析的內容', res.status);
  }
  return { usage: normalizeApiUsage(raw), raw };
}

export async function fetchProfile(accessToken: string): Promise<AccountIdentity | undefined> {
  const res = await httpRequest(`${API_BASE}/api/oauth/profile`, { headers: authHeaders(accessToken) });
  if (res.status !== 200) throw new ApiError(describe(res.status, res.body), res.status, retryAfter(res.headers));
  try {
    return identityFromProfileResponse(JSON.parse(res.body));
  } catch {
    return undefined;
  }
}

/** OAuth refresh_token grant against Claude Code's public client. Refresh tokens rotate — persist the result. */
export async function refreshTokens(refreshToken: string): Promise<Partial<OAuthTokens>> {
  const body = JSON.stringify({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLAUDE_CODE_CLIENT_ID });
  let lastErr: Error | undefined;
  for (const url of TOKEN_URLS) {
    try {
      const res = await httpRequest(url, {
        method: 'POST',
        body,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': userAgent },
      });
      if (res.status === 404) {
        lastErr = new ApiError(`${url} 回傳 404`, 404);
        continue;
      }
      if (res.status !== 200) throw new ApiError(describe(res.status, res.body), res.status, retryAfter(res.headers));
      const j = JSON.parse(res.body);
      if (typeof j.access_token !== 'string') throw new ApiError('Token 更新回應缺少 access_token', res.status);
      return {
        accessToken: j.access_token,
        refreshToken: typeof j.refresh_token === 'string' ? j.refresh_token : undefined,
        expiresAt: typeof j.expires_in === 'number' ? Date.now() + j.expires_in * 1000 : undefined,
        scopes: typeof j.scope === 'string' ? j.scope.split(/\s+/).filter(Boolean) : undefined,
      };
    } catch (err: any) {
      if (err instanceof ApiError && err.status !== 404) throw err;
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('Token 更新失敗');
}
