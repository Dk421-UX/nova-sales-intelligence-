// VIYAAN CONNECT Phase 2 — Frontend API & Realtime WebSocket Client
import { api } from './api.ts';

const API_BASE = '/api';

function headers(extra: Record<string, string> = {}): Record<string, string> {
  const token = localStorage.getItem('nova_auth_token');
  const orgId = api.getActiveOrganizationId();
  return {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(orgId ? { 'X-Organization-Id': orgId } : {}),
    ...extra,
  };
}

async function req<T>(path: string, init: RequestInit = {}, fallback = 'Connect request failed'): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers: headers((init.headers as Record<string, string>) || {}) });
  let data: any = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    throw new Error(data?.error?.message || data?.error || fallback);
  }
  return data as T;
}

export const connectApi = {
  getWsTicket() {
    return req<{ success: boolean; ticket: string; expiresInSeconds: number; wsPath: string }>(
      '/connect/ws-ticket',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      'Failed to obtain realtime connection ticket'
    );
  },

  getHubSummary() {
    return req<{ success: boolean; summary: any; realtime: { activeConnections: number; pgListenActive: boolean } }>(
      '/connect/hub/summary',
      {},
      'Failed to load inbox summary'
    );
  },

  listTeams() {
    return req<{ success: boolean; teams: any[] }>('/connect/teams', {}, 'Failed to load teams');
  },

  createTeam(payload: { name: string; description?: string; slaFirstResponseMinutes?: number | null }) {
    return req<{ success: boolean; team: any }>(
      '/connect/teams',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to create team'
    );
  },

  listInbox(params?: { status?: string; channelType?: string; assignedTo?: string; teamId?: string; q?: string }) {
    const q = new URLSearchParams();
    if (params?.status && params.status !== 'ALL') q.set('status', params.status);
    if (params?.channelType && params.channelType !== 'ALL') q.set('channelType', params.channelType);
    if (params?.assignedTo && params.assignedTo !== 'ALL') q.set('assignedTo', params.assignedTo);
    if (params?.teamId) q.set('teamId', params.teamId);
    if (params?.q?.trim()) q.set('q', params.q.trim());
    const qs = q.toString() ? `?${q.toString()}` : '';
    return req<{ success: boolean; conversations: any[] }>(`/connect/inbox${qs}`, {}, 'Failed to load shared inbox');
  },

  createConversation(payload: {
    customerId: string;
    channelType?: string;
    subject?: string;
    priority?: string;
    assignedTeamId?: string | null;
    initialMessage?: string;
  }) {
    return req<{ success: boolean; conversation: any; firstMessage?: any }>(
      '/connect/conversations',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to create conversation'
    );
  },

  getConversation(conversationId: string) {
    return req<{ success: boolean; conversation: any; messages: any[] }>(
      `/connect/conversations/${encodeURIComponent(conversationId)}`,
      {},
      'Failed to load conversation'
    );
  },

  sendReply(conversationId: string, bodyText: string, clientMessageId?: string) {
    return req<{ success: boolean; message: any }>(
      `/connect/conversations/${encodeURIComponent(conversationId)}/reply`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bodyText, clientMessageId: clientMessageId || null }),
      },
      'Failed to send customer reply'
    );
  },

  addInternalNote(conversationId: string, bodyText: string, clientMessageId?: string) {
    return req<{ success: boolean; message: any }>(
      `/connect/conversations/${encodeURIComponent(conversationId)}/internal-notes`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bodyText, clientMessageId: clientMessageId || null }),
      },
      'Failed to save internal note'
    );
  },

  assignConversation(conversationId: string, payload: { assignedUserId?: string | null; assignedTeamId?: string | null; expectedUpdatedAt?: string | null }) {
    return req<{ success: boolean; conversation: any }>(
      `/connect/conversations/${encodeURIComponent(conversationId)}/assign`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to assign conversation'
    );
  },

  updateStatus(conversationId: string, payload: { status: string; priority?: string }) {
    return req<{ success: boolean; conversation: any }>(
      `/connect/conversations/${encodeURIComponent(conversationId)}/status`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to update conversation status'
    );
  },
};
