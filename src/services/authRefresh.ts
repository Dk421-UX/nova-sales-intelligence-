// Shared single-flight access-token refresh coordinator for all staff frontend API clients.
// Uses the HttpOnly `viyaan_refresh_token` cookie via `credentials: 'include'` (never persists
// staff refresh tokens in localStorage).

import { resolveApiUrl } from '../utils/runtimeUrls.ts';

const AUTH_TOKEN_KEY = 'nova_auth_token';
let inFlightStaffRefresh: Promise<string | null> | null = null;

export function isExpiredAccessTokenResponse(status: number, body: any): boolean {
  if (status !== 401 && status !== 403) return false;
  const code = String(body?.code || body?.error?.code || '').toUpperCase();
  if (code === 'SESSION_REVOKED' || code === 'PERMISSION_DENIED' || code === 'FORBIDDEN') {
    return false;
  }
  const msg = String(
    typeof body?.error === 'string' ? body.error : body?.error?.message || body?.message || ''
  ).toLowerCase();
  if (status === 401) {
    return !msg.includes('signed out');
  }
  return msg.includes('expired') || msg.includes('invalid or expired session token');
}

export async function refreshStaffAccessToken(): Promise<string | null> {
  if (inFlightStaffRefresh) {
    return inFlightStaffRefresh;
  }

  inFlightStaffRefresh = (async () => {
    try {
      const res = await fetch(resolveApiUrl('/saas/auth/refresh'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store',
      });
      if (!res.ok) {
        return null;
      }
      const data = await res.json().catch(() => null);
      if (data?.token && typeof data.token === 'string') {
        try {
          localStorage.setItem(AUTH_TOKEN_KEY, data.token);
        } catch {}
        return data.token;
      }
      return null;
    } catch {
      return null;
    } finally {
      inFlightStaffRefresh = null;
    }
  })();

  return inFlightStaffRefresh;
}
