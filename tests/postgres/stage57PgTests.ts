import crypto from 'crypto';
import { withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { aiBiRepository } from '../../server/repositories/aiBiRepository.ts';
import { customerRepository } from '../../server/repositories/customerRepository.ts';
import { PermissionKey, TenantContext } from '../../server/services/tenant/types.ts';
import { getUnifiedBusinessAnalytics } from '../../server/services/analytics/unifiedAnalyticsService.ts';
import { generateNextBestActions } from '../../server/services/intelligence/nextBestActionEngine.ts';

const ALL_PERMS: readonly PermissionKey[] = Object.freeze([
  'org:read',
  'org:manage',
  'members:read',
  'members:manage',
  'roles:read',
  'roles:manage',
  'projects:read',
  'projects:write',
  'properties:read',
  'properties:write',
  'imports:apply',
  'drafts:publish',
  'audit:read',
]);

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(`Stage 5.7 PG assertion failed: ${msg}`);
}

export async function runStage57PgTests() {
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const slugA = `s57-pg-a-${orgA.slice(0, 8)}`;
  const slugB = `s57-pg-b-${orgB.slice(0, 8)}`;

  const ctxA: TenantContext = {
    source: 'staff',
    organizationId: orgA,
    membershipId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    roleKeys: Object.freeze(['OWNER']),
    permissions: ALL_PERMS,
    membershipVersion: 1,
    requestId: crypto.randomUUID(),
  };
  const ctxB: TenantContext = {
    ...ctxA,
    organizationId: orgB,
    membershipId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
  };

  try {
    await withPostgresTransaction({}, async db => {
      await db.query(
        `INSERT INTO organizations (id, slug, display_name, status) VALUES ($1, $2, 'Stage 5.7 PG Org A', 'ACTIVE'), ($3, $4, 'Stage 5.7 PG Org B', 'ACTIVE')`,
        [orgA, slugA, orgB, slugB]
      );
    });

    // 1. Verify migration 0019 column & RLS-isolated persistence on organization_ai_settings
    await aiBiRepository.updateAiSettings(ctxA, {
      piiPolicy: 'BLOCK_EXTERNAL_IF_PII',
      enabledModules: {
        dataIntelligence: true,
        customerIntelligence: true,
        realEstateIntelligence: true,
        campaignStudio: true,
        communicationExecution: false,
        businessAnalytics: true,
        nextBestActions: true,
      },
    });
    const cfgA = await aiBiRepository.getAiSettings(ctxA);
    const cfgB = await aiBiRepository.getAiSettings(ctxB);
    assert(cfgA.piiPolicy === 'BLOCK_EXTERNAL_IF_PII', 'Org A piiPolicy persisted in PostgreSQL');
    assert(cfgA.enabledModules?.communicationExecution === false, 'Org A enabledModules persisted in PostgreSQL');
    assert(cfgB.piiPolicy === 'MASK_BEFORE_EXTERNAL_AI', 'Org B cannot see Org A intelligence_config_json under RLS');

    // 2. Verify Customer 360 enrichment + cross-tenant isolation under PostgreSQL RLS
    const custACreated = await customerRepository.createCustomer(ctxA, {
      customerName: 'PG Stage 5.7 Customer',
      city: 'Bengaluru',
      contacts: [{ contactType: 'EMAIL', value: 'pg.s57@example.com', isPrimary: true }],
    });
    const custA = (custACreated as any).customer || custACreated;
    const c360A = await customerRepository.getCustomer360(ctxA, custA.id);
    const c360B = await customerRepository.getCustomer360(ctxB, custA.id);
    assert(c360A !== null && Array.isArray(c360A.matchingHistory) && Array.isArray(c360A.campaignParticipation), 'Org A Customer 360 returns matchingHistory and campaignParticipation');
    assert(c360B === null, 'Org B cannot read Org A Customer 360 under PostgreSQL RLS');

    // 3. Verify Unified Business Analytics & Next Best Actions under PostgreSQL RLS
    const analyticsA = await getUnifiedBusinessAnalytics(ctxA);
    const analyticsB = await getUnifiedBusinessAnalytics(ctxB);
    assert(analyticsA.customerAnalytics.totalCustomers.value === 1, 'Org A unified analytics sees 1 customer');
    assert(analyticsB.customerAnalytics.totalCustomers.value === 0, 'Org B unified analytics sees 0 customers (RLS isolated)');

    const nbaA = await generateNextBestActions(ctxA);
    assert(nbaA.policyEnabled && typeof nbaA.humanApprovalNotice === 'string', 'Next Best Action engine executes cleanly on PostgreSQL');

    console.log('PASS: Stage 5.7 PostgreSQL migration 0019, RLS tenant isolation, Customer 360 enrichment, Unified Analytics, and Next Best Actions.');
  } finally {
    await withPostgresTransaction({}, async db => {
      await db.query(`DELETE FROM customers WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM audit_logs WHERE organization_id IN ($1, $2)`, [orgA, orgB]);
      await db.query(`DELETE FROM organizations WHERE id IN ($1, $2)`, [orgA, orgB]);
    });
  }
}
