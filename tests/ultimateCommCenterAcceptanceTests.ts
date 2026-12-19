/**
 * Test Group 49: Ultimate Customer 360, Permanent Relationship URL Distribution &
 * Universal Communication Center Acceptance Suite (Tests A through H).
 *
 * Strictly uses isolated synthetic tenants/customers and mock providers —
 * NEVER sends messages to real customers.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import {
  buildManualComposerUrl,
  calculateSmsSegments,
  communicationOrchestrator,
  isLocalhostOrigin,
} from '../server/services/communications/communicationOrchestrator.ts';
import { universalCommEngine } from '../server/services/communications/universalCommEngine.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import { DurableCommunicationWorker } from '../server/workers/commWorker.ts';

type AssertFn = (condition: boolean, message: string, details?: any) => void;

function makeTenantCtx(orgName: string, slugPrefix: string): TenantContext {
  const db = getDb();
  const orgId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgId,
    `${slugPrefix}-${orgId.slice(0, 6)}`,
    orgName,
    now,
    now
  );
  return {
    source: 'staff',
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'] as any,
    requestId: crypto.randomUUID(),
  };
}

function seedCustomer(
  orgId: string,
  input: {
    name: string;
    phone?: string | null;
    email?: string | null;
    city?: string;
    waConsent?: 'OPTED_IN' | 'OPTED_OUT' | null;
    smsConsent?: 'OPTED_IN' | 'OPTED_OUT' | null;
    emailConsent?: 'OPTED_IN' | 'OPTED_OUT' | null;
  }
): string {
  const db = getDb();
  const id = `cust_${crypto.randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(id, orgId, input.name, input.name.toLowerCase(), input.city || 'Chennai', now, now);

  if (input.phone) {
    db.prepare(
      `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
       VALUES (?, ?, ?, 'PHONE', ?, ?, 1, 'VERIFIED', ?)`
    ).run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgId, id, input.phone, input.phone, now);
  }
  if (input.email) {
    db.prepare(
      `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
       VALUES (?, ?, ?, 'EMAIL', ?, ?, 1, 'VERIFIED', ?)`
    ).run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgId, id, input.email, input.email.toLowerCase(), now);
  }
  if (input.waConsent) {
    db.prepare(
      `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, 'WHATSAPP', ?, 'CUSTOMER_PORTAL', ?, ?)`
    ).run(`cs_${crypto.randomUUID().slice(0, 8)}`, orgId, id, input.waConsent, now, now);
  }
  if (input.smsConsent) {
    db.prepare(
      `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, 'SMS', ?, 'CUSTOMER_PORTAL', ?, ?)`
    ).run(`cs_${crypto.randomUUID().slice(0, 8)}`, orgId, id, input.smsConsent, now, now);
  }
  if (input.emailConsent) {
    db.prepare(
      `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, 'EMAIL', ?, 'CUSTOMER_PORTAL', ?, ?)`
    ).run(`cs_${crypto.randomUUID().slice(0, 8)}`, orgId, id, input.emailConsent, now, now);
  }
  return id;
}

export async function runUltimateCommCenterAcceptanceTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 49: Customer 360, Permanent URL Distribution & Universal Communication Center (Tests A-H) ---');

  const db = getDb();
  const now = new Date().toISOString();
  const PUBLIC_ORIGIN = 'https://connect.viyaan-pilot.example';

  // Universal architecture purity check
  for (const relPath of [
    'server/services/communications/communicationOrchestrator.ts',
    'server/routes/communicationCenterApi.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert(!/\bnova\b/i.test(src), `TEST G: Universal module ${relPath} contains zero NOVA-specific hardcoding`);
  }

  const ctxA = makeTenantCtx('Pilot Realty Organization', 'pilot-realty');
  const ctxB = makeTenantCtx('Independent Retail Org B', 'retail-org-b');

  const arunId = seedCustomer(ctxA.organizationId, {
    name: 'Arun Kumar',
    phone: '+919876543210',
    email: 'arun.pilot@example.com',
    waConsent: 'OPTED_IN',
    smsConsent: 'OPTED_IN',
    emailConsent: 'OPTED_IN',
  });
  const priyaId = seedCustomer(ctxA.organizationId, {
    name: 'Priya Sundaram',
    phone: '+919840011223',
    email: 'priya.pilot@example.com',
    waConsent: 'OPTED_IN',
    smsConsent: 'OPTED_IN',
    emailConsent: 'OPTED_IN',
  });
  const karthikId = seedCustomer(ctxA.organizationId, {
    name: 'Karthik Raj',
    phone: '+447700900123',
    email: 'karthik.pilot@example.com',
    waConsent: 'OPTED_IN',
    smsConsent: 'OPTED_IN',
    emailConsent: 'OPTED_IN',
  });
  const optedOutId = seedCustomer(ctxA.organizationId, {
    name: 'Deepak OptedOut',
    phone: '+919840099999',
    email: 'deepak.out@example.com',
    waConsent: 'OPTED_OUT',
    smsConsent: 'OPTED_OUT',
    emailConsent: 'OPTED_OUT',
  });
  const noContactId = seedCustomer(ctxA.organizationId, {
    name: 'Meena NoContact',
    phone: null,
    email: null,
  });
  const orgBCustId = seedCustomer(ctxB.organizationId, {
    name: 'Tenant B Customer',
    phone: '+919840077777',
    email: 'tenantb@example.com',
    waConsent: 'OPTED_IN',
  });

  // =========================================================================
  // TEST B — Relationship URL Stability Across Repeated Shares & Localhost Guard
  // =========================================================================
  assert(isLocalhostOrigin('http://localhost:3000') === true, 'TEST B: Localhost origin strictly detected');
  assert(isLocalhostOrigin(PUBLIC_ORIGIN) === false, 'TEST B: HTTPS canonical public origin accepted');

  const firstPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxA, {
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, link: {{relationship_space_url}}',
    customerIds: [arunId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });
  const secondPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxA, {
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, link: {{relationship_space_url}}',
    customerIds: [arunId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });
  const arunUrl1 = firstPreview.recipients[0].relationshipSpaceUrl;
  const arunUrl2 = secondPreview.recipients[0].relationshipSpaceUrl;
  assert(
    Boolean(arunUrl1 && arunUrl1.startsWith(`${PUBLIC_ORIGIN}/r/`) && arunUrl1 === arunUrl2),
    `TEST B: Permanent Relationship URL remains identical across repeated sharing previews (${arunUrl1})`
  );

  // Localhost override must be rejected when requirePublicUrl=true
  const localCheck = await communicationOrchestrator.validateAndPreviewDistribution(ctxA, {
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, link: {{relationship_space_url}}',
    customerIds: [arunId],
    publicBaseUrlOverride: 'http://localhost:5173',
    requirePublicUrl: true,
  });
  assert(
    localCheck.eligibleCount === 0 && !localCheck.publicUrlConfigured && Boolean(localCheck.recipients[0].exclusionReason?.includes('PUBLIC_APP_URL')),
    'TEST B: Localhost URL is strictly refused for external customer sharing when PUBLIC_APP_URL is unset'
  );

  // =========================================================================
  // TEST C — Individual WhatsApp Messenger (MANUAL_COMPOSER_OPENED vs MANUALLY_CONFIRMED_SENT)
  // =========================================================================
  const indWaBatch = await communicationOrchestrator.createDistributionBatch(ctxA, {
    name: 'Individual WhatsApp Link — Arun Kumar',
    channel: 'WHATSAPP_MESSENGER',
    deliveryMode: 'MANUAL_ASSISTED',
    purpose: 'RELATIONSHIP_URL_SHARE',
    bodyTemplate: 'Hello {{customer_name}}, your personal space is ready:\n\n{{relationship_space_url}}\n\nPlease keep this personal link private.',
    customerIds: [arunId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });
  const arunWaItem = indWaBatch.items[0];
  assert(
    arunWaItem.status === 'ELIGIBLE' &&
      Boolean(arunWaItem.composerUrl?.startsWith('https://wa.me/919876543210?text=')) &&
      decodeURIComponent(arunWaItem.composerUrl!).includes(arunUrl1!) &&
      !decodeURIComponent(arunWaItem.composerUrl!).includes('localhost'),
    'TEST C: Individual WhatsApp prepares official wa.me URL with normalized E.164 phone and Arun’s permanent link (zero localhost)'
  );

  const afterOpen = await communicationOrchestrator.recordManualItemAction(ctxA, arunWaItem.id, 'OPEN_COMPOSER');
  assert(
    afterOpen.status === 'MANUAL_COMPOSER_OPENED' && afterOpen.confirmedSentAt === null,
    'TEST C: Opening WhatsApp records MANUAL_COMPOSER_OPENED (NEVER falsely labels SENT or DELIVERED)'
  );

  const afterConfirm = await communicationOrchestrator.recordManualItemAction(ctxA, arunWaItem.id, 'CONFIRM_SENT');
  assert(
    afterConfirm.status === 'MANUALLY_CONFIRMED_SENT' && Boolean(afterConfirm.confirmedSentAt),
    'TEST C: Employee manual confirmation records MANUALLY_CONFIRMED_SENT distinctly from provider delivery'
  );

  // Verify lastSharedAt updated on Relationship Space & URL copy logs cleanly
  const arunSpaceAfterShare = await relationshipSpaceService.getSpaceForCustomer(ctxA, arunId);
  assert(Boolean(arunSpaceAfterShare?.space.lastSharedAt), 'TEST A/B: Customer Relationship Space records lastSharedAt timestamp after sharing');
  const copyLog = await communicationOrchestrator.logRelationshipUrlCopied(ctxA, arunId);
  assert(copyLog.logged === true, 'TEST A: Relationship URL copy logged to Customer 360 activity timeline');

  // =========================================================================
  // TEST D — Bulk Relationship URL Distribution (Strict 1:1 URL Isolation, Exclusions, Dedupe, Resume)
  // =========================================================================
  const bulkManual = await communicationOrchestrator.createDistributionBatch(ctxA, {
    name: 'Bulk WhatsApp Personal Links (Mixed Recipients)',
    channel: 'WHATSAPP_MESSENGER',
    deliveryMode: 'MANUAL_ASSISTED',
    purpose: 'RELATIONSHIP_URL_SHARE',
    bodyTemplate: 'Hello {{customer_name}}, access your space: {{relationship_space_url}}',
    // Include duplicate arunId, opted-out Deepak, no-contact Meena, AND cross-tenant Org B customer!
    customerIds: [arunId, arunId, priyaId, karthikId, optedOutId, noContactId, orgBCustId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });

  assert(
    bulkManual.batch.totalRecipients === 6 && bulkManual.batch.eligibleCount === 3 && bulkManual.batch.excludedCount === 3,
    `TEST D: Bulk validation deduplicated Arun, accepted 3 eligible (Arun/Priya/Karthik), and explicitly excluded 3 (opted-out, missing phone, cross-tenant)`
  );

  const eligibleItems = bulkManual.items.filter(i => i.status === 'ELIGIBLE');
  const distinctUrls = new Set(eligibleItems.map(i => i.relationshipSpaceUrl));
  assert(
    distinctUrls.size === 3 &&
      eligibleItems.every(i => i.renderedBody.includes(i.customerName) && i.renderedBody.includes(i.relationshipSpaceUrl!)),
    'TEST D: Every customer in bulk batch received their OWN distinct permanent Relationship Space URL (zero cross-contamination)'
  );

  // Confirm manual batch refuses automated dispatch (never misrepresents click-to-chat as automated bulk API!)
  let manualAutoBlocked = false;
  try {
    await communicationOrchestrator.dispatchAutomatedBatch(ctxA, bulkManual.batch.id, { confirmed: true });
  } catch (err: any) {
    manualAutoBlocked = err?.code === 'MANUAL_BATCH_CANNOT_AUTO_DISPATCH';
  }
  assert(manualAutoBlocked, 'TEST D: Manual WhatsApp Messenger batch cannot be misrepresented or auto-dispatched as automated bulk API');

  // Verify partial progress & resume on manual batch
  await communicationOrchestrator.recordManualItemAction(ctxA, eligibleItems[0].id, 'CONFIRM_SENT');
  const reloadedManual = await communicationOrchestrator.getBatchDetail(ctxA, bulkManual.batch.id);
  assert(
    reloadedManual?.batch.status === 'IN_PROGRESS' &&
      reloadedManual.batch.statusBreakdown.MANUALLY_CONFIRMED_SENT === 1 &&
      reloadedManual.batch.statusBreakdown.ELIGIBLE === 2,
    'TEST D: Bulk assisted batch tracks partial progress (1 confirmed, 2 remaining) and supports resume'
  );

  // =========================================================================
  // TEST E — SMS (Segment Counter + Manual/Automated) & Email (Subject + Preview + Automated)
  // =========================================================================
  const gsmMetrics = calculateSmsSegments('Hello Arun, your personal link is https://connect.example/r/AbCdEf1234567890');
  const unicodeMetrics = calculateSmsSegments('வணக்கம் அருண்! உங்கள் இணைப்பு தயார்.');
  assert(gsmMetrics.encoding === 'GSM_7' && gsmMetrics.segments === 1, 'TEST E: SMS calculator detects GSM-7 1-segment message');
  assert(unicodeMetrics.encoding === 'UNICODE' && unicodeMetrics.segments === 1, 'TEST E: SMS calculator detects Unicode (Tamil) encoding cleanly');

  const smsManualUrl = buildManualComposerUrl({ channel: 'SMS', recipientAddress: '+919876543210', body: 'Hello Arun' });
  const mailManualUrl = buildManualComposerUrl({ channel: 'EMAIL', recipientAddress: 'arun.pilot@example.com', subject: 'Welcome', body: 'Hello Arun' });
  assert(Boolean(smsManualUrl?.startsWith('sms:+919876543210?body=')), 'TEST E: Manual SMS composer builds valid sms: URI');
  assert(Boolean(mailManualUrl?.startsWith('mailto:arun.pilot%40example.com?subject=')), 'TEST E: Manual Email composer builds valid mailto: URI');

  const emailBatch = await communicationOrchestrator.createDistributionBatch(ctxA, {
    name: 'Automated Email Link Distribution',
    channel: 'EMAIL',
    deliveryMode: 'AUTOMATED_PROVIDER',
    purpose: 'RELATIONSHIP_URL_SHARE',
    subjectTemplate: 'Welcome {{customer_name}} — Your {{company_name}} Space',
    bodyTemplate: 'Hello {{customer_name}}, open your permanent space here: {{relationship_space_url}}',
    customerIds: [arunId, priyaId, optedOutId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });
  const emailDispatch = await communicationOrchestrator.dispatchAutomatedBatch(ctxA, emailBatch.batch.id, { confirmed: true });
  assert(
    emailDispatch.queuedCount === 2 && emailBatch.batch.excludedCount === 1,
    'TEST E: Automated Email batch queued 2 eligible recipients and excluded opted-out recipient'
  );

  // =========================================================================
  // TEST F — Official WhatsApp Business Cloud API (Template Guard + Confirmation + Worker + Webhook)
  // =========================================================================
  const draftTplId = `tpl_draft_${crypto.randomUUID().slice(0, 8)}`;
  const approvedTplId = `tpl_appr_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO comm_templates (id, organization_id, channel_type, purpose, name, body_template, approval_status, created_by, created_at, updated_at)
     VALUES (?, ?, 'WHATSAPP_OFFICIAL', 'RELATIONSHIP_MAINTENANCE', 'draft_rel_link', 'Hello {{customer_name}}', 'DRAFT', ?, ?, ?)`
  ).run(draftTplId, ctxA.organizationId, ctxA.userId, now, now);
  db.prepare(
    `INSERT INTO comm_templates (id, organization_id, channel_type, purpose, name, body_template, approval_status, created_by, created_at, updated_at)
     VALUES (?, ?, 'WHATSAPP_OFFICIAL', 'RELATIONSHIP_MAINTENANCE', 'approved_rel_link', 'Hello {{customer_name}}', 'APPROVED', ?, ?, ?)`
  ).run(approvedTplId, ctxA.organizationId, ctxA.userId, now, now);

  // Unapproved DRAFT template must exclude automated Cloud API recipients
  const unapprovedPreview = await communicationOrchestrator.validateAndPreviewDistribution(ctxA, {
    channel: 'WHATSAPP_CLOUD_API',
    deliveryMode: 'AUTOMATED_PROVIDER',
    purpose: 'CAMPAIGN',
    templateId: draftTplId,
    bodyTemplate: 'Hello {{customer_name}}, {{relationship_space_url}}',
    customerIds: [arunId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });
  assert(
    unapprovedPreview.eligibleCount === 0 && Boolean(unapprovedPreview.recipients[0].exclusionReason?.includes('APPROVED')),
    'TEST F: Unapproved DRAFT WhatsApp Cloud API template is strictly blocked before sending'
  );

  const cloudBatch = await communicationOrchestrator.createDistributionBatch(ctxA, {
    name: 'Automated WhatsApp Cloud API Distribution',
    channel: 'WHATSAPP_CLOUD_API',
    deliveryMode: 'AUTOMATED_PROVIDER',
    purpose: 'CAMPAIGN',
    templateId: approvedTplId,
    bodyTemplate: 'Hello {{customer_name}}, your personal link: {{relationship_space_url}}',
    customerIds: [arunId, priyaId, optedOutId],
    publicBaseUrlOverride: PUBLIC_ORIGIN,
  });

  // Must require explicit confirmation
  let unconfirmedBlocked = false;
  try {
    await communicationOrchestrator.dispatchAutomatedBatch(ctxA, cloudBatch.batch.id, { confirmed: false });
  } catch (err: any) {
    unconfirmedBlocked = err?.code === 'CONFIRMATION_REQUIRED';
  }
  assert(unconfirmedBlocked, 'TEST F: Automated bulk send requires explicit staff confirmation (400 CONFIRMATION_REQUIRED)');

  const cloudDispatch = await communicationOrchestrator.dispatchAutomatedBatch(ctxA, cloudBatch.batch.id, { confirmed: true });
  assert(cloudDispatch.queuedCount === 2, 'TEST F: Confirmed WhatsApp Cloud API batch enqueued 2 opted-in recipients to durable outbox');

  // Resume call must NOT duplicate already-queued items
  const cloudResumeDup = await communicationOrchestrator.dispatchAutomatedBatch(ctxA, cloudBatch.batch.id, { confirmed: true, resumeOnly: true });
  assert(
    cloudResumeDup.queuedCount === 0 && cloudResumeDup.skippedAlreadyProcessed === 2,
    'TEST D/F: Resume skips already-processed recipients with zero duplicate sends'
  );

  // Dispatch via DurableCommunicationWorker -> verify PROVIDER_ACCEPTED, then webhook -> DELIVERED + replay guard
  const worker = new DurableCommunicationWorker({ workerId: 'comm-center-test-worker', batchSize: 20, concurrency: 4 });
  await worker.runOnce();
  const afterWorkerDetail = await communicationOrchestrator.getBatchDetail(ctxA, cloudBatch.batch.id);
  const arunCloudItem = afterWorkerDetail!.items.find(i => i.customerId === arunId)!;
  assert(
    arunCloudItem.status === 'PROVIDER_ACCEPTED' && Boolean(arunCloudItem.providerMessageId),
    'TEST F: Worker transitions WhatsApp Cloud API item to PROVIDER_ACCEPTED with providerMessageId'
  );

  const evtId = `wh_evt_${crypto.randomUUID().slice(0, 10)}`;
  const wh1 = await universalCommEngine.applyDeliveryWebhook(ctxA.organizationId, {
    providerMessageId: arunCloudItem.providerMessageId!,
    providerEventId: evtId,
    status: 'DELIVERED',
    detail: 'Mock Cloud API delivered receipt',
  });
  const whReplay = await universalCommEngine.applyDeliveryWebhook(ctxA.organizationId, {
    providerMessageId: arunCloudItem.providerMessageId!,
    providerEventId: evtId,
    status: 'DELIVERED',
  });
  const afterWebhookDetail = await communicationOrchestrator.getBatchDetail(ctxA, cloudBatch.batch.id);
  const arunDelivered = afterWebhookDetail!.items.find(i => i.customerId === arunId)!;
  assert(
    wh1.applied && whReplay.duplicate && arunDelivered.status === 'DELIVERED' && Boolean(arunDelivered.deliveredAt),
    'TEST F: Delivery webhook transitions PROVIDER_ACCEPTED -> DELIVERED and deduplicates replays'
  );

  // =========================================================================
  // TEST G & H — Unified Customer 360 Communication History & Multi-Tenant Isolation
  // =========================================================================
  const arunHistory = await communicationOrchestrator.getCustomerCommunicationHistory(ctxA, arunId);
  const arunStatuses = new Set(arunHistory.map(h => h.status));
  assert(
    arunHistory.length >= 3 && arunStatuses.has('MANUALLY_CONFIRMED_SENT') && arunStatuses.has('DELIVERED'),
    `TEST H: Unified Customer 360 communication history distinguishes MANUALLY_CONFIRMED_SENT vs DELIVERED (${Array.from(arunStatuses).join(', ')})`
  );

  const arunActs = db
    .prepare(`SELECT activity_type FROM customer_activities WHERE organization_id = ? AND customer_id = ?`)
    .all(ctxA.organizationId, arunId) as Array<{ activity_type: string }>;
  const actSet = new Set(arunActs.map(a => a.activity_type));
  assert(
    actSet.has('MANUAL_COMPOSER_OPENED') &&
      actSet.has('MANUALLY_CONFIRMED_SENT') &&
      actSet.has('RELATIONSHIP_URL_COPIED') &&
      actSet.has('COMM_QUEUED') &&
      actSet.has('COMM_DELIVERED'),
    'TEST H: Complete E2E communication lifecycle synchronized cleanly into Customer 360 timeline'
  );

  const orgBBatches = await communicationOrchestrator.listBatches(ctxB);
  const orgBHistoryForArun = await communicationOrchestrator.getCustomerCommunicationHistory(ctxB, arunId);
  assert(
    orgBBatches.length === 0 && orgBHistoryForArun.length === 0,
    'TEST G: Organization B sees zero distribution batches or communication history from Organization A'
  );
}
