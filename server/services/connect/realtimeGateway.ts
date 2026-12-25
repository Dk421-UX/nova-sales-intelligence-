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
  type: 'message.created' | 'conversation.updated' | 'presence.viewing' | 'notification.created' | 'notification.updated';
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
const PG_RECONNECT_INITIAL_DELAY_MS = 1_000;
const PG_RECONNECT_MAX_DELAY_MS = 30_000;
const TICKET_TTL_MS = 30_000;
const MAX_CONNECTIONS_PER_SUBJECT = 5;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const SOCKET_RATE_MAX = 20;
const SOCKET_RATE_WINDOW_MS = 10_000;

export type PgListenBridgeState =
  | 'DISABLED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'DISCONNECTED'
  | 'STOPPED';

export interface PgListenClientLike {
  on(event: string, listener: (...args: any[]) => void): any;
  off?(event: string, listener: (...args: any[]) => void): any;
  removeListener?(event: string, listener: (...args: any[]) => void): any;
  query(sql: string, values?: unknown[]): Promise<any>;
  release?(err?: Error | boolean): void;
  end?(): Promise<void> | void;
}

export interface PostgresListenBridgeOptions {
  channel?: string;
  connectClient: () => Promise<PgListenClientLike>;
  onEvent: (event: ConnectRealtimeEvent) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitterFn?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  logger?: { log: (...args: any[]) => void; warn: (...args: any[]) => void };
}

export interface PostgresListenBridgeController {
  start(): Promise<void>;
  stop(): Promise<void>;
  isConnected(): boolean;
  getStatus(): {
    state: PgListenBridgeState;
    connected: boolean;
    reconnectAttempt: number;
    lastDelayMs: number | null;
    lastConnectedAt: string | null;
    lastError: string | null;
    hasPendingReconnect: boolean;
  };
}

/**
 * Fault-tolerant PostgreSQL LISTEN/NOTIFY lifecycle controller.
 * Handles initial failure, LISTEN failure, runtime error/end disconnects,
 * bounded exponential backoff with jitter, stale-client generation fencing,
 * broken-client destruction (never returning broken clients to a healthy pool),
 * and clean shutdown without leaking timers or connections.
 */
