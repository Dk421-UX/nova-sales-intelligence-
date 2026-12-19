// VIYAAN CONNECT Phase 2 — Automated Functional & Security Regression Suite
// Verifies:
// 1. Additive migrations (SQLite 027 + PostgreSQL 0021 RLS & grants)
// 2. Short-lived access JWTs (15m), persistent refresh sessions, rotation & reuse detection
// 3. Server-restart-safe access token revocation (DB-backed)
// 4. Hardened CSP headers (no script-src 'unsafe-inline', object-src 'none')
// 5. Connect RBAC permissions (OWNER/ADMIN/MANAGER/STAFF vs VIEWER)
// 6. Native WebSocket Gateway (ws, MIT), single-use tickets, JWT-in-query rejection,
//    cross-tenant frame rejection (4003), tenant isolation, & STAFF_ONLY isolation
// 7. Unified Shared Business Inbox CRUD, idempotency, optimistic locking, IDOR & XSS protection
// 8. Inbound webhook stitching into Shared Business Inbox

import crypto from 'crypto';
import http from 'http';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { getDb } from '../server/db/database.ts';
import { config } from '../server/config.ts';
import { signUserJwt } from '../server/services/tenant/saasAuthService.ts';
import {
  issueRefreshSession,
  rotateRefreshSession,
  revokeRefreshSession,
  revokeAllUserRefreshSessions,
} from '../server/services/tenant/sessionStore.ts';
import {
  authenticateToken,
  clearAuthRevocationMemoryForTests,
  revokeSessionToken,
} from '../server/middleware/auth.ts';
import { applySecurityHeaders } from '../server/middleware/security.ts';
import { SYSTEM_ROLE_TEMPLATE_MAP } from '../server/services/tenant/rbacCatalog.ts';
import {
  attachConnectWebSocketServer,
  closeConnectWebSocketServer,
  consumeWsTicket,
  getConnectRealtimeStats,
  issueWsTicket,
  publishConnectEvent,
} from '../server/services/connect/realtimeGateway.ts';
import { connectRepository } from '../server/repositories/connectRepository.ts';
import { executionRepository } from '../server/repositories/executionRepository.ts';
import { TenantDomainError } from '../server/services/tenant/types.ts';
import { buildImmutableTenantContext } from '../server/services/tenant/index.ts';

type AssertFn = (condition: boolean, testName: string, failureDetails?: any) => void;

function connectRawWs(url: string): Promise<{ ws?: WebSocket; firstMessagePromise?: Promise<any | null>; rejectedStatus?: number; error?: string }> {
  return new Promise(resolve => {
    const ws = new WebSocket(url);
    const firstMessagePromise = waitForMessage(ws, 1500);
    let settled = false;
    const done = (val: { ws?: WebSocket; firstMessagePromise?: Promise<any | null>; rejectedStatus?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    ws.once('open', () => done({ ws, firstMessagePromise }));
    ws.once('unexpected-response', (_req, res) => {
      done({ rejectedStatus: res.statusCode || 0 });
    });
    ws.once('error', err => {
      done({ error: err.message });
    });
  });
}

function waitForMessage(ws: WebSocket, timeoutMs = 2000): Promise<any | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      ws.off('message', handler);
      resolve(null);
    }, timeoutMs);
    const handler = (raw: WebSocket.RawData) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(raw.toString('utf8')));
      } catch {
        resolve(raw.toString('utf8'));
      }
    };
    ws.once('message', handler);
  });
}

function waitForClose(ws: WebSocket, timeoutMs = 2000): Promise<{ code: number; reason: string } | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
}

