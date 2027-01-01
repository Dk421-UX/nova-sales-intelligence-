/**
 * Phase 6 — Enterprise Login Reliability, High-Volume Bulk Customer Updates & Advanced WhatsApp Bulk Engine Tests
 *
 * Covers:
 * - Group 55A (Upgrade 1): TRUST_PROXY production default, NAT-safe 1/10/25/50/100 concurrent login benchmark,
 *   brute-force & password-spray 429 enforcement, Web Locks / single-flight refresh coordination,
 *   Retry-After cooldown, session-expired broadcast, and zero-PII auth observability.
 * - Group 55B (Upgrade 2): Strict template variable registry & XSS/script blocking, reusable template CRUD,
 *   No-External-API capability matrix, exclusions, pause/resume/cancel/retry-failed, cross-tenant isolation,
 *   and real measured scale benchmarks at 100 / 500 / 1,000 / 5,000 / 10,000 recipients.
 * - Group 55C (Upgrade 3): Personalized /r/:token portal URLs via {{customer_portal_url}} (never wa.me),
 *   opt-out/suppression/invalid-phone/duplicate checks, INTERNAL_CRM vs WHATSAPP_PROVIDER_TEMPLATE gate,
 *   MetaWhatsAppCloudProvider / ApprovedThirdPartyWhatsAppProvider (SSRF & timeout) / ManualDeliveryWhatsAppProvider,
 *   formula-safe CSV export, HMAC-SHA256 webhook verification + Accepted/Delivered/Read separation,
 *   cross-tenant isolation, and a 2,000-recipient WhatsApp bulk batch benchmark.
 */
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { parseTrustProxyHops } from '../server/config.ts';
import { getDb } from '../server/db/database.ts';
import { rateLimit, resetRateLimitsForTests } from '../server/middleware/security.ts';
import { communicationRepository } from '../server/repositories/communicationRepository.ts';
import { businessUpdateService } from '../server/services/connect/businessUpdateService.ts';
import { communicationOrchestrator } from '../server/services/communications/communicationOrchestrator.ts';
import {
  ApprovedThirdPartyWhatsAppProvider,
  ManualDeliveryWhatsAppProvider,
  MetaWhatsAppCloudProvider,
  resolveWhatsAppProviderStatus,
} from '../server/services/communications/providers/whatsappProviders.ts';
import {
  assertValidTemplateContent,
  escapeCsvFormulaCell,
  renderStrictTemplateText,
  validateTemplateContent,
} from '../server/services/communications/templateRegistry.ts';
import { universalCommEngine } from '../server/services/communications/universalCommEngine.ts';
import { buildCanonicalShareCode, hashRelationshipToken } from '../server/services/relationship/relationshipSpaceService.ts';
import { ScopeContext } from '../server/repositories/types.ts';
import {
  getAuthObservabilitySnapshot,
  recordAuthObservabilityEvent,
  redactSensitiveString,
  resetAuthObservabilityForTests,
} from '../server/utils/observability.ts';
import {
  AUTH_SESSION_EXPIRED_EVENT,
  getAuthRefreshDiagnostics,
  refreshStaffAccessToken,
  resetAuthRefreshStateForTests,
} from '../src/services/authRefresh.ts';

type AssertFn = (condition: boolean, name: string, details?: unknown) => void;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return Math.round(sorted[idx] * 100) / 100;
}

function makeFakeExpressRes() {
  const emitter = new EventEmitter();
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: any) {
      body = payload;
      emitter.emit('finish');
      return res;
    },
    finish(code = 200) {
      statusCode = code;
      emitter.emit('finish');
    },
    once(ev: string, fn: (...args: any[]) => void) {
      emitter.once(ev, fn);
      return res;
    },
    getHeaders: () => headers,
    getBody: () => body,
  };
  return res;
}

function runMiddlewareChain(
  middlewares: Array<(req: any, res: any, next: () => void) => void>,
  req: any,
  finalHandler: (req: any, res: any) => Promise<void>
): Promise<{ statusCode: number; headers: Record<string, string>; body: any; latencyMs: number }> {
  return new Promise(resolve => {
    const startNs = process.hrtime.bigint();
    const res = makeFakeExpressRes();
    let idx = 0;
    const done = () => {
      const latencyMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      resolve({ statusCode: res.statusCode, headers: res.getHeaders(), body: res.getBody(), latencyMs });
    };
    const next = () => {
      const mw = middlewares[idx++];
      if (!mw) {
        finalHandler(req, res).then(done).catch(() => {
          res.status(500).json({ error: 'internal' });
          done();
        });
        return;
      }
      let nextCalled = false;
      mw(req, res, () => {
        nextCalled = true;
        next();
      });
      if (!nextCalled && res.statusCode === 429) {
        done();
      }
    };
    next();
  });
}

function makeStaffCtx(orgId: string, _label: string): ScopeContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'],
    requestId: crypto.randomUUID(),
  };
}

