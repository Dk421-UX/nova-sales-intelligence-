import fs from 'fs';
import path from 'path';
import express from 'express';
import { Server } from 'http';
import { fileURLToPath } from 'url';
import { saasRouter } from '../server/routes/saasApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { qualityRouter } from '../server/routes/qualityApi.ts';
import {
  cleanDateField,
  cleanEmailAddress,
  cleanRegionalPhone,
  normalizeCustomerName,
} from '../server/services/quality/dataCleaningEngine.ts';
import { discoverDuplicateCustomers } from '../server/services/quality/entityResolutionEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

export async function runStage43QualityTests(assertFn: (cond: boolean, msg: string) => void) {
  console.log('\n[TEST GROUP 20] Stage 4.3 Data Cleaning, Entity Resolution, Conflicts, Merge & Viyaan AI SaaS');

  // 1. Unit checks: Regional Data Cleaning Engine
  const usPhone = cleanRegionalPhone('(415) 555-2671', {
    defaultCountryCode: 'US',
    phoneDialCode: '+1',
    defaultCurrency: 'USD',
    dateFormat: 'MDY',
    thresholds: { exact: 90, strongProbable: 70, possible: 48 },
  });
  assertFn(usPhone.normalizedValue === '+14155552671' && usPhone.rawValue === '(415) 555-2671', 'Regional US phone normalizes cleanly while preserving raw value');

  const mdyDate = cleanDateField('03/25/2026', {
    defaultCountryCode: 'US',
    phoneDialCode: '+1',
    defaultCurrency: 'USD',
    dateFormat: 'MDY',
    thresholds: { exact: 90, strongProbable: 70, possible: 48 },
  });
  assertFn(mdyDate.normalizedValue === '2026-03-25', 'Regional MDY date parses cleanly to ISO');

  const badName = normalizeCustomerName('test');
  assertFn(badName.issue?.issueType === 'SUSPICIOUS', 'Suspicious placeholder name is flagged without destructive alteration');

  const badEmail = cleanEmailAddress('buyer@mailinator.com');
  assertFn(badEmail.issue?.issueType === 'SUSPICIOUS' && badEmail.normalizedValue === 'buyer@mailinator.com', 'Disposable email domain is flagged as suspicious');

  // 2. Unit checks: Explainable Entity Resolution (shared phone + different names MUST NOT be EXACT)
  const familyCheck = discoverDuplicateCustomers([
    {
      id: 'c_1',
      customerName: 'Arjun Subramanian',
      normalizedName: 'arjun subramanian',
      city: 'Chennai',
      customerStatus: 'ACTIVE',
      phones: ['+919840111222'],
      rawPhones: ['9840111222'],
      emails: [],
      rawEmails: [],
      projectRefs: [],
      purchaseRefs: [],
    },
    {
      id: 'c_2',
      customerName: 'Meenakshi Sundaram',
      normalizedName: 'meenakshi sundaram',
      city: 'Chennai',
      customerStatus: 'ACTIVE',
      phones: ['+919840111222'],
      rawPhones: ['+91 98401 11222'],
      emails: [],
      rawEmails: [],
      projectRefs: [],
      purchaseRefs: [],
    },
  ]);
  assertFn(
    familyCheck.candidates.length === 1 &&
      familyCheck.candidates[0].matchTier !== 'EXACT' &&
      familyCheck.candidates[0].conflictingSignals.some(s => s.field === 'customer_name'),
    'Shared phone with different names flags name conflict instead of auto-classifying as EXACT match'
  );

  // 3. Full HTTP End-to-End Integration (Onboarding, Customers, Quality Scan, Conflict, Transactional Merge, Idempotence, Remediation, Security)
  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/quality', qualityRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}`;
    const suffix = Date.now().toString(36);

    // Onboard Org A and Org B
    const onbA = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Company Alpha ${suffix}`,
        organizationSlug: `company-alpha-${suffix}`,
        account: {
          displayName: 'Quality Owner A',
          email: `qownerA.${suffix}@company-a.test`,
          password: 'StrongPassword123!',
        },
      }),
    });
    assertFn(onbA.status === 201, 'Stage 4.3 Company Alpha onboarding succeeds');
    const dataA = await onbA.json() as any;
    const tokenA = dataA.token as string;
    const orgAId = dataA.organization.id as string;

    const onbB = await fetch(`${base}/api/saas/onboarding`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        companyName: `Company Beta ${suffix}`,
        organizationSlug: `company-beta-${suffix}`,
        account: {
          displayName: 'Quality Owner B',
          email: `qownerB.${suffix}@company-b.test`,
          password: 'StrongPassword123!',
        },
      }),
    });
    assertFn(onbB.status === 201, 'Stage 4.3 Company Beta onboarding succeeds');
    const dataB = await onbB.json() as any;
    const tokenB = dataB.token as string;

    // Invite a VIEWER to Org A to verify unauthorized merge rejection
    const invRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/invitations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `viewer.${suffix}@company-a.test`, roleKeys: ['VIEWER'] }),
    });
    const invData = await invRes.json() as any;
    const regViewer = await fetch(`${base}/api/saas/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `viewer.${suffix}@company-a.test`, password: 'StrongPassword123!', displayName: 'Viewer Staff' }),
    });
    const viewerToken = ((await regViewer.json()) as any).token as string;
    await fetch(`${base}/api/saas/invitations/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: invData.inviteToken }),
    });

    // Update Org A regional rules
    const rulesRes = await fetch(`${base}/api/crm/quality/rules`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultCountryCode: 'IN', phoneDialCode: '+91', defaultCurrency: 'INR', dateFormat: 'DMY' }),
    });
    assertFn(rulesRes.status === 200, 'Company regional cleaning rules update succeeds');

    // Create two duplicate customers in Org A with differing city (creates conflict + strong match) and purchases on both
    const c1Res = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Karthik Natarajan',
        city: 'Chennai',
        contacts: [{ contactType: 'PHONE', value: '9840555666', isPrimary: true }],
      }),
    });
    const c1 = ((await c1Res.json()) as any).customer;

    const c2Res = await fetch(`${base}/api/crm/customers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName: 'Karthik Natarajan',
        city: 'Coimbatore',
        contacts: [
          { contactType: 'PHONE', value: '+91 98405 55666', isPrimary: true },
          { contactType: 'EMAIL', value: 'karthik.n@realdomain.in' },
        ],
      }),
    });
    const c2 = ((await c2Res.json()) as any).customer;

    // Record a purchase on c2 so we verify it survives the merge into c1
    const p2Res = await fetch(`${base}/api/crm/customers/purchases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: c2.id,
        projectNameRaw: 'Skyline Enclave',
        propertyNumberRaw: 'P-42',
        amount: 2500000,
        purchaseDate: '2026-04-01',
      }),
    });
    assertFn(p2Res.status === 201, 'Purchase created on second duplicate customer');

    // Run quality assessment
    const assessRes = await fetch(`${base}/api/crm/quality/assess`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(assessRes.status === 200, 'Quality assessment executes cleanly');
    const assessData = await assessRes.json() as any;
    assertFn(assessData.summary.candidatesDetected >= 1, 'Duplicate customer candidate detected by blocking engine');
    assertFn(assessData.summary.conflictsDetected >= 1, 'City conflict detected between duplicate customers');

    // Cross-company security check: Org B cannot read Org A's quality overview or candidates
    const crossRes = await fetch(`${base}/api/crm/quality/overview`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(crossRes.status === 403, 'Cross-company access to quality overview is rejected with 403');

    // Viewer role cannot execute customer merge
    const viewerMergeRes = await fetch(`${base}/api/crm/quality/merges`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerToken}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ survivingCustomerId: c1.id, mergedCustomerId: c2.id }),
    });
    assertFn(viewerMergeRes.status === 403, 'VIEWER role is rejected from executing customer merges (403)');

    // Inspect candidates and conflicts
    const candListRes = await fetch(`${base}/api/crm/quality/candidates`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const candidates = ((await candListRes.json()) as any).candidates as any[];
    assertFn(candidates.length >= 1 && Boolean(candidates[0].explanation), 'Candidate list includes explainable evidence and side-by-side profiles');
    const candId = candidates[0].id;

    const confListRes = await fetch(`${base}/api/crm/quality/conflicts`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const conflicts = ((await confListRes.json()) as any).conflicts as any[];
    assertFn(conflicts.length >= 1, 'Field conflicts list returns detected city conflict');

    // Resolve conflict
    const resolveConfRes = await fetch(`${base}/api/crm/quality/conflicts/${conflicts[0].id}/resolve`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'RESOLVED_LEFT', resolutionNotes: 'Confirmed Chennai primary address' }),
    });
    assertFn(resolveConfRes.status === 200, 'Field conflict resolution persists cleanly');

    // Execute transactional merge (c2 -> c1)
    const idempKey = `stage43-merge-${suffix}`;
    const mergeRes = await fetch(`${base}/api/crm/quality/merges`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        survivingCustomerId: c1.id,
        mergedCustomerId: c2.id,
        candidateId: candId,
        idempotencyKey: idempKey,
        preferredFields: { city: 'Chennai' },
      }),
    });
    assertFn(mergeRes.status === 201, 'Transactional customer merge succeeds');
    const mergeData = await mergeRes.json() as any;
    const mergeId = mergeData.merge.id as string;
    assertFn(mergeData.merge.reassigned_purchases_count === 1, 'Purchase from merged customer was reassigned to surviving customer');

    // Idempotent merge replay returns 200 without duplicating work
    const replayRes = await fetch(`${base}/api/crm/quality/merges`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        survivingCustomerId: c1.id,
        mergedCustomerId: c2.id,
        candidateId: candId,
        idempotencyKey: idempKey,
      }),
    });
    const replayData = await replayRes.json() as any;
    assertFn(replayRes.status === 200 && replayData.idempotentReplay === true, 'Duplicate merge request is safely idempotent');

    // Verify Customer 360 on surviving c1 has purchases, contacts, aliases, and mergeHistory
    const c1ProfileRes = await fetch(`${base}/api/crm/customers/${c1.id}`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const c1Profile = await c1ProfileRes.json() as any;
    assertFn(c1Profile.purchases.length === 1 && c1Profile.contacts.length >= 3, 'Surviving Customer 360 retains all contacts and purchases');
    assertFn(Array.isArray(c1Profile.aliases) && c1Profile.aliases.length >= 1, 'Surviving Customer 360 records merged customer alias');
    assertFn(Array.isArray(c1Profile.mergeHistory) && c1Profile.mergeHistory.length === 1, 'Surviving Customer 360 exposes merge history');

    // Controlled merge remediation (undo/restore)
    const remRes = await fetch(`${base}/api/crm/quality/merges/${mergeId}/remediate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes: 'Testing controlled recovery' }),
    });
    assertFn(remRes.status === 200, 'Controlled merge remediation restores merged customer cleanly');

    const c2AfterRemRes = await fetch(`${base}/api/crm/customers/${c2.id}`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    const c2AfterRem = await c2AfterRemRes.json() as any;
    assertFn(
      c2AfterRem.customer.customer_status === 'ACTIVE' && c2AfterRem.purchases.length === 1,
      'Remediated customer is restored to ACTIVE with its original purchase'
    );

    // 4. Strict Company Privacy, Private Logo Isolation & First-Login Password Change
    const metaRes = await fetch(`${base}/api/saas/platform-meta`);
    const metaData = await metaRes.json() as any;
    assertFn(
      metaRes.status === 200 &&
        metaData.providerName === 'Viyaan AI' &&
        Array.isArray(metaData.publicShowcases) &&
        metaData.publicShowcases.length === 0 &&
        !JSON.stringify(metaData).includes('Company Alpha') &&
        !JSON.stringify(metaData).includes('NOVA'),
      'Public platform-meta enforces strict company privacy (zero company enumeration)'
    );

    // Company logo upload (valid 1x1 PNG) + spoofed file rejection + cross-company 403 + delete
    const validPngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const logoFd = new FormData();
    logoFd.append('logo', new Blob([validPngBytes], { type: 'image/png' }), 'company-logo.png');
    const logoUpRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/logo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      body: logoFd,
    });
    assertFn(logoUpRes.status === 201, 'Valid PNG company logo uploads cleanly to private company storage');

    const badLogoFd = new FormData();
    badLogoFd.append('logo', new Blob([Buffer.from('<svg onload=alert(1)></svg>')], { type: 'image/png' }), 'spoof.png');
    const badLogoRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/logo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
      body: badLogoFd,
    });
    assertFn(badLogoRes.status === 400, 'Spoofed non-PNG/SVG logo upload is rejected with 400');

    const logoGetOwn = await fetch(`${base}/api/saas/workspaces/${orgAId}/logo`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(logoGetOwn.status === 200 && logoGetOwn.headers.get('content-type')?.includes('image/png') === true, 'Authorized company member retrieves private company logo');

    const logoGetCross = await fetch(`${base}/api/saas/workspaces/${orgAId}/logo`, {
      headers: { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgAId },
    });
    assertFn(logoGetCross.status === 403, 'Cross-company logo access is rejected with 403');

    const logoDelRes = await fetch(`${base}/api/saas/workspaces/${orgAId}/logo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId },
    });
    assertFn(logoDelRes.status === 200, 'Company administrator can remove company logo cleanly');

    // First-login / voluntary password change revokes previous session and accepts new password
    const chgPwdRes = await fetch(`${base}/api/saas/auth/change-password`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'StrongPassword123!', newPassword: 'UpdatedPassword456!' }),
    });
    assertFn(chgPwdRes.status === 200, 'Authenticated password change succeeds and issues fresh token');

    const oldTokenCheck = await fetch(`${base}/api/saas/workspaces`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assertFn(oldTokenCheck.status === 401, 'Old session token is immediately revoked after password change');

    const newPwdLogin = await fetch(`${base}/api/saas/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: `qownerA.${suffix}@company-a.test`, password: 'UpdatedPassword456!' }),
    });
    assertFn(newPwdLogin.status === 200, 'Login succeeds with updated password');

    // Server-side logout revocation
    const logoutRes = await fetch(`${base}/api/saas/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assertFn(logoutRes.status === 200, 'Server-side logout revokes active session cleanly');

    const postLogoutRes = await fetch(`${base}/api/saas/workspaces`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assertFn(postLogoutRes.status === 401, 'Revoked session token is immediately rejected with 401');

    // 5. Viyaan AI branding, two-action landing, privacy & responsive UI checks
    const logoExists = fs.existsSync(path.join(rootDir, 'public', 'viyaan-ai-logo.png'));
    assertFn(logoExists, 'Official Viyaan AI logo asset exists in public/viyaan-ai-logo.png');

    const landingSrc = fs.readFileSync(path.join(rootDir, 'src', 'views', 'SaasLandingView.tsx'), 'utf8');
    assertFn(
      landingSrc.includes('/viyaan-ai-logo.png') &&
        landingSrc.includes('Viyaan AI') &&
        landingSrc.includes('Sign In to Your Account') &&
        landingSrc.includes('Create Company Workspace') &&
        landingSrc.includes('saas-hero-grid') &&
        !landingSrc.includes('Public Company Showcases') &&
        !landingSrc.includes('PostgreSQL') &&
        !landingSrc.includes('RLS'),
      'Public landing view shows the two main actions with Viyaan AI branding, responsive layout, zero company directory, and no technical jargon'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
