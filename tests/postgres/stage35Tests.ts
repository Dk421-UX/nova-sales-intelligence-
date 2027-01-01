import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../../server/config.ts';
import { getMigrationPool, getPostgresPool, migrationStatus, verifyMigrations, withPostgresTransaction, withTenantTransaction } from '../../server/db/postgres/index.ts';
import { organizationRouter } from '../../server/routes/organizationApi.ts';
import {
  activateMembership,
  activateOrganization,
  assignRoleToMembership,
  buildImmutableTenantContext,
  createOrganization,
  createOrganizationRole,
  createOrInviteMembership,
  getMembershipById,
  getOrganizationSettings,
  listOrganizationMembers,
  listOrganizationRoles,
  listUserOrganizations,
  PERMISSION_CATALOG,
  removeRoleFromMembership,
  resolveEffectivePermissions,
  resolveTenantContextForSubject,
  revokeMembership,
  suspendMembership,
  suspendOrganization,
  SYSTEM_ROLE_TEMPLATES,
  TenantDomainError,
  updateOrganizationSettings,
  verifyPermissionGrant,
} from '../../server/services/tenant/index.ts';

function signTestJwt(user: { id: string; username: string; email: string; role: 'ADMIN' | 'CRM_STAFF'; fullName: string }) {
  return jwt.sign(user, config.jwtSecret, { algorithm: 'HS256', expiresIn: '1h' });
}

async function expectDomainError(fn: () => Promise<unknown>, expectedStatus: number, expectedCode?: string, label = 'domain error') {
  try {
    await fn();
    assert.fail(`Expected ${label} (${expectedStatus}${expectedCode ? `/${expectedCode}` : ''}) but succeeded.`);
  } catch (error: any) {
    assert.ok(error instanceof TenantDomainError, `${label}: expected TenantDomainError, got ${error?.constructor?.name}: ${error?.message}`);
    assert.equal(error.statusCode, expectedStatus, `${label}: expected status ${expectedStatus}, got ${error.statusCode} (${error.message})`);
    if (expectedCode) {
      assert.equal(error.code, expectedCode, `${label}: expected code ${expectedCode}, got ${error.code}`);
    }
  }
}

