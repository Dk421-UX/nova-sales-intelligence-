// VIYAAN CONNECT Phase 2 — Native Real-Time WebSocket Gateway (ws, MIT)
// with Single-Use 30s Handshake Tickets, Strict Tenant Isolation & PostgreSQL LISTEN/NOTIFY Bridge
//
// Security Guarantees:
// 1. Long-lived JWTs are NEVER accepted in WebSocket query parameters. Clients exchange their
//    authenticated HTTPS session at POST /api/connect/ws-ticket for a single-use 30s ticket.
// 2. Room membership is 100% server-derived from the verified ticket (organizationId + subjectType + subjectId).
// 3. Any client frame attempting to subscribe to another organization or spoof organizationId is rejected (4003).
// 4. INTERNAL_NOTE / staff-only events are NEVER emitted to customer-scoped sockets.
// 5. Connection limits (max 5/subject), max payload (16 KB), and per-socket rate limits (20 msgs / 10s) enforced.

import crypto from 'crypto';
import type http from 'http';
import type { Duplex } from 'stream';
import { URL } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from '../../config.ts';
import { getPostgresPool, isPostgresEnabled } from '../../db/postgres/pool.ts';
import { evaluateCorsOrigin, parseConfiguredCorsOrigins } from '../../utils/corsPolicy.ts';

export type WsSubjectType = 'STAFF' | 'PORTAL_CUSTOMER';

export interface WsTicketRecord {
  ticketHash: string;
  organizationId: string;
  subjectType: WsSubjectType;
  subjectId: string;
  displayName: string;
  expiresAtMs: number;
  consumed: boolean;
}

export interface ConnectRealtimeEvent {
  type: 'message.created' | 'conversation.updated' | 'presence.viewing' | 'notification.created';
  organizationId: string;
  audience: 'STAFF_ONLY' | 'STAFF_AND_CUSTOMER';
  customerId?: string | null;
  conversationId?: string | null;
  payload: Record<string, unknown>;
  emittedAt: string;
}

interface AuthenticatedSocket {
  ws: WebSocket;
  organizationId: string;
  subjectType: WsSubjectType;
  subjectId: string;
  displayName: string;
  activeConversationId: string | null;
  isAlive: boolean;
  rateWindowStart: number;
  rateCount: number;
}

const PG_NOTIFY_CHANNEL = 'viyaan_connect_events';
const TICKET_TTL_MS = 30_000;
const MAX_CONNECTIONS_PER_SUBJECT = 5;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const SOCKET_RATE_MAX = 20;
const SOCKET_RATE_WINDOW_MS = 10_000;

const ticketStore = new Map<string, WsTicketRecord>();
const activeSockets = new Set<AuthenticatedSocket>();

let wss: WebSocketServer | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pgListenerClient: any = null;

function hashTicket(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function pruneExpiredTickets(): void {
  const now = Date.now();
  for (const [k, v] of ticketStore.entries()) {
    if (v.consumed || v.expiresAtMs <= now) {
      ticketStore.delete(k);
    }
  }
}

export function issueWsTicket(input: {
  organizationId: string;
  subjectType: WsSubjectType;
  subjectId: string;
  displayName?: string;
}): { ticket: string; expiresInSeconds: number } {
  pruneExpiredTickets();
  const ticket = `wst_${crypto.randomBytes(24).toString('base64url')}`;
  const ticketHash = hashTicket(ticket);
  ticketStore.set(ticketHash, {
    ticketHash,
    organizationId: input.organizationId,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    displayName: input.displayName || 'User',
    expiresAtMs: Date.now() + TICKET_TTL_MS,
    consumed: false,
  });
  return { ticket, expiresInSeconds: Math.round(TICKET_TTL_MS / 1000) };
}

export function consumeWsTicket(rawTicket: string): WsTicketRecord | null {
  pruneExpiredTickets();
  const clean = String(rawTicket || '').trim();
  if (!clean || !clean.startsWith('wst_')) return null;
  const hash = hashTicket(clean);
  const rec = ticketStore.get(hash);
  if (!rec || rec.consumed || rec.expiresAtMs <= Date.now()) {
    ticketStore.delete(hash);
    return null;
  }
  rec.consumed = true;
  ticketStore.delete(hash);
  return rec;
}

function fanOutToLocalSockets(event: ConnectRealtimeEvent): void {
  const encoded = JSON.stringify(event);
  for (const client of activeSockets) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    // Strict tenant boundary: NEVER deliver across organizations
    if (client.organizationId !== event.organizationId) continue;

    if (client.subjectType === 'PORTAL_CUSTOMER') {
      // Hard Rule: INTERNAL_NOTE / STAFF_ONLY events NEVER go to customer portal sockets!
      if (event.audience === 'STAFF_ONLY') continue;
      if (!event.customerId || client.subjectId !== event.customerId) continue;
    }

    try {
      client.ws.send(encoded);
    } catch {}
  }
}

