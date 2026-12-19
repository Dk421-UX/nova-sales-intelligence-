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

  // =========================================================================
  // 3. Navigation Permissions & Grouped Sidebar Verification
  // =========================================================================
  const realEstateAdminNav = buildSidebarNavGroups({
    propertiesEnabled: true,
    canManageTeam: true,
    projectCount: 3,
  });
  const realEstateAdminLabels = realEstateAdminNav.flatMap(g => g.items.map(i => i.label));
  assert(
    realEstateAdminLabels.includes('Properties') &&
      realEstateAdminLabels.includes('Projects') &&
      realEstateAdminLabels.includes('Plot Inventory') &&
      realEstateAdminLabels.includes('Customers') &&
      realEstateAdminLabels.includes('Purchases') &&
      realEstateAdminLabels.includes('Communication Center') &&
      realEstateAdminLabels.includes('Follow-ups') &&
      realEstateAdminLabels.includes('Campaigns') &&
      realEstateAdminLabels.includes('Data Hub') &&
      realEstateAdminLabels.includes('AI Assistant') &&
      realEstateAdminLabels.includes('Insights & Analytics') &&
      realEstateAdminLabels.includes('Team & Permissions') &&
      realEstateAdminLabels.includes('Organization Settings'),
    'Real-estate admin sees complete grouped VIYAAN CONNECT navigation including Properties, Projects, and Plot Inventory'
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

    // 4e. Excel Bulk Property Import (Preview + Duplicate Detection + Apply) for Org A
    const xlsxBuf = buildXlsxBufferSync([
      {
        name: 'Plots',
        rows: [
          ['Plot No', 'Sq.Ft', 'Facing', 'Status'],
          ['A-102', 1800, 'East', 'AVAILABLE'],
          ['A-102', 1800, 'East', 'AVAILABLE'], // duplicate in file
          ['A-103', 1600, 'West', 'BOOKED'],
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
    assert(
      prevRes.ok &&
        prevData.preview?.summary?.newCount === 2 &&
        prevData.preview?.summary?.duplicateCount >= 1,
      'Property Excel import preview detects new plots and duplicate rows for non-Nova tenant'
    );
    const applyRes = await fetch(`${base}/api/crm/excel/apply`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ importId: prevData.preview.importId, skipInvalid: true }),
    });
    const applyData = (await applyRes.json()) as any;
    assert(applyRes.ok && applyData.appliedCount >= 2, 'Property Excel import applies new plots cleanly for Organization A');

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
