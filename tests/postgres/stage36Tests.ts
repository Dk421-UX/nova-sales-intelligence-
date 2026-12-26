import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { buildXlsxBufferSync } from '../../server/services/ingestion/spreadsheetAdapter.ts';
import { config } from '../../server/config.ts';
import { getMigrationPool, migrationStatus, verifyMigrations, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import {
  auditRepository,
  buildPublicContext,
  projectRepository,
  propertyRepository,
} from '../../server/repositories/index.ts';
import { aiRouter } from '../../server/routes/aiApi.ts';
import { crmRouter } from '../../server/routes/crmApi.ts';
import { organizationRouter } from '../../server/routes/organizationApi.ts';
import { publicRouter } from '../../server/routes/publicApi.ts';
import {
  createOrganization,
  createOrInviteMembership,
  resolveTenantContextForSubject,
  TenantDomainError,
} from '../../server/services/tenant/index.ts';
import { tenantDomainService } from '../../server/services/tenantDomainService.ts';

function signTestJwt(user: { id: string; username: string; email: string; role: 'ADMIN' | 'CRM_STAFF'; fullName: string }) {
  return jwt.sign(user, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
}

export async function runStage36Tests() {
  const createdOrgIds: string[] = [];
  const createdAuthSubjects: string[] = [];
  const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  const subjectOwnerA = `stage36-owner-a-${runTag}`;
  const subjectViewerA = `stage36-viewer-a-${runTag}`;
  const subjectOwnerB = `stage36-owner-b-${runTag}`;
  createdAuthSubjects.push(subjectOwnerA, subjectViewerA, subjectOwnerB);

  try {
    // -------------------------------------------------------------
    // 1. MIGRATION 0003 VERIFICATION
    // -------------------------------------------------------------
    const status = await migrationStatus();
    const mig0003 = status.find(m => m.version === '0003');
    assert.ok(mig0003 && mig0003.applied && mig0003.checksumMatches, 'Migration 0003 must be applied with matching checksum');
    assert.equal(status[0].checksumMatches, true, 'Migration 0001 must remain unchanged');
    assert.equal(status[1].checksumMatches, true, 'Migration 0002 must remain unchanged');
    await verifyMigrations();

    // -------------------------------------------------------------
    // 2. CREATE TWO SYNTHETIC ORGANIZATIONS (A & B)
    // -------------------------------------------------------------
    const slugA = `stage36-org-a-${runTag}`.slice(0, 60).toLowerCase();
    const slugB = `stage36-org-b-${runTag}`.slice(0, 60).toLowerCase();

    const orgA = await createOrganization({
      slug: slugA,
      displayName: 'Alpha Properties Co',
      creatorAuthSubject: subjectOwnerA,
      creatorEmail: 'owner-a@alpha.test',
      creatorDisplayName: 'Alpha Owner',
      publicCatalogEnabled: true,
    });
    createdOrgIds.push(orgA.organization.id);

    const orgB = await createOrganization({
      slug: slugB,
      displayName: 'Beta Developments Co',
      creatorAuthSubject: subjectOwnerB,
      creatorEmail: 'owner-b@beta.test',
      creatorDisplayName: 'Beta Owner',
      publicCatalogEnabled: true,
    });
    createdOrgIds.push(orgB.organization.id);

    const ctxA = await resolveTenantContextForSubject({ authSubject: subjectOwnerA, organizationId: orgA.organization.id });
    const ctxB = await resolveTenantContextForSubject({ authSubject: subjectOwnerB, organizationId: orgB.organization.id });

    await createOrInviteMembership({
      organizationId: orgA.organization.id,
      targetAuthSubject: subjectViewerA,
      status: 'ACTIVE',
      roleKeys: ['VIEWER'],
      actorUserId: ctxA.userId,
      actorRoleKeys: ctxA.roleKeys,
      actorPermissions: ctxA.permissions,
    });

    // -------------------------------------------------------------
    // 3. REPOSITORY ISOLATION TESTS (ORG A vs ORG B)
    // -------------------------------------------------------------
    // Missing or invalid TenantContext must fail closed
    await assert.rejects(
      () => projectRepository.listProjects(null as any, true),
      (err: any) => err instanceof TenantDomainError && err.code === 'TENANT_CONTEXT_REQUIRED'
    );
    await assert.rejects(
      () => propertyRepository.listProperties({ organizationId: 'not-a-uuid', source: 'public', workspaceSlug: 'x' } as any, {}),
      (err: any) => err instanceof TenantDomainError && err.code === 'INVALID_TENANT_CONTEXT'
    );

    const projA = await projectRepository.createProject(ctxA, {
      name: 'Sunrise Meadows',
      project_type: 'PLOT',
      location: 'Coimbatore',
      city: 'Coimbatore',
      description: 'Org A published project',
      is_published: true,
    });
    const projAUnpublished = await projectRepository.createProject(ctxA, {
      name: 'Alpha Secret Draft Project',
      project_type: 'PLOT',
      location: 'Chennai',
      is_published: false,
    });
    const projB = await projectRepository.createProject(ctxB, {
      name: 'Sunrise Meadows', // Same name allowed in Org B
      project_type: 'APARTMENT',
      location: 'Bengaluru',
      city: 'Bengaluru',
      description: 'Org B published project',
      is_published: true,
    });

    const orgAProjects = await projectRepository.listProjects(ctxA, true);
    const orgBProjects = await projectRepository.listProjects(ctxB, true);
    assert.equal(orgAProjects.length, 2);
    assert.equal(orgBProjects.length, 1);
    assert.equal(orgAProjects.some(p => p.id === projB.id), false, 'Org A must not list Org B projects');

    // Cross-tenant get/update/delete must fail
    assert.equal(await projectRepository.getProjectById(ctxA, projB.id, true), null, 'Org A cannot read Org B project');
    await assert.rejects(
      () => projectRepository.updateProject(ctxA, projB.id, { name: 'Hijacked' }),
      (err: any) => err instanceof TenantDomainError && err.code === 'PROJECT_NOT_FOUND'
    );
    await assert.rejects(
      () => projectRepository.deleteProject(ctxA, projB.id),
      (err: any) => err instanceof TenantDomainError && err.code === 'PROJECT_NOT_FOUND'
    );

    // Cross-tenant relationship rejection (Property in Org A referencing Org B project)
    await assert.rejects(
      () => propertyRepository.createProperty(ctxA, {
        project_id: projB.id,
        property_type: 'PLOT',
        property_number: 'Plot 999',
      }),
      (err: any) => err instanceof TenantDomainError && err.code === 'PROJECT_NOT_FOUND'
    );

    // Direct SQL cross-tenant FK rejection (23503)
    let fkViolation = false;
    try {
      await withPostgresTransaction({ tenantContext: ctxA }, async tx => {
        await tx.query(
          `INSERT INTO properties (id, organization_id, project_id, property_type, property_number)
           VALUES ($1, $2, $3, 'PLOT', 'CrossTenant1')`,
          [`prop_fk_${runTag}`, orgA.organization.id, projB.id]
        );
      });
    } catch (error: any) {
      fkViolation = error?.code === '23503';
    }
    assert.ok(fkViolation, 'PostgreSQL composite FK must reject cross-organization project reference');

    // Create properties in A & B (same property_number allowed across orgs)
    const propA1 = await tenantDomainService.createProperty(ctxA, {
      project_id: projA.id,
      property_type: 'PLOT',
      property_number: 'Plot 101',
      status: 'AVAILABLE',
      facing: 'East',
      area_sqft: 1500,
    });
    const propB1 = await tenantDomainService.createProperty(ctxB, {
      project_id: projB.id,
      property_type: 'APARTMENT',
      property_number: 'Plot 101',
      status: 'BOOKED',
      facing: 'North',
      area_sqft: 1800,
    });

    assert.equal(await tenantDomainService.getPropertyById(ctxA, propB1.id, true), null, 'Org A cannot read Org B property');
    await assert.rejects(
      () => tenantDomainService.updateProperty(ctxA, propB1.id, { status: 'SOLD' }),
      (err: any) => err instanceof TenantDomainError && err.code === 'PROPERTY_NOT_FOUND'
    );

    // PublicContext must hide unpublished projects & drafts
    const pubCtxA = buildPublicContext(orgA.organization.id, slugA);
    const pubProjectsA = await tenantDomainService.listProjects(pubCtxA, true); // even if true passed, PublicContext forces published only
    assert.equal(pubProjectsA.length, 1);
    assert.equal(pubProjectsA[0].id, projA.id);

    // -------------------------------------------------------------
    // 4. SERVICE WORKFLOWS (DRAFTS, PUBLISH, EXCEL IMPORT, AUDIT)
    // -------------------------------------------------------------
    await tenantDomainService.stageStatusUpdate(ctxA, propA1.id, 'BOOKED');
    const pubBeforePublish = await tenantDomainService.getPropertyById(pubCtxA, propA1.id, true);
    assert.equal(pubBeforePublish?.status, 'AVAILABLE', 'PublicContext must see AVAILABLE while change is in draft');
    assert.equal(pubBeforePublish?.draft_status, null, 'PublicContext must never expose draft_status');

    const publishRes = await tenantDomainService.publishProjectDrafts(ctxA, projA.id);
    assert.equal(publishRes.publishedCount, 1);
    const pubAfterPublish = await tenantDomainService.getPropertyById(pubCtxA, propA1.id, false);
    assert.equal(pubAfterPublish?.status, 'BOOKED');

    // Audit log isolation
    const auditA = await auditRepository.listAuditLogs(ctxA);
    const auditB = await auditRepository.listAuditLogs(ctxB);
    assert.ok(auditA.length > 0 && auditA.every(a => a.organization_id === orgA.organization.id));
    assert.ok(auditB.length > 0 && auditB.every(a => a.organization_id === orgB.organization.id));

    // -------------------------------------------------------------
    // 5. HTTP API INTEGRATION TESTS (CRM + PUBLIC + AI)
    // -------------------------------------------------------------
    const app = express();
    app.use(express.json());
    app.use('/api/organizations', organizationRouter);
    app.use('/api/crm', crmRouter);
    app.use('/api/public', publicRouter);
    app.use('/api/ai', aiRouter);

    const server = http.createServer(app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}/api`;

    try {
      const ownerTokenA = signTestJwt({ id: subjectOwnerA, username: 'ownera', email: 'a@test', role: 'ADMIN', fullName: 'Owner A' });
      const viewerTokenA = signTestJwt({ id: subjectViewerA, username: 'viewera', email: 'v@test', role: 'ADMIN', fullName: 'Viewer A' });
      const ownerTokenB = signTestJwt({ id: subjectOwnerB, username: 'ownerb', email: 'b@test', role: 'ADMIN', fullName: 'Owner B' });

      // Unauthenticated CRM -> 401
      assert.equal((await fetch(`${baseUrl}/crm/projects`)).status, 401);

      // Missing org header -> 400
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects`, { headers: { Authorization: `Bearer ${ownerTokenA}` } })).status,
        400
      );

      // Org A user selecting Org B -> 403
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects`, {
          headers: { Authorization: `Bearer ${ownerTokenA}`, 'X-Organization-Id': orgB.organization.id },
        })).status,
        403
      );

      // VIEWER in Org A can read projects (200) but cannot create project (403) or read audit logs (403)
      const viewerGet = await fetch(`${baseUrl}/crm/projects`, {
        headers: { Authorization: `Bearer ${viewerTokenA}`, 'X-Organization-Id': orgA.organization.id },
      });
      assert.equal(viewerGet.status, 200);
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${viewerTokenA}`,
            'X-Organization-Id': orgA.organization.id,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Unauthorized', project_type: 'PLOT', location: 'Nowhere' }),
        })).status,
        403
      );
      assert.equal(
        (await fetch(`${baseUrl}/crm/audit-logs`, {
          headers: { Authorization: `Bearer ${viewerTokenA}`, 'X-Organization-Id': orgA.organization.id },
        })).status,
        403
      );

      // OWNER in Org A creates project via HTTP & cannot delete Org B's project
      const createProjRes = await fetch(`${baseUrl}/crm/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          'X-Organization-Id': orgA.organization.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Alpha HTTP Project', project_type: 'PLOT', location: 'Salem' }),
      });
      assert.equal(createProjRes.status, 201);
      const createdProjPayload = (await createProjRes.json()) as any;
      const httpProjAId = createdProjPayload.project.id;

      // Org A cannot read or delete Org B's project via HTTP
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects/${projB.id}`, {
          headers: { Authorization: `Bearer ${ownerTokenA}`, 'X-Organization-Id': orgA.organization.id },
        })).status,
        404
      );
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects/${projB.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerTokenA}`, 'X-Organization-Id': orgA.organization.id },
        })).status,
        404
      );

      // Remediated legacy endpoints in PostgreSQL mode:
      // 1. reconfigure-type / reconfigure
      const reconfigCrossRes = await fetch(`${baseUrl}/crm/projects/${projB.id}/reconfigure`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          'X-Organization-Id': orgA.organization.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ newType: 'COMMERCIAL', reason: 'Cross-tenant test' }),
      });
      assert.equal(reconfigCrossRes.status, 404, 'Org A cannot reconfigure Org B project');

      const reconfigOwnRes = await fetch(`${baseUrl}/crm/projects/${httpProjAId}/reconfigure-type`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          'X-Organization-Id': orgA.organization.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ newType: 'APARTMENT', reason: 'Stage 3.6 closure test' }),
      });
      assert.equal(reconfigOwnRes.status, 200);
      const reconfigPayload = (await reconfigOwnRes.json()) as any;
      assert.equal(reconfigPayload.project.project_type, 'APARTMENT');

      // 2. layout-analysis/approve (cross-tenant blocked; org-scoped upload & approve succeeds)
      assert.equal(
        (await fetch(`${baseUrl}/crm/projects/${projB.id}/layout-analysis/approve`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerTokenA}`,
            'X-Organization-Id': orgA.organization.id,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ notes: ['Cross-tenant tamper'] }),
        })).status,
        404
      );
      await tenantDomainService.uploadProjectLayout(ctxA, httpProjAId, {
        name: 'Alpha Test Plan',
        layoutType: 'MASTER_PLAN',
        svgContent: '<svg></svg>',
        status: 'PUBLISHED',
      });
      const approveRes = await fetch(`${baseUrl}/crm/projects/${httpProjAId}/layout-analysis/approve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          'X-Organization-Id': orgA.organization.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ roads: ['12M Test Avenue'] }),
      });
      assert.equal(approveRes.status, 200);
      const approvePayload = (await approveRes.json()) as any;
      assert.equal(approvePayload.analysis.isReviewedByCrm, true);

      // 3. sync-official (cross-tenant slug blocked; org-scoped sync succeeds)
      const novaProjA = await projectRepository.createProject(ctxA, {
        name: 'Nova Diya Mirror',
        project_type: 'PLOT',
        location: 'Chennai',
      });
      // Update slug deterministically in test for sync-official match inside Org A only
      await withPostgresTransaction({ tenantContext: ctxA }, async tx => {
        await tx.query('UPDATE projects SET slug = $1 WHERE organization_id = $2 AND id = $3', ['nova-diya-gardens', orgA.organization.id, novaProjA.id]);
      });
      const syncCrossRes = await fetch(`${baseUrl}/crm/projects/nova-diya-gardens/sync-official`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerTokenB}`, 'X-Organization-Id': orgB.organization.id },
      });
      assert.equal(syncCrossRes.status, 404, 'Org B cannot sync Org A project slug');
      const syncOwnRes = await fetch(`${baseUrl}/crm/projects/nova-diya-gardens/sync-official`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerTokenA}`, 'X-Organization-Id': orgA.organization.id },
      });
      assert.equal(syncOwnRes.status, 200);

      // Excel preview & apply via HTTP in Org A
      const buf = buildXlsxBufferSync([
        {
          name: 'Sheet1',
          rows: [
            ['Plot No', 'Sq.Ft', 'Facing', 'Status'],
            ['Plot 201', 1200, 'East', 'AVAILABLE'],
          ],
        },
      ]);
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(buf)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'import.xlsx');
      form.append('projectId', httpProjAId);
      form.append('sheetName', 'Sheet1');

      const previewRes = await fetch(`${baseUrl}/crm/excel/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerTokenA}`, 'X-Organization-Id': orgA.organization.id },
        body: form,
      });
      assert.equal(previewRes.status, 200);
      const previewPayload = (await previewRes.json()) as any;

      // Org B cannot apply Org A's importId -> 404
      assert.equal(
        (await fetch(`${baseUrl}/crm/excel/apply`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerTokenB}`,
            'X-Organization-Id': orgB.organization.id,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ importId: previewPayload.preview.importId }),
        })).status,
        404
      );

      // Org A applies its own import -> 200
      const applyRes = await fetch(`${baseUrl}/crm/excel/apply`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerTokenA}`,
          'X-Organization-Id': orgA.organization.id,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ importId: previewPayload.preview.importId }),
      });
      assert.equal(applyRes.status, 200);

      // Public workspace resolution: Org A public sees only Org A published projects
      const pubARes = await fetch(`${baseUrl}/public/projects`, {
        headers: { 'X-Organization-Slug': slugA },
      });
      assert.equal(pubARes.status, 200);
      const pubAPayload = (await pubARes.json()) as any;
      assert.ok(pubAPayload.projects.every((p: any) => p.organization_id === orgA.organization.id));
      assert.equal(pubAPayload.projects.some((p: any) => p.id === projAUnpublished.id), false);
      assert.equal(pubAPayload.projects.some((p: any) => p.id === projB.id), false);

      // Public enquiry to Org B project from Org A workspace rejected -> 404
      const crossEnqRes = await fetch(`${baseUrl}/public/enquiries`, {
        method: 'POST',
        headers: { 'X-Organization-Slug': slugA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: projB.id,
          customerName: 'Test Buyer',
          customerPhone: '9999999999',
        }),
      });
      assert.equal(crossEnqRes.status, 404);

      // AI route scoped to Org A workspace
      const aiRes = await fetch(`${baseUrl}/ai/ask`, {
        method: 'POST',
        headers: { 'X-Organization-Slug': slugA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'Show projects' }] }),
      });
      assert.equal(aiRes.status, 200);
      const aiPayload = (await aiRes.json()) as any;
      assert.equal(aiPayload.verifiedData.workspace, slugA);
      assert.equal(aiPayload.verifiedData.projects.some((p: any) => p.id === projB.id), false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    const migClient = await getMigrationPool().connect();
    try {
      await migClient.query('BEGIN');
      if (createdOrgIds.length > 0) {
        await migClient.query('DELETE FROM official_content_cache WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM enquiries WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM audit_logs WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM draft_changes WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM import_rows WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM imports WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM data_conflicts WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM property_geometry WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM properties WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM floors WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM buildings WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM layouts WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM project_sources WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM project_media WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM project_versions WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM projects WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM membership_roles WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM role_permissions WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM organization_roles WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM organization_settings WHERE organization_id = ANY($1::uuid[])', [createdOrgIds]);
        await migClient.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [createdOrgIds]);
      }
      if (createdAuthSubjects.length > 0) {
        await migClient.query('DELETE FROM platform_users WHERE auth_subject = ANY($1::text[])', [createdAuthSubjects]);
      }
      await migClient.query('COMMIT');
    } catch (err) {
      await migClient.query('ROLLBACK').catch(() => {});
      console.error('Stage 3.6 synthetic test cleanup failed:', err instanceof Error ? err.message : err);
    } finally {
      migClient.release();
    }
  }
}
