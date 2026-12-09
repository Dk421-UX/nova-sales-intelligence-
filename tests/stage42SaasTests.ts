import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { withSaasTenant } from '../server/routes/saasApi.ts';
import { discoverWorkspaceDatasetRelationships } from '../server/services/ingestion/crossDatasetAnalyzer.ts';
import { analyzeAndStageIngestion, approveAndExecuteIngestion } from '../server/services/ingestion/orchestrator.ts';
import { deleteTenantImportObject } from '../server/services/storage/objectStorage.ts';
import {
  acceptInvitationToken,
  authenticateIndividualUser,
  completePasswordReset,
  createInvitationToken,
  initiatePasswordReset,
  onboardCompanyWorkspace,
  registerIndividualUser,
  revokeInvitation,
  verifyUserEmailToken,
} from '../server/services/tenant/saasAuthService.ts';
import { TenantDomainError } from '../server/services/tenant/types.ts';

type Assert = (condition: boolean, testName: string, details?: unknown) => void;

async function rejects(action: () => Promise<unknown>, code: string): Promise<boolean> {
  try {
    await action();
    return false;
  } catch (error) {
    return error instanceof TenantDomainError && error.code === code;
  }
}

async function middlewareStatus(userId: string, organizationId: string): Promise<number> {
  const middleware = withSaasTenant('org:read');
  let status = 0;
  await middleware(
    { user: { id: userId }, params: { organizationId }, headers: {} } as any,
    { status: (code: number) => { status = code; return { json: () => undefined }; } } as any,
    () => { status = 200; }
  );
  return status;
}

