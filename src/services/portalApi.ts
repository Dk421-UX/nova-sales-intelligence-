// VIYAAN CONNECT Phase 3 — Customer Portal Frontend API Client
// Uses isolated per-org localStorage keys so customer portal sessions NEVER collide with staff CRM sessions.

const API_BASE = '/api/portal';

function tokenKey(orgSlug: string) {
  return `viyaan_portal_token_${orgSlug.toLowerCase()}`;
}

function refreshKey(orgSlug: string) {
  return `viyaan_portal_refresh_${orgSlug.toLowerCase()}`;
}

const portalRefreshInFlight = new Map<string, Promise<string | null>>();

async function refreshPortalAccessToken(orgSlug: string): Promise<string | null> {
  const slugKey = orgSlug.toLowerCase();
  const existing = portalRefreshInFlight.get(slugKey);
  if (existing) return existing;

  const storedRefresh = localStorage.getItem(refreshKey(orgSlug));
  if (!storedRefresh) return null;

  const task = (async () => {
    try {
      const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: storedRefresh }),
        cache: 'no-store',
      });
      if (!res.ok) return null;
      const data = await res.json().catch(() => null);
      if (data?.token && typeof data.token === 'string') {
        localStorage.setItem(tokenKey(orgSlug), data.token);
        if (data.refreshToken) localStorage.setItem(refreshKey(orgSlug), data.refreshToken);
        return data.token;
      }
      return null;
    } catch {
      return null;
    } finally {
      portalRefreshInFlight.delete(slugKey);
    }
  })();

  portalRefreshInFlight.set(slugKey, task);
  return task;
}

async function portalFetch<T = any>(orgSlug: string, subPath: string, init: RequestInit = {}, didRefresh = false): Promise<T> {
  const token = localStorage.getItem(tokenKey(orgSlug));
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (init.body && !(init.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}${subPath}`, {
    ...init,
    credentials: init.credentials ?? 'include',
    cache: init.cache ?? 'no-store',
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const isAuthPath = subPath.startsWith('/auth/');
    if (token && !didRefresh && !isAuthPath && (res.status === 401 || res.status === 403)) {
      const nextToken = await refreshPortalAccessToken(orgSlug);
      if (nextToken) {
        return portalFetch<T>(orgSlug, subPath, init, true);
      }
    }
    const err: any = new Error(data?.error?.message || data?.error || `Portal request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.error?.code;
    throw err;
  }
  return data as T;
}

export const portalApi = {
  getStoredToken(orgSlug: string) {
    return localStorage.getItem(tokenKey(orgSlug));
  },
  storeTokens(orgSlug: string, token: string, refreshToken?: string) {
    localStorage.setItem(tokenKey(orgSlug), token);
    if (refreshToken) localStorage.setItem(refreshKey(orgSlug), refreshToken);
  },
  clearTokens(orgSlug: string) {
    localStorage.removeItem(tokenKey(orgSlug));
    localStorage.removeItem(refreshKey(orgSlug));
  },
  getBranding(orgSlug: string) {
    return portalFetch(orgSlug, '/branding');
  },
  async register(orgSlug: string, body: { email: string; password: string; displayName: string; phone?: string }) {
    const res = await portalFetch(orgSlug, '/auth/register', { method: 'POST', body: JSON.stringify(body) });
    if (res.token) this.storeTokens(orgSlug, res.token, res.refreshToken);
    return res;
  },
  async login(orgSlug: string, body: { email: string; password: string }) {
    const res = await portalFetch(orgSlug, '/auth/login', { method: 'POST', body: JSON.stringify(body) });
    if (res.token) this.storeTokens(orgSlug, res.token, res.refreshToken);
    return res;
  },
  async logout(orgSlug: string) {
    const refreshToken = localStorage.getItem(refreshKey(orgSlug)) || undefined;
    try {
      await portalFetch(orgSlug, '/auth/logout', { method: 'POST', body: JSON.stringify({ refreshToken }) });
    } catch {}
    this.clearTokens(orgSlug);
  },
  requestReset(orgSlug: string, email: string) {
    return portalFetch(orgSlug, '/auth/request-reset', { method: 'POST', body: JSON.stringify({ email }) });
  },
  confirmReset(orgSlug: string, token: string, newPassword: string) {
    return portalFetch(orgSlug, '/auth/confirm-reset', { method: 'POST', body: JSON.stringify({ token, newPassword }) });
  },
  getMe(orgSlug: string) {
    return portalFetch(orgSlug, '/me');
  },
  updateMe(orgSlug: string, body: { displayName?: string; notificationPrefs?: { emailReplies?: boolean; portalAlerts?: boolean; campaignUpdates?: boolean } }) {
    return portalFetch(orgSlug, '/me', { method: 'PATCH', body: JSON.stringify(body) });
  },
  getWsTicket(orgSlug: string) {
    return portalFetch<{ success: boolean; ticket: string; expiresInSeconds: number; wsPath: string }>(orgSlug, '/ws-ticket', { method: 'POST' });
  },
  listNotifications(orgSlug: string, opts?: { limit?: number; offset?: number; unreadOnly?: boolean }) {
    const q = new URLSearchParams();
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.offset) q.set('offset', String(opts.offset));
    if (opts?.unreadOnly) q.set('unreadOnly', 'true');
    const qs = q.toString();
    return portalFetch<{
      success: boolean;
      notifications: any[];
      unreadCount: number;
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    }>(orgSlug, `/notifications${qs ? `?${qs}` : ''}`);
  },
  markNotificationRead(orgSlug: string, notificationId: string) {
    return portalFetch<{ success: boolean; notification: any }>(
      orgSlug,
      `/notifications/${encodeURIComponent(notificationId)}/read`,
      { method: 'POST', body: '{}' }
    );
  },
  markAllNotificationsRead(orgSlug: string) {
    return portalFetch<{ success: boolean; updatedCount: number }>(
      orgSlug,
      '/notifications/read-all',
      { method: 'POST', body: '{}' }
    );
  },
  listConversations(orgSlug: string) {
    return portalFetch(orgSlug, '/conversations');
  },
  createConversation(orgSlug: string, body: { subject: string; initialMessage: string; clientMessageId?: string }) {
    return portalFetch(orgSlug, '/conversations', { method: 'POST', body: JSON.stringify(body) });
  },
  getConversation(orgSlug: string, conversationId: string) {
    return portalFetch(orgSlug, `/conversations/${encodeURIComponent(conversationId)}`);
  },
  postMessage(orgSlug: string, conversationId: string, bodyText: string, clientMessageId?: string) {
    return portalFetch(orgSlug, `/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify({ bodyText, clientMessageId }),
    });
  },
  uploadAttachment(orgSlug: string, conversationId: string, file: File, caption?: string) {
    const form = new FormData();
    form.append('file', file);
    if (caption) form.append('caption', caption);
    return portalFetch(orgSlug, `/conversations/${encodeURIComponent(conversationId)}/attachments`, {
      method: 'POST',
      body: form,
    });
  },
  async downloadAttachment(orgSlug: string, attachmentId: string, filename: string) {
    const token = localStorage.getItem(tokenKey(orgSlug));
    const res = await fetch(`${API_BASE}/${encodeURIComponent(orgSlug)}/attachments/${encodeURIComponent(attachmentId)}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new Error('Unable to download attachment.');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
};
