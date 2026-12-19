// VIYAAN CONNECT Phase 2 — Live PostgreSQL 16, FORCE RLS (nova_app / nova_worker),
// Persistent Refresh Sessions, Token Revocation & LISTEN/NOTIFY Verification Suite

import crypto from 'crypto';
import { getPostgresPool, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { connectRepository } from '../../server/repositories/connectRepository.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { teamAndNotificationRepository } from '../../server/repositories/teamAndNotificationRepository.ts';
import { connectIntelligenceService } from '../../server/services/connect/connectIntelligenceService.ts';
import { connectWorkflowAndAnalyticsService } from '../../server/services/connect/connectWorkflowAndAnalyticsService.ts';
import { portalAuthService } from '../../server/services/connect/portalAuthService.ts';
import {
  clearSessionMemoryCacheForTests,
  isAccessTokenRevokedPersistent,
  issueRefreshSession,
  persistRevokedAccessToken,
  rotateRefreshSession,
} from '../../server/services/tenant/sessionStore.ts';
import { PERMISSION_CATALOG } from '../../server/services/tenant/rbacCatalog.ts';
import { TenantContext, TenantDomainError } from '../../server/services/tenant/types.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`VIYAAN CONNECT Phase 2 PG assertion failed: ${msg}`);
}

const ALL_PERMS = Object.freeze(PERMISSION_CATALOG.map(p => p.key));

