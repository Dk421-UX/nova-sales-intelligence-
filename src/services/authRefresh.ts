// Shared single-flight + Web Locks + cross-tab coordinated access-token refresh coordinator
// for all staff frontend API clients.
// Uses the HttpOnly `viyaan_refresh_token` cookie via `credentials: 'include'`
// (never persists staff refresh tokens in localStorage and never logs tokens/cookies).

import { resolveApiUrl } from '../utils/runtimeUrls.ts';

const AUTH_TOKEN_KEY = 'nova_auth_token';
const REFRESH_LOCK_KEY = 'viyaan_auth_refresh_lock_v2';
const REFRESH_WEB_LOCK_NAME = 'viyaan_staff_auth_refresh_v1';
const REFRESH_CHANNEL_NAME = 'viyaan_auth_refresh_v1';
const REFRESH_LOCK_TTL_MS = 6_000;
const REFRESH_FAILURE_COOLDOWN_MS = 5_000;
export const AUTH_SESSION_EXPIRED_EVENT = 'viyaan:auth-session-expired';

const TAB_OWNER_ID = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

let inFlightStaffRefresh: Promise<string | null> | null = null;
let refreshCooldownUntilMs = 0;

export interface AuthRefreshDiagnostics {
  refreshAttempts: number;
  refreshSuccesses: number;
  refreshFailures: number;
  duplicateRefreshPrevented: number;
  crossTabWaitHits: number;
  cooldownSkips: number;
  sessionExpiredBroadcasts: number;
  lastRefreshAt: string | null;
  cooldownUntilMs: number;
}

const diagnostics: AuthRefreshDiagnostics = {
  refreshAttempts: 0,
  refreshSuccesses: 0,
  refreshFailures: 0,
  duplicateRefreshPrevented: 0,
  crossTabWaitHits: 0,
  cooldownSkips: 0,
  sessionExpiredBroadcasts: 0,
  lastRefreshAt: null,
  cooldownUntilMs: 0,
};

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

function safeClearToken(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(AUTH_TOKEN_KEY);
    }
  } catch {}
}

function parseStorageLock(raw: string | null): { ownerId: string; expiresAt: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.ownerId === 'string' && typeof parsed?.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
      return parsed;
    }
  } catch {
    const ts = Number(raw);
    if (Number.isFinite(ts) && ts > 0) {
      return { ownerId: 'legacy', expiresAt: ts + REFRESH_LOCK_TTL_MS };
    }
  }
  return null;
}

function broadcastRefreshMessage(payload: { type: 'STAFF_TOKEN_REFRESHED' | 'STAFF_SESSION_EXPIRED'; token?: string | null; status?: number }): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
      ch.postMessage({ ...payload, at: Date.now() });
      ch.close();
    }
  } catch {}
}