/**
 * Publishes a tenant-scoped realtime event.
 * In PostgreSQL mode, broadcasts via pg_notify('viyaan_connect_events', payload) when listener is connected
 * (falling back cleanly to local fan-out if PG listener is unavailable); in SQLite mode, fans out directly.
 */
export function publishConnectEvent(
  event: Omit<ConnectRealtimeEvent, 'emittedAt'>
): void {
  const fullEvent: ConnectRealtimeEvent = {
    ...event,
    emittedAt: new Date().toISOString(),
  };

  if (isPostgresEnabled() && pgListenerClient) {
    const serialized = JSON.stringify(fullEvent);
    if (Buffer.byteLength(serialized, 'utf8') < 7500) {
      getPostgresPool()
        .query(`SELECT pg_notify($1, $2)`, [PG_NOTIFY_CHANNEL, serialized])
        .catch(() => fanOutToLocalSockets(fullEvent));
      return;
    }
  }
  fanOutToLocalSockets(fullEvent);
}

async function startPostgresListenBridge(): Promise<void> {
  if (!isPostgresEnabled() || pgListenerClient) return;
  try {
    const client = await getPostgresPool().connect();
    pgListenerClient = client;
    client.on('notification', (msg: { channel?: string; payload?: string }) => {
      if (msg.channel !== PG_NOTIFY_CHANNEL || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload) as ConnectRealtimeEvent;
        if (parsed && parsed.organizationId && parsed.type) {
          fanOutToLocalSockets(parsed);
        }
      } catch {}
    });
    client.on('error', () => {
      pgListenerClient = null;
    });
    await client.query(`LISTEN ${PG_NOTIFY_CHANNEL}`);
    console.log(`[Connect Realtime] PostgreSQL LISTEN/NOTIFY active on channel '${PG_NOTIFY_CHANNEL}'.`);
  } catch (err: any) {
    pgListenerClient = null;
    console.warn('[Connect Realtime] PG LISTEN/NOTIFY unavailable; using local in-process event bus:', err?.message);
  }
}

function broadcastPresence(organizationId: string, conversationId: string): void {
  const viewers: Array<{ userId: string; displayName: string }> = [];
  for (const s of activeSockets) {
    if (s.organizationId === organizationId && s.subjectType === 'STAFF' && s.activeConversationId === conversationId) {
      viewers.push({ userId: s.subjectId, displayName: s.displayName });
    }
  }
  fanOutToLocalSockets({
    type: 'presence.viewing',
    organizationId,
    audience: 'STAFF_ONLY',
    conversationId,
    payload: { conversationId, viewers },
    emittedAt: new Date().toISOString(),
  });
}

