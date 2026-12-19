// Test Group 39: Staff TenantContext Fix, NOVA Owner/Staff Invitations & Role Assignment,
// Cross-Tenant Isolation & Phase 2 Customer Lifecycle / Retention Intelligence

import crypto from 'crypto';
import express from 'express';
import http from 'http';
import { getDb } from '../server/db/database.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { retentionRouter } from '../server/routes/retentionApi.ts';
import {
  authenticateIndividualUser,
  ensureLocalNovaPilotOrg,
  onboardCompanyWorkspace,
  registerIndividualUser,
} from '../server/services/tenant/saasAuthService.ts';
import { isValidUuid } from '../server/services/tenant/types.ts';
import {
  classifyHistoricalCohort,
  classifyPhase2Lifecycle,
  evaluateCustomerAttentionItem,
} from '../server/services/retention/phase2LifecycleEngine.ts';
import { buildUnifiedRelationshipTimeline } from '../server/services/customer/customer360Intelligence.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runTenantContextAndPhase2Tests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 39: TenantContext Fix, Staff Invitations & Phase 2 Lifecycle/Retention ---');
  const db = getDb();

  // Mount real Express routers on ephemeral port
  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/retention', retentionRouter);
  const srv = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (srv.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // -------------------------------------------------------------
    // PART A: Legacy Staff TenantContext UUID Regression Fix
    // -------------------------------------------------------------
    const now = new Date().toISOString();
    // Simulate a legacy pre-fix non-UUID row in saas_users / saas_memberships (exact bug from live NOVA DB!)
    const pilotOrgId = ensureLocalNovaPilotOrg(db).orgId;
    const legacyStaff = db.prepare(`SELECT * FROM users WHERE id = 'usr_staff' LIMIT 1`).get() as any;
    assert(Boolean(legacyStaff), 'Seeded legacy usr_staff account exists in test DB');

    // Authenticate legacy staff -> ensureLocalNovaPilotOrg must emit valid UUID userId & membershipId!
    const staffAuth = await authenticateIndividualUser({ identifier: 'staff@novalifespace.in', password: 'staff123' });
    assert(isValidUuid(staffAuth.user.id), `Legacy staff login returns canonical UUID userId (got ${staffAuth.user.id})`);
    assert(
      staffAuth.organizations.length >= 1 && isValidUuid(staffAuth.organizations[0].membershipId),
      `Legacy staff login returns canonical UUID membershipId (got ${staffAuth.organizations[0]?.membershipId})`
    );

    // Hit live GET /api/crm/customers with legacy staff token -> MUST NOT fail with Staff TenantContext error!
    const staffCustRes = await fetch(`${base}/api/crm/customers`, {
      headers: {
        Authorization: `Bearer ${staffAuth.token}`,
        'X-Organization-Id': pilotOrgId,
      },
    });
    const staffCustJson: any = await staffCustRes.json();
    assert(
      staffCustRes.status === 200 && Array.isArray(staffCustJson.customers),
      `Authenticated NOVA staff accesses /api/crm/customers without TenantContext error (status=${staffCustRes.status})`
    );

    // -------------------------------------------------------------
    // PART B & C: Owner/Admin, Staff Invitations, Role Reassignment & Cross-Tenant Isolation
    // -------------------------------------------------------------
    const uniq = Date.now();
    const ownerEmail = `owner.p2.${uniq}@novatest.in`;
    const staffEmail = `sales.p2.${uniq}@novatest.in`;
    const rivalEmail = `rival.p2.${uniq}@othercompany.in`;

    const ownerOnb = await onboardCompanyWorkspace({
      account: { displayName: 'NOVA Owner QA', email: ownerEmail, password: 'StrongOwner#2026!' },
      companyName: `NOVA Pilot QA ${uniq}`,
      organizationSlug: `nova-qa-${uniq}`,
      businessCategory: 'real_estate',
    });
    const orgId = ownerOnb.organization.id;
    const ownerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ownerOnb.token}`,
      'X-Organization-Id': orgId,
    };

    // Empty customer directory works cleanly with 0 records (no TenantContext error)
    const emptyDir = await fetch(`${base}/api/crm/customers`, { headers: ownerHeaders });
    const emptyDirJson: any = await emptyDir.json();
    assert(
      emptyDir.status === 200 && Array.isArray(emptyDirJson.customers) && emptyDirJson.customers.length === 0,
      'Fresh organization customer directory displays clean empty state (0 records, HTTP 200)'
    );

    // Owner creates invitation for sales staff (copy-link flow, no paid email required)
    const invCreateRes = await fetch(`${base}/api/saas/workspaces/${orgId}/invitations`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ email: staffEmail, roleKeys: ['SALES'] }),
    });
    const invCreateJson: any = await invCreateRes.json();
    assert(
      invCreateRes.status === 201 && Boolean(invCreateJson.inviteToken) && Boolean(invCreateJson.invitation?.id),
      'Owner generates staff invitation with single-use copyable token'
    );

    // Verify plaintext token is NOT stored in DB (only SHA-256 hash)
    const invDbRow = db.prepare(`SELECT token_hash FROM organization_invitations WHERE id = ?`).get(invCreateJson.invitation.id) as any;
    assert(
      Boolean(invDbRow?.token_hash) && invDbRow.token_hash !== invCreateJson.inviteToken,
      'Invitation stores cryptographic SHA-256 hash, never plaintext token'
    );

    // Second individual registers & accepts invitation -> joins SAME organization with individual userId & membershipId
    const staffReg = await registerIndividualUser({
      email: staffEmail,
      password: 'StrongStaff#2026!',
      displayName: 'NOVA Sales Rep',
    });
    const acceptRes = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffReg.token}` },
      body: JSON.stringify({ token: invCreateJson.inviteToken }),
    });
    const acceptJson: any = await acceptRes.json();
    assert(acceptRes.status === 200 && acceptJson.organizationId === orgId, 'Invited staff accepts invitation and joins same NOVA organization');

    // Replay of accepted invitation MUST fail
    const replayRes = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffReg.token}` },
      body: JSON.stringify({ token: invCreateJson.inviteToken }),
    });
    assert(replayRes.status === 409 || replayRes.status === 400, `Accepted invitation cannot be replayed (got ${replayRes.status})`);

    // Staff has individual UUID userId & membershipId, can read customers (permitted), cannot invite others (denied 403)
    const staffHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${staffReg.token}`,
      'X-Organization-Id': orgId,
    };
    const staffReadOk = await fetch(`${base}/api/crm/customers`, { headers: staffHeaders });
    assert(staffReadOk.status === 200, 'Invited SALES staff accesses permitted Customer directory (200)');
    const staffInviteBlocked = await fetch(`${base}/api/saas/workspaces/${orgId}/invitations`, {
      method: 'POST',
      headers: staffHeaders,
      body: JSON.stringify({ email: 'unauthorized@novatest.in', roleKeys: ['VIEWER'] }),
    });
    assert(staffInviteBlocked.status === 403, `SALES staff denied unauthorized invitation creation (got ${staffInviteBlocked.status})`);

    // Owner updates staff role SALES -> ANALYST via PATCH /members/:membershipId
    const memListRes = await fetch(`${base}/api/saas/workspaces/${orgId}/members`, { headers: ownerHeaders });
    const memListJson: any = await memListRes.json();
    const staffMember = (memListJson.members || []).find((m: any) => m.email === staffEmail);
    assert(
      Boolean(staffMember && isValidUuid(staffMember.membershipId) && isValidUuid(staffMember.userId) && staffMember.userId !== ownerOnb.user?.id),
      'Invited staff has distinct individual UUID userId and membershipId under same organization'
    );
    const rolePatchRes = await fetch(`${base}/api/saas/workspaces/${orgId}/members/${staffMember.membershipId}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ roleKeys: ['ANALYST'] }),
    });
    const rolePatchJson: any = await rolePatchRes.json();
    assert(rolePatchRes.status === 200 && rolePatchJson.roleKeys?.[0] === 'ANALYST', 'Owner reassigns staff role cleanly (SALES -> ANALYST)');

    // Last-owner protection blocks demoting the sole OWNER
    const ownerMember = (memListJson.members || []).find((m: any) => m.email === ownerEmail);
    const demoteOwnerRes = await fetch(`${base}/api/saas/workspaces/${orgId}/members/${ownerMember.membershipId}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ roleKeys: ['VIEWER'] }),
    });
    assert(demoteOwnerRes.status === 409, `Last-owner protection blocks demoting sole OWNER (got ${demoteOwnerRes.status})`);

    // Revoked invitation cannot be accepted
    const invRev = await fetch(`${base}/api/saas/workspaces/${orgId}/invitations`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ email: `revoked.${uniq}@novatest.in`, roleKeys: ['VIEWER'] }),
    });
    const invRevJson: any = await invRev.json();
    await fetch(`${base}/api/saas/workspaces/${orgId}/invitations/${invRevJson.invitation.id}/revoke`, {
      method: 'POST',
      headers: ownerHeaders,
    });
    const useRevokedRes = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${staffReg.token}` },
      body: JSON.stringify({ token: invRevJson.inviteToken }),
    });
    assert(useRevokedRes.status === 410 || useRevokedRes.status === 409 || useRevokedRes.status === 403 || useRevokedRes.status === 400, `Revoked invitation cannot be accepted (got ${useRevokedRes.status})`);

    // Cross-tenant isolation: rival org user cannot access NOVA QA org
    const rivalOnb = await onboardCompanyWorkspace({
      account: { displayName: 'Rival Owner', email: rivalEmail, password: 'StrongRival#2026!' },
      companyName: `Rival Corp ${uniq}`,
      organizationSlug: `rival-qa-${uniq}`,
    });
    const crossTenantRes = await fetch(`${base}/api/crm/customers`, {
      headers: { Authorization: `Bearer ${rivalOnb.token}`, 'X-Organization-Id': orgId },
    });
    assert(crossTenantRes.status === 403, `Cross-tenant staff blocked from accessing NOVA workspace (got ${crossTenantRes.status})`);

    // -------------------------------------------------------------
    // PART D: Phase 2 Customer Lifecycle, Historical Cohorts, Retention & Timeline
    // -------------------------------------------------------------
    const refNow = new Date('2026-12-17T00:00:00Z');
    const cVeryOld = classifyHistoricalCohort('2019-06', refNow);
    const cOld = classifyHistoricalCohort('2023', refNow);
    const cRecent = classifyHistoricalCohort('2026-02-15', refNow);
    const cUnknown = classifyHistoricalCohort(null, refNow);
    assert(
      cVeryOld.cohort === 'VERY_OLD' && cVeryOld.precision === 'MONTH' && cVeryOld.normalized === '2019-06',
      'Historical cohort classifies 2019-06 as VERY_OLD preserving MONTH precision without inventing day 01'
    );
    assert(cOld.cohort === 'OLD' && cOld.precision === 'YEAR', 'Historical cohort classifies 2023 as OLD preserving YEAR precision');
    assert(cRecent.cohort === 'RECENT' && cRecent.precision === 'DAY', 'Historical cohort classifies 2026-02-15 as RECENT (DAY)');
    assert(cUnknown.cohort === 'UNKNOWN_DATE' && cUnknown.precision === 'UNKNOWN', 'Missing date stays UNKNOWN_DATE');

    const baseRec = {
      id: 'c1',
      customerName: 'Historical Buyer',
      city: 'Chennai',
      customerStatus: 'ACTIVE',
      verificationStatus: 'VERIFIED',
      createdAt: '2026-12-10T00:00:00Z',
      lastInteractionAt: null as string | null,
      purchaseCount: 0,
      earliestPurchaseDate: null as string | null,
      latestPurchaseDate: null as string | null,
      totalPurchaseValue: 0,
      projectCount: 0,
      openFollowupsCount: 0,
      overdueFollowupsCount: 0,
      assignedToUserId: null,
      hasPhone: true,
      hasEmail: true,
      openIssuesCount: 0,
      sourceCoverageCount: 1,
      consentStatus: 'OPTED_IN' as string | null,
      isSuppressed: false,
    };

    assert(classifyPhase2Lifecycle(baseRec, 60, refNow).lifecycleClass === 'NEW', 'Lifecycle classifies fresh contact as NEW');
    assert(classifyPhase2Lifecycle({ ...baseRec, lastInteractionAt: '2026-12-15T00:00:00Z' }, 60, refNow).lifecycleClass === 'ACTIVE', 'Lifecycle classifies recently engaged contact as ACTIVE');
    assert(classifyPhase2Lifecycle({ ...baseRec, purchaseCount: 2, earliestPurchaseDate: '2021-04', latestPurchaseDate: '2026-11-01' }, 60, refNow).lifecycleClass === 'RETURNING', 'Lifecycle classifies repeat buyer as RETURNING');
    assert(classifyPhase2Lifecycle({ ...baseRec, purchaseCount: 1, earliestPurchaseDate: '2018-05', latestPurchaseDate: '2018-05' }, 60, refNow).lifecycleClass === 'LONG_TERM', 'Lifecycle classifies 2018 buyer as LONG_TERM');
    assert(classifyPhase2Lifecycle({ ...baseRec, overdueFollowupsCount: 1 }, 60, refNow).lifecycleClass === 'AT_RISK', 'Lifecycle classifies overdue follow-up customer as AT_RISK');
    assert(classifyPhase2Lifecycle({ ...baseRec, lastInteractionAt: '2026-05-01T00:00:00Z' }, 60, refNow).lifecycleClass === 'INACTIVE', 'Lifecycle classifies stale contact as INACTIVE');

    const attnSuppressed = evaluateCustomerAttentionItem({ ...baseRec, overdueFollowupsCount: 1, isSuppressed: true }, 60, refNow);
    assert(
      attnSuppressed.needsAttention && attnSuppressed.priority === 'HIGH' && attnSuppressed.canContact === false && attnSuppressed.communicationPermission === 'SUPPRESSED',
      'Explainable attention item surfaces HIGH priority while enforcing SUPPRESSED communication permission'
    );

    // Extended Customer 360 Timeline: includes CONNECT_INTERACTION & CAMPAIGN_INTERACTION, excludes INTERNAL_NOTE!
    const tl = buildUnifiedRelationshipTimeline({
      customer: { id: 'c_tl', customer_name: 'Timeline Buyer', created_at: '2026-01-01T00:00:00Z' },
      purchases: [],
      enquiries: [],
      activities: [],
      followups: [],
      lifecycleEvents: [],
      communications: [],
      consents: [],
      connectInteractions: [
        { id: 'cm1', body_text: 'Customer asked about plot size', sender_type: 'CUSTOMER', visibility: 'PUBLIC', channel_type: 'PORTAL_CHAT', created_at: '2026-12-16T10:00:00Z' },
        { id: 'cm2', body_text: 'SECRET_INTERNAL_STAFF_NOTE', sender_type: 'STAFF', visibility: 'INTERNAL_NOTE', channel_type: 'PORTAL_CHAT', created_at: '2026-12-16T11:00:00Z' },
      ],
      campaignInteractions: [
        { id: 'ci1', channel_type: 'WHATSAPP_OFFICIAL', state: 'DELIVERED', campaign_name: 'Diya Gardens Launch', created_at: '2026-12-15T09:00:00Z' },
      ],
    });
    assert(
      tl.events.some(e => e.eventType === 'CONNECT_INTERACTION') &&
        tl.events.some(e => e.eventType === 'CAMPAIGN_INTERACTION') &&
        !tl.events.some(e => e.description.includes('SECRET_INTERNAL_STAFF_NOTE')),
      'Customer 360 timeline integrates VIYAAN CONNECT & Campaign events while excluding INTERNAL_NOTE'
    );

    // Live SQL-backed Phase 2 Retention Summary & Paginated Attention Queue HTTP endpoints
    const sumRes = await fetch(`${base}/api/crm/retention/phase2/summary`, { headers: ownerHeaders });
    const sumJson: any = await sumRes.json();
    assert(
      sumRes.status === 200 && sumJson.success && sumJson.summary.computedVia === 'sqlite-sql' && sumJson.summary.totalCustomers === 0,
      'GET /api/crm/retention/phase2/summary computes SQL-aggregated KPIs cleanly on empty workspace'
    );

    const qRes = await fetch(`${base}/api/crm/retention/phase2/attention-queue?limit=10&offset=0`, { headers: ownerHeaders });
    const qJson: any = await qRes.json();
    assert(
      qRes.status === 200 && qJson.success && Array.isArray(qJson.items) && qJson.total === 0,
      'GET /api/crm/retention/phase2/attention-queue returns paginated SQL response cleanly'
    );
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
}