function emitSessionExpired(status: number): void {
  diagnostics.sessionExpiredBroadcasts++;
  safeClearToken();
  broadcastRefreshMessage({ type: 'STAFF_SESSION_EXPIRED', token: null, status });
  try {
    if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      window.dispatchEvent(new CustomEvent(AUTH_SESSION_EXPIRED_EVENT, { detail: { status, at: Date.now() } }));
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
        try {
          ch.close();
        } catch {}
      }
      resolve(tok);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === AUTH_TOKEN_KEY) {
        if (e.newValue && e.newValue !== previousToken) {
          done(e.newValue);
        } else if (!e.newValue) {
          done(null);
        }
      }
    };

    try {
      if (typeof BroadcastChannel !== 'undefined') {
        ch = new BroadcastChannel(REFRESH_CHANNEL_NAME);
        ch.onmessage = ev => {
          if (ev.data?.type === 'STAFF_TOKEN_REFRESHED') {
            done(typeof ev.data.token === 'string' ? ev.data.token : safeReadToken());
          } else if (ev.data?.type === 'STAFF_SESSION_EXPIRED') {
            done(null);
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

async function runWithCrossTabCoordination<T>(
  previousToken: string | null,
  task: () => Promise<T>
): Promise<T> {
  // Prefer browser Web Locks API when available (atomic cross-tab mutual exclusion with zero race window).
  const webLocks =
    typeof navigator !== 'undefined' && navigator?.locks && typeof navigator.locks.request === 'function'
      ? navigator.locks
      : null;

  if (webLocks) {
    return webLocks.request(REFRESH_WEB_LOCK_NAME, { mode: 'exclusive' }, async () => task()) as Promise<T>;
  }

  // Fallback for environments without Web Locks: owner-stamped localStorage lock + BroadcastChannel wait.
  let acquiredLock = false;
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = parseStorageLock(localStorage.getItem(REFRESH_LOCK_KEY));
      if (existing && existing.ownerId !== TAB_OWNER_ID && existing.expiresAt > Date.now()) {
        const peerToken = await waitForPeerTabRefresh(previousToken, 2200);
        if (peerToken) {
          diagnostics.crossTabWaitHits++;
          diagnostics.duplicateRefreshPrevented++;
          return peerToken as unknown as T;
        }
      }
      localStorage.setItem(
        REFRESH_LOCK_KEY,
        JSON.stringify({ ownerId: TAB_OWNER_ID, expiresAt: Date.now() + REFRESH_LOCK_TTL_MS })
      );
      acquiredLock = true;
    }
  } catch {}

  try {
    return await task();
  } finally {
    if (acquiredLock) {
      try {
        const current = parseStorageLock(localStorage.getItem(REFRESH_LOCK_KEY));
        if (!current || current.ownerId === TAB_OWNER_ID) {
          localStorage.removeItem(REFRESH_LOCK_KEY);
        }
      } catch {}
    }
  }
}

export function isExpiredAccessTokenResponse(status: number, body: any): boolean {
  if (status !== 401 && status !== 403) return false;
  const code = String(body?.code || body?.error?.code || '').toUpperCase();
  if (
    code === 'SESSION_REVOKED' ||
    code === 'PERMISSION_DENIED' ||
    code === 'FORBIDDEN' ||
    code === 'RATE_LIMIT_EXCEEDED'
  ) {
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
    diagnostics.duplicateRefreshPrevented++;
    return latestStored;
  }

  // 2. Same-tab single-flight deduplication
  if (inFlightStaffRefresh) {
    diagnostics.duplicateRefreshPrevented++;
    return inFlightStaffRefresh;
  }

  // 3. Respect cooldown after a recent terminal refresh failure or 429 Retry-After (prevents retry/refresh storms)
  if (Date.now() < refreshCooldownUntilMs) {
    diagnostics.cooldownSkips++;
    return null;
  }

  inFlightStaffRefresh = (async () => {
    try {
      return await runWithCrossTabCoordination<string | null>(failedToken || latestStored, async () => {
        // Re-check token freshness INSIDE the exclusive lock in case another tab completed rotation
        // while we were waiting to acquire the Web Lock.
        const freshAfterLock = safeReadToken();
        if (failedToken && freshAfterLock && freshAfterLock !== failedToken) {
          diagnostics.crossTabWaitHits++;
          diagnostics.duplicateRefreshPrevented++;
          return freshAfterLock;
        }
        if (Date.now() < refreshCooldownUntilMs) {
          diagnostics.cooldownSkips++;
          return null;
        }

        diagnostics.refreshAttempts++;
        const res = await fetch(resolveApiUrl('/saas/auth/refresh'), {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          cache: 'no-store',
        });

        if (!res.ok) {
          diagnostics.refreshFailures++;
          if (res.status === 401 || res.status === 403 || res.status === 429) {
            const retryAfterSec = Number(res.headers.get('retry-after') || '0');
            const cooldownMs =
              res.status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(60_000, Math.max(REFRESH_FAILURE_COOLDOWN_MS, retryAfterSec * 1000))
                : REFRESH_FAILURE_COOLDOWN_MS;
            refreshCooldownUntilMs = Date.now() + cooldownMs;
            diagnostics.cooldownUntilMs = refreshCooldownUntilMs;
          }
          if (res.status === 401 || res.status === 403) {
            emitSessionExpired(res.status);
          } else {
            broadcastRefreshMessage({ type: 'STAFF_TOKEN_REFRESHED', token: null, status: res.status });
          }
          return null;
        }

        const data = await res.json().catch(() => null);
        if (data?.token && typeof data.token === 'string') {
          refreshCooldownUntilMs = 0;
          diagnostics.cooldownUntilMs = 0;
          diagnostics.refreshSuccesses++;
          diagnostics.lastRefreshAt = new Date().toISOString();
          safeWriteToken(data.token);
          broadcastRefreshMessage({ type: 'STAFF_TOKEN_REFRESHED', token: data.token });
          return data.token;
        }
        diagnostics.refreshFailures++;
        broadcastRefreshMessage({ type: 'STAFF_TOKEN_REFRESHED', token: null });
        return null;
      });
    } catch {
      diagnostics.refreshFailures++;
      return null;
    } finally {
      inFlightStaffRefresh = null;
    }
  })();

  return inFlightStaffRefresh;
}

export function getAuthRefreshDiagnostics(): AuthRefreshDiagnostics {
  return { ...diagnostics, cooldownUntilMs: refreshCooldownUntilMs };
}

export function resetAuthRefreshStateForTests(): void {
  inFlightStaffRefresh = null;
  refreshCooldownUntilMs = 0;
  diagnostics.refreshAttempts = 0;
  diagnostics.refreshSuccesses = 0;
  diagnostics.refreshFailures = 0;
  diagnostics.duplicateRefreshPrevented = 0;
  diagnostics.crossTabWaitHits = 0;
  diagnostics.cooldownSkips = 0;
  diagnostics.sessionExpiredBroadcasts = 0;
  diagnostics.lastRefreshAt = null;
  diagnostics.cooldownUntilMs = 0;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(REFRESH_LOCK_KEY);
    }
  } catch {}
}