export function createPostgresListenBridge(
  opts: PostgresListenBridgeOptions
): PostgresListenBridgeController {
  const channel = opts.channel || PG_NOTIFY_CHANNEL;
  const initialDelayMs = Math.max(10, opts.initialDelayMs ?? PG_RECONNECT_INITIAL_DELAY_MS);
  const maxDelayMs = Math.max(initialDelayMs, opts.maxDelayMs ?? PG_RECONNECT_MAX_DELAY_MS);
  const jitterFn = opts.jitterFn || Math.random;
  const setTimer = opts.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer || (t => clearTimeout(t));
  const logger = opts.logger || console;

  let state: PgListenBridgeState = 'DISCONNECTED';
  let activeClient: PgListenClientLike | null = null;
  let activeCleanup: ((destroyBroken: boolean) => void) | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let connecting = false;
  let stopped = false;
  let generation = 0;
  let reconnectAttempt = 0;
  let lastDelayMs: number | null = null;
  let lastConnectedAt: string | null = null;
  let lastError: string | null = null;

  const clearPendingTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const detachAndRelease = (
    client: PgListenClientLike,
    handlers: {
      onNotification: (...args: any[]) => void;
      onError: (...args: any[]) => void;
      onEnd: (...args: any[]) => void;
    },
    destroyBroken: boolean,
    releasedFlag: { done: boolean }
  ) => {
    if (releasedFlag.done) return;
    releasedFlag.done = true;

    const remove = (ev: string, fn: (...args: any[]) => void) => {
      try {
        if (typeof client.removeListener === 'function') client.removeListener(ev, fn);
        else if (typeof client.off === 'function') client.off(ev, fn);
      } catch {}
    };
    remove('notification', handlers.onNotification);
    remove('error', handlers.onError);
    remove('end', handlers.onEnd);

    // On a broken client being destroyed, keep a single no-op error absorber so late TCP teardown
    // 'error' events from pg.Client cannot crash the Node.js process as unhandled EventEmitter errors.
    if (destroyBroken) {
      try {
        client.on('error', () => {});
      } catch {}
    }

    try {
      if (typeof client.release === 'function') {
        // Passing `true` tells pg.Pool to destroy the broken client instead of returning it to the pool.
        client.release(destroyBroken ? true : undefined);
      } else if (typeof client.end === 'function') {
        Promise.resolve(client.end()).catch(() => {});
      }
    } catch {}
  };

  const computeBackoffDelayMs = (attempt: number): number => {
    const exp = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt));
    const rawRand = Number(jitterFn());
    const clampedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(0.999999, rawRand)) : 0.5;
    // Equal jitter in [exp/2, exp], capped strictly at maxDelayMs
    return Math.min(maxDelayMs, Math.max(1, Math.round(exp * (0.5 + 0.5 * clampedRand))));
  };

  const scheduleReconnect = () => {
    if (stopped) return;
    if (reconnectTimer !== null || connecting) return;
    const delayMs = computeBackoffDelayMs(reconnectAttempt);
    reconnectAttempt += 1;
    lastDelayMs = delayMs;
    state = 'RECONNECTING';
    const timer = setTimer(() => {
      reconnectTimer = null;
      if (!stopped) {
        void attemptConnect();
      }
    }, delayMs);
    if (timer && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    reconnectTimer = timer;
  };

  const attemptConnect = async (): Promise<void> => {
    if (stopped || connecting || state === 'CONNECTED') return;
    clearPendingTimer();
    connecting = true;
    state = 'CONNECTING';
    const myGen = ++generation;

    let client: PgListenClientLike | null = null;
    const releasedFlag = { done: false };
    let handlers: {
      onNotification: (...args: any[]) => void;
      onError: (...args: any[]) => void;
      onEnd: (...args: any[]) => void;
    } | null = null;

    try {
      client = await opts.connectClient();

      // If shutdown or a newer attempt superseded us while awaiting connect(), destroy safely and exit.
      if (stopped || myGen !== generation) {
        try {
          if (typeof client.release === 'function') client.release();
          else if (typeof client.end === 'function') Promise.resolve(client.end()).catch(() => {});
        } catch {}
        connecting = false;
        return;
      }

      const handleDisconnect = (reason: string, destroyBroken: boolean) => {
        if (myGen !== generation) return;
        const currentCleanup = activeCleanup;
        activeClient = null;
        activeCleanup = null;
        lastError = reason;
        if (currentCleanup) {
          currentCleanup(destroyBroken);
        } else if (client && handlers) {
          detachAndRelease(client, handlers, destroyBroken, releasedFlag);
        }
        if (stopped) {
          state = 'STOPPED';
          return;
        }
        state = 'DISCONNECTED';
        logger.warn(`[Connect Realtime] PostgreSQL LISTEN bridge disconnected (${reason}); scheduling reconnect.`);
        scheduleReconnect();
      };

      handlers = {
        onNotification: (msg: { channel?: string; payload?: string }) => {
          if (stopped || myGen !== generation) return;
          if (msg?.channel !== channel || !msg?.payload) return;
          try {
            const parsed = JSON.parse(msg.payload) as ConnectRealtimeEvent;
            if (parsed && parsed.organizationId && parsed.type) {
              opts.onEvent(parsed);
            }
          } catch {}
        },
        onError: (err: any) => {
          const msg = err instanceof Error ? err.message : String(err || 'PostgreSQL listener error');
          handleDisconnect(msg, true);
        },
        onEnd: () => {
          handleDisconnect('PostgreSQL listener connection ended', true);
        },
      };

      client.on('notification', handlers.onNotification);
      client.on('error', handlers.onError);
      client.on('end', handlers.onEnd);

      await client.query(`LISTEN ${channel}`);

      if (stopped || myGen !== generation || releasedFlag.done) {
        detachAndRelease(client, handlers, true, releasedFlag);
        connecting = false;
        return;
      }

      const boundClient = client;
      const boundHandlers = handlers;
      activeClient = boundClient;
      activeCleanup = (destroyBroken: boolean) => {
        detachAndRelease(boundClient, boundHandlers, destroyBroken, releasedFlag);
      };
      connecting = false;
      state = 'CONNECTED';
      reconnectAttempt = 0;
      lastDelayMs = null;
      lastError = null;
      lastConnectedAt = new Date().toISOString();
      logger.log(`[Connect Realtime] PostgreSQL LISTEN/NOTIFY active on channel '${channel}'.`);
    } catch (err: any) {
      connecting = false;
      const reason = err instanceof Error ? err.message : String(err || 'PostgreSQL LISTEN connection failed');
      lastError = reason;
      if (client) {
        if (handlers) {
          detachAndRelease(client, handlers, true, releasedFlag);
        } else if (!releasedFlag.done) {
          releasedFlag.done = true;
          try {
            if (typeof client.release === 'function') client.release(true);
            else if (typeof client.end === 'function') Promise.resolve(client.end()).catch(() => {});
          } catch {}
        }
      }
      if (stopped || myGen !== generation) {
        if (stopped) state = 'STOPPED';
        return;
      }
      state = 'DISCONNECTED';
      logger.warn(`[Connect Realtime] PG LISTEN/NOTIFY unavailable (${reason}); using local in-process event bus and retrying.`);
      scheduleReconnect();
    }
  };

  return {
    async start() {
      if (stopped) return;
      await attemptConnect();
    },
    async stop() {
      stopped = true;
      generation += 1;
      clearPendingTimer();
      connecting = false;
      const cleanup = activeCleanup;
      activeClient = null;
      activeCleanup = null;
      state = 'STOPPED';
      if (cleanup) {
        // Always destroy a LISTEN-bound PoolClient on shutdown rather than returning a
        // session with an active LISTEN registration back to the shared query pool.
        cleanup(true);
      }
    },
    isConnected() {
      return !stopped && state === 'CONNECTED' && activeClient !== null;
    },
    getStatus() {
      return {
        state,
        connected: !stopped && state === 'CONNECTED' && activeClient !== null,
        reconnectAttempt,
        lastDelayMs,
        lastConnectedAt,
        lastError,
        hasPendingReconnect: reconnectTimer !== null,
      };
    },
  };
}

