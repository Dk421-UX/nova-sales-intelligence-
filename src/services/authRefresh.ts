// Shared single-flight + cross-tab coordinated access-token refresh coordinator
// for all staff frontend API clients.
// Uses the HttpOnly `viyaan_refresh_token` cookie via `credentials: 'include'`
// (never persists staff refresh tokens in localStorage).

import { resolveApiUrl } from '../utils/runtimeUrls.ts';

const AUTH_TOKEN_KEY = 'nova_auth_token';
const REFRESH_LOCK_KEY = 'viyaan_auth_refresh_lock_ts';
const REFRESH_CHANNEL_NAME = 'viyaan_auth_refresh_v1';
const REFRESH_LOCK_TTL_MS = 5_000;
const REFRESH_FAILURE_COOLDOWN_MS = 5_000;

let inFlightStaffRefresh: Promise<string | null> | null = null;
let refreshCooldownUntilMs = 0;

function safeReadToken(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) : null;
  } catch {
    return null;
  }
}

function safeWriteToken(token: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(AUTH_TOKEN_KEY, token);
    }
  } catch {}
}

function broadcastRefreshedToken(token: string | null): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
      ch.postMessage({ type: 'STAFF_TOKEN_REFRESHED', token, at: Date.now() });
      ch.close();
    }
  } catch {}
}

async function waitForPeerTabRefresh(previousToken?: string | null, timeoutMs = 2500): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    let ch: BroadcastChannel | null = null;

    const done = (tok: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
      }
      if (ch) {
        try { ch.close(); } catch {}
      }
      resolve(tok);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === AUTH_TOKEN_KEY && e.newValue && e.newValue !== previousToken) {
        done(e.newValue);
      }
    };

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
        ch.onmessage = ev => {
          if (ev.data?.type === 'STAFF_TOKEN_REFRESHED') {
            done(typeof ev.data.token === 'string' ? ev.data.token : safeReadToken());
          }
        };
      }
    } catch {}

    if (typeof window !== 'undefined') {
      window.addEventListener('storage', onStorage);
    }

    const timer = setTimeout(() => {
      const current = safeReadToken();
      done(current && current !== previousToken ? current : null);
    }, timeoutMs);
  });
}

export function isExpiredAccessTokenResponse(status: number, body: any): boolean {
  if (status !== 401 && status !== 403) return false;
  const code = String(body?.code || body?.error?.code || '').toUpperCase();
  if (code === 'SESSION_REVOKED' || code === 'PERMISSION_DENIED' || code === 'FORBIDDEN' || code === 'RATE_LIMIT_EXCEEDED') {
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

export async function refreshStaffAccessToken(failedToken?: string | null): Promise<string | null> {
  // 1. If another tab or concurrent call ALREADY updated localStorage with a newer token, reuse it immediately.
  const latestStored = safeReadToken();
  if (failedToken && latestStored && latestStored !== failedToken) {
    return latestStored;
  }

  // 2. Same-tab single-flight deduplication
  if (inFlightStaffRefresh) {
    return inFlightStaffRefresh;
  }

  // 3. Respect cooldown after a recent terminal refresh failure (prevents refresh loops / 429 storms)
  if (Date.now() < refreshCooldownUntilMs) {
    return null;
  }

  inFlightStaffRefresh = (async () => {
    // 4. Cross-tab lock check: if a sibling tab started rotating the single-use refresh cookie <5s ago,
    //    wait for its new token instead of triggering a duplicate rotation collision!
    let acquiredLock = false;
    try {
      if (typeof localStorage !== 'undefined') {
        const lockRaw = Number(localStorage.getItem(REFRESH_LOCK_KEY) || '0');
        if (Number.isFinite(lockRaw) && lockRaw > 0 && Date.now() - lockRaw < REFRESH_LOCK_TTL_MS) {
          const peerToken = await waitForPeerTabRefresh(failedToken || latestStored, 2200);
          if (peerToken) return peerToken;
        }
        localStorage.setItem(REFRESH_LOCK_KEY, String(Date.now()));
        acquiredLock = true;
      }
    } catch {}

    try {
      const res = await fetch(resolveApiUrl('/saas/auth/refresh'), {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        cache: 'no-store',
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          const retryAfterSec = Number(res.headers.get('retry-after') || '0');
          const cooldownMs =
            res.status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(30_000, Math.max(REFRESH_FAILURE_COOLDOWN_MS, retryAfterSec * 1000))
              : REFRESH_FAILURE_COOLDOWN_MS;
          refreshCooldownUntilMs = Date.now() + cooldownMs;
        }
        broadcastRefreshedToken(null);
        return null;
      }
      const data = await res.json().catch(() => null);
      if (data?.token && typeof data.token === 'string') {
        refreshCooldownUntilMs = 0;
        safeWriteToken(data.token);
        broadcastRefreshedToken(data.token);
        return data.token;
      }
      broadcastRefreshedToken(null);
      return null;
    } catch {
      return null;
    } finally {
      if (acquiredLock) {
        try {
          localStorage.removeItem(REFRESH_LOCK_KEY);
        } catch {}
      }
      inFlightStaffRefresh = null;
    }
  })();

  return inFlightStaffRefresh;
}

export function resetAuthRefreshStateForTests(): void {
  inFlightStaffRefresh = null;
  refreshCooldownUntilMs = 0;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(REFRESH_LOCK_KEY);
    }
  } catch {}
}