export function attachConnectWebSocketServer(httpServer: http.Server): WebSocketServer {
  if (wss) return wss;

  wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== '/ws/connect' && parsedUrl.pathname !== '/api/ws/connect') {
      return; // Allow other upgrade handlers if present
    }

    // Production WebSocket Origin verification (prevents Cross-Site WebSocket Hijacking)
    const isProduction = process.env.NODE_ENV === 'production' || config.nodeEnv === 'production';
    const rawOriginHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (isProduction) {
      const parsedEnvOrigins = parseConfiguredCorsOrigins(
        process.env.CORS_ALLOWED_ORIGINS || '',
        process.env.PUBLIC_APP_URL || config.publicAppUrl,
        true
      );
      const allowedOrigins = Array.from(new Set([...config.corsOrigins, ...parsedEnvOrigins.allowedOrigins]));
      const decision = evaluateCorsOrigin(rawOriginHeader, req, {
        allowedOrigins,
        publicAppUrl: process.env.PUBLIC_APP_URL || config.publicAppUrl,
        isProduction: true,
        requireOriginInProduction: true,
      });
      if (!decision.allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
    }

    // Security check: Reject raw JWT tokens passed via query params (ticket-only handshake!)
    if (parsedUrl.searchParams.has('token') || parsedUrl.searchParams.has('jwt')) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const rawTicket = parsedUrl.searchParams.get('ticket') || '';
    const record = consumeWsTicket(rawTicket);
    if (!record) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    // Enforce max concurrent connections per subject
    let existingForSubject = 0;
    for (const s of activeSockets) {
      if (s.organizationId === record.organizationId && s.subjectType === record.subjectType && s.subjectId === record.subjectId) {
        existingForSubject++;
      }
    }
    if (existingForSubject >= MAX_CONNECTIONS_PER_SUBJECT) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n');
      socket.destroy();
      return;
    }

    wss!.handleUpgrade(req, socket, head, ws => {
      wss!.emit('connection', ws, req, record);
    });
  });

  wss.on('connection', (ws: WebSocket, _req: http.IncomingMessage, record: WsTicketRecord) => {
    const client: AuthenticatedSocket = {
      ws,
      organizationId: record.organizationId,
      subjectType: record.subjectType,
      subjectId: record.subjectId,
      displayName: record.displayName,
      activeConversationId: null,
      isAlive: true,
      rateWindowStart: Date.now(),
      rateCount: 0,
    };
    activeSockets.add(client);

    ws.send(
      JSON.stringify({
        type: 'connected',
        organizationId: client.organizationId,
        subjectType: client.subjectType,
        connectedAt: new Date().toISOString(),
      })
    );

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', raw => {
      const now = Date.now();
      if (now - client.rateWindowStart > SOCKET_RATE_WINDOW_MS) {
        client.rateWindowStart = now;
        client.rateCount = 0;
      }
      client.rateCount++;
      if (client.rateCount > SOCKET_RATE_MAX) {
        ws.send(JSON.stringify({ type: 'error', code: 'RATE_LIMITED', message: 'Too many WebSocket frames.' }));
        return;
      }

      let msg: any;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        ws.send(JSON.stringify({ type: 'error', code: 'INVALID_JSON', message: 'Malformed JSON frame.' }));
        return;
      }

      // Security check: Reject any client attempt to spoof or subscribe to another organization!
      if (msg?.organizationId && String(msg.organizationId) !== client.organizationId) {
        ws.send(JSON.stringify({ type: 'error', code: 'FORBIDDEN_TENANT_SCOPE', message: 'Cross-tenant WebSocket access is prohibited.' }));
        ws.close(4003, 'FORBIDDEN_TENANT_SCOPE');
        return;
      }

      if (msg?.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: now }));
        return;
      }

      if (msg?.type === 'presence.view' && client.subjectType === 'STAFF') {
        const prev = client.activeConversationId;
        const next = typeof msg.conversationId === 'string' && msg.conversationId.trim() ? msg.conversationId.trim() : null;
        client.activeConversationId = next;
        if (prev && prev !== next) broadcastPresence(client.organizationId, prev);
        if (next) broadcastPresence(client.organizationId, next);
      }
    });

    ws.on('close', () => {
      activeSockets.delete(client);
      if (client.activeConversationId && client.subjectType === 'STAFF') {
        broadcastPresence(client.organizationId, client.activeConversationId);
      }
    });
  });

  heartbeatTimer = setInterval(() => {
    for (const client of activeSockets) {
      if (!client.isAlive) {
        client.ws.terminate();
        activeSockets.delete(client);
        continue;
      }
      client.isAlive = false;
      try {
        client.ws.ping();
      } catch {}
    }
  }, 30_000);
  heartbeatTimer.unref();

  void startPostgresListenBridge();
  return wss;
}

export async function closeConnectWebSocketServer(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const client of activeSockets) {
    try {
      client.ws.close(1001, 'SERVER_SHUTTING_DOWN');
    } catch {}
  }
  activeSockets.clear();
  if (wss) {
    const current = wss;
    wss = null;
    await new Promise<void>(resolve => current.close(() => resolve()));
  }
  if (pgListenerClient) {
    try {
      pgListenerClient.release();
    } catch {}
    pgListenerClient = null;
  }
}

export function getConnectRealtimeStats() {
  return {
    activeConnections: activeSockets.size,
    pgListenActive: Boolean(pgListenerClient),
  };
}
