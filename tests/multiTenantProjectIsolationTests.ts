import express from 'express';
import { Server } from 'http';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { runMigrations } from '../server/db/migrations.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { publicRouter } from '../server/routes/publicApi.ts';
import { crmRouter } from '../server/routes/crmApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { intelligenceRouter } from '../server/routes/intelligenceApi.ts';
import { buildAppPath, parseAppLocation } from '../src/utils/appRouter.ts';

export async function runMultiTenantProjectIsolationTests(assertFn: (cond: boolean, msg: string) => void) {
  console.log('\n[TEST GROUP 24] Critical Multi-Tenant Project Isolation (Viyaan AI vs NOVA) & Workspace Routing');

  // ------------------------------------------------------------------
  // 1. URL Router Unit Tests (Universal Workspace Dashboard vs Public Landing)
  // ------------------------------------------------------------------
  const rLanding = parseAppLocation({ pathname: '/', search: '' });
  const rWorkspaces = parseAppLocation({ pathname: '/workspaces', search: '' });
  const rOrgSection = parseAppLocation({ pathname: '/workspaces/org_viyaan/customers', search: '' });
  const rOrgInvProj = parseAppLocation({ pathname: '/workspaces/org_viyaan/inventory', search: '?project=proj_123' });
  const rOrgAiBi = parseAppLocation({ pathname: '/workspaces/org_viyaan/ask-business', search: '' });
  const rOrgExplorer = parseAppLocation({ pathname: '/workspaces/org_nova/plot-explorer', search: '' });
  const rShowcaseProj = parseAppLocation({ pathname: '/showcase/nova/projects/nova-diya-gardens', search: '' });

  assertFn(rLanding.view === 'landing', 'Root path "/" resolves to public landing page');
  assertFn(rWorkspaces.view === 'workspaces', '"/workspaces" resolves to distinct Universal Workspace Dashboard');
  assertFn(
    rOrgSection.view === 'crm' && rOrgSection.organizationId === 'org_viyaan' && rOrgSection.section === 'CUSTOMERS',
    'Workspace section URL preserves organizationId and active section'
  );
  assertFn(
    rOrgInvProj.view === 'crm' && rOrgInvProj.section === 'INVENTORY' && rOrgInvProj.projectId === 'proj_123',
    'Inventory workspace URL preserves selected projectId query parameter'
  );
  assertFn(
    rOrgAiBi.view === 'crm' && rOrgAiBi.section === 'AI_BI',
    'Stage 4.7 Ask Your Business URL resolves cleanly to AI_BI section'
  );
  assertFn(
    rOrgExplorer.view === 'crm' && rOrgExplorer.section === 'PLOT_EXPLORER',
    'Tenant Plot Explorer URL resolves cleanly to PLOT_EXPLORER section'
  );
  const headerSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/Header.tsx'), 'utf-8');
  assertFn(
    !headerSource.includes('Nova Staff CRM') && !headerSource.includes('Staff Login'),
    'Public storefront Header.tsx contains zero Staff CRM or Staff Login buttons'
  );
  assertFn(
    rShowcaseProj.view === 'project' &&
      rShowcaseProj.showcaseSlug === 'nova' &&
      rShowcaseProj.projectSlug === 'nova-diya-gardens',
    'Public storefront project detail URL resolves showcaseSlug and projectSlug'
  );
  assertFn(
    buildAppPath({ view: 'crm', organizationId: 'org_viyaan', section: 'INVENTORY', projectId: 'proj_123' }) ===
      '/workspaces/org_viyaan/inventory?project=proj_123',
    'buildAppPath round-trips workspace organization, section, and projectId'
  );

  // ------------------------------------------------------------------
  // 2. End-to-End Two-Organization Isolation Tests (Viyaan AI vs NOVA)
  // ------------------------------------------------------------------
  const app = express();
  app.use(express.json());
  app.use('/api/public', publicRouter);
  app.use('/api/saas', saasRouter);
  app.use('/api/crm', crmRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/intelligence', intelligenceRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const suffix = Date.now().toString(36);

    // Onboard Organization A: Viyaan AI
    const viyaanRes = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Viyaan AI ${suffix}`,
          businessCategory: 'real_estate',
          account: {
            displayName: 'Viyaan Owner',
            email: `owner.viyaan.${suffix}@viyaan.test`,
            password: 'StrongPassword123!',
          },
        }),
      })
    ).json()) as any;
    const tokenA = viyaanRes.token as string;
    const orgAId = viyaanRes.organization.id as string;

    // Onboard Organization B: NOVA
    const novaRes = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `NOVA ${suffix}`,
          businessCategory: 'real_estate',
          account: {
            displayName: 'NOVA Owner',
            email: `owner.nova.${suffix}@nova.test`,
            password: 'StrongPassword123!',
          },
        }),
      })
    ).json()) as any;
    const tokenB = novaRes.token as string;
    const orgBId = novaRes.organization.id as string;

    // 2a. Newly created Viyaan AI workspace MUST see ZERO seeded NOVA projects (fixes Nova Aardhiya Nagar leak)
    const initialAProjects = ((await (
      await fetch(`${base}/api/crm/projects`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any).projects;
    assertFn(
      Array.isArray(initialAProjects) && initialAProjects.length === 0,
      'Newly created Viyaan AI organization sees 0 projects (zero seeded NOVA projects leak)'
    );

    // 2a-ii. Dashboard KPI analytics for newly created Viyaan AI MUST also report 0 projects, 0 properties, 0 imports (fixes 12/287 screenshot leak)
    const initialAAnalytics = ((await (
      await fetch(`${base}/api/crm/customers/analytics/summary`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any).analytics;
    assertFn(
      initialAAnalytics &&
        initialAAnalytics.total_projects === 0 &&
        initialAAnalytics.total_properties === 0 &&
        initialAAnalytics.available_properties === 0 &&
        initialAAnalytics.total_imports === 0 &&
        initialAAnalytics.completed_imports === 0,
      'Dashboard analytics KPIs for empty Viyaan AI workspace report 0 projects, 0 inventory, and 0 imports (zero NOVA KPI leak)'
    );

    // 2b. Viyaan AI creates its own project & property; NOVA creates its own project & property
    const projARes = (await (
      await fetch(`${base}/api/crm/projects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Viyaan Smart Park ${suffix}`,
          project_type: 'PLOT',
          location: 'OMR',
          city: 'Chennai',
        }),
      })
    ).json()) as any;
    const projAId = projARes.project?.id as string;
    assertFn(Boolean(projAId), 'Viyaan AI can create its own project scoped to its organization');

    const projBRes = (await (
      await fetch(`${base}/api/crm/projects`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Nova Horizon ${suffix}`,
          project_type: 'PLOT',
          location: 'ECR',
          city: 'Chennai',
        }),
      })
    ).json()) as any;
    const projBId = projBRes.project?.id as string;
    assertFn(Boolean(projBId), 'NOVA can create its own project scoped to its organization');

    const propBRes = (await (
      await fetch(`${base}/api/crm/properties`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project_id: projBId,
          property_type: 'PLOT',
          property_number: 'N-201',
          status: 'AVAILABLE',
          area_sqft: 1200,
          price: 3000000,
        }),
      })
    ).json()) as any;
    const propBId = propBRes.property?.id as string;
    assertFn(Boolean(propBId), 'NOVA can create inventory property in its own project');

    // 2c. Project list isolation: A sees only A, B sees only B
    const listA = ((await (
      await fetch(`${base}/api/crm/projects`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any).projects;
    const listB = ((await (
      await fetch(`${base}/api/crm/projects`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId },
      })
    ).json()) as any).projects;
    assertFn(
      listA.length === 1 && listA[0].id === projAId && listB.length === 1 && listB[0].id === projBId,
      'Viyaan AI sees only Viyaan AI projects and NOVA sees only NOVA projects'
    );

    // 2d. Direct project & inventory ID access across organizations MUST fail closed
    const aReadBProj = await fetch(`${base}/api/crm/projects/${projBId}`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const aUpdateBProj = await fetch(`${base}/api/crm/projects/${projBId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked Name' }),
    });
    const aListBProps = ((await (
      await fetch(`${base}/api/crm/properties?projectId=${projBId}`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      })
    ).json()) as any).properties;
    const aModifyBProp = await fetch(`${base}/api/crm/properties/${propBId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'SOLD' }),
    });

    assertFn(aReadBProj.status === 404, 'Viyaan AI cannot retrieve NOVA project by ID (404)');
    assertFn(aUpdateBProj.status === 404, 'Viyaan AI cannot modify NOVA project by ID (404)');
    assertFn(Array.isArray(aListBProps) && aListBProps.length === 0, 'Viyaan AI cannot list NOVA project properties');
    assertFn(aModifyBProp.status === 404, 'Viyaan AI cannot modify NOVA inventory property by ID (404)');

    // 2e. Header spoofing (Viyaan AI token with NOVA X-Organization-Id) MUST be rejected with 403
    const spoofProjects = await fetch(`${base}/api/crm/projects`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgBId },
    });
    const spoofCustomers = await fetch(`${base}/api/crm/customers`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgBId },
    });
    const spoofOpps = await fetch(`${base}/api/crm/intelligence/opportunities`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgBId },
    });
    assertFn(
      spoofProjects.status === 403 && spoofCustomers.status === 403 && spoofOpps.status === 403,
      'Spoofing another organization X-Organization-Id header is rejected with 403 across projects, customers, and opportunities'
    );

    // 2f. Organization applicationProfile & module entitlement separation (non-NOVA org does not inherit NOVA Plot Explorer)
    const retailRes = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Retail Co ${suffix}`,
          businessCategory: 'retail',
          account: {
            displayName: 'Retail Owner',
            email: `owner.retail.${suffix}@retail.test`,
            password: 'StrongPassword123!',
          },
        }),
      })
    ).json()) as any;
    const retailCfg = (await (
      await fetch(`${base}/api/saas/workspaces/${retailRes.organization.id}/config`, {
        headers: { Authorization: `Bearer ${retailRes.token}`, 'X-Organization-Id': retailRes.organization.id },
      })
    ).json()) as any;
    assertFn(
      retailCfg.applicationProfile?.plotExplorerEnabled === false &&
        retailCfg.applicationProfile?.isNovaTenant === false &&
        !String(retailCfg.applicationProfile?.applicationName || '').includes('NOVA'),
      'Non-real-estate organization does not inherit NOVA Plot Explorer or NOVA branding'
    );

    // Public storefront endpoint resolves safe brand metadata and rejects nonexistent private slugs
    const sfDefault = (await (await fetch(`${base}/api/public/storefront`)).json()) as any;
    const sfMissing = await fetch(`${base}/api/public/storefront?workspace=nonexistent-private-org-xyz`);
    assertFn(
      sfDefault.success === true && Boolean(sfDefault.storefront?.displayName) && sfMissing.status === 404,
      'Public storefront metadata endpoint resolves safe storefront brand and rejects unknown workspaces (404)'
    );

    // ------------------------------------------------------------------
    // 3. Legacy SQLite Schema Upgrade Regression Test (reproduces "no such column: p.organization_id")
    // ------------------------------------------------------------------
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL, project_type TEXT, location TEXT, city TEXT, status TEXT, is_published INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT);
        CREATE TABLE properties (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, property_number TEXT NOT NULL, status TEXT, is_published INTEGER DEFAULT 1, is_archived INTEGER DEFAULT 0, is_superseded INTEGER DEFAULT 0);
        CREATE TABLE audit_logs (id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT, project_id TEXT, action TEXT, old_values TEXT, new_values TEXT, performed_by TEXT, user_role TEXT, ip_address TEXT, created_at TEXT);
        CREATE TABLE imports (id TEXT PRIMARY KEY, filename TEXT, detected_project_id TEXT, source_storage_key TEXT, created_at TEXT);
      `);
      for (const v of [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
        legacyDb.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(v, `legacy_${v}`, new Date().toISOString());
      }
      legacyDb.prepare(`INSERT INTO projects (id, slug, name, project_type, status) VALUES ('proj_nova_legacy', 'nova-legacy', 'Nova Legacy Park', 'PLOT', 'ACTIVE')`).run();
      legacyDb.prepare(`INSERT INTO projects (id, slug, name, project_type, status) VALUES ('proj_unknown_legacy', 'unknown-site', 'Mystery Legacy Site', 'PLOT', 'ACTIVE')`).run();
      legacyDb.prepare(`INSERT INTO properties (id, project_id, property_number, status) VALUES ('prop_nova_1', 'proj_nova_legacy', '101', 'AVAILABLE')`).run();
      legacyDb.prepare(`INSERT INTO properties (id, project_id, property_number, status) VALUES ('prop_unk_1', 'proj_unknown_legacy', '201', 'AVAILABLE')`).run();
      legacyDb.prepare(`INSERT INTO imports (id, filename, detected_project_id, source_storage_key) VALUES ('imp_nova_1', 'nova.xlsx', 'proj_nova_legacy', NULL)`).run();

      // Confirm exact bug before Migration 17
      let missingColErr = '';
      try {
        legacyDb.prepare('SELECT p.organization_id FROM projects p').all();
      } catch (e: any) {
        missingColErr = String(e?.message || '');
      }
      assertFn(
        missingColErr.includes('no such column: p.organization_id'),
        'Legacy SQLite database reproduces exact "no such column: p.organization_id" failure before Migration 17'
      );

      // Apply Migration 17 twice (idempotency check)
      runMigrations(legacyDb);
      runMigrations(legacyDb);

      const novaRow = legacyDb.prepare(`SELECT organization_id FROM projects WHERE id = 'proj_nova_legacy'`).get() as any;
      const unkRow = legacyDb.prepare(`SELECT organization_id FROM projects WHERE id = 'proj_unknown_legacy'`).get() as any;
      const propNovaRow = legacyDb.prepare(`SELECT organization_id FROM properties WHERE id = 'prop_nova_1'`).get() as any;
      const propUnkRow = legacyDb.prepare(`SELECT organization_id FROM properties WHERE id = 'prop_unk_1'`).get() as any;
      const auditCols = (legacyDb.prepare('PRAGMA table_info(audit_logs)').all() as any[]).map(c => c.name);

      assertFn(
        novaRow?.organization_id === '00000000-0000-4000-8000-000000000001' &&
          propNovaRow?.organization_id === '00000000-0000-4000-8000-000000000001',
        'Migration 17 maps legacy NOVA projects and child properties to NOVA organization safely'
      );
      assertFn(
        unkRow?.organization_id === 'UNASSIGNED_QUARANTINE' &&
          propUnkRow?.organization_id === 'UNASSIGNED_QUARANTINE',
        'Migration 17 quarantines unresolvable legacy projects/properties instead of exposing them to active organizations'
      );
      assertFn(
        auditCols.includes('organization_id'),
        'Migration 17 adds organization_id to legacy SQLite audit_logs table cleanly'
      );
    } finally {
      legacyDb.close();
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