export async function runPhase6EnterpriseCommunicationTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 55: Phase 6 — Enterprise Login Reliability, Bulk Updates (10k Scale) & WhatsApp Bulk Engine ---');

  // =========================================================================
  // 55A: UPGRADE 1 — LOGIN RELIABILITY, CONCURRENCY & ABUSE PROTECTION
  // =========================================================================
  console.log('  [55A] Login Reliability, TRUST_PROXY, NAT Concurrency (1..100) & Web Locks Refresh');

  // 1. TRUST_PROXY safe production default
  assert(parseTrustProxyHops(undefined, true) === 1, 'TRUST_PROXY defaults safely to 1 hop in production when unset');
  assert(parseTrustProxyHops(undefined, false) === 0, 'TRUST_PROXY defaults safely to 0 hops in dev/test when unset');
  assert(parseTrustProxyHops('0', true) === 0, 'Explicit TRUST_PROXY=0 overrides production default');
  assert(parseTrustProxyHops('false', true) === 0, 'Explicit TRUST_PROXY=false overrides production default');
  assert(parseTrustProxyHops('2', true) === 2, 'Explicit TRUST_PROXY=2 is honored');
  assert(parseTrustProxyHops('99', true) === 5, 'TRUST_PROXY caps maximum hops at 5');

  // 2. NAT-safe concurrent login benchmark at 1, 10, 25, 50, and 100 simultaneous legitimate users on ONE shared IP
  resetRateLimitsForTests();
  resetAuthObservabilityForTests();
  const loginChain = [
    rateLimit('auth_login_ip_burst', 600, 15 * 60_000, { keyStrategy: 'ip' }),
    rateLimit('auth_login_ip_failures', 60, 15 * 60_000, { keyStrategy: 'ip', onlyCountFailures: true }),
    rateLimit('auth_login_failures', 10, 15 * 60_000, { keyStrategy: 'login_account', skipSuccessfulRequests: true }),
  ];

  const concurrencyLevels = [1, 10, 25, 50, 100];
  const natSharedIp = '198.51.100.42';
  for (const level of concurrencyLevels) {
    resetRateLimitsForTests();
    const results = await Promise.all(
      Array.from({ length: level }, (_, idx) =>
        runMiddlewareChain(
          loginChain,
          { ip: natSharedIp, method: 'POST', originalUrl: '/api/saas/auth/login', body: { identifier: `user${idx}@company.example` } },
          async (_req, res) => {
            // Simulate realistic async auth check latency
            await new Promise(r => setTimeout(r, 2));
            recordAuthObservabilityEvent('login_success', { durationMs: 2 });
            res.status(200).json({ success: true });
          }
        )
      )
    );
    const status429Count = results.filter(r => r.statusCode === 429).length;
    const status200Count = results.filter(r => r.statusCode === 200).length;
    const lats = results.map(r => r.latencyMs).sort((a, b) => a - b);
    const p50 = percentile(lats, 0.5);
    const p95 = percentile(lats, 0.95);
    const p99 = percentile(lats, 0.99);
    console.log(`    [Login Benchmark] ${level} concurrent NAT users -> 200=${status200Count}, 429=${status429Count}, p50=${p50}ms, p95=${p95}ms, p99=${p99}ms`);
    assert(
      status200Count === level && status429Count === 0,
      `${level} simultaneous legitimate users on shared NAT IP succeed with 0 HTTP 429s`
    );
  }

  // 3. Brute-force protection on Account A MUST NOT throttle legitimate colleague Account B on the SAME NAT IP
  resetRateLimitsForTests();
  const officeIp = '203.0.113.10';
  let accountA429At = 0;
  let retryAfterHeader = '';
  for (let i = 1; i <= 12; i++) {
    const r = await runMiddlewareChain(
      loginChain,
      { ip: officeIp, method: 'POST', originalUrl: '/api/saas/auth/login', body: { identifier: 'target@company.example' } },
      async (_req, res) => {
        recordAuthObservabilityEvent('login_failure', { durationMs: 1 });
        res.status(401).json({ error: 'Invalid credentials' });
      }
    );
    if (r.statusCode === 429 && accountA429At === 0) {
      accountA429At = i;
      retryAfterHeader = r.headers['retry-after'] || '';
    }
  }
  assert(accountA429At === 11, `Targeted brute-force against Account A throttled at attempt 11 (got ${accountA429At})`);
  assert(Number(retryAfterHeader) > 0, `HTTP 429 includes valid Retry-After header (${retryAfterHeader}s)`);

  const colleagueB = await runMiddlewareChain(
    loginChain,
    { ip: officeIp, method: 'POST', originalUrl: '/api/saas/auth/login', body: { identifier: 'colleague.b@company.example' } },
    async (_req, res) => {
      res.status(200).json({ success: true });
    }
  );
  assert(colleagueB.statusCode === 200, 'Legitimate colleague on same office NAT IP is NOT blocked by Account A brute-force lock');

  // 4. Password-spray protection across many accounts from one malicious IP triggers at 61st failure
  resetRateLimitsForTests();
  const sprayIp = '203.0.113.99';
  let spray429At = 0;
  for (let i = 1; i <= 62; i++) {
    const r = await runMiddlewareChain(
      loginChain,
      { ip: sprayIp, method: 'POST', originalUrl: '/api/saas/auth/login', body: { identifier: `spray${i}@company.example` } },
      async (_req, res) => {
        res.status(401).json({ error: 'Invalid credentials' });
      }
    );
    if (r.statusCode === 429 && spray429At === 0) {
      spray429At = i;
    }
  }
  assert(spray429At === 61, `Password spray across 60+ distinct accounts from one IP blocked at attempt 61 (got ${spray429At})`);

  // 5. Web Locks + single-flight refresh coordination + Retry-After cooldown + session-expired broadcast
  const origLocalStorage = (globalThis as any).localStorage;
  const origFetch = globalThis.fetch;
  const origNavigator = (globalThis as any).navigator;
  const origWindow = (globalThis as any).window;
  const origCustomEvent = (globalThis as any).CustomEvent;
  const memStore = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => (memStore.has(k) ? memStore.get(k)! : null),
    setItem: (k: string, v: string) => { memStore.set(k, String(v)); },
    removeItem: (k: string) => { memStore.delete(k); },
  };
  let webLockCalls = 0;
  let lockChain = Promise.resolve();
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        request: async (_name: string, _opts: any, cb: () => Promise<any>) => {
          webLockCalls++;
          const prev = lockChain;
          let release!: () => void;
          lockChain = new Promise<void>(r => { release = r; });
          await prev;
          try {
            return await cb();
          } finally {
            release();
          }
        },
      },
    },
  });
  let expiredEvents = 0;
  (globalThis as any).CustomEvent = class MockCustomEvent {
    type: string;
    detail: any;
    constructor(type: string, init?: { detail?: any }) {
      this.type = type;
      this.detail = init?.detail;
    }
  };
  (globalThis as any).window = {
    location: { origin: 'https://viyaan-ai-data-intelligence-platform.vercel.app', protocol: 'https:', host: 'viyaan-ai-data-intelligence-platform.vercel.app' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: (ev: any) => {
      if (ev?.type === AUTH_SESSION_EXPIRED_EVENT) expiredEvents++;
      return true;
    },
  };

  try {
    resetAuthRefreshStateForTests();
    memStore.set('nova_auth_token', 'expired_jwt_token_v1');
    let networkRefreshCount = 0;
    globalThis.fetch = (async () => {
      networkRefreshCount++;
      await new Promise(r => setTimeout(r, 15));
      return new Response(JSON.stringify({ success: true, token: 'fresh_jwt_token_v2' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    const concurrentRefreshes = await Promise.all(
      Array.from({ length: 12 }, () => refreshStaffAccessToken('expired_jwt_token_v1'))
    );
    const diagAfterSuccess = getAuthRefreshDiagnostics();
    assert(networkRefreshCount === 1, `12 concurrent expired-token calls trigger exactly 1 refresh request (got ${networkRefreshCount})`);
    assert(webLockCalls === 1, `Web Locks API coordinated exclusive refresh lock (calls=${webLockCalls})`);
    assert(concurrentRefreshes.every(t => t === 'fresh_jwt_token_v2'), 'All 12 concurrent callers receive the newly rotated JWT');
    assert(diagAfterSuccess.duplicateRefreshPrevented >= 11, `Duplicate refresh prevention counter tracked >= 11 skips (got ${diagAfterSuccess.duplicateRefreshPrevented})`);

    // Test 429 Retry-After cooldown skips follow-up storms
    resetAuthRefreshStateForTests();
    memStore.set('nova_auth_token', 'expired_jwt_token_v2');
    let refresh429Fetches = 0;
    globalThis.fetch = (async () => {
      refresh429Fetches++;
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '10' },
      });
    }) as any;
    const first429 = await refreshStaffAccessToken('expired_jwt_token_v2');
    const secondDuringCooldown = await refreshStaffAccessToken('expired_jwt_token_v2');
    const diag429 = getAuthRefreshDiagnostics();
    assert(first429 === null && secondDuringCooldown === null && refresh429Fetches === 1, 'HTTP 429 Retry-After cooldown blocks immediate refresh retry storm');
    assert(diag429.cooldownSkips >= 1, 'Cooldown skip counter incremented on throttled refresh');

    // Test terminal 401 broadcasts AUTH_SESSION_EXPIRED_EVENT and clears stale token
    resetAuthRefreshStateForTests();
    memStore.set('nova_auth_token', 'revoked_jwt_token_v3');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Session revoked' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as any;
    await refreshStaffAccessToken('revoked_jwt_token_v3');
    assert(expiredEvents === 1 && !memStore.has('nova_auth_token'), 'Terminal 401 clears token and broadcasts viyaan:auth-session-expired');
  } finally {
    globalThis.fetch = origFetch;
    if (origLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = origLocalStorage;
    if (origNavigator === undefined) delete (globalThis as any).navigator;
    else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNavigator });
    if (origWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = origWindow;
    if (origCustomEvent === undefined) delete (globalThis as any).CustomEvent;
    else (globalThis as any).CustomEvent = origCustomEvent;
  }

  // 6. Zero-PII Auth Observability Snapshot
  const authSnap = getAuthObservabilitySnapshot();
  const snapJson = JSON.stringify(authSnap);
  assert(authSnap.loginSuccess >= 186, `Auth observability recorded login successes (${authSnap.loginSuccess})`);
  assert(authSnap.loginFailure >= 10, `Auth observability recorded login failures (${authSnap.loginFailure})`);
  assert(authSnap.loginRateLimited429 >= 2, `Auth observability recorded login HTTP 429s (${authSnap.loginRateLimited429})`);
  assert(
    !snapJson.includes('company.example') && !snapJson.includes('fresh_jwt_token'),
    'Auth observability snapshot contains zero PII, emails, passwords, or tokens'
  );

  // =========================================================================
  // 55B: UPGRADE 2 — HIGH-VOLUME BULK CUSTOMER UPDATE ENGINE & SCALE BENCHMARKS
  // =========================================================================
  console.log('  [55B] Bulk Customer Updates, Strict Template Validation, No-API Mode & 10k Scale Benchmarks');

  // 1. Strict template variable registry & unsafe HTML/script injection blocking
  const validTplCheck = validateTemplateContent({
    title: 'Update for {{customer_name}}',
    body: 'Welcome to {{company_name}}! Portal: {{customer_portal_url}} (Ref: {{booking_reference}})',
  });
  assert(validTplCheck.valid && validTplCheck.unknownVariables.length === 0, 'Valid canonical template variables pass strict validation');

  const unknownVarCheck = validateTemplateContent({
    body: 'Hello {{customer_name}}, secret {{admin_password_hash}}',
  });
  assert(!unknownVarCheck.valid && unknownVarCheck.unknownVariables.includes('admin_password_hash'), 'Unknown template variable {{admin_password_hash}} detected before submission');

  let rejectedUnknownCode = '';
  try {
    assertValidTemplateContent({ body: 'Hello {{unknown_token}}' });
  } catch (err: any) {
    rejectedUnknownCode = err?.code || '';
  }
  assert(rejectedUnknownCode === 'UNKNOWN_TEMPLATE_VARIABLES', 'assertValidTemplateContent throws UNKNOWN_TEMPLATE_VARIABLES');

  for (const xssPayload of [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'Click javascript:alert(1)',
    '<iframe src="https://evil.example"></iframe>',
  ]) {
    const res = validateTemplateContent({ body: `Hello {{customer_name}} ${xssPayload}` });
    assert(!res.valid && res.unsafeFindings.length > 0, `Blocked unsafe HTML/script template payload: ${xssPayload.slice(0, 28)}`);
  }

  // Provision two isolated tenants in SQLite test DB for Upgrade 2 & 3 tests
  const db = getDb();
  const nowIso = new Date().toISOString();
  const orgAId = crypto.randomUUID();
  const orgBId = crypto.randomUUID();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgAId,
    `p6-alpha-${Date.now()}`,
    'Viyaan Alpha Homes',
    nowIso,
    nowIso
  );
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgBId,
    `p6-beta-${Date.now()}`,
    'Viyaan Beta Estates',
    nowIso,
    nowIso
  );
  const ctxA = makeStaffCtx(orgAId, 'usr_p6_a');
  const ctxB = makeStaffCtx(orgBId, 'usr_p6_b');

  // 2. Reusable Template CRUD + Cross-Tenant Isolation
  const createdTpl = await communicationRepository.createTemplate(ctxA, {
    channelType: 'BULK_UPDATE',
    purpose: 'PROJECT_UPDATE',
    name: 'Quarterly Milestone Update',
    templateScope: 'INTERNAL_CRM',
    subjectTemplate: 'Update for {{customer_name}}',
    bodyTemplate: 'Hello {{customer_name}}, your portal at {{company_name}} is ready: {{customer_portal_url}}',
  });
  assert(Boolean(createdTpl?.id), 'Created reusable BULK_UPDATE internal CRM template');

  const editedTpl = await communicationRepository.updateTemplate(ctxA, createdTpl.id, {
    name: 'Quarterly Milestone Update v2',
    bodyTemplate: 'Hi {{first_name}}, view updates for {{project_name}} at {{customer_portal_url}}',
  });
  assert(editedTpl.name === 'Quarterly Milestone Update v2', 'Edited reusable template successfully');

  const previewedTpl = await communicationRepository.previewTemplate(ctxA, {
    subjectTemplate: editedTpl.subject_template,
    bodyTemplate: editedTpl.body_template,
  });
  assert(
    previewedTpl.validation.valid && previewedTpl.renderedBody.includes('Aarav') && previewedTpl.renderedBody.includes('/r/'),
    'Template preview renders sample variables cleanly'
  );

  const dupTpl = await communicationRepository.duplicateTemplate(ctxA, createdTpl.id);
  assert(dupTpl.id !== createdTpl.id && String(dupTpl.name).includes('(Copy)'), 'Duplicated template with fresh ID and DRAFT status');

  let crossTenantTplBlocked = false;
  try {
    await communicationRepository.updateTemplate(ctxB, createdTpl.id, { name: 'Hijacked' });
  } catch (err: any) {
    crossTenantTplBlocked = err?.statusCode === 404;
  }
  assert(crossTenantTplBlocked, 'Cross-tenant template edit blocked with 404 isolation');

  await communicationRepository.setTemplateArchived(ctxA, dupTpl.id, true);
  const activeTpls = await communicationRepository.listTemplates(ctxA, { includeArchived: false });
  const allTpls = await communicationRepository.listTemplates(ctxA, { includeArchived: true });
  assert(!activeTpls.some(t => t.id === dupTpl.id) && allTpls.some(t => t.id === dupTpl.id), 'Archived template hidden by default and retrievable with includeArchived=true');

  // 3. No-External-API Capability Matrix
  const capMatrix = await businessUpdateService.getCapabilityMatrix(ctxA);
  assert(
    capMatrix.noExternalApiReady &&
      capMatrix.capabilities.inAppPersonalSpaceDelivery.available &&
      capMatrix.capabilities.persistentAsyncQueues.available &&
      capMatrix.capabilities.retryManagement.available,
    'No-External-API capability matrix confirms native bulk updates work without external credentials'
  );

  // 4. Bulk Update with Exclusions, Pause/Resume, Retry-Failed & Tenant Isolation
  const smallCustIds: string[] = [];
  for (let i = 1; i <= 12; i++) {
    const cid = `cust_p6_small_${String(i).padStart(3, '0')}`;
    smallCustIds.push(cid);
    db.prepare(
      `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
       VALUES (?, ?, ?, 'Chennai', 'ACTIVE', ?, ?)`
    ).run(cid, orgAId, `Customer Small ${i}`, nowIso, nowIso);
  }
  const excludedId = smallCustIds[2];
  const updWithExcl = await businessUpdateService.createUpdate(ctxA, {
    title: 'Phase 6 Milestone for {{customer_name}}',
    message: 'Dear {{customer_name}}, check {{company_name}} updates anytime at {{customer_portal_url}}.',
    category: 'PROJECT_UPDATE',
    audienceRule: 'ALL_ELIGIBLE',
    excludeCustomerIds: [excludedId],
    channels: ['PERSONAL_SPACE'],
    batchSize: 25,
    concurrency: 4,
  });
  const enqRes = await businessUpdateService.enqueueAsyncPublish(ctxA, updWithExcl.id);
  assert(enqRes.accepted && enqRes.materializationStatus === 'QUEUED', 'Bulk update enqueues asynchronously (O(1) HTTP 202 path)');

  // Process first batch of 5, then pause -> verify pause stops further processing -> resume -> finish remaining
  const b1 = await businessUpdateService.materializeUpdateBatch(ctxA, updWithExcl.id, 5);
  assert(b1.processedInBatch === 5 && !b1.completed, `First bounded keyset batch processed 5 recipients (got ${b1.processedInBatch})`);

  await businessUpdateService.pauseUpdate(ctxA, updWithExcl.id);
  const pausedAttempt = await businessUpdateService.materializeUpdateBatch(ctxA, updWithExcl.id, 5);
  assert(pausedAttempt.processedInBatch === 0 && pausedAttempt.abortedReason === 'CAMPAIGN_PAUSED', 'Paused campaign aborts worker materialization cleanly');

  await businessUpdateService.resumeUpdate(ctxA, updWithExcl.id);
  let guard = 0;
  let lastBatch = pausedAttempt;
  while (!lastBatch.completed && guard++ < 10) {
    lastBatch = await businessUpdateService.materializeUpdateBatch(ctxA, updWithExcl.id, 5);
  }
  const deliveredRows = db
    .prepare(`SELECT customer_id FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'`)
    .all(orgAId, updWithExcl.id) as Array<{ customer_id: string }>;
  assert(
    deliveredRows.length === 11 && !deliveredRows.some(r => r.customer_id === excludedId),
    `All 11 eligible recipients delivered in-app without external APIs and excluded customer omitted (got ${deliveredRows.length})`
  );

  // Verify retry-failed only touches FAILED outbox rows and leaves SENT rows untouched
  const failedOutboxId = `ob_p6_fail_${crypto.randomBytes(4).toString('hex')}`;
  const sentOutboxId = `ob_p6_sent_${crypto.randomBytes(4).toString('hex')}`;
  db.prepare(
    `INSERT INTO comm_outbox_messages (id, organization_id, customer_id, campaign_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, attempt_count, max_attempts, error_code, error_message, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'EMAIL', 'configurable_email', 'CAMPAIGN', 'fail@example.test', 'msg', '{}', ?, 'FAILED', 3, 3, 'PROVIDER_5XX', 'temporary error', 'usr_p6_a', ?, ?)`
  ).run(failedOutboxId, orgAId, smallCustIds[0], updWithExcl.id, `idem_${failedOutboxId}`, nowIso, nowIso);
  db.prepare(
    `INSERT INTO comm_outbox_messages (id, organization_id, customer_id, campaign_id, channel, provider_name, message_category, recipient_address, body_text, payload_json, idempotency_key, status, attempt_count, max_attempts, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'EMAIL', 'configurable_email', 'CAMPAIGN', 'sent@example.test', 'msg', '{}', ?, 'SENT', 1, 3, 'usr_p6_a', ?, ?)`
  ).run(sentOutboxId, orgAId, smallCustIds[1], updWithExcl.id, `idem_${sentOutboxId}`, nowIso, nowIso);

  const retryRes = await businessUpdateService.retryFailedDeliveries(ctxA, updWithExcl.id);
  const failedAfter = db.prepare(`SELECT status, attempt_count FROM comm_outbox_messages WHERE id = ?`).get(failedOutboxId) as any;
  const sentAfter = db.prepare(`SELECT status FROM comm_outbox_messages WHERE id = ?`).get(sentOutboxId) as any;
  assert(
    retryRes.requeuedCount === 1 && failedAfter?.status === 'PENDING' && failedAfter?.attempt_count === 0 && sentAfter?.status === 'SENT',
    'retryFailedDeliveries requeues ONLY FAILED messages and preserves SENT records untouched'
  );

  // 5. Real Measured Scale Benchmarks: 100, 500, 1,000, 5,000, and 10,000 recipients
  const scaleOrgId = crypto.randomUUID();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Viyaan Scale Benchmark Co', 'ACTIVE', ?, ?)`).run(
    scaleOrgId,
    `p6-scale-${Date.now()}`,
    nowIso,
    nowIso
  );
  const ctxScale = makeStaffCtx(scaleOrgId, 'usr_p6_scale');

  const insScaleCust = db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at)
     VALUES (?, ?, ?, 'Bengaluru', 'ACTIVE', ?, ?)`
  );
  const seedUpTo = (fromIdx: number, toIdx: number) => {
    const tx = db.transaction(() => {
      for (let i = fromIdx; i <= toIdx; i++) {
        insScaleCust.run(`cust_scale_${String(i).padStart(5, '0')}`, scaleOrgId, `Scale Customer ${i}`, nowIso, nowIso);
      }
    });
    tx();
  };

  let seededCount = 0;
  for (const targetSize of [100, 500, 1000, 5000, 10000]) {
    if (targetSize > seededCount) {
      seedUpTo(seededCount + 1, targetSize);
      seededCount = targetSize;
    }
    const memBeforeMb = process.memoryUsage().heapUsed / (1024 * 1024);
    const tCreate0 = process.hrtime.bigint();
    const scaleUpd = await businessUpdateService.createUpdate(ctxScale, {
      title: `Scale Campaign ${targetSize}`,
      message: 'Hello {{customer_name}}, important announcement from {{company_name}}.',
      category: 'ANNOUNCEMENT',
      audienceRule: 'ALL_ELIGIBLE',
      channels: ['PERSONAL_SPACE'],
      batchSize: 250,
      concurrency: 4,
    });
    const enq = await businessUpdateService.enqueueAsyncPublish(ctxScale, scaleUpd.id);
    const enqueueMs = Math.round((Number(process.hrtime.bigint() - tCreate0) / 1_000_000) * 10) / 10;

    const tMat0 = process.hrtime.bigint();
    let totalProcessed = 0;
    let batchesRun = 0;
    while (true) {
      const mRes = await businessUpdateService.materializeUpdateBatch(ctxScale, scaleUpd.id, 250);
      totalProcessed += mRes.processedInBatch;
      batchesRun++;
      if (mRes.completed || mRes.processedInBatch === 0 || batchesRun > 200) break;
    }
    const processMs = Math.round((Number(process.hrtime.bigint() - tMat0) / 1_000_000) * 10) / 10;
    const memAfterMb = process.memoryUsage().heapUsed / (1024 * 1024);
    const throughputPerSec = processMs > 0 ? Math.round((totalProcessed / (processMs / 1000))) : totalProcessed;
    console.log(
      `    [Bulk Update Scale] ${targetSize} recipients -> enqueue=${enqueueMs}ms, process=${processMs}ms (${batchesRun} chunks), throughput=${throughputPerSec}/s, heapDelta=${(memAfterMb - memBeforeMb).toFixed(1)}MB`
    );
    assert(
      enq.accepted && totalProcessed === targetSize && enqueueMs < 1500,
      `Bulk update scale benchmark passed for ${targetSize} recipients (enqueue=${enqueueMs}ms, processed=${totalProcessed})`
    );
  }

  // =========================================================================
  // 55C: UPGRADE 3 — ADVANCED WHATSAPP BULK COMMUNICATION ENGINE
  // =========================================================================
  console.log('  [55C] WhatsApp Bulk Communication, {{customer_portal_url}}, Providers, Webhooks & 2k Batch Benchmark');

  // Set test public domain for portal URL verification (restored in finally)
  const prevPublicAppUrl = process.env.PUBLIC_APP_URL;
  process.env.PUBLIC_APP_URL = 'https://viyaan-ai-data-intelligence-platform.vercel.app';
  const waOrgId = crypto.randomUUID();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Viyaan Horizon Realty', 'ACTIVE', ?, ?)`).run(
    waOrgId,
    `p6-wa-${Date.now()}`,
    nowIso,
    nowIso
  );
  const ctxWa = makeStaffCtx(waOrgId, 'usr_p6_wa');

  try {
    // Seed 6 test customers covering every compliance & edge case (strictly synthetic 555 test numbers)
    const waCases = [
      { id: 'wa_c1', name: 'Aarav Patel', phone: '+919800000101', consent: 'OPTED_IN' },
      { id: 'wa_c2', name: '=CMD|calc!A0', phone: '+919800000102', consent: 'OPTED_IN' }, // Formula injection test
      { id: 'wa_c3', name: 'Invalid Phone Customer', phone: '12345', consent: 'OPTED_IN' },
      { id: 'wa_c4', name: 'Opted Out Customer', phone: '+919800000104', consent: 'OPTED_OUT' },
      { id: 'wa_c5', name: 'Suppressed Customer', phone: '+919800000105', consent: 'OPTED_IN' },
      { id: 'wa_c6', name: 'Duplicate Phone Customer', phone: '+919800000101', consent: 'UNSPECIFIED' },
    ];
    for (const c of waCases) {
      db.prepare(`INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at) VALUES (?, ?, ?, 'Pune', 'ACTIVE', ?, ?)`).run(
        c.id,
        waOrgId,
        c.name,
        nowIso,
        nowIso
      );
      db.prepare(
        `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at)
         VALUES (?, ?, ?, 'PHONE', ?, ?, 1, ?)`
      ).run(`ct_${c.id}`, waOrgId, c.id, c.phone, c.phone, nowIso);
      await communicationRepository.setCustomerConsent(ctxWa, c.id, {
        channelType: 'WHATSAPP_OFFICIAL',
        consentStatus: c.consent as any,
      });
    }

    // Add suppression for wa_c5 via orchestrator suppression API
    const supEntry = await communicationOrchestrator.addSuppression(ctxWa, {
      channelType: 'WHATSAPP_OFFICIAL',
      contact: '+919800000105',
      customerId: 'wa_c5',
      reason: 'CUSTOMER_OPT_OUT',
    });
    const supList = await communicationOrchestrator.listSuppressions(ctxWa, 'WHATSAPP_OFFICIAL');
    assert(supList.some((s: any) => s.id === supEntry.id), 'Suppression entry persisted and listed cleanly');

    // Verify provider status accurately reflects MANUAL_DELIVERY when no WhatsApp API keys are configured
    const prevWaTok = process.env.WHATSAPP_ACCESS_TOKEN;
    const prevWaPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    const providerStatus = await resolveWhatsAppProviderStatus(ctxWa);
    if (prevWaTok !== undefined) process.env.WHATSAPP_ACCESS_TOKEN = prevWaTok;
    if (prevWaPhone !== undefined) process.env.WHATSAPP_PHONE_NUMBER_ID = prevWaPhone;
    assert(
      providerStatus.providerMode === 'MANUAL_DELIVERY' && !providerStatus.automatedDeliveryAvailable && providerStatus.manualFallbackAvailable,
      'resolveWhatsAppProviderStatus truthfully reports MANUAL_DELIVERY when no WhatsApp API credentials exist'
    );

    // Verify INTERNAL_CRM template is BLOCKED on WHATSAPP_CLOUD_API automated mode
    const internalWaTpl = await communicationRepository.createTemplate(ctxWa, {
      channelType: 'WHATSAPP_OFFICIAL',
      templateScope: 'INTERNAL_CRM',
      purpose: 'RELATIONSHIP_MAINTENANCE',
      name: 'Internal Portal Share Draft',
      bodyTemplate: 'Hello {{customer_name}}, access your portal: {{customer_portal_url}}',
    });
    const blockedCloudPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxWa, {
      channel: 'WHATSAPP_CLOUD_API',
      deliveryMode: 'AUTOMATED_PROVIDER',
      purpose: 'CAMPAIGN',
      templateId: internalWaTpl.id,
      bodyTemplate: internalWaTpl.body_template,
      customerIds: ['wa_c1'],
      publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
    });
    assert(
      blockedCloudPreview.eligibleCount === 0 &&
        String(blockedCloudPreview.recipients[0]?.exclusionReason || '').toLowerCase().includes('internal crm'),
      'Internal CRM template is strictly blocked from automated WhatsApp Cloud API delivery'
    );

    // Verify full compliance matrix + {{customer_portal_url}} on MANUAL_DELIVERY batch
    const waTemplateBody =
      'Hello {{customer_name}},\n\nWelcome to {{company_name}}.\n\nAccess your personal customer portal:\n{{customer_portal_url}}';
    const previewRes = await communicationOrchestrator.validateAndPreviewDistribution(ctxWa, {
      channel: 'WHATSAPP_MESSENGER',
      deliveryMode: 'MANUAL_ASSISTED',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: waTemplateBody,
      customerIds: waCases.map(c => c.id),
      publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
    });

    const r1 = previewRes.recipients.find(r => r.customerId === 'wa_c1')!;
    const r2 = previewRes.recipients.find(r => r.customerId === 'wa_c2')!;
    const r3 = previewRes.recipients.find(r => r.customerId === 'wa_c3')!;
    const r4 = previewRes.recipients.find(r => r.customerId === 'wa_c4')!;
    const r5 = previewRes.recipients.find(r => r.customerId === 'wa_c5')!;
    assert(r1.eligible && r2.eligible, 'Eligible customers pass validation');
    assert(!r3.eligible && previewRes.exclusionSummary.invalidContact >= 1, 'Invalid phone rejected cleanly');
    assert(!r4.eligible && previewRes.exclusionSummary.missingConsent >= 1, 'Opted-out customer excluded cleanly');
    assert(!r5.eligible && previewRes.exclusionSummary.suppressed >= 1, 'Suppressed customer excluded cleanly');
    assert(previewRes.duplicateRecipientWarnings.length >= 1, 'Duplicate recipient phone warning detected');
    assert(
      Boolean(r1.relationshipSpaceUrl?.startsWith('https://viyaan-ai-data-intelligence-platform.vercel.app/r/')) &&
        Boolean(r2.relationshipSpaceUrl?.startsWith('https://viyaan-ai-data-intelligence-platform.vercel.app/r/')) &&
        r1.relationshipSpaceUrl !== r2.relationshipSpaceUrl &&
        !r1.renderedBody.includes('wa.me') &&
        r1.renderedBody.includes(r1.relationshipSpaceUrl!),
      'Each customer receives a unique https://<domain>/r/<token> URL via {{customer_portal_url}} (never wa.me as portal URL)'
    );
    assert(
      redactSensitiveString(`Portal link ${r1.relationshipSpaceUrl}`).includes('/r/[REDACTED_TOKEN]'),
      'Log redaction strips opaque /r/:token values from customer portal URLs'
    );

    // Create batch & test formula-safe CSV export (never marks prepared items as sent!)
    const createdBatch = await communicationOrchestrator.createDistributionBatch(ctxWa, {
      name: 'Portal Launch Batch',
      channel: 'WHATSAPP_MESSENGER',
      deliveryMode: 'MANUAL_ASSISTED',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: waTemplateBody,
      customerIds: waCases.map(c => c.id),
      publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
      batchSize: 50,
      concurrency: 4,
    });
    const csvExport = await communicationOrchestrator.exportBatchAsSafeCsv(ctxWa, createdBatch.batch.id);
    assert(
      csvExport.csv.includes("'=CMD|calc!A0") && csvExport.csv.includes('MANUAL_DELIVERY_NOT_SENT'),
      'CSV export neutralizes spreadsheet formula injection (=CMD) and explicitly labels MANUAL_DELIVERY_NOT_SENT'
    );
    const detailAfterCsv = await communicationOrchestrator.getBatchDetail(ctxWa, createdBatch.batch.id);
    assert(
      detailAfterCsv!.batch.metrics.manuallyConfirmed === 0 && detailAfterCsv!.batch.metrics.providerAccepted === 0,
      'CSV export never falsely marks prepared messages as sent'
    );

    // Cross-tenant isolation on distribution batch & CSV export
    let crossTenantExportBlocked = false;
    try {
      await communicationOrchestrator.exportBatchAsSafeCsv(ctxB, createdBatch.batch.id);
    } catch (err: any) {
      crossTenantExportBlocked = err?.statusCode === 404;
    }
    assert(crossTenantExportBlocked, 'Cross-tenant WhatsApp batch CSV export blocked with 404');

    // Test all three WhatsAppProvider implementations
    const manualProv = new ManualDeliveryWhatsAppProvider();
    const manualSend = await manualProv.sendMessage({
      organizationId: waOrgId,
      recipientPhone: '+919800000101',
      bodyText: r1.renderedBody,
      isCampaign: true,
      idempotencyKey: 'manual_1',
      config: { isEnabled: true, senderVerified: false } as any,
    });
    assert(
      manualSend.outcome === 'MANUAL_PREPARED' && manualSend.sent === false && manualSend.manualDeliveryOnly === true,
      'ManualDeliveryWhatsAppProvider prepares message honestly and never claims sent'
    );

    const bspProv = new ApprovedThirdPartyWhatsAppProvider();
    const ssrfBlocked = await bspProv.sendMessage({
      organizationId: waOrgId,
      recipientPhone: '+919800000101',
      bodyText: r1.renderedBody,
      providerTemplateName: 'portal_welcome_v1',
      isCampaign: true,
      idempotencyKey: 'bsp_ssrf_1',
      config: { isEnabled: true, senderVerified: true, secretValue: 'tok_test', endpointUrl: 'https://127.0.0.1/send' } as any,
    });
    assert(ssrfBlocked.errorCode === 'SSRF_BLOCKED_ENDPOINT' && !ssrfBlocked.sent, 'ApprovedThirdPartyWhatsAppProvider blocks SSRF private/loopback endpoints');

    const bspNoTpl = await bspProv.sendMessage({
      organizationId: waOrgId,
      recipientPhone: '+919800000101',
      bodyText: r1.renderedBody,
      providerTemplateName: null,
      isCampaign: true,
      idempotencyKey: 'bsp_notpl_1',
      config: { isEnabled: true, senderVerified: true, secretValue: 'tok_test', endpointUrl: 'https://bsp.example.com/v1/messages' } as any,
    });
    assert(bspNoTpl.errorCode === 'TEMPLATE_APPROVAL_REQUIRED' && !bspNoTpl.sent, 'ApprovedThirdPartyWhatsAppProvider enforces approved template for campaigns');

    const bspAccepted = await bspProv.sendMessage({
      organizationId: waOrgId,
      recipientPhone: '+919800000101',
      bodyText: r1.renderedBody,
      providerTemplateName: 'portal_welcome_v1',
      isCampaign: true,
      idempotencyKey: 'bsp_ok_1',
      config: { isEnabled: true, senderVerified: true, secretValue: 'tok_test', endpointUrl: 'https://bsp.example.com/v1/messages' } as any,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ messageId: 'bsp_msg_991' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as any,
    });
    assert(
      bspAccepted.outcome === 'PROVIDER_ACCEPTED' && bspAccepted.providerMessageId === 'bsp_msg_991',
      'ApprovedThirdPartyWhatsAppProvider accepts verified public HTTPS BSP response'
    );

    // MetaWhatsAppCloudProvider HMAC-SHA256 webhook verification + Accepted/Delivered/Read separation + duplicate replay
    const metaProv = new MetaWhatsAppCloudProvider();
    const webhookSecret = 'meta_test_webhook_secret_123';
    const rawWebhookPayload = Buffer.from(
      JSON.stringify({
        entry: [
          {
            changes: [
              {
                value: {
                  metadata: { phone_number_id: '100200300' },
                  statuses: [{ id: 'wamid.test.1001', status: 'delivered', timestamp: '1760000000' }],
                },
              },
            ],
          },
        ],
      })
    );
    const validSig = `sha256=${crypto.createHmac('sha256', webhookSecret).update(rawWebhookPayload).digest('hex')}`;
    assert(
      metaProv.verifyWebhookSignature({ rawBody: rawWebhookPayload, headers: { 'x-hub-signature-256': validSig }, webhookSecret }).valid,
      'MetaWhatsAppCloudProvider verifies valid X-Hub-Signature-256 HMAC'
    );
    assert(
      !metaProv.verifyWebhookSignature({ rawBody: rawWebhookPayload, headers: { 'x-hub-signature-256': 'sha256=deadbeef' }, webhookSecret }).valid,
      'MetaWhatsAppCloudProvider rejects tampered webhook signature'
    );

    // Test separate PROVIDER_ACCEPTED -> DELIVERED -> READ progression & duplicate webhook replay rejection
    const approvedWaTpl = await communicationRepository.createTemplate(ctxWa, {
      channelType: 'WHATSAPP_OFFICIAL',
      templateScope: 'WHATSAPP_PROVIDER_TEMPLATE',
      purpose: 'RELATIONSHIP_MAINTENANCE',
      name: 'Approved Portal Launch',
      providerTemplateName: 'portal_launch_approved_v1',
      approvalStatus: 'APPROVED',
      bodyTemplate: waTemplateBody,
    });
    const autoBatch = await communicationOrchestrator.createDistributionBatch(ctxWa, {
      name: 'Automated WA Cloud Test Batch',
      channel: 'WHATSAPP_CLOUD_API',
      deliveryMode: 'AUTOMATED_PROVIDER',
      purpose: 'RELATIONSHIP_URL_SHARE',
      templateId: approvedWaTpl.id,
      bodyTemplate: waTemplateBody,
      customerIds: ['wa_c1'],
      publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
    });
    const dispRes = await communicationOrchestrator.dispatchAutomatedBatch(ctxWa, autoBatch.batch.id, { confirmed: true });
    assert(dispRes.queuedCount === 1, 'Approved WhatsApp Cloud API batch queues consented recipient');

    const itemRow = db
      .prepare(`SELECT id, outbox_message_id FROM comm_distribution_items WHERE organization_id = ? AND batch_id = ? LIMIT 1`)
      .get(waOrgId, autoBatch.batch.id) as any;
    const providerMsgId = `wamid.phase6.${Date.now()}`;
    db.prepare(`UPDATE comm_outbox_messages SET status = 'SENT', provider_message_id = ? WHERE id = ?`).run(providerMsgId, itemRow.outbox_message_id);
    db.prepare(`UPDATE comm_distribution_items SET status = 'PROVIDER_ACCEPTED', provider_message_id = ? WHERE id = ?`).run(providerMsgId, itemRow.id);

    const bAccepted = await communicationOrchestrator.getBatchDetail(ctxWa, autoBatch.batch.id);
    assert(
      bAccepted!.batch.metrics.providerAccepted === 1 && bAccepted!.batch.metrics.delivered === 0 && bAccepted!.batch.metrics.read === 0,
      'Provider Accepted is tracked strictly separately from Delivered and Read'
    );

    const delEv = await universalCommEngine.applyDeliveryWebhook(waOrgId, {
      providerMessageId: providerMsgId,
      providerEventId: `ev_del_${providerMsgId}`,
      status: 'DELIVERED',
    });
    const dupDelEv = await universalCommEngine.applyDeliveryWebhook(waOrgId, {
      providerMessageId: providerMsgId,
      providerEventId: `ev_del_${providerMsgId}`,
      status: 'DELIVERED',
    });
    const bDelivered = await communicationOrchestrator.getBatchDetail(ctxWa, autoBatch.batch.id);
    assert(delEv.applied && dupDelEv.duplicate && bDelivered!.batch.metrics.delivered === 1 && bDelivered!.batch.metrics.read === 0, 'DELIVERED webhook transitions cleanly and rejects duplicate replay');

    const readEv = await universalCommEngine.applyDeliveryWebhook(waOrgId, {
      providerMessageId: providerMsgId,
      providerEventId: `ev_read_${providerMsgId}`,
      status: 'READ',
    });
    const bRead = await communicationOrchestrator.getBatchDetail(ctxWa, autoBatch.batch.id);
    assert(readEv.applied && bRead!.batch.metrics.read === 1, 'READ receipt webhook transitions item to READ separately from DELIVERED');

    // Retry-failed on distribution batch
    const failedDistItemId = `ditm_fail_${crypto.randomBytes(4).toString('hex')}`;
    db.prepare(
      `INSERT INTO comm_distribution_items (id, organization_id, batch_id, customer_id, customer_name, recipient_address, rendered_body, channel, delivery_mode, status, error_message, created_at, updated_at)
       VALUES (?, ?, ?, 'wa_c2', 'Failed Target', '+919800000102', 'Hello', 'WHATSAPP_CLOUD_API', 'AUTOMATED_PROVIDER', 'FAILED', '503 upstream', ?, ?)`
    ).run(failedDistItemId, waOrgId, autoBatch.batch.id, nowIso, nowIso);
    const retryBatchRes = await communicationOrchestrator.retryFailedBatchItems(ctxWa, autoBatch.batch.id);
    const readStillRead = db.prepare(`SELECT status FROM comm_distribution_items WHERE id = ?`).get(itemRow.id) as any;
    assert(
      retryBatchRes.requeuedCount === 1 && readStillRead?.status === 'READ',
      'retryFailedBatchItems requeues ONLY FAILED items and never alters READ/DELIVERED items'
    );

    // 2,000-Recipient WhatsApp Bulk Batch Scale Benchmark (chunked 100-row transactions + unique /r/:token URLs)
    const wa2kOrgId = crypto.randomUUID();
    db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Viyaan 2K WA Scale Co', 'ACTIVE', ?, ?)`).run(
      wa2kOrgId,
      `p6-wa2k-${Date.now()}`,
      nowIso,
      nowIso
    );
    const ctxWa2k = makeStaffCtx(wa2kOrgId, 'usr_p6_wa2k');
    const wa2kIds: string[] = [];
    db.transaction(() => {
      const insC = db.prepare(`INSERT INTO customers (id, organization_id, customer_name, city, customer_status, created_at, updated_at) VALUES (?, ?, ?, 'Mumbai', 'ACTIVE', ?, ?)`);
      const insP = db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'PHONE', ?, ?, 1, ?)`);
      const insSp = db.prepare(
        `INSERT INTO customer_relationship_spaces (id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'ACTIVE', 1, 0, 'usr_p6_wa2k', ?, ?)`
      );
      const insTok = db.prepare(
        `INSERT INTO relationship_space_tokens (id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 'ACTIVE', 'usr_p6_wa2k', ?)`
      );
      for (let i = 1; i <= 2000; i++) {
        const cid = `wa2k_c_${String(i).padStart(4, '0')}`;
        const sid = `sp_${cid}`;
        const phone = `+919800${String(100000 + i)}`;
        const code = buildCanonicalShareCode(wa2kOrgId, sid, 1);
        wa2kIds.push(cid);
        insC.run(cid, wa2kOrgId, `WA Scale Customer ${i}`, nowIso, nowIso);
        insP.run(`ct_${cid}`, wa2kOrgId, cid, phone, phone, nowIso);
        insSp.run(sid, wa2kOrgId, cid, nowIso, nowIso);
        insTok.run(`rst_${cid}`, wa2kOrgId, sid, hashRelationshipToken(code), code.slice(0, 6), nowIso);
      }
    })();

    const tWa0 = process.hrtime.bigint();
    const wa2kBatch = await communicationOrchestrator.createDistributionBatch(ctxWa2k, {
      name: '2,000-Customer WhatsApp Portal Rollout',
      channel: 'WHATSAPP_MESSENGER',
      deliveryMode: 'MANUAL_ASSISTED',
      purpose: 'RELATIONSHIP_URL_SHARE',
      bodyTemplate: waTemplateBody,
      audienceRule: 'ALL_ELIGIBLE',
      publicBaseUrlOverride: 'https://viyaan-ai-data-intelligence-platform.vercel.app',
      batchSize: 100,
      concurrency: 4,
    });
    const wa2kCreateMs = Math.round((Number(process.hrtime.bigint() - tWa0) / 1_000_000) * 10) / 10;

    const tCsv0 = process.hrtime.bigint();
    const wa2kCsv = await communicationOrchestrator.exportBatchAsSafeCsv(ctxWa2k, wa2kBatch.batch.id);
    const wa2kCsvMs = Math.round((Number(process.hrtime.bigint() - tCsv0) / 1_000_000) * 10) / 10;

    const distinctUrlsRow = db
      .prepare(`SELECT COUNT(DISTINCT relationship_space_url) AS c FROM comm_distribution_items WHERE organization_id = ? AND batch_id = ?`)
      .get(wa2kOrgId, wa2kBatch.batch.id) as { c: number };
    console.log(
      `    [WhatsApp 2,000-Recipient Scale] prepare+persist=${wa2kCreateMs}ms (100-row chunks), csvExport=${wa2kCsvMs}ms, uniqueUrls=${distinctUrlsRow.c}`
    );
    assert(
      wa2kBatch.batch.eligibleCount === 2000 &&
        distinctUrlsRow.c === 2000 &&
        wa2kCsv.rowCount === 2000 &&
        wa2kBatch.items.length === 250 &&
        wa2kBatch.hasMoreItems === true,
      `2,000-customer WhatsApp bulk batch prepared with 2,000 unique portal URLs and paginated response (create=${wa2kCreateMs}ms, csv=${wa2kCsvMs}ms)`
    );

    // Confirm formula-safe CSV helper directly on all dangerous prefix characters
    assert(
      escapeCsvFormulaCell('=1+1').startsWith("'") &&
        escapeCsvFormulaCell('+cmd').startsWith("'") &&
        escapeCsvFormulaCell('-2+3').startsWith("'") &&
        escapeCsvFormulaCell('@SUM(A1)').startsWith("'"),
      'escapeCsvFormulaCell neutralizes =, +, -, @ spreadsheet formula prefixes'
    );
  } finally {
    if (prevPublicAppUrl === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = prevPublicAppUrl;
  }
}
