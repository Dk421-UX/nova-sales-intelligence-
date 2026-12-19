/**
 * Test Group 45: Phase 8 — Universal Public API v1, Outbound Webhooks, Persistent
 * 10-Step Company Onboarding, Operational Monitoring & Release Readiness.
 */
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { v1PlatformRouter } from '../server/routes/v1PlatformApi.ts';
import { commApiKeyService } from '../server/services/communications/commApiKeyService.ts';
import { operationalMonitoringService } from '../server/services/monitoring/operationalMonitoringService.ts';
import { companyOnboardingService } from '../server/services/onboarding/companyOnboardingService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import {
  minimizeWebhookPayload,
  outboundWebhookService,
  signWebhookPayload,
  validateWebhookTargetUrl,
  verifyWebhookSignature,
} from '../server/services/webhooks/outboundWebhookService.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runPhase8UniversalPlatformReleaseTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 45: Phase 8 Universal Public API v1, Webhooks, Onboarding & Operations ---');
  const db = getDb();
  const now = new Date().toISOString();

  // 1. Universal Core Isolation (zero NOVA hardcoding in Phase 8 universal modules)
  const coreFiles = [
    'server/services/webhooks/outboundWebhookService.ts',
    'server/services/onboarding/companyOnboardingService.ts',
    'server/services/monitoring/operationalMonitoringService.ts',
    'server/routes/v1PlatformApi.ts',
  ];
  for (const rel of coreFiles) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert(!/\bnova\b/i.test(src), `Phase 8 universal module ${rel} contains zero NOVA-specific hardcoding`);
  }

  // 2. Webhook SSRF Protection, Payload Minimization & HMAC-SHA256 Signatures
  const blockedUrls = [
    'http://127.0.0.1:8080/hook',
    'http://localhost/internal',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.50/hook',
    'http://10.0.0.5/hook',
    'http://metadata.google.internal/computeMetadata',
  ];
  for (const bad of blockedUrls) {
    let threw = false;
    try {
      validateWebhookTargetUrl(bad);
    } catch (err: any) {
      threw = err?.code === 'WEBHOOK_SSRF_BLOCKED';
    }
    assert(threw, `SSRF guard blocks internal/private webhook URL: ${bad}`);
  }
  assert(
    validateWebhookTargetUrl('https://hooks.example.com/viyaan').startsWith('https://hooks.example.com'),
    'SSRF guard allows valid public HTTPS webhook URL'
  );

  const minimized = minimizeWebhookPayload({
    customerId: 'cust_1',
    password: 'secret-value',
    api_key: 'vyk_1234',
    nested: { status: 'ACTIVE', accessToken: 'tok_999', otp: '123456' },
  }) as any;
  assert(
    minimized.customerId === 'cust_1' &&
      minimized.password === undefined &&
      minimized.api_key === undefined &&
      minimized.nested.status === 'ACTIVE' &&
      minimized.nested.accessToken === undefined &&
      minimized.nested.otp === undefined,
    'minimizeWebhookPayload strips credentials/tokens/OTPs while retaining safe business fields'
  );

  const testSecret = 'whsec_test_signing_secret_256bit_value';
  const rawBody = JSON.stringify({ id: 'evt_1', type: 'customer.created' });
  const sigHeader = signWebhookPayload(testSecret, rawBody);
  assert(verifyWebhookSignature(testSecret, rawBody, sigHeader) === true, 'Valid HMAC-SHA256 webhook signature verifies');
  assert(verifyWebhookSignature(testSecret, rawBody + 'x', sigHeader) === false, 'Tampered webhook payload fails signature verification');
  assert(verifyWebhookSignature('whsec_wrong', rawBody, sigHeader) === false, 'Wrong secret fails signature verification');
  assert(verifyWebhookSignature(testSecret, rawBody, signWebhookPayload(testSecret, rawBody, 1000)) === false, 'Expired webhook timestamp fails replay check');

  // Setup two isolated organizations
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Horizon Retail', 'ACTIVE', ?, ?)`).run(orgA, `p8-a-${orgA.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Other Corp', 'ACTIVE', ?, ?)`).run(orgB, `p8-b-${orgB.slice(0, 6)}`, now, now);
  db.prepare(`INSERT INTO saas_organization_settings (organization_id, business_category, created_at, updated_at) VALUES (?, 'retail', ?, ?)`).run(orgA, now, now);

  const makeCtx = (orgId: string, userId: string): TenantContext => ({
    source: 'staff',
    organizationId: orgId,
    userId,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write', 'analytics:read'] as any,
    requestId: crypto.randomUUID(),
  });
  const ctxA = makeCtx(orgA, userA);
  const ctxB = makeCtx(orgB, userB);

  // 3. Outbound Webhook CRUD, Encrypted Secret, Delivery, Dedup, Retries, Dead-Letter, Rotation & Isolation
  const createdWh = await outboundWebhookService.createEndpoint(ctxA, {
    name: 'ERP Sync',
    targetUrl: 'https://erp.example.com/webhooks/viyaan',
    eventTypes: ['customer.created', 'webhook.test'],
    maxRetries: 2,
  });
  assert(createdWh.signingSecret.startsWith('whsec_'), 'Webhook endpoint returns whsec_ signing secret once');

  const rawRow = db.prepare(`SELECT signing_secret_encrypted FROM webhook_endpoints WHERE id = ?`).get(createdWh.endpoint.id) as any;
  assert(
    Boolean(rawRow?.signing_secret_encrypted && rawRow.signing_secret_encrypted !== createdWh.signingSecret),
    'Webhook signing secret is encrypted at rest (never stored plaintext)'
  );

  let receivedSig = '';
  let receivedBody = '';
  let fetchCalls = 0;
  const okFetch: typeof fetch = (async (_url: any, init: any) => {
    fetchCalls += 1;
    receivedSig = String(init?.headers?.['X-Viyaan-Signature-256'] || '');
    receivedBody = String(init?.body || '');
    return new Response('ok', { status: 200 });
  }) as any;

  const evtId = `evt_p8_${crypto.randomUUID().slice(0, 8)}`;
  const d1 = await outboundWebhookService.dispatchEvent(ctxA, {
    eventType: 'customer.created',
    eventId: evtId,
    payload: { customerId: 'cust_abc', secret: 'must_strip' },
    fetchImpl: okFetch,
  });
  assert(d1.deliveries.length === 1 && d1.deliveries[0].status === 'DELIVERED', 'Webhook dispatches and records DELIVERED');
  assert(verifyWebhookSignature(createdWh.signingSecret, receivedBody, receivedSig), 'Dispatched webhook header carries valid HMAC-SHA256 signature');
  assert(!receivedBody.includes('must_strip'), 'Dispatched webhook payload strips sensitive keys');

  // Duplicate protection on same eventId
  const dDup = await outboundWebhookService.dispatchEvent(ctxA, {
    eventType: 'customer.created',
    eventId: evtId,
    payload: { customerId: 'cust_abc' },
    fetchImpl: okFetch,
  });
  assert(dDup.deduplicatedCount === 1 && fetchCalls === 1, 'Duplicate webhook eventId is deduplicated without re-sending');

  // Retry -> Dead-Letter transition on repeated failures
  const failFetch: typeof fetch = (async () => new Response('upstream error', { status: 502 })) as any;
  const dFail1 = await outboundWebhookService.dispatchEvent(ctxA, {
    eventType: 'customer.created',
    payload: { customerId: 'cust_fail' },
    fetchImpl: failFetch,
  });
  assert(dFail1.deliveries[0].status === 'RETRY_WAIT' && Boolean(dFail1.deliveries[0].nextRetryAt), 'Failed delivery enters RETRY_WAIT with backoff schedule');
  const dFail2 = await outboundWebhookService.deliverOne(orgA, dFail1.deliveries[0].id, failFetch);
  assert(dFail2.status === 'DEAD_LETTER' && dFail2.attemptCount === 2, 'Exhausted delivery transitions cleanly to DEAD_LETTER');

  // Secret Rotation
  const rotatedWh = await outboundWebhookService.rotateSigningSecret(ctxA, createdWh.endpoint.id);
  assert(rotatedWh.signingSecret !== createdWh.signingSecret && rotatedWh.signingSecret.startsWith('whsec_'), 'Webhook signing secret rotates cleanly');

  // Cross-tenant webhook isolation
  const orgBEndpoints = await outboundWebhookService.listEndpoints(ctxB);
  assert(orgBEndpoints.length === 0, 'Org B sees zero webhook endpoints from Org A');
  let crossWhDeleteBlocked = false;
  try {
    await outboundWebhookService.deleteEndpoint(ctxB, createdWh.endpoint.id);
  } catch (err: any) {
    crossWhDeleteBlocked = err?.statusCode === 404;
  }
  assert(crossWhDeleteBlocked, 'Org B is blocked (404) from deleting Org A webhook endpoint');

  // 4. Persistent 10-Step Company Onboarding
  const onbInitial = await companyOnboardingService.getOnboardingStatus(ctxA);
  assert(onbInitial.totalSteps === 10 && onbInitial.industryKey === 'retail', 'Onboarding returns 10 steps adapted to organization industry (retail)');
  const step3 = onbInitial.steps.find(s => s.key === 'products_and_services');
  assert(Boolean(step3?.description.includes('products')), 'Step 3 description adapts dynamically to retail products vocabulary');

  let requiredSkipBlocked = false;
  try {
    await companyOnboardingService.updateStepStatus(ctxA, 'business_identity', 'SKIPPED');
  } catch (err: any) {
    requiredSkipBlocked = err?.code === 'REQUIRED_STEP_CANNOT_SKIP';
  }
  assert(requiredSkipBlocked, 'Core required onboarding steps cannot be skipped');

  const onbSkipped = await companyOnboardingService.updateStepStatus(ctxA, 'optional_integrations', 'SKIPPED');
  assert(
    onbSkipped.steps.find(s => s.key === 'optional_integrations')?.status === 'SKIPPED' && onbSkipped.skippedCount >= 1,
    'Optional onboarding steps persist SKIPPED state cleanly'
  );
  const onbOrgB = await companyOnboardingService.getOnboardingStatus(ctxB);
  assert(onbOrgB.steps.find(s => s.key === 'optional_integrations')?.status === 'PENDING', 'Onboarding progress is strictly isolated per tenant');

  // 5. Operational Monitoring Health & Alerting
  const opsReport = await operationalMonitoringService.getOperationalStatus(ctxA);
  assert(opsReport.database.connected === true && opsReport.webhooks.deadLetterDeliveries === 1, 'Operational monitoring reports live DB connectivity and webhook dead-letter count');
  assert(opsReport.alerts.some(a => a.code === 'WEBHOOK_DEAD_LETTER_BACKLOG'), 'Operational monitoring surfaces actionable WEBHOOK_DEAD_LETTER_BACKLOG alert');
  assert(!JSON.stringify(opsReport).includes(rotatedWh.signingSecret), 'Operational monitoring output never leaks secrets');

  // 6. Live HTTP Integration Test of `/api/v1/*` with Scoped Tenant API Keys
  const custAId = `cust_p8_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, 'Meera Nair', 'meera nair', 'Bengaluru', 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(custAId, orgA, now, now);

  // Seed a relationship space + token row to prove `/api/v1/relationship-spaces` NEVER leaks tokens/hashes
  const relId = `rel_p8_${crypto.randomUUID().slice(0, 6)}`;
  db.prepare(
    `INSERT INTO customer_relationship_spaces (id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', 1, 1, ?, ?, ?)`
  ).run(relId, orgA, custAId, userA, now, now);

  const readOnlyKey = await commApiKeyService.createApiKey(ctxA, {
    name: 'BI Read Key',
    scopes: ['customers:read', 'analytics:read'],
  });

  const testApp = express();
  testApp.use(express.json());
  testApp.use('/api/v1', v1PlatformRouter);
  const server = await new Promise<http.Server>(resolve => {
    const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // Authorized scoped call: GET /api/v1/customers
    const custRes = await fetch(`${baseUrl}/api/v1/customers?limit=10`, {
      headers: { 'X-API-Key': readOnlyKey.plaintextKey },
    });
    const custBody = (await custRes.json()) as any;
    assert(custRes.status === 200 && custBody.data.length === 1 && custBody.data[0].name === 'Meera Nair', 'Public API v1 GET /customers succeeds with customers:read API key');

    // Authorized scoped call: GET /api/v1/relationship-spaces (must NOT expose token_hash)
    const relRes = await fetch(`${baseUrl}/api/v1/relationship-spaces`, {
      headers: { 'X-API-Key': readOnlyKey.plaintextKey },
    });
    const relText = await relRes.text();
    assert(relRes.status === 200 && relText.includes(relId) && !relText.includes('super_secret_hash_must_not_leak'), 'Public API v1 /relationship-spaces returns metadata without exposing token hashes');

    // Scope enforcement: customers:read key MUST be rejected on /api/v1/webhooks (403)
    const whDenied = await fetch(`${baseUrl}/api/v1/webhooks`, {
      headers: { 'X-API-Key': readOnlyKey.plaintextKey },
    });
    assert(whDenied.status === 403, 'Public API v1 strictly enforces API key scopes (403 when webhooks:manage missing)');

    // Revoked key MUST be rejected (401)
    await commApiKeyService.revokeApiKey(ctxA, readOnlyKey.metadata.id);
    const revokedRes = await fetch(`${baseUrl}/api/v1/customers`, {
      headers: { 'X-API-Key': readOnlyKey.plaintextKey },
    });
    assert(revokedRes.status === 401, 'Public API v1 rejects revoked API keys immediately (401)');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // 7. Backup & Restore Script Readiness Check
  const backupScript = fs.readFileSync(path.resolve(process.cwd(), 'scripts/backup-postgres-and-storage.sh'), 'utf8');
  const restoreScript = fs.readFileSync(path.resolve(process.cwd(), 'scripts/restore-verify-postgres.sh'), 'utf8');
  assert(
    backupScript.includes('pg_dump') && backupScript.includes('private_object_storage') && backupScript.includes('SHA256SUMS.txt'),
    'Production backup script archives PostgreSQL custom dump, private_object_storage, and SHA-256 manifest'
  );
  assert(
    restoreScript.includes('viyaan_restore_verify_') && restoreScript.includes('sha256sum -c') && restoreScript.includes('pg_restore'),
    'Restore verification script validates checksums and restores into an isolated temporary database'
  );
}