const ticketStore = new Map<string, WsTicketRecord>();
const activeSockets = new Set<AuthenticatedSocket>();

let wss: WebSocketServer | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pgListenBridge: PostgresListenBridgeController | null = null;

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

  if (isPostgresEnabled() && pgListenBridge?.isConnected()) {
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
  if (!isPostgresEnabled() || pgListenBridge) return;
  pgListenBridge = createPostgresListenBridge({
    channel: PG_NOTIFY_CHANNEL,
    connectClient: () => getPostgresPool().connect(),
    onEvent: event => fanOutToLocalSockets(event),
  });
  await pgListenBridge.start();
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
  if (pgListenBridge) {
    const currentBridge = pgListenBridge;
    pgListenBridge = null;
    await currentBridge.stop();
  }
}

export function getConnectRealtimeStats() {
  const pgEnabled = isPostgresEnabled();
  const bridgeStatus = pgListenBridge?.getStatus() || null;
  const pgListenActive = Boolean(pgEnabled && bridgeStatus?.connected);
  const pgBridgeState: PgListenBridgeState = !pgEnabled
    ? 'DISABLED'
    : bridgeStatus?.state || 'DISCONNECTED';
  const localFanOutAvailable = Boolean(wss);
  const crossInstanceDeliveryHealthy = pgEnabled && pgListenActive;
  const overallHealth = !pgEnabled
    ? 'LOCAL_ONLY'
    : crossInstanceDeliveryHealthy
      ? 'HEALTHY'
      : 'DEGRADED_LOCAL_ONLY';

  return {
    activeConnections: activeSockets.size,
    pgListenActive,
    localFanOutAvailable,
    pgEnabled,
    pgBridgeState,
    crossInstanceDeliveryHealthy,
    reconnectAttempt: bridgeStatus?.reconnectAttempt ?? 0,
    lastError: bridgeStatus?.lastError ?? null,
    overallHealth,
  };
}