export async function runStage35Tests() {
  const createdOrgIds: string[] = [];
  const createdAuthSubjects: string[] = [];
  const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  const subjectOwnerA = `stage35-owner-a-${runTag}`;
  const subjectMulti = `stage35-multi-${runTag}`;
  const subjectAdminA = `stage35-admin-a-${runTag}`;
  const subjectSalesA = `stage35-sales-a-${runTag}`;
  const subjectEditorA = `stage35-editor-a-${runTag}`;
  const subjectViewerA = `stage35-viewer-a-${runTag}`;
  const subjectOutsider = `stage35-outsider-${runTag}`;
  createdAuthSubjects.push(
    subjectOwnerA,
    subjectMulti,
    subjectAdminA,
    subjectSalesA,
    subjectEditorA,
    subjectViewerA,
    subjectOutsider
  );

  try {
    // -------------------------------------------------------------
    // A. MIGRATION & SCHEMA VERIFICATION
    // -------------------------------------------------------------
    const status = await migrationStatus();
    assert.ok(status.length >= 2, 'Expected at least 2 PostgreSQL migrations (0001 and 0002)');
    assert.equal(status[0].version, '0001');
    assert.equal(status[0].checksumMatches, true, 'Migration 0001 checksum must remain unchanged');
    const mig0002 = status.find(item => item.version === '0002');
    assert.ok(mig0002 && mig0002.applied && mig0002.checksumMatches, 'Migration 0002 must be applied with matching checksum');
    await verifyMigrations();

    await withPostgresTransaction({ readOnly: true }, async tx => {
      const tablesRes = await tx.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
      );
      const tableNames = tablesRes.rows.map(r => r.tablename);
      const expectedTables = [
        'admin_bulk_checkpoints',
        'ai_bi_conversations',
        'ai_bi_messages',
        'ai_knowledge_documents',
        'ai_memory_items',
        'ai_usage_ledger',
        'app_schema_migrations',
        'audit_logs',
        'buildings',
        'business_opportunities',
        'business_update_deliveries',
        'business_updates',
        'campaign_approval_history',
        'campaign_audience_snapshots',
        'campaign_customer_strategies',
        'campaign_journey_enrollments',
        'campaign_journeys',
        'campaign_studio_campaigns',
        'campaign_template_versions',
        'comm_api_keys',
        'comm_campaigns',
        'comm_delivery_events',
        'comm_distribution_batches',
        'comm_distribution_items',
        'comm_execution_items',
        'comm_executions',
        'comm_inbound_messages',
        'comm_messages',
        'comm_outbox_events',
        'comm_outbox_messages',
        'comm_provider_configs',
        'comm_rate_limit_buckets',
        'comm_suppressions',
        'comm_templates',
        'comm_worker_heartbeats',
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
        'connect_team_members',
        'connect_team_messages',
        'connect_teams',
        'connect_workflow_runs',
        'connect_workflows',
        'customer_activities',
        'customer_ai_conversations',
        'customer_ai_messages',
        'customer_aliases',
        'customer_comm_consents',
        'customer_contacts',
        'customer_document_events',
        'customer_documents',
        'customer_fcm_tokens',
        'customer_followups',
        'customer_lifecycle_events',
        'customer_notification_preferences',
        'customer_preferences',
        'customer_projects',
        'customer_purchases',
        'customer_relationship_spaces',
        'customer_reply_classifications',
        'customer_segments',
        'customer_web_push_subscriptions',
        'customers',
        'data_catalog_assets',
        'data_conflicts',
        'data_deletion_audit_logs',
        'data_management_jobs',
        'data_quality_issues',
        'data_sources',
        'data_transform_recipes',
        'dataset_relationships',
        'draft_changes',
        'enquiries',
        'entity_match_candidates',
        'entity_merge_history',
        'field_conflicts',
        'floors',
        'import_rows',
        'imports',
        'ingestion_duplicate_candidates',
        'ingestion_mapping_templates',
        'ingestion_records',
        'inventory_status_history',
        'layouts',
        'matching_recommendation_feedback',
        'membership_roles',
        'official_content_cache',
        'org_customer_intelligence_config',
        'organization_ai_settings',
        'organization_campaign_policies',
        'organization_cleaning_rules',
        'organization_comm_channels',
        'organization_custom_schemas',
        'organization_data_retention_policies',
        'organization_intelligence_labels',
        'organization_invitations',
        'organization_lifecycle_config',
        'organization_matching_configs',
        'organization_memberships',
        'organization_onboarding_progress',
        'organization_roles',
        'organization_settings',
        'organizations',
        'permissions',
        'platform_users',
        'portal_auth_tokens',
        'portal_customer_accounts',
        'portal_customer_sessions',
        'project_media',
        'project_sources',
        'project_versions',
        'projects',
        'properties',
        'property_geometry',
        'property_matching_runs',
        'relationship_space_device_sessions',
        'relationship_space_events',
        'relationship_space_tokens',
        'retention_automation_rules',
        'retention_automation_runs',
        'retention_recommendations',
        'revoked_access_tokens',
        'role_permissions',
        'schema_drift_events',
        'source_provenance',
        'staff_notification_preferences',
        'staff_refresh_sessions',
        'staff_web_push_subscriptions',
        'storage_cleanup_queue',
        'update_recall_jobs',
        'viyaan_notifications',
        'webhook_deliveries',
        'webhook_endpoints',
      ];
      assert.deepEqual(tableNames, expectedTables, 'Only expected Stage 3.4/3.5/3.6/4.1 infrastructure, identity, domain, and ingestion tables may exist');

      const permsRes = await tx.query<{ key: string }>('SELECT key FROM permissions ORDER BY key');
      assert.deepEqual(
        permsRes.rows.map(r => r.key),
        PERMISSION_CATALOG.map(p => p.key).sort(),
        'Seeded permissions catalog must match PERMISSION_CATALOG'
      );

      const fkRes = await tx.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`
      );
      assert.ok(fkRes.rows.length >= 9, `Expected >= 9 foreign key constraints, found ${fkRes.rows.length}`);

      const idxRes = await tx.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
      );
      const indexes = new Set(idxRes.rows.map(r => r.indexname));
      for (const requiredIdx of [
        'idx_organizations_status',
        'idx_org_memberships_user_status',
        'idx_org_memberships_org_status',
        'idx_org_memberships_active',
        'idx_org_roles_org_key',
        'idx_role_permissions_org_role',
        'idx_membership_roles_org_membership',
      ]) {
        assert.ok(indexes.has(requiredIdx), `Required index ${requiredIdx} is missing`);
      }
    });

    // -------------------------------------------------------------
    // B. ORGANIZATION LIFECYCLE & ATOMIC CREATION
    // -------------------------------------------------------------
    const slugA = `org-a-${runTag}`.slice(0, 60).toLowerCase();
    const slugB = `org-b-${runTag}`.slice(0, 60).toLowerCase();

    const orgACreated = await createOrganization({
      slug: slugA,
      displayName: 'Alpha Realty Group',
      creatorAuthSubject: subjectOwnerA,
      creatorEmail: 'owner-a@example.test',
      creatorDisplayName: 'Owner Alpha',
      branding: { primaryColor: '#0F172A' },
      publicCatalogEnabled: true,
    });
    createdOrgIds.push(orgACreated.organization.id);

    const orgBCreated = await createOrganization({
      slug: slugB,
      displayName: 'Beta Estates Ltd',
      creatorAuthSubject: subjectMulti,
      creatorEmail: 'multi@example.test',
      creatorDisplayName: 'Multi User',
    });
    createdOrgIds.push(orgBCreated.organization.id);

    assert.equal(orgACreated.organization.status, 'ACTIVE');
    assert.equal(orgACreated.ownerMembership.status, 'ACTIVE');
    assert.equal(orgACreated.settings.publicCatalogEnabled, true);

    const orgARoles = await listOrganizationRoles(orgACreated.organization.id);
    const orgBRoles = await listOrganizationRoles(orgBCreated.organization.id);
    assert.equal(orgARoles.length, SYSTEM_ROLE_TEMPLATES.length);
    assert.equal(orgBRoles.length, SYSTEM_ROLE_TEMPLATES.length);
    const orgAOwnerRole = orgARoles.find(r => r.key === 'OWNER')!;
    const orgBOwnerRole = orgBRoles.find(r => r.key === 'OWNER')!;
    assert.notEqual(orgAOwnerRole.id, orgBOwnerRole.id, 'Organization roles must not be shared across tenants');

    await expectDomainError(
      () => createOrganization({ slug: slugA, displayName: 'Dup', creatorAuthSubject: subjectOwnerA }),
      409,
      'DUPLICATE_SLUG',
      'duplicate slug'
    );
    await expectDomainError(
      () => createOrganization({ slug: 'Invalid_Slug!', displayName: 'Bad', creatorAuthSubject: subjectOwnerA }),
      400,
      'INVALID_SLUG',
      'invalid slug'
    );
    await expectDomainError(
      () => createOrganization({ slug: `secret-${runTag}`.slice(0, 50), displayName: 'Secret', creatorAuthSubject: subjectOwnerA, branding: { apiKey: 'leak' } }),
      400,
      'SECRET_IN_SETTINGS',
      'secret in branding'
    );

    // Verify invalid organization status constraint at DB level & clean rollback
    let invalidStatusRejected = false;
    try {
      await withPostgresTransaction({}, async tx => {
        await tx.query(
          `INSERT INTO organizations (id, slug, display_name, status) VALUES ($1, $2, 'Broken', 'BOGUS')`,
          [crypto.randomUUID(), `bogus-${runTag}`.slice(0, 50)]
        );
      });
    } catch (error: any) {
      invalidStatusRejected = error?.code === '23514';
    }
    assert.ok(invalidStatusRejected, 'Invalid organization status must be rejected by CHECK constraint');

    // Verify failed atomic organization creation leaves no ownerless org
    const rollbackSlug = `rollback-${runTag}`.slice(0, 50);
    await expectDomainError(
      () => createOrganization({ slug: rollbackSlug, displayName: '   ', creatorAuthSubject: subjectOwnerA }),
      400,
      'INVALID_DISPLAY_NAME'
    );
    await withPostgresTransaction({ readOnly: true }, async tx => {
      const check = await tx.query('SELECT id FROM organizations WHERE slug = $1', [rollbackSlug]);
      assert.equal(check.rows.length, 0, 'Failed organization creation must not commit an ownerless organization');
    });

    // Settings update, suspend, reactivate
    const updatedSettings = await updateOrganizationSettings(orgACreated.organization.id, {
      displayName: 'Alpha Realty Group Updated',
      branding: { primaryColor: '#1E293B', theme: 'light' },
      locale: 'en-US',
    });
    assert.equal(updatedSettings.organization.displayName, 'Alpha Realty Group Updated');
    assert.equal((await getOrganizationSettings(orgACreated.organization.id))?.locale, 'en-US');

    await suspendOrganization(orgACreated.organization.id);
    await expectDomainError(
      () => resolveTenantContextForSubject({ authSubject: subjectOwnerA, organizationId: orgACreated.organization.id }),
      403,
      'ORGANIZATION_ACCESS_DENIED',
      'suspended organization context'
    );
    await activateOrganization(orgACreated.organization.id);

    // -------------------------------------------------------------
    // C & D. MEMBERSHIPS, MULTI-ORG ROLES, RBAC & ESCALATION GUARDS
    // -------------------------------------------------------------
    const ownerCtxA = await resolveTenantContextForSubject({
      authSubject: subjectOwnerA,
      organizationId: orgACreated.organization.id,
    });
    assert.deepEqual(ownerCtxA.roleKeys, ['OWNER']);
    assert.equal(ownerCtxA.permissions.length, PERMISSION_CATALOG.length);

    // Add multi-org user to Org A as ANALYST (already OWNER in Org B!)
    const multiMemA = await createOrInviteMembership({
      organizationId: orgACreated.organization.id,
      targetAuthSubject: subjectMulti,
      status: 'INVITED',
      roleKeys: ['ANALYST'],
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });
    assert.equal(multiMemA.status, 'INVITED');

    // INVITED membership must grant no access yet
    await expectDomainError(
      () => resolveTenantContextForSubject({ authSubject: subjectMulti, organizationId: orgACreated.organization.id }),
      403,
      'ORGANIZATION_ACCESS_DENIED',
      'invited membership'
    );

    const activatedMultiMemA = await activateMembership(orgACreated.organization.id, multiMemA.id);
    assert.equal(activatedMultiMemA.status, 'ACTIVE');
    assert.equal(activatedMultiMemA.version, 2);

    // Duplicate membership rejected
    await expectDomainError(
      () => createOrInviteMembership({
        organizationId: orgACreated.organization.id,
        targetAuthSubject: subjectMulti,
        status: 'ACTIVE',
        roleKeys: ['VIEWER'],
        actorUserId: ownerCtxA.userId,
        actorRoleKeys: ownerCtxA.roleKeys,
        actorPermissions: ownerCtxA.permissions,
      }),
      409,
      'DUPLICATE_MEMBERSHIP',
      'duplicate membership'
    );

    // Multi-org context isolation: same user has ANALYST in Org A and OWNER in Org B
    const multiCtxA = await resolveTenantContextForSubject({
      authSubject: subjectMulti,
      organizationId: orgACreated.organization.id,
    });
    const multiCtxB = await resolveTenantContextForSubject({
      authSubject: subjectMulti,
      organizationId: orgBCreated.organization.id,
    });
    assert.deepEqual(multiCtxA.roleKeys, ['ANALYST']);
    assert.deepEqual(multiCtxA.permissions, ['audit:read', 'connect:read', 'org:read', 'projects:read', 'properties:read']);
    assert.deepEqual(multiCtxB.roleKeys, ['OWNER']);
    assert.equal(multiCtxB.permissions.length, PERMISSION_CATALOG.length);
    assert.equal((await listUserOrganizations(subjectMulti)).length, 2);

    // Add ADMIN, SALES, INVENTORY_EDITOR, VIEWER in Org A and verify exact permissions
    const adminMem = await createOrInviteMembership({
      organizationId: orgACreated.organization.id,
      targetAuthSubject: subjectAdminA,
      status: 'ACTIVE',
      roleKeys: ['ADMIN'],
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });
    const salesMem = await createOrInviteMembership({
      organizationId: orgACreated.organization.id,
      targetAuthSubject: subjectSalesA,
      status: 'ACTIVE',
      roleKeys: ['SALES'],
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });
    const editorMem = await createOrInviteMembership({
      organizationId: orgACreated.organization.id,
      targetAuthSubject: subjectEditorA,
      status: 'ACTIVE',
      roleKeys: ['INVENTORY_EDITOR'],
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });
    const viewerMem = await createOrInviteMembership({
      organizationId: orgACreated.organization.id,
      targetAuthSubject: subjectViewerA,
      status: 'ACTIVE',
      roleKeys: ['VIEWER'],
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });

    const adminCtx = await resolveTenantContextForSubject({ authSubject: subjectAdminA, organizationId: orgACreated.organization.id });
    const salesCtx = await resolveTenantContextForSubject({ authSubject: subjectSalesA, organizationId: orgACreated.organization.id });
    const editorCtx = await resolveTenantContextForSubject({ authSubject: subjectEditorA, organizationId: orgACreated.organization.id });
    const viewerCtx = await resolveTenantContextForSubject({ authSubject: subjectViewerA, organizationId: orgACreated.organization.id });

    assert.equal(verifyPermissionGrant(adminCtx, 'members:manage'), true);
    assert.equal(verifyPermissionGrant(adminCtx, 'roles:manage'), false);
    assert.equal(verifyPermissionGrant(salesCtx, 'properties:write'), true);
    assert.equal(verifyPermissionGrant(salesCtx, 'drafts:publish'), false);
    assert.equal(verifyPermissionGrant(editorCtx, 'imports:apply'), true);
    assert.equal(verifyPermissionGrant(editorCtx, 'audit:read'), false);
    assert.equal(verifyPermissionGrant(viewerCtx, 'projects:read'), true);
    assert.equal(verifyPermissionGrant(viewerCtx, 'properties:write'), false);
    assert.equal(verifyPermissionGrant(ownerCtxA, 'nonexistent:permission'), false, 'Unknown permission must always be denied');

    // Multiple roles combine correctly (SALES + ANALYST)
    const orgAAnalystRole = orgARoles.find(r => r.key === 'ANALYST')!;
    await assignRoleToMembership({
      organizationId: orgACreated.organization.id,
      membershipId: salesMem.id,
      roleId: orgAAnalystRole.id,
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });
    const combinedSalesCtx = await resolveTenantContextForSubject({ authSubject: subjectSalesA, organizationId: orgACreated.organization.id });
    assert.deepEqual(combinedSalesCtx.roleKeys, ['ANALYST', 'SALES']);
    assert.equal(verifyPermissionGrant(combinedSalesCtx, 'audit:read'), true);
    assert.equal(verifyPermissionGrant(combinedSalesCtx, 'properties:write'), true);

    // Missing role grants zero permissions
    await removeRoleFromMembership({
      organizationId: orgACreated.organization.id,
      membershipId: viewerMem.id,
      roleId: orgARoles.find(r => r.key === 'VIEWER')!.id,
      actorRoleKeys: ownerCtxA.roleKeys,
    });
    const rolelessPerms = await resolveEffectivePermissions(orgACreated.organization.id, viewerMem.id);
    assert.deepEqual(rolelessPerms.permissions, []);
    await assignRoleToMembership({
      organizationId: orgACreated.organization.id,
      membershipId: viewerMem.id,
      roleId: orgARoles.find(r => r.key === 'VIEWER')!.id,
      actorUserId: ownerCtxA.userId,
      actorRoleKeys: ownerCtxA.roleKeys,
      actorPermissions: ownerCtxA.permissions,
    });

    // Cross-organization role assignment rejected at both service and DB constraint level
    await expectDomainError(
      () => assignRoleToMembership({
        organizationId: orgACreated.organization.id,
        membershipId: adminMem.id,
        roleId: orgBOwnerRole.id,
        actorUserId: ownerCtxA.userId,
        actorRoleKeys: ownerCtxA.roleKeys,
        actorPermissions: ownerCtxA.permissions,
      }),
      404,
      'ROLE_NOT_FOUND',
      'cross-org service role assignment'
    );

    let crossOrgDbRejected = false;
    try {
      await withPostgresTransaction({}, async tx => {
        await tx.query(
          `INSERT INTO membership_roles (organization_id, membership_id, role_id) VALUES ($1, $2, $3)`,
          [orgACreated.organization.id, adminMem.id, orgBOwnerRole.id]
        );
      });
    } catch (error: any) {
      crossOrgDbRejected = error?.code === '23503';
    }
    assert.ok(crossOrgDbRejected, 'Cross-organization role assignment must fail at DB FK level (23503)');

    // Privilege escalation & last-owner protection
    await expectDomainError(
      () => assignRoleToMembership({
        organizationId: orgACreated.organization.id,
        membershipId: viewerMem.id,
        roleId: orgAOwnerRole.id,
        actorUserId: adminCtx.userId,
        actorRoleKeys: adminCtx.roleKeys,
        actorPermissions: adminCtx.permissions,
      }),
      403,
      'OWNER_PRIVILEGE_REQUIRED',
      'non-owner assigning OWNER'
    );
    await expectDomainError(
      () => createOrganizationRole({
        organizationId: orgACreated.organization.id,
        key: 'CUSTOM_ESCALATION',
        displayName: 'Escalation',
        permissions: ['roles:manage'],
        actorRoleKeys: adminCtx.roleKeys,
        actorPermissions: adminCtx.permissions,
      }),
      403,
      'PRIVILEGE_ESCALATION_DENIED',
      'non-owner granting roles:manage'
    );
    await expectDomainError(
      () => revokeMembership(orgACreated.organization.id, orgACreated.ownerMembership.id, undefined, ownerCtxA.roleKeys),
      409,
      'LAST_OWNER_PROTECTED',
      'revoking sole active OWNER'
    );
    await expectDomainError(
      () => removeRoleFromMembership({
        organizationId: orgACreated.organization.id,
        membershipId: orgACreated.ownerMembership.id,
        roleId: orgAOwnerRole.id,
        actorRoleKeys: ownerCtxA.roleKeys,
      }),
      409,
      'LAST_OWNER_PROTECTED',
      'removing sole active OWNER role'
    );

    // Suspended membership grants no access
    await suspendMembership(orgACreated.organization.id, editorMem.id, undefined, ownerCtxA.roleKeys);
    assert.deepEqual((await resolveEffectivePermissions(orgACreated.organization.id, editorMem.id)).permissions, []);
    await expectDomainError(
      () => resolveTenantContextForSubject({ authSubject: subjectEditorA, organizationId: orgACreated.organization.id }),
      403,
      'ORGANIZATION_ACCESS_DENIED',
      'suspended membership'
    );

    // -------------------------------------------------------------
    // E. TENANT CONTEXT IMMUTABILITY & VALIDATION
    // -------------------------------------------------------------
    const frozenCtx = buildImmutableTenantContext({
      organizationId: orgACreated.organization.id,
      membershipId: adminMem.id,
      userId: adminCtx.userId,
      roleKeys: ['ADMIN'],
      permissions: ['org:read'],
      membershipVersion: 1,
    });
    assert.throws(() => { (frozenCtx as any).organizationId = orgBCreated.organization.id; }, TypeError);
    assert.throws(() => { (frozenCtx.permissions as string[]).push('roles:manage'); }, TypeError);

    await expectDomainError(
      () => resolveTenantContextForSubject({ authSubject: subjectOwnerA, organizationId: 'not-a-uuid' }),
      400,
      'INVALID_UUID',
      'invalid organization UUID'
    );
    await expectDomainError(
      () => resolveTenantContextForSubject({ authSubject: subjectOutsider, organizationId: orgACreated.organization.id }),
      403,
      'ORGANIZATION_ACCESS_DENIED',
      'non-member access'
    );

    // -------------------------------------------------------------
    // G. POSTGRESQL TRANSACTION-LOCAL CONTEXT & POOL RESET TESTS
    // -------------------------------------------------------------
    await assert.rejects(
      () => withTenantTransaction(null as any, async () => undefined),
      /Tenant transaction context is required/
    );
    await assert.rejects(
      () => withTenantTransaction({ organizationId: 'invalid-uuid', userId: ownerCtxA.userId, membershipId: ownerCtxA.membershipId }, async () => undefined),
      /Invalid tenant transaction context/
    );
    await assert.rejects(
      () => withTenantTransaction({ organizationId: orgACreated.organization.id, source: 'staff' } as any, async () => undefined),
      /Incomplete staff TenantContext/
    );

    await withTenantTransaction(ownerCtxA, async tx => {
      const res = await tx.query<{ org: string; usr: string; mem: string; req: string }>(
        `SELECT current_setting('app.organization_id', true) AS org,
                current_setting('app.user_id', true) AS usr,
                current_setting('app.membership_id', true) AS mem,
                current_setting('app.request_id', true) AS req`
      );
      assert.equal(res.rows[0].org, ownerCtxA.organizationId);
      assert.equal(res.rows[0].usr, ownerCtxA.userId);
      assert.equal(res.rows[0].mem, ownerCtxA.membershipId);
      assert.equal(res.rows[0].req, ownerCtxA.requestId);
    });

    // Rollback resets local context and does not leak to subsequent pooled transactions
    await assert.rejects(
      () => withTenantTransaction(multiCtxB, async tx => {
        const res = await tx.query<{ org: string }>(`SELECT current_setting('app.organization_id', true) AS org`);
        assert.equal(res.rows[0].org, multiCtxB.organizationId);
        throw new Error('intentional tenant tx rollback');
      }),
      /intentional tenant tx rollback/
    );

    // Exhaust/reacquire across pool clients to ensure no client retains app.organization_id
    const pool = getPostgresPool();
    const clients = await Promise.all(Array.from({ length: Math.min(3, pool.totalCount || 1) }, () => pool.connect()));
    try {
      for (const client of clients) {
        const leakCheck = await client.query<{ org: string | null }>(`SELECT NULLIF(current_setting('app.organization_id', true), '') AS org`);
        assert.equal(leakCheck.rows[0].org, null, 'Pooled connection must never retain app.organization_id after commit or rollback');
      }
    } finally {
      for (const client of clients) client.release();
    }

    // -------------------------------------------------------------
    // F & H. HTTP INTEGRATION TESTS & IMMEDIATE REVOCATION
    // -------------------------------------------------------------
    const testApp = express();
    testApp.use(express.json());
    testApp.use('/api/organizations', organizationRouter);
    const server = http.createServer(testApp);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const baseUrl = `http://127.0.0.1:${address.port}/api/organizations`;

    try {
      const ownerTokenA = signTestJwt({ id: subjectOwnerA, username: 'ownera', email: 'owner-a@example.test', role: 'ADMIN', fullName: 'Owner A' });
      const multiToken = signTestJwt({ id: subjectMulti, username: 'multi', email: 'multi@example.test', role: 'ADMIN', fullName: 'Multi' });
      const viewerTokenA = signTestJwt({ id: subjectViewerA, username: 'viewera', email: 'viewer-a@example.test', role: 'ADMIN', fullName: 'Viewer A' }); // Note: stale/high JWT role!
      const outsiderToken = signTestJwt({ id: subjectOutsider, username: 'outsider', email: 'out@example.test', role: 'ADMIN', fullName: 'Outsider' });

      // Missing auth -> 401
      const noAuthRes = await fetch(baseUrl);
      assert.equal(noAuthRes.status, 401);

      // Invalid token -> rejected (403 per existing authenticateToken contract)
      const badTokenRes = await fetch(baseUrl, { headers: { Authorization: 'Bearer invalid.jwt.token' } });
      assert.equal(badTokenRes.status, 403);

      // Missing membership -> 403
      const outsiderOrgRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: { Authorization: `Bearer ${outsiderToken}` },
      });
      assert.equal(outsiderOrgRes.status, 403);

      // Client-supplied JWT role 'ADMIN' ignored; VIEWER membership lacks org:manage -> 403
      const viewerPatchRes = await fetch(`${baseUrl}/${orgACreated.organization.id}/settings`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${viewerTokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Hijacked' }),
      });
      assert.equal(viewerPatchRes.status, 403);

      // Valid authorized request succeeds
      const ownerGetRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: { Authorization: `Bearer ${ownerTokenA}` },
      });
      assert.equal(ownerGetRes.status, 200);

      // Route vs header org mismatch rejected (400)
      const mismatchRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: {
          Authorization: `Bearer ${multiToken}`,
          'X-Organization-Id': orgBCreated.organization.id,
        },
      });
      assert.equal(mismatchRes.status, 400);

      // Strict body validation rejects client-supplied permissions/role injection
      const bodyTamperRes = await fetch(`${baseUrl}/${orgACreated.organization.id}/settings`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${ownerTokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'Valid', permissions: ['roles:manage'] }),
      });
      assert.equal(bodyTamperRes.status, 400);

      // ESSENTIAL IMMEDIATE REVOCATION FLOW:
      // 1-4. Multi-user with valid JWT accesses Org A -> 200
      const beforeRevokeRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: { Authorization: `Bearer ${multiToken}` },
      });
      assert.equal(beforeRevokeRes.status, 200);

      // 5. Revoke multi-user's membership in Org A via HTTP
      const revokeRes = await fetch(`${baseUrl}/${orgACreated.organization.id}/members/${multiMemA.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${ownerTokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'REVOKED' }),
      });
      assert.equal(revokeRes.status, 200);
      const revokedPayload = (await revokeRes.json()) as any;
      assert.equal(revokedPayload.membership.status, 'REVOKED');
      assert.ok(revokedPayload.membership.revokedAt, 'Revoked membership must retain revokedAt timestamp');

      // Historical record preserved
      const historicalMem = await getMembershipById(orgACreated.organization.id, multiMemA.id);
      assert.equal(historicalMem?.status, 'REVOKED');
      const orgAMembers = await listOrganizationMembers(orgACreated.organization.id);
      assert.ok(orgAMembers.some(m => m.membershipId === multiMemA.id && m.status === 'REVOKED'));

      // 6-7. Same still-valid JWT immediately fails on Org A -> 403
      const afterRevokeRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: { Authorization: `Bearer ${multiToken}` },
      });
      assert.equal(afterRevokeRes.status, 403);

      // 8. Cannot regain access to Org A by switching org header, while Org B (separate membership) remains intact
      const tamperOrgRes = await fetch(`${baseUrl}/${orgACreated.organization.id}`, {
        headers: { Authorization: `Bearer ${multiToken}`, 'X-Organization-Id': orgACreated.organization.id },
      });
      assert.equal(tamperOrgRes.status, 403);

      const orgBStillWorksRes = await fetch(`${baseUrl}/${orgBCreated.organization.id}`, {
        headers: { Authorization: `Bearer ${multiToken}` },
      });
      assert.equal(orgBStillWorksRes.status, 200);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    // Clean up synthetic test records without touching baseline schema/migrations
    const migClient = await getMigrationPool().connect();
    try {
      await migClient.query('BEGIN');
      if (createdOrgIds.length > 0) {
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
      console.error('Stage 3.5 synthetic test cleanup failed:', err instanceof Error ? err.message : err);
    } finally {
      migClient.release();
    }
  }
}