export async function runStage42SaasAcceptanceTests(assert: Assert) {
  const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ownerEmail = `stage42-owner-${unique}@example.test`;
  const memberEmail = `stage42-member-${unique}@example.test`;
  const otherEmail = `stage42-other-${unique}@example.test`;
  const password = 'Stage42-Test-Password!';

  const ownerRegistration = await registerIndividualUser({ email: ownerEmail, password, displayName: 'Stage 42 Owner' });
  const ownerRow = getDb().prepare('SELECT password_hash FROM saas_users WHERE id = ?').get(ownerRegistration.user.id) as { password_hash: string };
  assert(ownerRow.password_hash !== password && ownerRow.password_hash.length > 30, 'Stage 4.2 registration stores a password hash rather than the password');
  assert(await rejects(() => registerIndividualUser({ email: ownerEmail, password, displayName: 'Duplicate' }), 'EMAIL_IN_USE'), 'Stage 4.2 registration rejects duplicate email addresses');
  assert((await authenticateIndividualUser({ identifier: ownerEmail, password })).user.id === ownerRegistration.user.id, 'Stage 4.2 individual login succeeds after registration');
  assert(await rejects(() => authenticateIndividualUser({ identifier: ownerEmail, password: 'incorrect-password' }), 'INVALID_CREDENTIALS'), 'Stage 4.2 individual login rejects invalid credentials');

  const orgA = await onboardCompanyWorkspace({
    existingAuthSubject: ownerRegistration.user.authSubject,
    companyName: 'Stage 42 Organization A',
    organizationSlug: `stage42-a-${unique}`,
  });
  const orgB = await onboardCompanyWorkspace({
    existingAuthSubject: ownerRegistration.user.authSubject,
    companyName: 'Stage 42 Organization B',
    organizationSlug: `stage42-b-${unique}`,
  });
  assert(orgA.organizations.length === 1 && orgB.organizations.length === 2, 'Stage 4.2 supports multiple organization memberships for one user');
  const rejectedOnboardingEmail = `stage42-rejected-${unique}@example.test`;
  assert(
    await rejects(() => onboardCompanyWorkspace({
      account: { email: rejectedOnboardingEmail, password, displayName: 'Rejected Onboarding' },
      companyName: 'Duplicate Workspace',
      organizationSlug: orgA.organization.slug,
    }), 'DUPLICATE_SLUG') && !getDb().prepare('SELECT id FROM saas_users WHERE email = ?').get(rejectedOnboardingEmail),
    'Stage 4.2 rejected combined onboarding does not leave a partial local account'
  );

  const ownerMembership = getDb().prepare('SELECT * FROM saas_memberships WHERE organization_id = ? AND user_id = ?').get(orgA.organization.id, ownerRegistration.user.id) as any;
  assert(ownerMembership.status === 'ACTIVE' && JSON.parse(ownerMembership.role_keys).includes('OWNER'), 'Stage 4.2 onboarding creates an active owner membership');

  const memberRegistration = await registerIndividualUser({ email: memberEmail, password, displayName: 'Stage 42 Member' });
  const invite = await createInvitationToken({
    organizationId: orgA.organization.id,
    email: memberEmail,
    roleKeys: ['VIEWER'],
    actorUserId: ownerRegistration.user.id,
    actorRoleKeys: JSON.parse(ownerMembership.role_keys),
    actorPermissions: JSON.parse(ownerMembership.permissions),
  });
  const storedInvite = getDb().prepare('SELECT token_hash FROM organization_invitations WHERE id = ?').get(invite.invitation.id) as { token_hash: string };
  assert(storedInvite.token_hash !== invite.inviteToken && storedInvite.token_hash.length === 64, 'Stage 4.2 invitation persistence stores only a token hash');
  const acceptance = await acceptInvitationToken({ rawToken: invite.inviteToken, acceptingAuthSubject: memberRegistration.user.authSubject });
  assert(acceptance.organizationId === orgA.organization.id && acceptance.roleKeys.includes('VIEWER'), 'Stage 4.2 invitation acceptance creates the assigned membership');
  assert(await rejects(() => acceptInvitationToken({ rawToken: invite.inviteToken, acceptingAuthSubject: memberRegistration.user.authSubject }), 'INVITATION_ALREADY_ACCEPTED'), 'Stage 4.2 invitation token is one-time use');
  assert((await middlewareStatus(memberRegistration.user.authSubject, orgA.organization.id)) === 200, 'Stage 4.2 authorized membership resolves tenant context');
  assert((await middlewareStatus(memberRegistration.user.authSubject, orgB.organization.id)) === 403, 'Stage 4.2 rejects manipulated cross-organization workspace access');

  const otherRegistration = await registerIndividualUser({ email: otherEmail, password, displayName: 'Stage 42 Other' });
  const revoked = await createInvitationToken({ organizationId: orgA.organization.id, email: otherEmail, actorUserId: ownerRegistration.user.id, actorRoleKeys: JSON.parse(ownerMembership.role_keys), actorPermissions: JSON.parse(ownerMembership.permissions) });
  await revokeInvitation(orgA.organization.id, revoked.invitation.id, ownerRegistration.user.id);
  assert(await rejects(() => acceptInvitationToken({ rawToken: revoked.inviteToken, acceptingAuthSubject: otherRegistration.user.authSubject }), 'INVITATION_REVOKED'), 'Stage 4.2 revoked invitations cannot be accepted');

  const expired = await createInvitationToken({ organizationId: orgA.organization.id, email: otherEmail, actorUserId: ownerRegistration.user.id, actorRoleKeys: JSON.parse(ownerMembership.role_keys), actorPermissions: JSON.parse(ownerMembership.permissions) });
  getDb().prepare("UPDATE organization_invitations SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expired.invitation.id);
  assert(await rejects(() => acceptInvitationToken({ rawToken: expired.inviteToken, acceptingAuthSubject: otherRegistration.user.authSubject }), 'INVITATION_EXPIRED'), 'Stage 4.2 expired invitations cannot be accepted');

  // Email verification & password reset lifecycle
  if (ownerRegistration.emailVerificationToken) {
    const ver = await verifyUserEmailToken(ownerRegistration.emailVerificationToken);
    assert(ver.verified === true, 'Stage 4.2 email verification token marks user email verified');
  }
  const resetReq = await initiatePasswordReset(otherEmail);
  assert(Boolean(resetReq.resetToken), 'Stage 4.2 forgot-password issues reset token in non-production');
  if (resetReq.resetToken) {
    const newPwd = 'Reset-Stage42-NewPass!';
    await completePasswordReset({ token: resetReq.resetToken, newPassword: newPwd });
    assert((await authenticateIndividualUser({ identifier: otherEmail, password: newPwd })).user.id === otherRegistration.user.id, 'Stage 4.2 password reset updates credentials cleanly');
  }

  // Customer Master, Purchase Promotion, Source Provenance & Cross-Dataset Relationship Discovery
  const orgACtx = Object.freeze({
    organizationId: orgA.organization.id,
    membershipId: ownerMembership.id,
    userId: ownerRegistration.user.id,
    roleKeys: Object.freeze(['OWNER']),
    permissions: Object.freeze(['imports:apply', 'org:read', 'properties:read', 'properties:write'] as any[]),
    membershipVersion: 1,
    requestId: 'stage42-data-test',
    source: 'staff' as const,
  });

  const cleanupKeys: Array<{ orgId: string; key: string }> = [];
  try {
    const custCsv = Buffer.from('Client Name,Mobile,Email,City,Custom Tier\nPriya Sharma,9876501111,priya@example.test,Chennai,Gold\n', 'utf-8');
    const custAn = await analyzeAndStageIngestion(orgACtx, { buffer: custCsv, filename: 'orgA-customers.csv', mimeType: 'text/csv' });
    cleanupKeys.push({ orgId: orgA.organization.id, key: custAn.storageKey });
    assert(Array.isArray(custAn.inferredSchema) && custAn.inferredSchema.some((c: any) => c.sourceHeader === 'Custom Tier' && c.isUnknownToTemplate), 'Stage 4.2 dynamic schema inference preserves unknown columns');
    await approveAndExecuteIngestion(orgACtx, custAn.importId, { skipInvalid: true });

    const purchCsv = Buffer.from('Buyer Name,Phone,Purchase Value,Purchase Date,Site Name\nPriya Sharma,+91 9876501111,"₹35,00,000",2026-02-10,Emerald Park\n', 'utf-8');
    const purchAn = await analyzeAndStageIngestion(orgACtx, { buffer: purchCsv, filename: 'orgA-purchases.csv', mimeType: 'text/csv' });
    cleanupKeys.push({ orgId: orgA.organization.id, key: purchAn.storageKey });
    await approveAndExecuteIngestion(orgACtx, purchAn.importId, { skipInvalid: true });

    const custList = await customerRepository.listCustomers(orgACtx, { q: 'Priya' });
    assert(custList.length >= 1, 'Stage 4.2 promotes approved customer imports into normalized customers table');

    const profile360 = await customerRepository.getCustomer360(orgACtx, custList[0].id);
    assert(Boolean(profile360 && profile360.contacts.length >= 1 && profile360.provenance.length >= 1), 'Stage 4.2 Customer 360 exposes contacts and source provenance lineage');

    const purchList = await customerRepository.listPurchases(orgACtx);
    assert(purchList.length >= 1 && Number(purchList[0].amount) === 3500000, 'Stage 4.2 promotes approved purchase imports into normalized customer_purchases');

    const rels = await discoverWorkspaceDatasetRelationships(orgACtx);
    assert(rels.some(r => r.relationshipType === 'CUSTOMER_TO_PURCHASE' && r.evidence.overlapCount >= 1), 'Stage 4.2 discovers cross-dataset CUSTOMER_TO_PURCHASE relationship with evidence');

    const analytics = await customerRepository.getWorkspaceAnalytics(orgACtx);
    assert(analytics.total_customers >= 1 && analytics.total_purchases >= 1, 'Stage 4.2 workspace analytics computes real database metrics');

    // Frontend SaaS transformation & NOVA tenant preservation contracts
    const appCode = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf-8');
    const landingCode = fs.readFileSync(path.resolve(process.cwd(), 'src/views/SaasLandingView.tsx'), 'utf-8');
    assert(appCode.includes('SaasLandingView') && appCode.includes('SaasAuthOnboardingView') && appCode.includes('CustomerHomeView'), 'Stage 4.2 App integrates universal SaaS landing/auth while preserving NOVA storefront');
    assert(landingCode.includes('Universal Data Intelligence Platform'), 'Stage 4.2 public landing uses approved configurable universal platform identity');
  } finally {
    for (const k of cleanupKeys) {
      try { await deleteTenantImportObject(k.orgId, k.key); } catch {}
    }
  }
}
