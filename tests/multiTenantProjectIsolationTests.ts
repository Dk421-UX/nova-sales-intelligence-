import express from 'express';
import { Server } from 'http';
import { saasRouter } from '../server/routes/saasApi.ts';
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
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