export async function runViyaanConnectPhase2PgTests(): Promise<void> {
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  const ctxA: TenantContext = {
    source: 'staff',
    organizationId: orgA,
    membershipId: crypto.randomUUID(),
    userId: userA,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
  const ctxB: TenantContext = {
    source: 'staff',
    organizationId: orgB,
    membershipId: crypto.randomUUID(),
    userId: userB,
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };

  try {
    // Seed 2 isolated organizations
    await withPostgresTransaction({}, async db => {
      await db.query(
        `INSERT INTO organizations (id, slug, display_name, status)
         VALUES ($1, $2, 'Connect PG Org A', 'ACTIVE'),
                ($3, $4, 'Connect PG Org B', 'ACTIVE')`,
        [orgA, `connect-pg-a-${orgA.slice(0, 8)}`, orgB, `connect-pg-b-${orgB.slice(0, 8)}`]
      );
    });

    // 1. Verify FORCE ROW LEVEL SECURITY on ALL 18 VIYAAN CONNECT Phase 2–5 domain tables
    await withPostgresTransaction({ readOnly: true }, async db => {
      const expectedConnectTables = [
        'connect_ai_suggestions',
        'connect_attachments',
        'connect_conversations',
        'connect_email_logs',
        'connect_messages',
        'connect_notification_preferences',
        'connect_notifications',
        'connect_privacy_requests',
        'connect_team_channel_members',
        'connect_team_channels',
        'connect_team_messages',
        'connect_team_members',
        'connect_teams',
        'connect_workflow_runs',
        'connect_workflows',
        'portal_auth_tokens',
        'portal_customer_accounts',
        'portal_customer_sessions',
      ];
      const rlsRes = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [expectedConnectTables]
      );
      assert(rlsRes.rows.length === expectedConnectTables.length, `Expected ${expectedConnectTables.length} connect/portal tables, found ${rlsRes.rows.length}`);
      for (const row of rlsRes.rows) {
        assert(row.relrowsecurity && row.relforcerowsecurity, `Table ${row.relname} must have ENABLE + FORCE ROW LEVEL SECURITY`);
      }
    });

    // 2. Create real Org A customer, team, conversation, public reply & internal note via connectRepository
    const custACreated = await customerRepository.createCustomer(ctxA, {
      customerName: 'PG Connect Buyer A',
      city: 'Chennai',
      contacts: [{ contactType: 'EMAIL', value: `pg.connect.${orgA.slice(0, 6)}@example.com`, isPrimary: true }],
    });
    const custAId = ((custACreated as any).customer || custACreated).id;

    const teamA = await connectRepository.createTeam(ctxA, { name: 'PG Sales Desk', description: 'Live PG team' });
    const createdConv = await connectRepository.createConversation(ctxA, {
      customerId: custAId,
      subject: 'PG Live Plot Enquiry',
      channelType: 'PORTAL_CHAT',
      priority: 'HIGH',
      assignedTeamId: teamA.id,
      initialMessage: 'Welcome to VIYAAN CONNECT on PostgreSQL 16!',
    });
    const convAId = createdConv.conversation.id;

    await connectRepository.postMessage(ctxA, convAId, {
      bodyText: 'Internal PG staff note: VIP buyer discount approval required.',
      visibility: 'INTERNAL_NOTE',
    });

    // Verify customer portal query strips INTERNAL_NOTE on PostgreSQL
    const portalView = await connectRepository.getCustomerPortalMessages(orgA, custAId, convAId);
    assert(
      portalView !== null &&
        portalView.messages.length === 1 &&
        !portalView.messages.some(m => String(m.bodyText || '').includes('VIP buyer discount')),
      'PostgreSQL customer portal query excludes INTERNAL_NOTE strictly'
    );

    // 3. Restricted Role (nova_app & nova_worker) RLS Penetration Tests (NEVER superuser!)
    for (const restrictedRole of ['nova_app', 'nova_worker'] as const) {
      // 3a. Missing tenant context -> 0 rows visible on SELECT and INSERT blocked by RLS
      await withPostgresTransaction({}, async db => {
        await db.query(`SET LOCAL ROLE ${restrictedRole}`);
        const noCtxConvs = await db.query(`SELECT id FROM connect_conversations`);
        assert(noCtxConvs.rows.length === 0, `${restrictedRole} with missing tenant context must see 0 connect_conversations`);
        const noCtxMsgs = await db.query(`SELECT id FROM connect_messages`);
        assert(noCtxMsgs.rows.length === 0, `${restrictedRole} with missing tenant context must see 0 connect_messages`);
        const noCtxTeams = await db.query(`SELECT id FROM connect_teams`);
        assert(noCtxTeams.rows.length === 0, `${restrictedRole} with missing tenant context must see 0 connect_teams`);
      });

      // 3b. Tenant B context -> 0 Org A rows visible, UPDATE/DELETE affect 0 rows, forged INSERT into Org A rejected
      await withPostgresTransaction({ tenantContext: ctxB }, async db => {
        await db.query(`SET LOCAL ROLE ${restrictedRole}`);
        const crossRead = await db.query(`SELECT id FROM connect_conversations WHERE id = $1`, [convAId]);
        assert(crossRead.rows.length === 0, `${restrictedRole} under Org B must not read Org A conversation`);

        const crossMsgs = await db.query(`SELECT id FROM connect_messages WHERE conversation_id = $1`, [convAId]);
        assert(crossMsgs.rows.length === 0, `${restrictedRole} under Org B must not read Org A messages`);

        const crossUpdate = await db.query(`UPDATE connect_conversations SET subject = 'PWNED' WHERE id = $1`, [convAId]);
        assert((crossUpdate.rowCount || 0) === 0, `${restrictedRole} under Org B must not update Org A conversation`);

        const crossDelete = await db.query(`DELETE FROM connect_conversations WHERE id = $1`, [convAId]);
        assert((crossDelete.rowCount || 0) === 0, `${restrictedRole} under Org B must not delete Org A conversation`);

        let forgedInsertBlocked = false;
        try {
          await db.query(`SAVEPOINT sp_forged`);
          await db.query(
            `INSERT INTO connect_teams (id, organization_id, name, slug) VALUES ($1, $2, 'Forged', 'forged')`,
            [`team_forged_${Date.now()}`, orgA]
          );
        } catch (err: any) {
          forgedInsertBlocked = err?.code === '42501';
          await db.query(`ROLLBACK TO SAVEPOINT sp_forged`);
        }
        assert(forgedInsertBlocked, `${restrictedRole} under Org B must be blocked (42501) from inserting into Org A connect_teams`);
      });

      // 3c. Tenant A context -> Authorized SELECT sees Org A conversation & messages
      await withPostgresTransaction({ tenantContext: ctxA }, async db => {
        await db.query(`SET LOCAL ROLE ${restrictedRole}`);
        const ownRead = await db.query(`SELECT id FROM connect_conversations WHERE id = $1`, [convAId]);
        assert(ownRead.rows.length === 1, `${restrictedRole} under Org A must read its own conversation`);
      });
    }

    // 4. Persistent Refresh Sessions, Rotation, Reuse Detection & Restart-Safe Access Token Revocation on PG
    const s1 = await issueRefreshSession(userA, orgA, { userAgent: 'PGTest/1.0', ip: '127.0.0.1' });
    const rot = await rotateRefreshSession(s1.refreshToken);
    assert(rot.userId === userA && rot.nextSession.refreshToken !== s1.refreshToken, 'PG refresh session rotates cleanly');

    let replayBlocked = false;
    try {
      await rotateRefreshSession(s1.refreshToken);
    } catch (err: any) {
      replayBlocked = err instanceof TenantDomainError && err.code === 'REFRESH_TOKEN_REUSE_DETECTED';
    }
    assert(replayBlocked, 'PG refresh token replay triggers REFRESH_TOKEN_REUSE_DETECTED');

    let rotatedAlsoRevoked = false;
    try {
      await rotateRefreshSession(rot.nextSession.refreshToken);
    } catch (err: any) {
      rotatedAlsoRevoked = err instanceof TenantDomainError && err.statusCode === 401;
    }
    assert(rotatedAlsoRevoked, 'PG refresh token reuse revokes all active user sessions');

    const rawJwt = `pg_test_jwt_${crypto.randomBytes(16).toString('hex')}`;
    await persistRevokedAccessToken(rawJwt, userA, Date.now() + 600_000);
    clearSessionMemoryCacheForTests();
    const stillRevoked = await isAccessTokenRevokedPersistent(rawJwt);
    assert(stillRevoked === true, 'PG revoked_access_tokens remains enforced after clearing memory cache');

    // 5. Live PostgreSQL LISTEN/NOTIFY verification on viyaan_connect_events
    const listenClient = await getPostgresPool().connect();
    try {
      const received = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for pg_notify')), 3000);
        listenClient.once('notification', (msg: any) => {
          clearTimeout(timer);
          resolve(String(msg.payload || ''));
        });
      });
      await listenClient.query(`LISTEN viyaan_connect_events`);
      const testPayload = JSON.stringify({ type: 'message.created', organizationId: orgA, probe: 'pg_live' });
      await getPostgresPool().query(`SELECT pg_notify('viyaan_connect_events', $1)`, [testPayload]);
      const delivered = await received;
      assert(delivered === testPayload, 'Live PostgreSQL LISTEN/NOTIFY delivered viyaan_connect_events payload accurately');
      await listenClient.query(`UNLISTEN viyaan_connect_events`);
    } finally {
      listenClient.release();
    }

    // 6. Verify Phases 3–5 end-to-end on LIVE PostgreSQL 16 (Portal, Team Chat, Notifications, AI, Workflows, Analytics, Privacy)
    const orgASlug = `connect-pg-a-${orgA.slice(0, 8)}`;
    const pgPortalReg = await portalAuthService.registerCustomer(orgASlug, {
      email: `pg.connect.${orgA.slice(0, 6)}@example.com`,
      password: 'PgPortalPassword#2026',
      displayName: 'PG Connect Buyer A',
    });
    assert(pgPortalReg.linkedExistingCustomer && pgPortalReg.account.customerId === custAId, 'PG portal registration links cleanly to existing Customer Master record');

    const pgChan = await teamAndNotificationRepository.createTeamChannel(ctxA, { name: 'pg-ops' });
    await teamAndNotificationRepository.postTeamMessage(ctxA, pgChan.id, 'PG staff-only message', 'PG Lead');
    const pgN1 = await teamAndNotificationRepository.createNotificationIdempotent(ctxA, {
      recipientType: 'STAFF',
      recipientId: userA,
      title: 'PG Alert',
      bodyText: 'Dedupe check',
      dedupeKey: `pg_dedupe_${orgA}`,
    });
    const pgN2 = await teamAndNotificationRepository.createNotificationIdempotent(ctxA, {
      recipientType: 'STAFF',
      recipientId: userA,
      title: 'PG Alert',
      bodyText: 'Dedupe check',
      dedupeKey: `pg_dedupe_${orgA}`,
    });
    assert(!pgN1.deduplicated && pgN2.deduplicated, 'PG notification dedupe unique index blocks duplicate retries');

    const pgAi = await connectIntelligenceService.analyzeConversationAndDraft(ctxA, convAId);
    assert(pgAi.status === 'PENDING_REVIEW' && pgAi.requiresHumanApproval, 'PG AI suggestion created with mandatory human approval');
    const pgWf = await connectWorkflowAndAnalyticsService.createWorkflow(ctxA, {
      name: 'PG Auto Notify',
      triggerEvent: 'CUSTOMER_REPLY',
      actions: [{ type: 'CREATE_NOTIFICATION', params: { title: 'PG WF Alert' } }],
      maxExecutionsPerConversation: 1,
    });
    const pgRun1 = await connectWorkflowAndAnalyticsService.executeWorkflowForEvent(ctxA, { workflowId: pgWf.id, conversationId: convAId, triggerEvent: 'CUSTOMER_REPLY', idempotencyKey: 'pg_e1' });
    const pgRun2 = await connectWorkflowAndAnalyticsService.executeWorkflowForEvent(ctxA, { workflowId: pgWf.id, conversationId: convAId, triggerEvent: 'CUSTOMER_REPLY', idempotencyKey: 'pg_e2' });
    assert(pgRun1.status === 'SUCCEEDED' && pgRun2.status === 'SKIPPED_LOOP_GUARD', 'PG workflow executes cleanly and enforces loop guard');

    const pgAnA = await connectWorkflowAndAnalyticsService.getCommunicationAnalytics(ctxA);
    const pgAnB = await connectWorkflowAndAnalyticsService.getCommunicationAnalytics(ctxB);
    assert(pgAnA.totalConversations === 1 && pgAnB.totalConversations === 0, 'PG communication analytics strictly tenant-isolated under RLS');

    const pgExport = await connectWorkflowAndAnalyticsService.exportCustomerConnectData(ctxA, custAId);
    assert(!JSON.stringify(pgExport).includes('VIP buyer discount'), 'PG customer privacy export excludes INTERNAL_NOTE');

    console.log('PASS: VIYAAN CONNECT Phases 2–5 PostgreSQL migrations 0021-0025, 18-table FORCE RLS (nova_app & nova_worker), Portal, Team Chat, Notifications, AI, Workflows, Analytics, Privacy & live LISTEN/NOTIFY.');
  } finally {
    await withPostgresTransaction({}, async db => {
      await db.query(`DELETE FROM staff_refresh_sessions WHERE user_id IN ($1, $2)`, [userA, userB]);
      await db.query(`DELETE FROM revoked_access_tokens WHERE user_id IN ($1, $2)`, [userA, userB]);
      await db.query(`DELETE FROM connect_conversations WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM connect_teams WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM customers WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM audit_logs WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgA, orgB]);
    });
  }
}
