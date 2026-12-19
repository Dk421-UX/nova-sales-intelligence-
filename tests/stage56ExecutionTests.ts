import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import express from 'express';
import { Server } from 'http';
import { getDb } from '../server/db/database.ts';
import { resetRateLimitsForTests } from '../server/middleware/security.ts';
import { campaignStudioRouter } from '../server/routes/campaignStudioApi.ts';
import { communicationRouter } from '../server/routes/communicationApi.ts';
import { customerRouter } from '../server/routes/customerApi.ts';
import { executionRouter } from '../server/routes/executionApi.ts';
import { webhookRouter } from '../server/routes/webhookApi.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { executionRepository } from '../server/repositories/executionRepository.ts';
import {
  decryptProviderSecret,
  encryptProviderSecret,
  redactSecretsFromObject,
} from '../server/services/communications/providers/credentialVault.ts';
import {
  ConfigurableEmailProvider,
  IndiaDltSmsProvider,
  MetaWhatsAppProvider,
  TelegramBotProvider,
} from '../server/services/communications/providers/adapters.ts';
import { resolveProviderForDispatch } from '../server/services/communications/providers/providerRegistry.ts';
import {
  computeRetryBackoffMs,
  evaluatePreDispatchChecks,
} from '../server/services/communications/executionEngine.ts';
import { TenantContext, TenantDomainError } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runStage56ExecutionTests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 31: Stage 5.6 Multi-Channel Communication Execution Engine ---');
  resetRateLimitsForTests();
  const realNovaDbPathBefore = path.resolve(process.cwd(), 'nova_explorer.db');
  let novaCustCountBefore: number | null = null;
  if (fs.existsSync(realNovaDbPathBefore)) {
    const snapDb = new Database(realNovaDbPathBefore, { readonly: true });
    try {
      const novaOrg = snapDb
        .prepare(`SELECT id FROM saas_organizations WHERE slug = 'nova-life-space' OR LOWER(display_name) LIKE '%nova%' LIMIT 1`)
        .get() as any;
      if (novaOrg) {
        novaCustCountBefore = (snapDb.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0;
      }
    } finally {
      snapDb.close();
    }
  }

  // 1. Authenticated AES-256-GCM Credential Vault & Log Redaction
  const envSecret = encryptProviderSecret('EAABsbCS1iHgBA_super_secret_token_9999');
  const decrypted = decryptProviderSecret(envSecret.ciphertext, envSecret.keyId);
  assert(
    decrypted === 'EAABsbCS1iHgBA_super_secret_token_9999' &&
      !envSecret.ciphertext.includes('super_secret') &&
      envSecret.maskedHint.includes('••••••'),
    'AES-256-GCM credential vault encrypts/decrypts accurately and masks hints without plaintext exposure'
  );
  const redacted = redactSecretsFromObject({ accessToken: 'secret123', note: 'Bearer abc.def.ghi', ok: true }) as any;
  assert(
    redacted.accessToken === '[REDACTED]' && redacted.note === 'Bearer [REDACTED]' && redacted.ok === true,
    'Secret redaction strips tokens and bearer headers from structured diagnostic objects'
  );

  // 2. All 4 Channel Adapters Unit & Capability Checks
  const wa = new MetaWhatsAppProvider();
  const waMsgNoTpl = wa.validateMessage({
    bodyText: 'Marketing message',
    providerTemplateName: null,
    isMarketing: true,
    config: {} as any,
  });
  assert(
    !waMsgNoTpl.valid && waMsgNoTpl.errors.some(e => e.includes('providerTemplateName')),
    'Meta WhatsApp adapter enforces approved provider template for marketing messages'
  );
  const waRaw = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '12345' }, statuses: [{ id: 'wamid.1', status: 'delivered', timestamp: '1700000000' }] } }] }] });
  const waSig = `sha256=${crypto.createHmac('sha256', 'meta-app-secret-1').update(waRaw).digest('hex')}`;
  assert(
    wa.verifyWebhookSignature({ rawBody: waRaw, headers: { 'x-hub-signature-256': waSig }, webhookSecret: 'meta-app-secret-1' }).valid &&
      !wa.verifyWebhookSignature({ rawBody: waRaw, headers: { 'x-hub-signature-256': 'sha256=deadbeef' }, webhookSecret: 'meta-app-secret-1' }).valid,
    'Meta WhatsApp adapter validates raw-body HMAC-SHA256 X-Hub-Signature-256 and rejects forged signatures'
  );

  const emailProv = new ConfigurableEmailProvider();
  const emailEvs = emailProv.parseWebhookPayload({ event: 'BOUNCED', eventId: 'ev_b1', providerMessageId: 'em_1', recipient: 'bad@test.in' });
  assert(
    emailEvs.length === 1 && emailEvs[0].kind === 'DELIVERY_EVENT' && emailEvs[0].suppressRecipient === true && emailEvs[0].suppressionReason === 'HARD_BOUNCE',
    'Email adapter normalizes hard bounces and marks recipient for channel suppression'
  );

  const smsProv = new IndiaDltSmsProvider();
  const smsCfgBad = smsProv.validateConfig({
    id: 'p1', organizationId: 'o1', channelType: 'SMS_DLT', providerName: 'india_dlt_sms', displayLabel: 'SMS',
    isEnabled: true, isMock: false, senderIdentifier: 'INVALIDHEADER', senderVerified: true, businessAccountId: null,
    apiVersion: null, endpointUrl: 'https://sms.example', rateLimitPerMinute: 60, secretValue: 'k', webhookSecret: null, metadata: {},
  });
  const smsUnicodeMsg = smsProv.validateMessage({ bodyText: 'வணக்கம்', isMarketing: true, dltTemplateId: 'DLT123' });
  assert(
    !smsCfgBad.valid &&
      smsCfgBad.errors.some(e => e.includes('6-character')) &&
      smsCfgBad.errors.some(e => e.includes('Principal Entity ID')) &&
      smsUnicodeMsg.valid &&
      smsUnicodeMsg.warnings.some(w => w.includes('UCS-2')),
    'India DLT SMS adapter enforces 6-char header + PE ID and detects UCS-2 Unicode Tamil segments'
  );

  const tgProv = new TelegramBotProvider();
  assert(
    !tgProv.validateRecipient('+919840112233').valid && tgProv.validateRecipient('123456789').valid,
    'Telegram Bot adapter rejects phone numbers and requires explicit numeric chat_id'
  );

  // Safe default: live dispatch blocked in test mode unless mock or injected fetch
  let liveBlockedInTest = false;
  try {
    resolveProviderForDispatch({
      id: 'p1', organizationId: 'o1', channelType: 'WHATSAPP_OFFICIAL', providerName: 'meta_whatsapp', displayLabel: 'WA',
      isEnabled: true, isMock: false, senderIdentifier: '123', senderVerified: true, businessAccountId: null,
      apiVersion: null, endpointUrl: null, rateLimitPerMinute: 60, secretValue: 'tok', webhookSecret: null, metadata: {},
    }, false);
  } catch (err) {
    liveBlockedInTest = err instanceof TenantDomainError && err.code === 'LIVE_DISPATCH_BLOCKED_IN_TEST';
  }
  assert(liveBlockedInTest, 'Safe default blocks live external provider dispatch in NODE_ENV=test');

  // 3. 20-Point Pre-Dispatch Revalidation & Bounded Exponential Backoff
  const preCheck = evaluatePreDispatchChecks({
    organizationOwnsExecution: true, campaignApproved: true, approvalStillValid: true, campaignAuthorizedForExecution: true,
    executionNotCancelled: true, channelEnabled: true, providerActive: true, senderVerifiedOrNotRequired: true,
    customerExists: true, contactValid: true, contactMatchesCustomer: true, consentStatus: 'OPTED_OUT',
    isSuppressed: false, templateCompatible: true, contentValid: true, alreadySubmitted: false,
    providerSupportsMessageType: true, withinRateLimit: true,
  });
  assert(
    !preCheck.allowed && preCheck.failedChecks.some(f => f.code === 'CONSENT_OPTED_OUT'),
    '20-point pre-dispatch check blocks dispatch when customer opted out after snapshot'
  );
  const b1 = computeRetryBackoffMs(1, undefined, 0);
  const b3 = computeRetryBackoffMs(3, undefined, 0);
  const b20 = computeRetryBackoffMs(20, undefined, 0);
  assert(b1 === 5000 && b3 === 20000 && b20 === 900000, 'Bounded exponential backoff scales accurately and caps at 15 minutes');

  // 4. Full End-to-End Execution, Worker, Webhooks, Opt-Out, Customer 360, Crash Recovery & Multi-Tenant Security
  const app = express();
  app.use('/api/webhooks/communications', webhookRouter);
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/communications', communicationRouter);
  app.use('/api/crm/campaign-studio', campaignStudioRouter);
  app.use('/api/crm/execution', executionRouter);

  const server = await new Promise<Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const suffix = crypto.randomBytes(4).toString('hex');
    const orgAData = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Stage56 Alpha Corp ${suffix}`,
          account: { displayName: 'Alpha Ops', email: `s56.a.${suffix}@alpha.test`, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenA = orgAData.token as string;
    const orgAId = orgAData.organization.id as string;

    const orgBData = (await (
      await fetch(`${base}/api/saas/onboarding`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyName: `Stage56 Beta Corp ${suffix}`,
          account: { displayName: 'Beta Ops', email: `s56.b.${suffix}@beta.test`, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = orgBData.token as string;
    const orgBId = orgBData.organization.id as string;

    const hA = { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const hB = { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' };

    // Configure Mock WhatsApp provider with encrypted webhook secret (verify secret NEVER returned!)
    const webhookSecretA = `whsec_${suffix}`;
    const provSave = (await (
      await fetch(`${base}/api/crm/execution/providers`, {
        method: 'PUT',
        headers: hA,
        body: JSON.stringify({
          channelType: 'WHATSAPP_OFFICIAL',
          providerName: 'mock_whatsapp',
          displayLabel: 'Mock WhatsApp Dev',
          isEnabled: true,
          senderIdentifier: `phone_id_${suffix}`,
          senderVerified: true,
          secretValue: 'top-secret-token-xyz',
          webhookSecret: webhookSecretA,
          rateLimitPerMinute: 100,
          metadata: { simulateMode: 'SUCCESS' },
        }),
      })
    ).json()) as any;
    assert(
      provSave.success === true &&
        provSave.config.hasSecretConfigured === true &&
        !JSON.stringify(provSave).includes('top-secret-token-xyz') &&
        !JSON.stringify(provSave).includes(webhookSecretA),
      'Provider config encrypts secrets server-side and never exposes them in API responses'
    );

    // Enable self-approval in Org A policy for test flow + create 2 opted-in customers
    await fetch(`${base}/api/crm/campaign-studio/policy`, { method: 'PATCH', headers: hA, body: JSON.stringify({ allowSelfApproval: true }) });
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, { method: 'POST', headers: hA, body: JSON.stringify({ customerName: 'Karthik Rajan', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '+919840100101', isPrimary: true }] }) })).json()) as any).customer;
    const c2 = ((await (await fetch(`${base}/api/crm/customers`, { method: 'POST', headers: hA, body: JSON.stringify({ customerName: 'Divya LateOptOut', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '+919840100102', isPrimary: true }] }) })).json()) as any).customer;

    for (const cid of [c1.id, c2.id]) {
      await fetch(`${base}/api/crm/communications/consents/${cid}`, {
        method: 'PUT',
        headers: hA,
        body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'OPTIN_FORM' }),
      });
    }

    // Create Stage 5.5 campaign -> snapshot (2 eligible) -> submit -> approve -> READY_FOR_EXECUTION
    const camp = ((await (
      await fetch(`${base}/api/crm/campaign-studio/campaigns`, {
        method: 'POST',
        headers: hA,
        body: JSON.stringify({
          name: 'Stage 5.6 Execution Test Campaign',
          objective: 'Deliver verified project update',
          campaignType: 'NEW_PROJECT_ANNOUNCEMENT',
          primaryChannel: 'WHATSAPP_OFFICIAL',
          bodyTemplate: 'Hello {{customer_name}}, verified update from {{organization_name}}. Reply STOP to opt out.',
        }),
      })
    ).json()) as any).campaign;
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/audience-snapshot`, { method: 'POST', headers: hA, body: JSON.stringify({ criteria: {} }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'SUBMIT' }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'APPROVE' }) });
    await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'MARK_READY' }) });

    // Create Execution (verify idempotency key deduplicates repeat request!)
    const idempKey = `exec_idemp_${suffix}`;
    const ex1 = (await (await fetch(`${base}/api/crm/execution/executions`, { method: 'POST', headers: hA, body: JSON.stringify({ campaignId: camp.id, idempotencyKey: idempKey }) })).json()) as any;
    const ex1Dup = (await (await fetch(`${base}/api/crm/execution/executions`, { method: 'POST', headers: hA, body: JSON.stringify({ campaignId: camp.id, idempotencyKey: idempKey }) })).json()) as any;
    assert(
      ex1.execution.id === ex1Dup.execution.id && ex1Dup.deduplicated === true && ex1.execution.total_items === 2,
      'Execution creation is strictly idempotent on idempotencyKey and materializes 2 queue items'
    );

    // POST-SNAPSHOT OPT-OUT: Customer 2 opts out AFTER snapshot & execution creation, BEFORE worker dispatches!
    await fetch(`${base}/api/crm/communications/consents/${c2.id}`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_OUT', consentSource: 'POST_APPROVAL_STOP' }),
    });

    // Start execution -> Pause -> Resume -> Worker Tick
    await fetch(`${base}/api/crm/execution/executions/${ex1.execution.id}/control`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'START' }) });
    const paused = (await (await fetch(`${base}/api/crm/execution/executions/${ex1.execution.id}/control`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'PAUSE' }) })).json()) as any;
    assert(paused.execution.status === 'PAUSED', 'Execution pauses cleanly');
    const resumed = (await (await fetch(`${base}/api/crm/execution/executions/${ex1.execution.id}/control`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'RESUME' }) })).json()) as any;
    assert(resumed.execution.status === 'RUNNING', 'Execution resumes cleanly after revalidation');

    const tick = (await (await fetch(`${base}/api/crm/execution/worker/tick`, { method: 'POST', headers: hA, body: JSON.stringify({ executionId: ex1.execution.id, batchSize: 10 }) })).json()) as any;
    assert(
      tick.summary.submitted === 1 && tick.summary.skipped === 1 && tick.summary.completedExecutions.includes(ex1.execution.id),
      'Worker dispatches opted-in C1 (SUBMITTED), skips post-snapshot opted-out C2 (SKIPPED), and completes execution'
    );

    const exDet = (await (await fetch(`${base}/api/crm/execution/executions/${ex1.execution.id}`, { headers: hA })).json()) as any;
    const c1Item = exDet.items.find((i: any) => i.customerId === c1.id);
    assert(Boolean(c1Item?.providerMessageId), 'Submitted item persists providerMessageId');

    // Signed Webhook Delivery Callback (DELIVERED) + Duplicate Replay Protection + Forged Signature Rejection
    const delivBody = JSON.stringify({
      providerEventId: `ev_deliv_${suffix}`,
      providerMessageId: c1Item.providerMessageId,
      senderIdentifierHint: `phone_id_${suffix}`,
      status: 'DELIVERED',
    });
    const validSig = `sha256=${crypto.createHmac('sha256', webhookSecretA).update(delivBody).digest('hex')}`;

    const forgedRes = await fetch(`${base}/api/webhooks/communications/mock_whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-comm-signature-256': 'sha256=0000forged' },
      body: delivBody,
    });
    assert(forgedRes.status === 401, 'Webhook rejects forged HMAC signature with HTTP 401');

    const whOk = (await (await fetch(`${base}/api/webhooks/communications/mock_whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-comm-signature-256': validSig },
      body: delivBody,
    })).json()) as any;
    const whDup = (await (await fetch(`${base}/api/webhooks/communications/mock_whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-comm-signature-256': validSig },
      body: delivBody,
    })).json()) as any;
    assert(
      whOk.processedEvents === 1 && whDup.processedEvents === 0 && whDup.duplicatesIgnored === 1,
      'Verified webhook records DELIVERED status once and idempotently ignores duplicate replay'
    );

    // Inbound Reply + Automatic STOP Opt-Out & Suppression + Customer 360 Timeline Integration
    const inbBody = JSON.stringify({
      kind: 'INBOUND_MESSAGE',
      providerEventId: `ev_inb_${suffix}`,
      providerMessageId: `inmsg_${suffix}`,
      senderIdentifierHint: `phone_id_${suffix}`,
      senderContact: '+919840100101',
      textBody: 'STOP please unsubscribe me',
    });
    const inbSig = `sha256=${crypto.createHmac('sha256', webhookSecretA).update(inbBody).digest('hex')}`;
    const inbRes = (await (await fetch(`${base}/api/webhooks/communications/mock_whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-comm-signature-256': inbSig },
      body: inbBody,
    })).json()) as any;
    assert(
      inbRes.inboundRecorded === 1 && inbRes.optOutsProcessed === 1,
      'Inbound STOP webhook records message, opts out customer consent, and adds channel suppression'
    );

    const c1Profile = (await (await fetch(`${base}/api/crm/customers/${c1.id}`, { headers: hA })).json()) as any;
    assert(
      c1Profile.consents.some((c: any) => c.channel_type === 'WHATSAPP_OFFICIAL' && c.consent_status === 'OPTED_OUT') &&
        c1Profile.communications.some((m: any) => m.provider_message_id === c1Item.providerMessageId) &&
        c1Profile.communications.some((m: any) => m.provider_message_id === `inmsg_${suffix}`),
      'Customer 360 integrates Stage 5.6 outbound execution item, inbound reply, and automatic STOP opt-out'
    );

    // Worker Failure & Crash Recovery Tests: TIMEOUT_UNCERTAIN -> UNKNOWN -> Reconciliation; Stale CLAIMED & PROCESSING recovery
    await fetch(`${base}/api/crm/communications/consents/${c1.id}`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'RE_OPTIN' }),
    });
    // Clear C1 suppression so second test execution can run against mock TIMEOUT_UNCERTAIN
    getDb().prepare(`DELETE FROM comm_suppressions WHERE organization_id = ?`).run(orgAId);
    await fetch(`${base}/api/crm/execution/providers`, {
      method: 'PUT',
      headers: hA,
      body: JSON.stringify({
        channelType: 'WHATSAPP_OFFICIAL',
        providerName: 'mock_whatsapp',
        isEnabled: true,
        senderIdentifier: `phone_id_${suffix}`,
        senderVerified: true,
        metadata: { simulateMode: 'TIMEOUT_UNCERTAIN' },
      }),
    });

    const ex2 = (await (await fetch(`${base}/api/crm/execution/executions`, { method: 'POST', headers: hA, body: JSON.stringify({ campaignId: camp.id, idempotencyKey: `exec_unc_${suffix}` }) })).json()) as any;
    await fetch(`${base}/api/crm/execution/executions/${ex2.execution.id}/control`, { method: 'POST', headers: hA, body: JSON.stringify({ action: 'START' }) });
    const tickUnc = (await (await fetch(`${base}/api/crm/execution/worker/tick`, { method: 'POST', headers: hA, body: JSON.stringify({ executionId: ex2.execution.id }) })).json()) as any;
    assert(tickUnc.summary.unknown === 1, 'Ambiguous provider timeout transitions item to UNKNOWN instead of blind retry');

    const ex2Det = (await (await fetch(`${base}/api/crm/execution/executions/${ex2.execution.id}`, { headers: hA })).json()) as any;
    const unkItem = ex2Det.items.find((i: any) => i.dispatchState === 'UNKNOWN');
    const blindRetry = await fetch(`${base}/api/crm/execution/items/${unkItem.id}/retry`, { method: 'POST', headers: hA });
    assert(blindRetry.status === 409, 'Blind retry on UNKNOWN uncertain item is rejected with HTTP 409 RECONCILIATION_REQUIRED');

    const recRes = await fetch(`${base}/api/crm/execution/items/${unkItem.id}/reconcile`, {
      method: 'POST',
      headers: hA,
      body: JSON.stringify({ resolution: 'MARK_DELIVERED', reason: 'Verified on provider console' }),
    });
    assert(recRes.status === 200, 'Authorized explicit reconciliation resolves UNKNOWN item cleanly');

    // Stale Lease Crash Recovery Test (CLAIMED -> PENDING; PROCESSING -> UNKNOWN)
    const pastIso = new Date(Date.now() - 120_000).toISOString();
    const db = getDb();
    const staleClaimId = `exi_stale_cl_${suffix}`;
    const staleProcId = `exi_stale_pr_${suffix}`;
    db.prepare(
      `INSERT INTO comm_execution_items (id, organization_id, execution_id, customer_id, recipient_contact, masked_recipient, channel_type, provider_name, rendered_body, idempotency_key, dispatch_state, claimed_by, lease_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '+919840100101', '******0101', 'WHATSAPP_OFFICIAL', 'mock_whatsapp', 'test', ?, 'CLAIMED', 'dead_worker', ?, ?, ?)`
    ).run(staleClaimId, orgAId, ex2.execution.id, c1.id, `idemp_cl_${suffix}`, pastIso, pastIso, pastIso);
    db.prepare(
      `INSERT INTO comm_execution_items (id, organization_id, execution_id, customer_id, recipient_contact, masked_recipient, channel_type, provider_name, rendered_body, idempotency_key, dispatch_state, claimed_by, lease_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, '+919840100101', '******0101', 'WHATSAPP_OFFICIAL', 'mock_whatsapp', 'test', ?, 'PROCESSING', 'dead_worker', ?, ?, ?)`
    ).run(staleProcId, orgAId, ex2.execution.id, c1.id, `idemp_pr_${suffix}`, pastIso, pastIso, pastIso);

    const sysCtxA: TenantContext = Object.freeze({
      organizationId: orgAId, membershipId: crypto.randomUUID(), userId: orgAData.user.id,
      roleKeys: Object.freeze(['OWNER']), permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'properties:write']),
      membershipVersion: 1, requestId: crypto.randomUUID(), source: 'staff' as const,
    });
    const recLease = await executionRepository.recoverStaleLeases(sysCtxA, ex2.execution.id);
    assert(
      recLease.recoveredToPending === 1 && recLease.markedUnknown === 1,
      'Stale lease recovery releases crashed CLAIMED item to PENDING and marks crashed PROCESSING item UNKNOWN'
    );

    // Analytics accuracy check
    const anData = (await (await fetch(`${base}/api/crm/execution/analytics`, { headers: hA })).json()) as any;
    assert(
      anData.metrics.deliveredMessages >= 2 &&
        anData.metrics.optOutEvents >= 1 &&
        anData.metrics.metricsDefinitionsNotice.includes('Provider Accepted ≠ Delivered') &&
        anData.metrics.revenue === undefined,
      'Operational analytics report real persisted delivery/opt-out counts with zero fabricated conversion or revenue metrics'
    );

    // Cross-Tenant Isolation: Org B sees zero Org A providers, executions, inbound, or suppressions
    const crossExec = await fetch(`${base}/api/crm/execution/executions/${ex1.execution.id}`, { headers: hB });
    const crossProv = (await (await fetch(`${base}/api/crm/execution/providers`, { headers: hB })).json()) as any;
    const crossInb = (await (await fetch(`${base}/api/crm/execution/inbound`, { headers: hB })).json()) as any;
    assert(
      crossExec.status === 404 && crossProv.configs.length === 0 && crossInb.messages.length === 0,
      'Cross-tenant isolation blocks Org B from viewing Org A providers, executions, or inbound messages'
    );

    // Real NOVA read-only inventory preservation check
    const realNovaDbPath = path.resolve(process.cwd(), 'nova_explorer.db');
    if (fs.existsSync(realNovaDbPath)) {
      const roDb = new Database(realNovaDbPath, { readonly: true });
      try {
        const novaOrg = roDb
          .prepare(`SELECT id FROM saas_organizations WHERE slug = 'nova-life-space' OR LOWER(display_name) LIKE '%nova%' LIMIT 1`)
          .get() as any;
        if (novaOrg) {
          const projCount = (roDb.prepare(`SELECT COUNT(*) AS c FROM projects WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0;
          const propCount = (roDb.prepare(`SELECT COUNT(*) AS c FROM properties WHERE organization_id = ? AND COALESCE(is_archived,0)=0 AND COALESCE(is_superseded,0)=0`).get(novaOrg.id) as any)?.c || 0;
          const custCount = (roDb.prepare(`SELECT COUNT(*) AS c FROM customers WHERE organization_id = ?`).get(novaOrg.id) as any)?.c || 0;
          assert(
            projCount === 12 &&
              propCount === 287 &&
              (novaCustCountBefore === null || custCount === novaCustCountBefore),
            `Real NOVA pilot baseline untouched after Stage 5.6 (${projCount} projects, ${propCount} properties, ${custCount} customers preserved with zero synthetic customers added)`
          );
        }
      } finally {
        roDb.close();
      }
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
