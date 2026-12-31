/**
 * Isolated PostgreSQL 16 Phase 4 Security Verification Suite.
 *
 * Executes under the restricted `nova_app` (`NOBYPASSRLS`) role against real PostgreSQL 16
 * with real Express routes to prove:
 *  - S1: PG `PATCH /api/saas/workspaces/:orgId/members/:membershipId` uses `organization_roles`,
 *        protects the last active `OWNER` (409), blocks privilege escalation (403), and
 *        immediately invalidates tenant context cache on role/status changes.
 *  - S2: PG Customer Project & Booking `PATCH` enforces `expectedCustomerId` (blocking
 *        same-tenant cross-customer IDOR with 404), enforces PG RLS cross-tenant isolation,
 *        and rejects mass-assignment fields via Zod `.strict()` (400).
 *  - S3 & S6: PG `VIEWER` blocked (403) from communication-center mutations, auth runs
 *        before rate limits on `/api/connect/ws-ticket`, and conflicting orgId header/param
 *        is rejected (400) with request-ID propagation.
 */
import crypto from 'crypto';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import { config } from '../../server/config.ts';
import { getMigrationPool, verifyApplicationDatabaseRole } from '../../server/db/postgres/index.ts';
import { clearAuthRevocationMemoryForTests } from '../../server/middleware/auth.ts';
import { resetRateLimitsForTests } from '../../server/middleware/security.ts';
import { communicationCenterRouter } from '../../server/routes/communicationCenterApi.ts';
import { connectRouter } from '../../server/routes/connectApi.ts';
import { customerRouter } from '../../server/routes/customerApi.ts';
import { saasRouter } from '../../server/routes/saasApi.ts';
import { createOrganization } from '../../server/services/tenant/index.ts';

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Phase 4 Security PG Test Failed: ${msg}`);
}

export async function runPhase4SecurityPgTests(): Promise<void> {
  const roleInfo = await verifyApplicationDatabaseRole();
  assert(
    roleInfo.isRestricted && !roleInfo.isSuperuser && !roleInfo.bypassRls,
    `Expected restricted NOBYPASSRLS role, got ${roleInfo.roleName}`
  );

  const migPool = getMigrationPool();
  const suffix = crypto.randomUUID().slice(0, 8);
  const ownerASub = `pg_p4_owner_a_${suffix}`;
  const adminASub = `pg_p4_admin_a_${suffix}`;
  const viewerASub = `pg_p4_viewer_a_${suffix}`;
  const ownerBSub = `pg_p4_owner_b_${suffix}`;

  let orgAId = '';
  let orgBId = '';
  let ownerAMemId = '';
  let adminAMemId = '';
  let viewerAMemId = '';

  const testApp = express();
  testApp.set('trust proxy', 1);
  testApp.use((req, res, next) => {
    const reqId = typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].trim()
      ? req.headers['x-request-id'].trim()
      : crypto.randomUUID();
    res.setHeader('X-Request-Id', reqId);
    (req as any).requestId = reqId;
    next();
  });
  testApp.use(express.json({ limit: '1mb' }));
  testApp.use('/api/saas', saasRouter);
  testApp.use('/api/crm/customers', customerRouter);
  testApp.use('/api/crm/comm-center', communicationCenterRouter);
  testApp.use('/api/connect', connectRouter);

  const srv = await new Promise<http.Server>(resolve => {
    const s = http.createServer(testApp);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(srv.address() as any).port}`;

  const signPgJwt = (sub: string, email: string) =>
    jwt.sign(
      { id: sub, username: email, email, role: 'ADMIN', fullName: email },
      config.jwtSecret,
      { algorithm: 'HS256', expiresIn: '15m', jwtid: crypto.randomUUID() }
    );

  try {
    resetRateLimitsForTests();
    clearAuthRevocationMemoryForTests();

    const bootA = await createOrganization({
      slug: `pg-p4-sec-a-${suffix}`,
      displayName: 'PG Phase 4 Sec Org A',
      creatorAuthSubject: ownerASub,
      creatorEmail: `${ownerASub}@pgtest.local`,
      creatorDisplayName: 'PG Owner A',
    });
    orgAId = bootA.organization.id;
    ownerAMemId = bootA.ownerMembership.id;

    const bootB = await createOrganization({
      slug: `pg-p4-sec-b-${suffix}`,
      displayName: 'PG Phase 4 Sec Org B',
      creatorAuthSubject: ownerBSub,
      creatorEmail: `${ownerBSub}@pgtest.local`,
      creatorDisplayName: 'PG Owner B',
    });
    orgBId = bootB.organization.id;

    // Seed ADMIN and VIEWER members in Org A via migration pool (bypassing RLS strictly for test fixture setup)
    const seedMember = async (sub: string, name: string, roleKey: 'ADMIN' | 'VIEWER'): Promise<string> => {
      const uRes = await migPool.query<{ id: string }>(
        `INSERT INTO platform_users (auth_subject, email, display_name, is_active)
         VALUES ($1, $2, $3, true) RETURNING id`,
        [sub, `${sub}@pgtest.local`, name]
      );
      const userId = uRes.rows[0].id;
      const mRes = await migPool.query<{ id: string }>(
        `INSERT INTO organization_memberships (organization_id, user_id, status)
         VALUES ($1::uuid, $2::uuid, 'ACTIVE') RETURNING id`,
        [orgAId, userId]
      );
      const memId = mRes.rows[0].id;
      const rRes = await migPool.query<{ id: string }>(
        `SELECT id FROM organization_roles WHERE organization_id = $1::uuid AND key = $2 LIMIT 1`,
        [orgAId, roleKey]
      );
      assert(Boolean(rRes.rows[0]?.id), `Role ${roleKey} must exist in organization_roles`);
      await migPool.query(
        `INSERT INTO membership_roles (organization_id, membership_id, role_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid)`,
        [orgAId, memId, rRes.rows[0].id]
      );
      return memId;
    };
    adminAMemId = await seedMember(adminASub, 'PG Admin A', 'ADMIN');
    viewerAMemId = await seedMember(viewerASub, 'PG Viewer A', 'VIEWER');

    const tokOwnerA = signPgJwt(ownerASub, `${ownerASub}@pgtest.local`);
    const tokAdminA = signPgJwt(adminASub, `${adminASub}@pgtest.local`);
    const tokViewerA = signPgJwt(viewerASub, `${viewerASub}@pgtest.local`);
    const tokOwnerB = signPgJwt(ownerBSub, `${ownerBSub}@pgtest.local`);

    // 1. S1: PG member role update via `organization_roles` + immediate cache invalidation + escalation/last-owner guards
    // Prime VIEWER tenant context cache with a read, then verify write is denied (403)
    const viewerRead1 = await fetch(`${base}/api/crm/customers`, {
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId },
    });
    assert(viewerRead1.status === 200, `VIEWER read expected 200, got ${viewerRead1.status}`);

    const viewerWriteBefore = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Should Fail Viewer' }),
    });
    assert(viewerWriteBefore.status === 403, `VIEWER write before promotion expected 403, got ${viewerWriteBefore.status}`);

    // Owner promotes VIEWER -> SALES via real PG `organization_roles` SQL
    const promoteRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members/${viewerAMemId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleKeys: ['SALES'] }),
    });
    assert(promoteRes.status === 200, `PG member role update expected 200, got ${promoteRes.status}: ${await promoteRes.text()}`);

    // Because `invalidateTenantContextCache(orgAId)` ran immediately, promoted member can create a customer NOW!
    const promotedCreateRes = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'PG Customer A1', city: 'Chennai' }),
    });
    const promotedCreateJson = await promotedCreateRes.json();
    const custA1Id = String(promotedCreateJson.customer?.id || '');
    assert(promotedCreateRes.status === 201 && Boolean(custA1Id), `Promoted SALES member expected 201, got ${promotedCreateRes.status}`);

    // Owner demotes member back to VIEWER -> next write MUST IMMEDIATELY fail with 403 (zero stale 15s cache!)
    const demoteRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members/${viewerAMemId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleKeys: ['VIEWER'] }),
    });
    assert(demoteRes.status === 200, `PG demote to VIEWER expected 200, got ${demoteRes.status}`);

    const demotedWriteAfter = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'Should Fail After Demote' }),
    });
    assert(demotedWriteAfter.status === 403, `Demoted VIEWER write expected immediate 403, got ${demotedWriteAfter.status}`);

    // ADMIN cannot escalate member to OWNER -> 403
    const adminEscRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members/${viewerAMemId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokAdminA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleKeys: ['OWNER'] }),
    });
    assert(adminEscRes.status === 403, `PG ADMIN->OWNER escalation expected 403, got ${adminEscRes.status}`);

    // Sole active OWNER cannot be demoted -> 409 LAST_OWNER_PROTECTED
    const lastOwnerRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/members/${ownerAMemId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleKeys: ['ADMIN'] }),
    });
    const lastOwnerJson = await lastOwnerRes.json();
    assert(
      lastOwnerRes.status === 409 && lastOwnerJson.code === 'LAST_OWNER_PROTECTED',
      `PG last-owner demotion expected 409 LAST_OWNER_PROTECTED, got ${lastOwnerRes.status} (${lastOwnerJson.code})`
    );

    // 2. S2: PG Customer Project & Booking ownership enforcement + Zod `.strict()` + RLS cross-tenant isolation
    const custA2Res = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ customerName: 'PG Customer A2', city: 'Chennai' }),
    });
    const custA2Id = String((await custA2Res.json()).customer?.id || '');
    assert(custA2Res.status === 201 && Boolean(custA2Id), 'Created PG Customer A2');

    const projRes = await fetch(`${base}/api/crm/customers/${custA1Id}/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'PG Villa Alpha', status: 'IN_PROGRESS', progressPercent: 50, notifyCustomer: false }),
    });
    const projId = String((await projRes.json()).project?.id || '');
    assert(projRes.status === 201 && Boolean(projId), `PG create customer project expected 201, got ${projRes.status}`);

    const bookRes = await fetch(`${base}/api/crm/customers/${custA1Id}/bookings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectName: 'PG Villa Alpha', unitLabel: 'PG-01', amount: 4200000, transactionStatus: 'CONFIRMED', notifyCustomer: false }),
    });
    const bookId = String((await bookRes.json()).booking?.id || '');
    assert(bookRes.status === 201 && Boolean(bookId), `PG create customer booking expected 201, got ${bookRes.status}`);

    // Same-tenant cross-customer IDOR -> 404
    const idorProjRes = await fetch(`${base}/api/crm/customers/${custA2Id}/projects/${projId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'IDOR Tampered' }),
    });
    const idorBookRes = await fetch(`${base}/api/crm/customers/${custA2Id}/bookings/${bookId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ unitLabel: 'IDOR-99' }),
    });
    assert(idorProjRes.status === 404 && idorBookRes.status === 404, `PG cross-customer IDOR expected 404/404, got ${idorProjRes.status}/${idorBookRes.status}`);

    // Cross-tenant Org B owner attempting to patch Org A's project -> 404
    const crossTenantProjRes = await fetch(`${base}/api/crm/customers/${custA1Id}/projects/${projId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokOwnerB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Cross Tenant Tampered' }),
    });
    assert(crossTenantProjRes.status === 404, `PG cross-tenant project patch expected 404, got ${crossTenantProjRes.status}`);

    // Verify PG rows remained untouched
    const verifyProj = await migPool.query<{ title: string }>(`SELECT title FROM customer_projects WHERE id = $1`, [projId]);
    const verifyBook = await migPool.query<{ property_number_raw: string }>(`SELECT property_number_raw FROM customer_purchases WHERE id = $1`, [bookId]);
    assert(
      verifyProj.rows[0]?.title === 'PG Villa Alpha' && verifyBook.rows[0]?.property_number_raw === 'PG-01',
      'PG project and booking rows remained completely intact after IDOR & cross-tenant attempts'
    );

    // Zod `.strict()` mass-assignment rejection
    const strictRejectRes = await fetch(`${base}/api/crm/customers/${custA1Id}/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad Strict', organizationId: orgBId }),
    });
    assert(strictRejectRes.status === 400, `PG Zod strict validation expected 400, got ${strictRejectRes.status}`);

    // 3. S6, S3 & Conflicting Org Header in PG mode
    const viewerPause = await fetch(`${base}/api/crm/comm-center/batches/b1/pause`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId },
    });
    const viewerResume = await fetch(`${base}/api/crm/comm-center/batches/b1/resume`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId },
    });
    const viewerManual = await fetch(`${base}/api/crm/comm-center/items/i1/manual-action`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokViewerA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'MARK_SENT' }),
    });
    assert(
      viewerPause.status === 403 && viewerResume.status === 403 && viewerManual.status === 403,
      `PG VIEWER comm-center mutations expected 403/403/403, got ${viewerPause.status}/${viewerResume.status}/${viewerManual.status}`
    );

    const conflictRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/config`, {
      headers: { Authorization: `Bearer ${tokOwnerA}`, 'X-Organization-Id': orgBId },
    });
    assert(conflictRes.status === 400, `PG conflicting route/header orgId expected 400, got ${conflictRes.status}`);

    // S3 Auth-before-rateLimit: 35 unauthenticated hits from one IP cannot block authenticated user
    resetRateLimitsForTests();
    for (let i = 0; i < 35; i++) {
      const r = await fetch(`${base}/api/connect/ws-ticket`, { method: 'POST', headers: { 'X-Forwarded-For': '198.51.100.88' } });
      assert(r.status === 401, `Unauthenticated ws-ticket expected 401, got ${r.status}`);
    }
    const authedWsRes = await fetch(`${base}/api/connect/ws-ticket`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokOwnerA}`,
        'X-Organization-Id': orgAId,
        'X-Forwarded-For': '198.51.100.88',
        'X-Request-Id': crypto.randomUUID(),
      },
    });
    assert(authedWsRes.status === 200, `Authenticated ws-ticket after unauth flood expected 200, got ${authedWsRes.status}`);

    console.log('PASS: Phase 4 Security PG 16 (nova_app NOBYPASSRLS) — organization_roles updates, last-OWNER guard, immediate cache invalidation, project/booking IDOR & RLS isolation, Zod strict validation, RBAC mutations & auth-before-rateLimit verified.');
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
    resetRateLimitsForTests();
    clearAuthRevocationMemoryForTests();
    if (orgAId || orgBId) {
      const ids = [orgAId, orgBId].filter(Boolean);
      await migPool.query(`DELETE FROM customer_projects WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM customer_purchases WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM customer_contacts WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM customers WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM viyaan_notifications WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM audit_logs WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM membership_roles WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM organization_memberships WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM organization_role_permissions WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM organization_roles WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM organization_settings WHERE organization_id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [ids]).catch(() => {});
      await migPool.query(`DELETE FROM platform_users WHERE auth_subject = ANY($1::text[])`, [[ownerASub, adminASub, viewerASub, ownerBSub]]).catch(() => {});
    }
  }
}
