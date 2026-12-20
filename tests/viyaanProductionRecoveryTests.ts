import express from 'express';
import { Server } from 'http';
import fs from 'fs';
import path from 'path';
import { config } from '../server/config.ts';
import {
  assertRestrictedApplicationRole,
  classifyPostgresError,
  getPostgresHealth,
  redactPostgresCredentials,
  resetPostgresHealthCacheForTests,
  resetPostgresPoolForTests,
  validatePostgresConnectionString,
  verifyApplicationDatabaseRole,
  withTenantTransaction,
} from '../server/db/postgres/index.ts';
import { setLocalContext } from '../server/db/postgres/transaction.ts';
import { resolveTenantContextForSubject } from '../server/services/tenant/tenantContextService.ts';
import { validateEnvironment } from '../server/utils/envValidator.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { crmRouter } from '../server/routes/crmApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { intelligenceRouter } from '../server/routes/intelligenceApi.ts';
import { publicRouter } from '../server/routes/publicApi.ts';
import { buildXlsxBufferSync } from '../server/services/ingestion/spreadsheetAdapter.ts';
import { buildSidebarNavGroups } from '../src/components/CRM/AppShell.tsx';

export async function runViyaanProductionRecoveryTests(
  assert: (condition: boolean, testName: string, details?: any) => void
) {
  console.log('\n[TEST GROUP 53] VIYAAN CONNECT Production Recovery, PostgreSQL Security & Multi-Tenant Property Suite');

  // =========================================================================
  // 1. PostgreSQL Connection String Validation, Invalid URL & TLS Security
  // =========================================================================
  const validPooler = validatePostgresConnectionString(
    'postgresql://nova_app.weugedcvifnikfmrkvyh:SafePass%402026@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=verify-full',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    validPooler.valid &&
      validPooler.metadata.host === 'aws-1-eu-west-1.pooler.supabase.com' &&
      validPooler.metadata.port === 5432 &&
      validPooler.metadata.database === 'postgres' &&
      validPooler.metadata.username === 'nova_app.weugedcvifnikfmrkvyh' &&
      validPooler.metadata.isSupabasePooler &&
      validPooler.warnings.length === 0 &&
      !JSON.stringify(validPooler.metadata).includes('SafePass'),
    'Valid Supabase Session Pooler URI validates cleanly with zero password exposure in metadata'
  );

  const missingRefWarn = validatePostgresConnectionString(
    'postgresql://nova_app:SafePass%402026@aws-1-eu-west-1.pooler.supabase.com:5432/postgres',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    missingRefWarn.valid && missingRefWarn.warnings.some(w => w.includes('<project_ref>')),
    'Supabase Session Pooler username missing .<project_ref> produces an actionable warning'
  );

  const quotedUrl = validatePostgresConnectionString(
    '"postgresql://nova_app.ref:pass@aws-1-eu-west-1.pooler.supabase.com:5432/postgres"',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(!quotedUrl.valid && quotedUrl.code === 'QUOTED_CONNECTION_URL', 'Rejects quoted DATABASE_APP_URL with QUOTED_CONNECTION_URL');

  const prefixedUrl = validatePostgresConnectionString(
    'DATABASE_APP_URL=postgresql://nova_app.ref:pass@aws-1-eu-west-1.pooler.supabase.com:5432/postgres',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(!prefixedUrl.valid && prefixedUrl.code === 'PREFIXED_CONNECTION_URL', 'Rejects KEY=-prefixed DATABASE_APP_URL with PREFIXED_CONNECTION_URL');

  const bracketPlaceholder = validatePostgresConnectionString(
    'postgresql://nova_app.ref:[YOUR-PASSWORD]@aws-1-eu-west-1.pooler.supabase.com:5432/postgres',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    !bracketPlaceholder.valid && bracketPlaceholder.code === 'UNENCODED_OR_PLACEHOLDER_PASSWORD',
    'Rejects unreplaced [YOUR-PASSWORD] placeholder brackets'
  );

  const unencodedAtSafe = validatePostgresConnectionString(
    'postgresql://nova_app.ref:p@ss@aws-1-eu-west-1.pooler.supabase.com:5432/postgres',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    unencodedAtSafe.valid &&
      unencodedAtSafe.parsed?.password === 'p@ss' &&
      unencodedAtSafe.parsed?.host === 'aws-1-eu-west-1.pooler.supabase.com' &&
      unencodedAtSafe.warnings.some(w => w.includes('%40')) &&
      !JSON.stringify(unencodedAtSafe.metadata).includes('p@ss'),
    'Parses WHATWG-valid unencoded @ password cleanly with portability warning and zero password exposure'
  );

  const malformedUrl = validatePostgresConnectionString(
    'postgresql://nova_app.ref:my#secret@aws-1-eu-west-1.pooler.supabase.com:5432/postgres',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    !malformedUrl.valid &&
      malformedUrl.code === 'INVALID_CONNECTION_URL' &&
      !String(malformedUrl.error || '').includes('my#secret'),
    'Rejects unencoded # causing Invalid URL without leaking credentials'
  );

  const insecureSsl = validatePostgresConnectionString(
    'postgresql://nova_app.ref:pass@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=disable',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    !insecureSsl.valid && insecureSsl.code === 'INSECURE_SSL_OVERRIDE',
    'Blocks sslmode=disable override when DATABASE_SSL=true'
  );

  const noVerifySsl = validatePostgresConnectionString(
    'postgresql://nova_app.ref:pass@aws-1-eu-west-1.pooler.supabase.com:5432/postgres?sslmode=no-verify',
    'DATABASE_APP_URL',
    { requireSsl: true }
  );
  assert(
    !noVerifySsl.valid && noVerifySsl.code === 'INSECURE_SSL_OVERRIDE',
    'Blocks sslmode=no-verify override when DATABASE_SSL=true'
  );

  // Error classifier & credential redaction
  const tlsErr = classifyPostgresError(Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }));
  assert(tlsErr.code === 'TLS_CERTIFICATE_ERROR', 'Classifies TLS certificate failures cleanly');

  const poolerErr = classifyPostgresError(new Error('Tenant or user not found'));
  assert(poolerErr.code === 'POOLER_TENANT_OR_USER_NOT_FOUND', 'Classifies Supabase pooler tenant/user mismatch cleanly');

  const redacted = redactPostgresCredentials('Failed connecting postgresql://nova_app.ref:SuperSecret123@host:5432/postgres');
  assert(!redacted.includes('SuperSecret123') && redacted.includes('***REDACTED***'), 'Redacts embedded connection string passwords');

  // Restricted application role verification (using isolated mock client — zero production DB queries)
  const restrictedMockClient = {
    query: async () => ({ rows: [{ role_name: 'nova_app', is_superuser: false, bypass_rls: false }] }),
    release: () => undefined,
  } as any;
  const restrictedStatus = await verifyApplicationDatabaseRole(restrictedMockClient);
  assert(
    restrictedStatus.roleName === 'nova_app' && restrictedStatus.isRestricted === true,
    'verifyApplicationDatabaseRole accepts restricted NOBYPASSRLS nova_app role'
  );

  const superuserMockClient = {
    query: async () => ({ rows: [{ role_name: 'postgres', is_superuser: true, bypass_rls: true }] }),
    release: () => undefined,
  } as any;
  let superuserBlocked = false;
  try {
    await assertRestrictedApplicationRole(superuserMockClient);
  } catch (err: any) {
    superuserBlocked = err?.code === 'ROLE_VIOLATION';
  }
  assert(superuserBlocked, 'assertRestrictedApplicationRole refuses privileged superuser/BYPASSRLS role');

  // Production environment validator rejects invalid URL & reports health failure cleanly without SQLite fallback
  const savedNodeEnv = config.nodeEnv;
  const savedJwt = config.jwtSecret;
  const savedCors = [...config.corsOrigins];
  const savedPg = { ...config.postgres };
  const prevPgEnabled = process.env.POSTGRES_ENABLED;
  const prevAppUrl = process.env.DATABASE_APP_URL;
  const prevSsl = process.env.DATABASE_SSL;
  try {
    (config as any).nodeEnv = 'production';
    (config as any).jwtSecret = 'test-prod-jwt-secret-must-be-at-least-32-bytes';
    (config as any).corsOrigins = ['https://nova-property-explorer.onrender.com'];
    config.postgres.enabled = true;
    config.postgres.ssl = true;
    config.postgres.appDatabaseUrl = 'postgresql://nova_app.ref:[BAD]@aws-1-eu-west-1.pooler.supabase.com:5432/postgres';
    process.env.POSTGRES_ENABLED = 'true';
    process.env.DATABASE_SSL = 'true';
    process.env.DATABASE_APP_URL = 'postgresql://nova_app.ref:[BAD]@aws-1-eu-west-1.pooler.supabase.com:5432/postgres';
    resetPostgresHealthCacheForTests();

    const envCheck = validateEnvironment();
    assert(
      !envCheck.isValid && envCheck.errors.some(e => e.includes('placeholder')),
      'validateEnvironment fails fast in production on invalid PostgreSQL connection URL'
    );

    const healthFail = await getPostgresHealth({ bypassCache: true });
    assert(
      healthFail.configured === true &&
        healthFail.healthy === false &&
        healthFail.diagnosticCode === 'UNENCODED_OR_PLACEHOLDER_PASSWORD',
      'getPostgresHealth returns structured diagnosticCode on invalid URL without crashing'
    );
  } finally {
    (config as any).nodeEnv = savedNodeEnv;
    (config as any).jwtSecret = savedJwt;
    (config as any).corsOrigins = savedCors;
    Object.assign(config.postgres, savedPg);
    if (prevPgEnabled === undefined) delete process.env.POSTGRES_ENABLED;
    else process.env.POSTGRES_ENABLED = prevPgEnabled;
    if (prevAppUrl === undefined) delete process.env.DATABASE_APP_URL;
    else process.env.DATABASE_APP_URL = prevAppUrl;
    if (prevSsl === undefined) delete process.env.DATABASE_SSL;
    else process.env.DATABASE_SSL = prevSsl;
    resetPostgresHealthCacheForTests();
    await resetPostgresPoolForTests();
  }

  // =========================================================================
  // 2. RLS Policy & Transaction Context Guard Verification
  // =========================================================================
  const mig0004 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/postgres/migrations/0004_postgresql_rls_policies.sql'),
    'utf8'
  );
  const mig0040 = fs.readFileSync(
    path.resolve(process.cwd(), 'server/db/postgres/migrations/0040_rls_hardening_and_resolvers.sql'),
    'utf8'
  );
  assert(
    mig0004.includes('ALTER TABLE projects FORCE ROW LEVEL SECURITY') &&
      mig0004.includes('ALTER TABLE properties FORCE ROW LEVEL SECURITY') &&
      mig0004.includes('ALTER TABLE layouts FORCE ROW LEVEL SECURITY') &&
      mig0040.includes('FORCE ROW LEVEL SECURITY'),
    'PostgreSQL migrations enforce FORCE ROW LEVEL SECURITY across projects, properties, layouts, and tenant tables'
  );

  let invalidTxRejected = false;
  try {
    await withTenantTransaction({ organizationId: 'not-a-uuid', userId: 'bad', membershipId: 'bad' } as any, async () => true);
  } catch {
    invalidTxRejected = true;
  }
  assert(invalidTxRejected, 'withTenantTransaction rejects invalid/non-UUID tenant context before acquiring connection');

  // Verify PostgreSQL round-trip optimizations (1 batched set_config query & 1 joined tenantContext query)
  const gucCalls: Array<{ sql: string; values: readonly unknown[] }> = [];
  await setLocalContext(
    {
      query: async (sql: string, values?: readonly unknown[]) => {
        gucCalls.push({ sql, values: values || [] });
        return { rows: [], rowCount: 1 };
      },
    } as any,
    {
      organizationId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      membershipId: '33333333-3333-4333-8333-333333333333',
      requestId: '44444444-4444-4444-8444-444444444444',
    }
  );
  assert(
    gucCalls.length === 1 &&
      gucCalls[0].values.includes('app.organization_id') &&
      gucCalls[0].values.includes('app.current_organization_id') &&
      gucCalls[0].values.includes('app.request_id'),
    `setLocalContext batches all 6 RLS session GUCs into 1 single SQL round trip (executed=${gucCalls.length})`
  );

  const tcQueries: string[] = [];
  const mockOrgUuid = '11111111-1111-4111-8111-111111111111';
  const mockUserUuid = '22222222-2222-4222-8222-222222222222';
  const mockMemUuid = '33333333-3333-4333-8333-333333333333';
  const resolvedPgCtx = await resolveTenantContextForSubject(
    {
      authSubject: 'owner@test.local',
      organizationId: mockOrgUuid,
      requestId: '44444444-4444-4444-8444-444444444444',
    },
    {
      query: async (sql: string) => {
        tcQueries.push(sql);
        return {
          rows: [
            {
              user_id: mockUserUuid,
              user_active: true,
              organization_id: mockOrgUuid,
              org_status: 'ACTIVE',
              membership_id: mockMemUuid,
              mem_status: 'ACTIVE',
              mem_version: 2,
              role_keys: ['OWNER'],
              permissions: ['projects:read', 'properties:read', 'properties:write'],
            },
          ],
          rowCount: 1,
        };
      },
    } as any
  );
  assert(
    tcQueries.length === 1 &&
      resolvedPgCtx.organizationId === mockOrgUuid &&
      resolvedPgCtx.roleKeys.includes('OWNER') &&
      resolvedPgCtx.permissions.includes('properties:write'),
    `resolveTenantContextForSubject resolves user + org + membership + permissions in 1 single SQL query (executed=${tcQueries.length})`
  );

  // =========================================================================
  // 3. Navigation Permissions, Unified 12-Item Sidebar & 7-Tab Properties Verification
  // =========================================================================
  const realEstateAdminNav = buildSidebarNavGroups({
    propertiesEnabled: true,
    canManageTeam: true,
    projectCount: 3,
  });
  const realEstateAdminLabels = realEstateAdminNav.flatMap(g => g.items.map(i => i.label));
  assert(
    realEstateAdminLabels.length === 16 &&
      realEstateAdminLabels.includes('Overview') &&
      realEstateAdminLabels.includes('Properties') &&
      !realEstateAdminLabels.includes('Projects') &&
      !realEstateAdminLabels.includes('Plot Inventory') &&
      realEstateAdminLabels.includes('Customers') &&
      realEstateAdminLabels.includes('Customer Intelligence') &&
      realEstateAdminLabels.includes('Purchases') &&
      realEstateAdminLabels.includes('Communication Center') &&
      realEstateAdminLabels.includes('Follow-ups') &&
      realEstateAdminLabels.includes('Campaigns') &&
      realEstateAdminLabels.includes('Notifications') &&
      realEstateAdminLabels.includes('Data Hub') &&
      realEstateAdminLabels.includes('AI Assistant') &&
      realEstateAdminLabels.includes('Analytics') &&
      realEstateAdminLabels.includes('Integrations') &&
      realEstateAdminLabels.includes('Documentation') &&
      realEstateAdminLabels.includes('Team & Permissions') &&
      realEstateAdminLabels.includes('Settings'),
    `Real-estate admin sees unified 16-item enterprise sidebar (all 10 top-level destinations + preserved modules; standalone Projects & Plot Inventory removed, got ${realEstateAdminLabels.length})`
  );

  const nonAdminLabels = buildSidebarNavGroups({ propertiesEnabled: true, canManageTeam: false }).flatMap(g =>
    g.items.map(i => i.label)
  );
  assert(
    nonAdminLabels.includes('Properties') && !nonAdminLabels.includes('Team & Permissions'),
    'Non-admin real-estate user sees Properties but not Team & Permissions'
  );

  const nonRealEstateLabels = buildSidebarNavGroups({ propertiesEnabled: false, canManageTeam: true }).flatMap(g =>
    g.items.map(i => i.label)
  );
  assert(
    !nonRealEstateLabels.includes('Properties') &&
      !nonRealEstateLabels.includes('Projects') &&
      !nonRealEstateLabels.includes('Plot Inventory'),
    'Non-real-estate tenant does not see real-estate property entries when propertiesEnabled=false'
  );

  const crmDashSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/views/CrmDashboardView.tsx'), 'utf8');
  const explorerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/CRM/TenantPlotExplorerWorkspace.tsx'), 'utf8');
  assert(
    crmDashSrc.includes('IMPORT PROPERTIES FROM EXCEL') &&
      crmDashSrc.includes('Property Directory') &&
      crmDashSrc.includes('Projects & Layouts') &&
      crmDashSrc.includes('Plot Explorer') &&
      crmDashSrc.includes('Plot Inventory') &&
      crmDashSrc.includes('Excel Import') &&
      crmDashSrc.includes('Property Matching') &&
      crmDashSrc.includes('Property Analytics'),
    'Unified Properties workspace exposes prominent IMPORT PROPERTIES FROM EXCEL CTA and all 7 internal sections'
  );
  assert(
    explorerSrc.includes('PropertyComparisonModal') &&
      explorerSrc.includes('sectionFilter') &&
      explorerSrc.includes('minArea') &&
      explorerSrc.includes('maxArea') &&
      explorerSrc.includes('layoutAnalysis'),
    'Restored TenantPlotExplorerWorkspace preserves comparison modal, section filter, area range filters, and layout intelligence'
  );

  // =========================================================================
  // 4. Multi-Tenant End-to-End API Tests (Org A vs Org B + Onboarding + CRUD + Import + Relationships + RBAC)
  // =========================================================================
  const app = express();
  app.use(express.json());
  app.use('/api/public', publicRouter);
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/intelligence', intelligenceRouter);
  app.use('/api/crm', crmRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const suffix = Date.now().toString(36);

    // 4a. Onboard Organization A (Real Estate) with custom slug
    const slugA = `horizon-realty-${suffix}`;
    const resA = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Horizon Realty ${suffix}`,
        organizationSlug: slugA,
        businessCategory: 'real_estate',
        businessEmail: `ops@${slugA}.test`,
        contactPhone: '+919840011111',
        country: 'India',
        account: {
          displayName: 'Horizon Owner',
          email: `owner.${suffix}@horizon.test`,
          password: 'StrongPassword123!',
        },
      }),
    });
    const dataA = (await resA.json()) as any;
    assert(resA.status === 201 && dataA.organization?.slug === slugA, 'Organization A onboards with custom unique slug');

    // Duplicate slug MUST be rejected with 409
    const dupSlugRes = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: 'Duplicate Slug Realty',
        organizationSlug: slugA,
        businessCategory: 'real_estate',
        account: {
          displayName: 'Dup Owner',
          email: `dup.${suffix}@horizon.test`,
          password: 'StrongPassword123!',
        },
      }),
    });
    assert(dupSlugRes.status === 409, 'Onboarding rejects duplicate organization slug with HTTP 409');

    // Onboard Organization B (Real Estate)
    const slugB = `apex-estates-${suffix}`;
    const resB = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Apex Estates ${suffix}`,
        organizationSlug: slugB,
        businessCategory: 'real_estate',
        account: {
          displayName: 'Apex Owner',
          email: `owner.${suffix}@apex.test`,
          password: 'StrongPassword123!',
        },
      }),
    });
    const dataB = (await resB.json()) as any;
    assert(resB.status === 201 && dataB.organization?.slug === slugB, 'Organization B onboards independently');

    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;
    const tokenB = dataB.token as string;
    const orgBId = dataB.organization.id as string;
    const headersA = { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const headersB = { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' };

    // 4b. Verify BOTH non-Nova real estate orgs receive full Property Management & Plot Explorer entitlement
    const cfgA = (await (await fetch(`${base}/api/saas/workspaces/${orgAId}/config`, { headers: headersA })).json()) as any;
    const cfgB = (await (await fetch(`${base}/api/saas/workspaces/${orgBId}/config`, { headers: headersB })).json()) as any;
    assert(
      cfgA.applicationProfile?.propertiesEnabled === true &&
        cfgA.applicationProfile?.plotExplorerEnabled === true &&
        cfgA.applicationProfile?.isNovaTenant === false &&
        Array.isArray(cfgA.settings?.enabledModules) &&
        cfgA.settings.enabledModules.includes('plot_explorer'),
      'Organization A receives tenant-scoped Properties & Plot Explorer entitlement without NOVA branding'
    );
    assert(
      cfgB.applicationProfile?.propertiesEnabled === true &&
        cfgB.applicationProfile?.plotExplorerEnabled === true &&
        cfgB.applicationProfile?.isNovaTenant === false,
      'Organization B receives independent Properties & Plot Explorer entitlement'
    );

    // 4c. Project CRUD for Org A and Org B
    const projARes = (await (
      await fetch(`${base}/api/crm/projects`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ name: 'Horizon Meadows', project_type: 'PLOT', location: 'OMR', city: 'Chennai' }),
      })
    ).json()) as any;
    const projAId = projARes.project?.id as string;
    assert(Boolean(projAId), 'Organization A creates its own project');

    const projBRes = (await (
      await fetch(`${base}/api/crm/projects`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({ name: 'Apex Enclave', project_type: 'PLOT', location: 'Saravanampatti', city: 'Coimbatore' }),
      })
    ).json()) as any;
    const projBId = projBRes.project?.id as string;
    assert(Boolean(projBId), 'Organization B creates its own project');

    // 4d. Plot/Property CRUD, Search, Filter, Archive & Restore
    const propARes = (await (
      await fetch(`${base}/api/crm/properties`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          project_id: projAId,
          property_type: 'PLOT',
          property_number: 'A-101',
          status: 'AVAILABLE',
          facing: 'East',
          area_sqft: 1500,
          price: 4500000,
          section_or_phase: 'Phase 1',
        }),
      })
    ).json()) as any;
    const propAId = propARes.property?.id as string;
    assert(Boolean(propAId) && propARes.property?.price === 4500000, 'Organization A creates Plot A-101 with pricing and dimensions');

    const propBRes = (await (
      await fetch(`${base}/api/crm/properties`, {
        method: 'POST',
        headers: headersB,
        body: JSON.stringify({
          project_id: projBId,
          property_type: 'PLOT',
          property_number: 'B-201',
          status: 'AVAILABLE',
          facing: 'North',
          area_sqft: 1200,
          price: 3000000,
          section_or_phase: 'Block B',
        }),
      })
    ).json()) as any;
    const propBId = propBRes.property?.id as string;
    assert(Boolean(propBId), 'Organization B creates Plot B-201');

    // Edit Plot A-101
    const editARes = await fetch(`${base}/api/crm/properties/${propAId}`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ price: 4800000, facing: 'North East' }),
    });
    const editAData = (await editARes.json()) as any;
    assert(editARes.ok && editAData.property?.price === 4800000, 'Organization A updates Plot A-101 attributes');

    // Search & filter properties in Org A
    const searchARes = (await (
      await fetch(`${base}/api/crm/properties?projectId=${projAId}&facing=North&minArea=1400&search=A-101`, {
        headers: headersA,
      })
    ).json()) as any;
    assert(searchARes.properties?.length === 1 && searchARes.properties[0].id === propAId, 'Property search and advanced filters return matching plot');

    // Archive & Restore Plot A-101
    const archRes = await fetch(`${base}/api/crm/properties/${propAId}/archive`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ reason: 'Temporary hold for verification' }),
    });
    assert(archRes.ok, 'Organization A archives Plot A-101');
    const afterArch = (await (
      await fetch(`${base}/api/crm/properties?projectId=${projAId}`, { headers: headersA })
    ).json()) as any;
    assert(afterArch.properties?.length === 0, 'Archived property is excluded from active inventory listing');

    const restoreRes = await fetch(`${base}/api/crm/properties/${propAId}/restore`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ reason: 'Verification complete' }),
    });
    assert(restoreRes.ok, 'Organization A restores archived Plot A-101');
    const afterRestore = (await (
      await fetch(`${base}/api/crm/properties?projectId=${projAId}`, { headers: headersA })
    ).json()) as any;
    assert(afterRestore.properties?.length === 1, 'Restored property reappears in active inventory');

    // 4e. Excel Template Download + CSV & XLSX Property Import (Mapping, Pricing, Duplicate Policy, Rollback, History & Error Report)
    const tmplRes = await fetch(`${base}/api/crm/excel/template`, { headers: headersA });
    const tmplBuf = Buffer.from(await tmplRes.arrayBuffer());
    assert(
      tmplRes.status === 200 && tmplBuf.length > 200 && tmplBuf[0] === 0x50 && tmplBuf[1] === 0x4b,
      'GET /api/crm/excel/template returns downloadable .xlsx template workbook'
    );

    const xlsxBuf = buildXlsxBufferSync([
      {
        name: 'Plots',
        rows: [
          ['Plot No', 'Layout Name', 'Length', 'Width', 'Facing', 'Price Per Sq.ft', 'Availability'],
          ['A-102', 'Phase 1', 60, 30, 'East', 3000, 'AVAILABLE'],
          ['A-102', 'Phase 1', 60, 30, 'East', 3000, 'AVAILABLE'], // duplicate in file
          ['A-103', 'Phase 2', 40, 40, 'West', 2800, 'BOOKED'],
        ],
      },
    ]);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(xlsxBuf)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'horizon_plots.xlsx');
    form.append('projectId', projAId);
    form.append('sheetName', 'Plots');
    const prevRes = await fetch(`${base}/api/crm/excel/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      body: form,
    });
    const prevData = (await prevRes.json()) as any;
    const rowA102 = (prevData.preview?.rows || []).find((r: any) => r.propertyNumber === 'A-102' && r.changeType === 'NEW');
    assert(
      prevRes.ok &&
        prevData.preview?.summary?.newCount === 2 &&
        prevData.preview?.summary?.duplicateCount >= 1 &&
        rowA102?.areaSqft === 1800 &&
        rowA102?.price === 5400000 &&
        rowA102?.sectionOrPhase === 'Phase 1',
      'Excel import preview auto-maps Length x Width -> Area (1800), Price/Sq.ft -> Price (5400000), Layout Name, and detects duplicates'
    );
    const applyRes = await fetch(`${base}/api/crm/excel/apply`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ importId: prevData.preview.importId, skipInvalid: true, duplicatePolicy: 'IMPORT_NEW_ONLY' }),
    });
    const applyData = (await applyRes.json()) as any;
    assert(
      applyRes.ok && applyData.createdCount === 2 && applyData.appliedCount === 2,
      'Property Excel import persists 2 new plots cleanly with structured createdCount/updatedCount/skippedCount'
    );

    // CSV upload + Duplicate Policy SKIP (existing A-102 must NOT be overwritten) + CSV new plot A-104
    const csvContent = [
      'Plot Number,Layout Name,Area Sq.ft,Facing,Price,Availability',
      'A-102,Phase 1,1800,East,9999999,SOLD',
      'A-104,Phase 2,1500,North,4200000,AVAILABLE',
    ].join('\n');
    const csvSheetsForm = new FormData();
    csvSheetsForm.append('file', new Blob([csvContent], { type: 'text/csv' }), 'horizon_plots.csv');
    const csvSheetsRes = (await (
      await fetch(`${base}/api/crm/excel/sheets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
        body: csvSheetsForm,
      })
    ).json()) as any;
    assert(
      Array.isArray(csvSheetsRes.sheets) && csvSheetsRes.sheets.length === 1,
      'POST /api/crm/excel/sheets accepts .csv files seamlessly'
    );

    const csvPrevForm = new FormData();
    csvPrevForm.append('file', new Blob([csvContent], { type: 'text/csv' }), 'horizon_plots.csv');
    csvPrevForm.append('projectId', projAId);
    csvPrevForm.append('sheetName', csvSheetsRes.sheets[0]);
    const csvPrevData = (await (
      await fetch(`${base}/api/crm/excel/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
        body: csvPrevForm,
      })
    ).json()) as any;
    const csvApplySkip = (await (
      await fetch(`${base}/api/crm/excel/apply`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ importId: csvPrevData.preview.importId, duplicatePolicy: 'SKIP' }),
      })
    ).json()) as any;
    const afterCsvSkip = (await (
      await fetch(`${base}/api/crm/properties?projectId=${projAId}`, { headers: headersA })
    ).json()) as any;
    const plotA102AfterSkip = (afterCsvSkip.properties || []).find((p: any) => p.property_number === 'A-102');
    const plotA104AfterSkip = (afterCsvSkip.properties || []).find((p: any) => p.property_number === 'A-104');
    assert(
      csvApplySkip.createdCount === 1 &&
        csvApplySkip.skippedCount >= 1 &&
        plotA102AfterSkip?.status === 'AVAILABLE' &&
        plotA104AfterSkip?.price === 4200000,
      'CSV import with duplicatePolicy=SKIP creates new plot A-104 (₹42L) while preserving existing plot A-102 untouched'
    );

    // Import Rollback on invalid row when skipInvalid=false
    const badCsv = 'Plot Number,Area Sq.ft,Availability\nA-901,1200,AVAILABLE\nA-902,1200,Clubhouse\n';
    const badForm = new FormData();
    badForm.append('file', new Blob([badCsv], { type: 'text/csv' }), 'bad_batch.csv');
    badForm.append('projectId', projAId);
    badForm.append('sheetName', 'CSV');
    const badPrev = (await (
      await fetch(`${base}/api/crm/excel/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
        body: badForm,
      })
    ).json()) as any;
    const badApplyRes = await fetch(`${base}/api/crm/excel/apply`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ importId: badPrev.preview.importId, skipInvalid: false }),
    });
    const afterBadApply = (await (
      await fetch(`${base}/api/crm/properties?projectId=${projAId}`, { headers: headersA })
    ).json()) as any;
    assert(
      badApplyRes.status === 400 && !(afterBadApply.properties || []).some((p: any) => p.property_number === 'A-901'),
      'Import aborts & rolls back atomically on invalid status row when skipInvalid=false (A-901 not persisted)'
    );

    // Import history + downloadable error report CSV + tenant isolation
    const histA = (await (await fetch(`${base}/api/crm/excel/history?projectId=${projAId}`, { headers: headersA })).json()) as any;
    const histB = (await (await fetch(`${base}/api/crm/excel/history`, { headers: headersB })).json()) as any;
    const errCsvA = await fetch(`${base}/api/crm/excel/imports/${badPrev.preview.importId}/errors.csv`, { headers: headersA });
    const errCsvAText = await errCsvA.text();
    const errCsvB = await fetch(`${base}/api/crm/excel/imports/${badPrev.preview.importId}/errors.csv`, { headers: headersB });
    assert(
      Array.isArray(histA.imports) &&
        histA.imports.length >= 2 &&
        Array.isArray(histB.imports) &&
        histB.imports.length === 0 &&
        errCsvA.status === 200 &&
        errCsvAText.includes('A-902') &&
        errCsvB.status === 404,
      'Property import history & error report CSV work for Org A and are strictly isolated from Org B (404)'
    );

    // 4f. Customer-Property Relationships (Customer + Preferences + Purchase linked to Plot A-101)
    const custARes = (await (
      await fetch(`${base}/api/crm/customers`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          customerName: 'Karthik Sundaram',
          city: 'Chennai',
          contacts: [
            { contactType: 'PHONE', value: '+919840022222', isPrimary: true },
            { contactType: 'EMAIL', value: `karthik.${suffix}@buyer.test`, isPrimary: true },
          ],
        }),
      })
    ).json()) as any;
    const custAId = custARes.customer?.id as string;
    assert(Boolean(custAId), 'Organization A creates customer record');

    const prefRes = await fetch(`${base}/api/crm/customers/${custAId}/preferences`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({
        budgetMin: 3500000,
        budgetMax: 5500000,
        preferredAreaMinSqft: 1200,
        preferredAreaMaxSqft: 2000,
        preferredFacing: 'East',
        preferredCities: ['Chennai'],
      }),
    });
    assert(prefRes.ok, 'Customer property preferences (budget, plot size, facing, city) saved');

    const purchRes = await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({
        customerId: custAId,
        projectId: projAId,
        propertyId: propAId,
        propertyNumberRaw: 'A-101',
        amount: 4800000,
        transactionStatus: 'BOOKED',
      }),
    });
    assert(purchRes.ok, 'Customer booking/purchase linked directly to Plot A-101');

    const detailARes = (await (
      await fetch(`${base}/api/crm/intelligence/inventory/${propAId}`, { headers: headersA })
    ).json()) as any;
    assert(
      Array.isArray(detailARes.linkedCustomers) && detailARes.linkedCustomers.length >= 1,
      'Property detail endpoint surfaces linked customer relationship records'
    );

    // Customer 360 full profile + Session restoration + Cross-tenant Customer 360 isolation
    const custListA = (await (await fetch(`${base}/api/crm/customers?limit=25`, { headers: headersA })).json()) as any;
    const c360A = (await (await fetch(`${base}/api/crm/customers/${custAId}`, { headers: headersA })).json()) as any;
    const c360Cross = await fetch(`${base}/api/crm/customers/${custAId}`, { headers: headersB });
    const meRestoreA = (await (await fetch(`${base}/api/saas/auth/me`, { headers: headersA })).json()) as any;
    assert(
      Array.isArray(custListA.customers) &&
        custListA.customers.some((c: any) => c.id === custAId) &&
        c360A.customer?.id === custAId &&
        Array.isArray(c360A.contacts) &&
        c360A.contacts.length >= 2 &&
        Array.isArray(c360A.purchases) &&
        c360A.purchases.length >= 1 &&
        c360A.preferences?.budget_max === 5500000 &&
        c360Cross.status === 404 &&
        meRestoreA.success === true &&
        Array.isArray(meRestoreA.organizations) &&
        meRestoreA.organizations.some((o: any) => o.organizationId === orgAId),
      'Customer listing, full Customer 360 profile, session restoration, and cross-tenant Customer 360 isolation (404) succeed'
    );

    // 4g. STRICT TWO-TENANT ISOLATION VERIFICATION (Org A <-> Org B)
    const listA = (await (await fetch(`${base}/api/crm/properties`, { headers: headersA })).json()) as any;
    const listB = (await (await fetch(`${base}/api/crm/properties`, { headers: headersB })).json()) as any;
    assert(
      listA.properties.every((p: any) => p.project_id === projAId) &&
        !listA.properties.some((p: any) => p.id === propBId),
      'Organization A sees ONLY its own properties and ZERO of Organization B properties'
    );
    assert(
      listB.properties.length === 1 &&
        listB.properties[0].id === propBId &&
        !listB.properties.some((p: any) => p.id === propAId),
      'Organization B sees ONLY its own properties and ZERO of Organization A properties'
    );

    // Cross-tenant spoofed header MUST be denied (403)
    const spoofedHeaderRes = await fetch(`${base}/api/crm/properties`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgBId },
    });
    assert(spoofedHeaderRes.status === 403, 'Frontend-supplied spoofed X-Organization-Id for Organization B is denied (403)');

    // Cross-tenant direct read / update / archive / delete by ID MUST fail (404/403)
    const crossUpdateBbyA = await fetch(`${base}/api/crm/properties/${propBId}`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ price: 1 }),
    });
    assert(crossUpdateBbyA.status === 404 || crossUpdateBbyA.status === 403, 'Organization A cannot update Organization B property');

    const crossArchiveAbyB = await fetch(`${base}/api/crm/properties/${propAId}/archive`, {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ reason: 'Unauthorized attempt' }),
    });
    assert(crossArchiveAbyB.status === 404 || crossArchiveAbyB.status === 403, 'Organization B cannot archive Organization A property');

    const crossProjectDelete = await fetch(`${base}/api/crm/projects/${projAId}`, {
      method: 'DELETE',
      headers: headersB,
    });
    assert(crossProjectDelete.status === 404 || crossProjectDelete.status === 403, 'Organization B cannot delete Organization A project');

    // 4h. API Authorization (RBAC): Invited VIEWER can read properties but CANNOT write or delete
    const invRes = (await (
      await fetch(`${base}/api/saas/workspaces/${orgAId}/invitations`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ email: `viewer.${suffix}@horizon.test`, roleKeys: ['VIEWER'] }),
      })
    ).json()) as any;
    const viewerReg = (await (
      await fetch(`${base}/api/saas/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: 'Horizon Viewer',
          email: `viewer.${suffix}@horizon.test`,
          password: 'ViewerPassword123!',
        }),
      })
    ).json()) as any;
    const acceptRes = await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerReg.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invRes.inviteToken }),
    });
    assert(acceptRes.ok, 'Invited VIEWER accepts team invitation cleanly');

    const viewerHeaders = { Authorization: `Bearer ${viewerReg.token}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const viewerRead = await fetch(`${base}/api/crm/properties?projectId=${projAId}`, { headers: viewerHeaders });
    const viewerWrite = await fetch(`${base}/api/crm/properties`, {
      method: 'POST',
      headers: viewerHeaders,
      body: JSON.stringify({ project_id: projAId, property_type: 'PLOT', property_number: 'A-999' }),
    });
    assert(
      viewerRead.status === 200 && viewerWrite.status === 403,
      'RBAC API authorization allows VIEWER to read properties (200) and blocks property writes (403)'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
