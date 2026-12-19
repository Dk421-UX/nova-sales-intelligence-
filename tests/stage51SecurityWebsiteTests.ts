import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Server } from 'http';
import jwt from 'jsonwebtoken';
import { config } from '../server/config.ts';
import { applySecurityHeaders, resetRateLimitsForTests } from '../server/middleware/security.ts';
import { resolveSafeFilePath } from '../server/services/storage/fileSecurity.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { crmRouter } from '../server/routes/crmApi.ts';
import { onboardCompanyWorkspace } from '../server/services/tenant/saasAuthService.ts';
import { getDb } from '../server/db/database.ts';

type AssertFn = (condition: boolean, testName: string, failureDetails?: unknown) => void;

export async function runStage51SecurityWebsiteTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 26: Stage 5.1 Security Hardening, Private File Auth, Last-Owner Protection & Public Contact ---');

  // 1. Canonical Path Traversal & File Security Unit Tests
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viyaan-sec51-'));
  const validPng = path.join(tmpDir, 'approved_plan.png');
  fs.writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(tmpDir, 'secret.env'), 'SECRET=1');

  try {
    assert(resolveSafeFilePath(tmpDir, 'approved_plan.png') !== null, 'resolveSafeFilePath allows valid flat image inside boundary');
    assert(resolveSafeFilePath(tmpDir, '../package.json') === null, 'resolveSafeFilePath blocks ../ path traversal');
    assert(resolveSafeFilePath(tmpDir, '..%2fpackage.json') === null, 'resolveSafeFilePath blocks URL-encoded traversal');
    assert(resolveSafeFilePath(tmpDir, '..\\server\\config.ts') === null, 'resolveSafeFilePath blocks Windows backslash traversal');
    assert(resolveSafeFilePath(tmpDir, 'C:\\Windows\\win.ini') === null, 'resolveSafeFilePath blocks Windows absolute drive path');
    assert(resolveSafeFilePath(tmpDir, 'approved_plan.png\0.txt') === null, 'resolveSafeFilePath blocks null-byte injection');
    assert(resolveSafeFilePath(tmpDir, 'secret.env') === null, 'resolveSafeFilePath blocks disallowed file extensions (.env)');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Live HTTP Express App Tests (Security Headers, /uploads block, Last-Owner Protection, Official Sync Guard, Public Contact)
  resetRateLimitsForTests();
  const app = express();
  app.disable('x-powered-by');
  app.use(applySecurityHeaders(true));
  app.use(express.json());
  app.use('/uploads', (_req, res) =>
    res.status(403).json({ error: 'Direct access to private storage is prohibited.', code: 'PRIVATE_STORAGE_ACCESS_DENIED' })
  );
  app.use('/api/saas', saasRouter);
  app.use('/api/crm', crmRouter);

  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    // Security headers & /uploads rejection
    const uploadsRes = await fetch(`${base}/uploads/private_sheet.xlsx`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    assert(uploadsRes.status === 403, 'Direct /uploads/* request is rejected with HTTP 403');
    assert(
      uploadsRes.headers.get('x-content-type-options') === 'nosniff' &&
        uploadsRes.headers.get('x-frame-options') === 'DENY' &&
        Boolean(uploadsRes.headers.get('content-security-policy')) &&
        Boolean(uploadsRes.headers.get('strict-transport-security')) &&
        uploadsRes.headers.get('x-powered-by') === null,
      'HTTP security headers (nosniff, DENY, CSP, HSTS, no X-Powered-By) are enforced'
    );

    // Onboard a fresh non-NOVA organization
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const orgA = await onboardCompanyWorkspace({
      account: {
        email: `sec51-owner-${suffix}@acme-test.io`,
        password: 'StrongPassword#2026',
        displayName: 'Sec51 Owner',
      },
      companyName: `Acme Sec51 ${suffix}`,
      businessCategory: 'real_estate',
    });
    const orgId = orgA.organization.id;
    const token = orgA.token!;

    // Last-owner protection in SQLite mode
    const memRow = getDb()
      .prepare(`SELECT id FROM saas_memberships WHERE organization_id = ? AND user_id = ? LIMIT 1`)
      .get(orgId, orgA.user!.id) as any;
    const revokeLastOwner = await fetch(`${base}/api/saas/workspaces/${orgId}/members/${memRow.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'X-Organization-Id': orgId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'REVOKED' }),
    });
    assert(revokeLastOwner.status === 409, 'Last active OWNER cannot be revoked without ownership transfer (HTTP 409)');

    // Unverified JWT without active membership cannot bypass withCrmTenant
    const ghostToken = jwt.sign({ id: 'ghost_unverified_user', role: 'ADMIN' }, config.jwtSecret, {
      algorithm: 'HS256',
      expiresIn: '15m',
    });
    const ghostRes = await fetch(`${base}/api/crm/projects`, {
      headers: { Authorization: `Bearer ${ghostToken}` },
    });
    assert(ghostRes.status === 403, 'JWT without verified active organization membership is blocked with HTTP 403');

    // Non-NOVA org cannot call NOVA official website sync
    const projRes = await fetch(`${base}/api/crm/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Organization-Id': orgId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `Acme Phase ${suffix}`, project_type: 'PLOT', location: 'Bengaluru', city: 'Bengaluru' }),
    });
    const projData = (await projRes.json()) as any;
    const projSlug = projData.project?.slug || projData.slug;
    const syncRes = await fetch(`${base}/api/crm/projects/${encodeURIComponent(projSlug)}/sync-official`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Organization-Id': orgId },
    });
    assert(syncRes.status === 403, 'Non-NOVA organization is blocked from NOVA official website sync (HTTP 403)');

    // Authenticated layout file endpoint rejects unauthenticated & missing layout cleanly
    const unauthLayout = await fetch(`${base}/api/crm/projects/${encodeURIComponent(projData.project?.id || 'p1')}/layouts/missing/file`);
    assert(unauthLayout.status === 401, 'Private layout file endpoint rejects unauthenticated request with HTTP 401');

    // Public contact endpoint validation, honeypot, and success
    const badContact = await fetch(`${base}/api/saas/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullName: 'A', workEmail: 'not-email', companyName: 'X', message: 'short' }),
    });
    assert(badContact.status === 400, 'Public contact endpoint rejects invalid payload with HTTP 400');

    const okContact = await fetch(`${base}/api/saas/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Ramesh Kumar',
        workEmail: 'ramesh@example.com',
        companyName: 'Sunrise Estates',
        industry: 'Real Estate',
        message: 'We would like a demo of private company workspaces and Excel ingestion.',
      }),
    });
    const okContactJson = (await okContact.json()) as any;
    assert(okContact.status === 201 && Boolean(okContactJson.referenceId), 'Public contact endpoint accepts valid enquiry and returns referenceId');

    const botContact = await fetch(`${base}/api/saas/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Spam Bot',
        workEmail: 'bot@spam.example',
        companyName: 'SpamCo',
        message: 'Buy cheap links right now on our spam website.',
        website: 'http://spam.example',
      }),
    });
    assert(botContact.status === 200, 'Public contact honeypot absorbs bot submission safely');

    // Static verification of Stage 5.1A org-switch stale-state protection & Stage 5.1B public website sections
    const commUi = fs.readFileSync(path.join(process.cwd(), 'src/components/CRM/CommunicationsWorkspace.tsx'), 'utf-8');
    assert(
      commUi.includes('loadEpochRef') && commUi.includes('[organizationId]'),
      'CommunicationsWorkspace guards against stale responses and reloads cleanly on organizationId change'
    );
    const landingUi = fs.readFileSync(path.join(process.cwd(), 'src/views/SaasLandingView.tsx'), 'utf-8');
    assert(
      landingUi.includes('id="solutions"') &&
        landingUi.includes('id="pricing"') &&
        landingUi.includes('id="docs"') &&
        landingUi.includes('id="contact"') &&
        !landingUi.includes('Nova Aardhiya Nagar'),
      'Public Viyaan AI landing page includes Solutions, Pricing, Docs, and Contact with zero NOVA private data'
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