export async function runViyaanConnectPhase2Tests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 35: VIYAAN CONNECT Phase 2 (Shared Inbox, Realtime WS & Security) ---');

  const db = getDb();
  const nowIso = new Date().toISOString();

  // 1. Verify SQLite migration 027 & PostgreSQL migration 0021
  const expectedTables = [
    'staff_refresh_sessions',
    'revoked_access_tokens',
    'connect_teams',
    'connect_team_members',
    'connect_conversations',
    'connect_messages',
    'connect_attachments',
  ];
  const existingTables = new Set(
    (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[]).map(r => r.name)
  );
  assert(
    expectedTables.every(t => existingTables.has(t)),
    'SQLite migration 027_viyaan_connect_core created all 7 Connect & Session tables',
    { missing: expectedTables.filter(t => !existingTables.has(t)) }
  );

  const pgMigrationPath = path.resolve(process.cwd(), 'server/db/postgres/migrations/0021_viyaan_connect_core.sql');
  const pgSql = fs.existsSync(pgMigrationPath) ? fs.readFileSync(pgMigrationPath, 'utf8') : '';
  assert(
    pgSql.includes('FORCE ROW LEVEL SECURITY') &&
      pgSql.includes('connect_conversations') &&
      pgSql.includes('connect_messages') &&
      pgSql.includes('nova_app') &&
      pgSql.includes('nova_worker'),
    'PostgreSQL migration 0021_viyaan_connect_core.sql enforces FORCE RLS and restricted role grants'
  );

  // 2. Short-lived access JWT expiry (<= 15 minutes)
  const accessToken = signUserJwt({
    id: 'usr_connect_p2_owner',
    authSubject: 'usr_connect_p2_owner',
    username: 'p2_owner',
    email: 'p2_owner@example.com',
    displayName: 'Phase 2 Owner',
    emailVerified: true,
    isActive: true,
  });
  const decodedJwt = jwt.verify(accessToken, config.jwtSecret, { algorithms: ['HS256'] }) as any;
  const ttlSec = Number(decodedJwt.exp) - Number(decodedJwt.iat);
  assert(ttlSec > 0 && ttlSec <= 900, `Short-lived access token expires within 15 minutes (${ttlSec}s)`);

  // 3. Persistent Refresh Sessions, Rotation & Reuse Detection
  const userId = `usr_p2_${Date.now()}`;
  const session1 = await issueRefreshSession(userId, 'org_p2_alpha', { userAgent: 'TestAgent/1.0', ip: '127.0.0.1' });
  assert(session1.refreshToken.startsWith('vrt_') && Boolean(session1.sessionId), 'Issued persistent refresh session');

  const rotated = await rotateRefreshSession(session1.refreshToken, { userAgent: 'TestAgent/1.0', ip: '127.0.0.1' });
  assert(
    rotated.userId === userId && rotated.nextSession.refreshToken !== session1.refreshToken,
    'Refresh session rotates cleanly and issues a fresh refresh token'
  );

  // Replay the already-rotated refresh token -> MUST trigger reuse detection and revoke ALL sessions (including session2!)
  let reuseCode = '';
  try {
    await rotateRefreshSession(session1.refreshToken);
  } catch (err: any) {
    reuseCode = err?.code || '';
  }
  assert(
    reuseCode === 'REFRESH_TOKEN_REUSE_DETECTED',
    'Replaying a rotated refresh token triggers REFRESH_TOKEN_REUSE_DETECTED'
  );

  // Verify rotated nextSession is ALSO now revoked due to reuse detection
  let nextRejected = false;
  try {
    await rotateRefreshSession(rotated.nextSession.refreshToken);
  } catch (err: any) {
    nextRejected = err instanceof TenantDomainError && err.statusCode === 401;
  }
  assert(nextRejected, 'Refresh token reuse detection revokes all active user refresh sessions');

  // Revoke explicit single session & logout-all cleanup
  const session3 = await issueRefreshSession(userId, 'org_p2_alpha');
  await revokeRefreshSession(session3.refreshToken);
  await revokeAllUserRefreshSessions(userId);

  // 4. Server-restart-safe Access Token Revocation (DB-backed)
  const revocableJwt = signUserJwt({
    id: userId,
    authSubject: userId,
    username: 'p2_rev',
    email: 'p2_rev@example.com',
    displayName: 'Revocation Test',
    emailVerified: true,
    isActive: true,
  });
  revokeSessionToken(revocableJwt, Date.now() + 900_000, userId);
  // Clear all in-memory revocation caches to simulate a server restart
  clearAuthRevocationMemoryForTests();

  let revokedStatus = 0;
  let revokedNextCalled = false;
  let revokedCode = '';
  authenticateToken(
    { headers: { authorization: `Bearer ${revocableJwt}` } } as any,
    {
      status: (s: number) => {
        revokedStatus = s;
        return {
          json: (body: any) => {
            revokedCode = body?.code || '';
          },
        };
      },
    } as any,
    () => {
      revokedNextCalled = true;
    }
  );
  assert(
    revokedStatus === 401 && !revokedNextCalled && revokedCode === 'SESSION_REVOKED',
    'Revoked access token remains rejected (401 SESSION_REVOKED) even after clearing in-memory caches (server restart simulation)'
  );

  // 5. Hardened Content Security Policy
  const cspHeaders: Record<string, string> = {};
  const secMiddleware = applySecurityHeaders(true);
  secMiddleware(
    { secure: true, headers: {} } as any,
    { setHeader: (k: string, v: string) => { cspHeaders[k] = v; } } as any,
    () => undefined
  );
  const csp = cspHeaders['Content-Security-Policy'] || '';
  assert(
    csp.includes("script-src 'self'") &&
      !csp.includes("script-src 'self' 'unsafe-inline'") &&
      csp.includes("object-src 'none'") &&
      csp.includes("frame-ancestors 'none'"),
    'Hardened CSP removes unsafe-inline from script-src and enforces object-src none & frame-ancestors none',
    { csp }
  );

  // 6. Connect RBAC Permissions
  const ownerPerms = SYSTEM_ROLE_TEMPLATE_MAP.get('OWNER')?.permissions || [];
  const salesPerms = SYSTEM_ROLE_TEMPLATE_MAP.get('SALES')?.permissions || [];
  const viewerPerms = SYSTEM_ROLE_TEMPLATE_MAP.get('VIEWER')?.permissions || [];
  assert(
    ownerPerms.includes('connect:manage') &&
      salesPerms.includes('connect:reply') &&
      salesPerms.includes('connect:assign') &&
      !salesPerms.includes('connect:manage') &&
      viewerPerms.includes('connect:read') &&
      !viewerPerms.includes('connect:reply') &&
      !viewerPerms.includes('connect:assign') &&
      !viewerPerms.includes('connect:manage'),
    'Connect RBAC catalog enforces least-privilege separation between OWNER, SALES, and VIEWER'
  );

  // 7. Native WebSocket Gateway (ws, MIT) + Single-Use Tickets + Strict Tenant & Visibility Isolation
  const singleUse = issueWsTicket({
    organizationId: 'org_p2_alpha',
    subjectType: 'STAFF',
    subjectId: 'usr_alpha_1',
    displayName: 'Alpha Staff',
  });
  const consumed1 = consumeWsTicket(singleUse.ticket);
  const consumed2 = consumeWsTicket(singleUse.ticket);
  assert(
    consumed1 !== null && consumed1.organizationId === 'org_p2_alpha' && consumed2 === null,
    'WebSocket handshake ticket is strictly single-use and rejects replay'
  );

  const testServer = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  attachConnectWebSocketServer(testServer);

  await new Promise<void>(resolve => testServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = testServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const wsBase = `ws://127.0.0.1:${port}/ws/connect`;

  const openSockets: WebSocket[] = [];
  try {
    // 7a. Reject raw JWT in query string
    const rawJwtAttempt = await connectRawWs(`${wsBase}?token=${encodeURIComponent(accessToken)}`);
    assert(
      rawJwtAttempt.rejectedStatus === 401,
      `WebSocket rejects raw JWT in query string with HTTP 401 (got ${rawJwtAttempt.rejectedStatus})`
    );

    // 7b. Reject invalid/missing ticket
    const badTicketAttempt = await connectRawWs(`${wsBase}?ticket=wst_bogus_invalid`);
    assert(
      badTicketAttempt.rejectedStatus === 401,
      `WebSocket rejects invalid ticket with HTTP 401 (got ${badTicketAttempt.rejectedStatus})`
    );

    // 7c. Connect Org A Staff, Org B Staff, and Org A Portal Customer
    const tAlphaStaff = issueWsTicket({ organizationId: 'org_p2_alpha', subjectType: 'STAFF', subjectId: 'usr_a1', displayName: 'Alpha Staff' });
    const tBetaStaff = issueWsTicket({ organizationId: 'org_p2_beta', subjectType: 'STAFF', subjectId: 'usr_b1', displayName: 'Beta Staff' });
    const tAlphaCust = issueWsTicket({ organizationId: 'org_p2_alpha', subjectType: 'PORTAL_CUSTOMER', subjectId: 'cust_a1', displayName: 'Customer A1' });

    const connA = await connectRawWs(`${wsBase}?ticket=${encodeURIComponent(tAlphaStaff.ticket)}`);
    const connB = await connectRawWs(`${wsBase}?ticket=${encodeURIComponent(tBetaStaff.ticket)}`);
    const connCustA = await connectRawWs(`${wsBase}?ticket=${encodeURIComponent(tAlphaCust.ticket)}`);

    assert(Boolean(connA.ws && connB.ws && connCustA.ws), 'Authenticated Org A Staff, Org B Staff, and Org A Customer connect via single-use tickets');
    if (connA.ws) openSockets.push(connA.ws);
    if (connB.ws) openSockets.push(connB.ws);
    if (connCustA.ws) openSockets.push(connCustA.ws);

    const welcomeA = connA.firstMessagePromise ? await connA.firstMessagePromise : null;
    const welcomeB = connB.firstMessagePromise ? await connB.firstMessagePromise : null;
    const welcomeCustA = connCustA.firstMessagePromise ? await connCustA.firstMessagePromise : null;
    assert(
      welcomeA?.type === 'connected' &&
        welcomeA?.organizationId === 'org_p2_alpha' &&
        welcomeB?.organizationId === 'org_p2_beta' &&
        welcomeCustA?.subjectType === 'PORTAL_CUSTOMER',
      'WebSocket sends server-derived tenant-scoped connected frames'
    );

    // 7d. Public message broadcast for Org A reaches Org A Staff & Org A Customer, NOT Org B Staff
    const pA = waitForMessage(connA.ws!, 1200);
    const pCustA = waitForMessage(connCustA.ws!, 1200);
    const pB = waitForMessage(connB.ws!, 350);
    publishConnectEvent({
      type: 'message.created',
      organizationId: 'org_p2_alpha',
      audience: 'STAFF_AND_CUSTOMER',
      customerId: 'cust_a1',
      conversationId: 'conv_test_1',
      payload: { bodyText: 'Hello Customer A1' },
    });
    const [rA, rCustA, rB] = await Promise.all([pA, pCustA, pB]);
    assert(
      rA?.type === 'message.created' && rCustA?.type === 'message.created' && rB === null,
      'Realtime public event reaches Org A Staff & Customer A1, and is strictly isolated from Org B'
    );

    // 7e. STAFF_ONLY (INTERNAL_NOTE) event reaches Org A Staff and NEVER reaches Org A Portal Customer or Org B
    const pStaffNote = waitForMessage(connA.ws!, 1200);
    const pCustNote = waitForMessage(connCustA.ws!, 350);
    const pBetaNote = waitForMessage(connB.ws!, 350);
    publishConnectEvent({
      type: 'message.created',
      organizationId: 'org_p2_alpha',
      audience: 'STAFF_ONLY',
      customerId: 'cust_a1',
      conversationId: 'conv_test_1',
      payload: { bodyText: 'Confidential staff margin note', visibility: 'INTERNAL_NOTE' },
    });
    const [rStaffNote, rCustNote, rBetaNote] = await Promise.all([pStaffNote, pCustNote, pBetaNote]);
    assert(
      rStaffNote?.payload?.visibility === 'INTERNAL_NOTE' && rCustNote === null && rBetaNote === null,
      'STAFF_ONLY internal note event reaches Org A Staff and is NEVER leaked to Customer Portal or Org B sockets'
    );

    // 7f. Cross-tenant frame spoofing terminates socket with 4003 FORBIDDEN_TENANT_SCOPE
    const closePromise = waitForClose(connA.ws!, 1500);
    connA.ws!.send(JSON.stringify({ type: 'presence.viewing', organizationId: 'org_p2_beta', conversationId: 'conv_b' }));
    const closeEvt = await closePromise;
    assert(
      closeEvt?.code === 4003,
      `Cross-tenant WebSocket spoofing attempt closed with code 4003 (got ${closeEvt?.code})`
    );

    const stats = getConnectRealtimeStats();
    assert(stats.activeConnections >= 2, 'Realtime gateway reports active connection telemetry');
  } finally {
    for (const s of openSockets) {
      try { s.close(); } catch {}
    }
    await closeConnectWebSocketServer();
    await new Promise<void>(resolve => testServer.close(() => resolve()));
  }

  // 8. Shared Business Inbox CRUD, Optimistic Locking, Idempotency, Internal Notes, IDOR & Stored XSS
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userAlphaId = crypto.randomUUID();
  const userBetaId = crypto.randomUUID();
  const memAlphaId = crypto.randomUUID();
  const memBetaId = crypto.randomUUID();
  const custAId = `cust_p2_a_${Date.now()}`;
  const custOtherId = `cust_p2_other_${Date.now()}`;

  // Seed minimal orgs & customer records in isolated test DB
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, display_name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`
  ).run(orgA, 'Connect Org Alpha', `connect-alpha-${Date.now()}`, nowIso, nowIso);
  db.prepare(
    `INSERT OR IGNORE INTO saas_organizations (id, display_name, slug, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`
  ).run(orgB, 'Connect Org Beta', `connect-beta-${Date.now()}`, nowIso, nowIso);
  db.prepare(
    `INSERT OR IGNORE INTO customers (id, organization_id, customer_name, customer_status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`
  ).run(custAId, orgA, 'Priya Raman', nowIso, nowIso);
  db.prepare(
    `INSERT OR IGNORE INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
     VALUES (?, ?, ?, 'PHONE', ?, ?, 1, ?)`
  ).run(`cc_p2_${Date.now()}`, orgA, custAId, '+91 98400 77889', '+919840077889', nowIso);

  const ctxA = buildImmutableTenantContext({
    organizationId: orgA,
    userId: userAlphaId,
    membershipId: memAlphaId,
    roleKeys: ['OWNER'],
    permissions: SYSTEM_ROLE_TEMPLATE_MAP.get('OWNER')!.permissions,
    membershipVersion: 1,
    source: 'staff',
  });
  const ctxB = buildImmutableTenantContext({
    organizationId: orgB,
    userId: userBetaId,
    membershipId: memBetaId,
    roleKeys: ['OWNER'],
    permissions: SYSTEM_ROLE_TEMPLATE_MAP.get('OWNER')!.permissions,
    membershipVersion: 1,
    source: 'staff',
  });

  const teamA = await connectRepository.createTeam(ctxA, {
    name: 'VIP Sales Desk',
    description: 'Handles high-intent property inquiries',
  });
  assert(Boolean(teamA.id) && teamA.name === 'VIP Sales Desk', 'Created Connect routing team in Org A');

  const createdA = await connectRepository.createConversation(ctxA, {
    customerId: custAId,
    subject: 'Site visit scheduling for East-facing plots',
    channelType: 'PORTAL_CHAT',
    priority: 'HIGH',
    assignedTeamId: teamA.id,
    initialMessage: 'Hello Priya, we have reserved a Saturday morning slot for your site visit.',
  });
  const convA = createdA.conversation;
  assert(
    Boolean(convA.id) && convA.organization_id === orgA && convA.assigned_team_id === teamA.id,
    'Created Shared Inbox conversation with initial customer-facing message'
  );

  // Idempotent reply via clientMessageId + Stored XSS payload safety
  const xssPayload = 'Plot details: <script>alert("xss")</script> & confirmation';
  const clientMsgKey = `cmsg_${Date.now()}`;
  const reply1 = await connectRepository.postMessage(ctxA, convA.id, {
    bodyText: xssPayload,
    visibility: 'PUBLIC',
    clientMessageId: clientMsgKey,
  });
  const reply2 = await connectRepository.postMessage(ctxA, convA.id, {
    bodyText: xssPayload,
    visibility: 'PUBLIC',
    clientMessageId: clientMsgKey,
  });
  assert(
    reply1.id === reply2.id && reply1.body_text === xssPayload,
    'Reply posting is idempotent by clientMessageId and preserves raw plain-text payload safely'
  );

  // Staff-only Internal Note
  const note = await connectRepository.postMessage(ctxA, convA.id, {
    bodyText: 'Internal note: Offer 2% festival discount only if booked this week.',
    visibility: 'INTERNAL_NOTE',
  });
  assert(note.visibility === 'INTERNAL_NOTE', 'Staff internal note stored with INTERNAL_NOTE visibility');

  // Strict Customer Portal boundary check: NEVER exposes INTERNAL_NOTE and blocks other customers
  const portalThread = await connectRepository.getCustomerPortalMessages(orgA, custAId, convA.id);
  const portalBlockedOtherCust = await connectRepository.getCustomerPortalMessages(orgA, custOtherId, convA.id);
  assert(
    portalThread !== null &&
      portalThread.messages.length === 2 &&
      !portalThread.messages.some(m => String(m.bodyText || '').includes('festival discount')) &&
      portalThread.messages.every(m => !('visibility' in m) && !('internalNotes' in m)) &&
      portalBlockedOtherCust === null,
    'Customer portal message boundary strictly excludes INTERNAL_NOTE, strips staff-only fields, and blocks sibling customer IDOR'
  );

  // Cross-tenant IDOR check: Org B cannot read or post to Org A conversation
  const crossRead = await connectRepository.getConversationDetail(ctxB, convA.id);
  let crossWriteRejected = false;
  try {
    await connectRepository.postMessage(ctxB, convA.id, { bodyText: 'Injected from Org B', visibility: 'PUBLIC' });
  } catch (err: any) {
    crossWriteRejected = err instanceof TenantDomainError && err.statusCode === 404;
  }
  assert(crossRead === null && crossWriteRejected, 'Cross-tenant conversation read and write IDOR attempts are blocked');

  // Optimistic Locking on Assignment
  const detailBeforeAssign = await connectRepository.getConversationDetail(ctxA, convA.id);
  let staleLockRejected = false;
  try {
    await connectRepository.assignConversation(ctxA, convA.id, {
      assignedUserId: 'usr_alpha_agent_2',
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    });
  } catch (err: any) {
    staleLockRejected = err instanceof TenantDomainError && err.statusCode === 409 && err.code === 'CONFLICT_STALE_UPDATE';
  }
  const assignedConv = await connectRepository.assignConversation(ctxA, convA.id, {
    assignedUserId: 'usr_alpha_agent_2',
    assignedTeamId: teamA.id,
    expectedUpdatedAt: detailBeforeAssign!.conversation.updated_at,
  });
  assert(
    staleLockRejected && assignedConv.assigned_user_id === 'usr_alpha_agent_2',
    'Conversation assignment enforces optimistic locking (409 on stale updated_at) and succeeds with current timestamp'
  );

  // Status update -> RESOLVED
  const resolvedConv = await connectRepository.updateConversationStatus(ctxA, convA.id, { status: 'RESOLVED' });
  assert(
    resolvedConv.status === 'RESOLVED' && Boolean(resolvedConv.resolved_at),
    'Conversation status transitions to RESOLVED and records resolved_at timestamp'
  );

  // 9. Inbound Communication Webhook -> Shared Inbox Stitching + Replay Idempotency
  const inboundProviderId = `wamid_p2_inbound_${Date.now()}`;
  const webhookRes1 = await executionRepository.processNormalizedWebhookEvents(ctxA, [
    {
      kind: 'INBOUND_MESSAGE',
      channelType: 'WHATSAPP_OFFICIAL',
      providerName: 'meta_whatsapp',
      providerEventId: `evt_${inboundProviderId}`,
      providerMessageId: inboundProviderId,
      senderContact: '+919840077889',
      messageType: 'TEXT',
      textBody: 'Yes, please confirm 10:30 AM Saturday for our family visit.',
      isOptOutCommand: false,
      optOutKeyword: null,
      receivedAt: nowIso,
      safeMetadata: {},
    },
  ]);
  const webhookRes2 = await executionRepository.processNormalizedWebhookEvents(ctxA, [
    {
      kind: 'INBOUND_MESSAGE',
      channelType: 'WHATSAPP_OFFICIAL',
      providerName: 'meta_whatsapp',
      providerEventId: `evt_${inboundProviderId}`,
      providerMessageId: inboundProviderId,
      senderContact: '+919840077889',
      messageType: 'TEXT',
      textBody: 'Yes, please confirm 10:30 AM Saturday for our family visit.',
      isOptOutCommand: false,
      optOutKeyword: null,
      receivedAt: nowIso,
      safeMetadata: {},
    },
  ]);

  const inboxAfterWebhook = await connectRepository.listConversations(ctxA, { channelType: 'WHATSAPP_OFFICIAL' });
  const stitchedThread = inboxAfterWebhook.find(c => c.customer_id === custAId);
  const stitchedDetail = stitchedThread ? await connectRepository.getConversationDetail(ctxA, stitchedThread.id) : null;
  const inboundMsgMatches = (stitchedDetail?.messages || []).filter(m => m.external_message_id === inboundProviderId);

  assert(
    webhookRes1.inboundRecorded === 1 &&
      webhookRes2.duplicatesIgnored >= 1 &&
      Boolean(stitchedThread) &&
      stitchedThread?.status === 'OPEN' &&
      inboundMsgMatches.length === 1 &&
      inboundMsgMatches[0].sender_type === 'CUSTOMER',
    'Inbound WhatsApp webhook stitches cleanly into Shared Business Inbox and deduplicates replays idempotently'
  );

  const hubSummary = await connectRepository.getHubSummary(ctxA);
  const teamsList = await connectRepository.listTeams(ctxA);
  assert(
    hubSummary.totalConversations >= 2 && teamsList.length >= 1 && hubSummary.openCount >= 1 && hubSummary.resolvedCount >= 1,
    'Connect hub summary accurately aggregates tenant conversation & team metrics'
  );
}
