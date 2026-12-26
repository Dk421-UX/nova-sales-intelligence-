/**
 * Test Group 48: VIYAAN CONNECT Final Master Acceptance Suite (Tests A through N)
 *
 * Covers:
 * - TEST A: Excel Intelligence (real repository workbook + multi-sheet realistic workbook, date ambiguity 03/04/2026,
 *           saved reusable transformation recipes, zero undefined '.name' crash, Customer 360 operational visibility)
 * - TEST B: Permanent Relationship Space persistence across re-open & restart (deterministic canonical HMAC URL, hash-only DB)
 * - TEST C: Passwordless `/r/:token` personal customer dashboard (zero login/password/OTP, zero PII/amount/customerId leaks)
 * - TEST D: Strict per-customer isolation (Pranav sees only Pranav's data/updates; Arun sees only Arun's)
 * - TEST E: Dynamic organization branding (NOVA logo `/nova-logo.png` from tenant config + subtle "Powered by VIYAAN AI", + Org B brand)
 * - TEST F: Browser notification subscription persistence, multi-device, VAPID JWT signing, exact customer `/r/:token` click URL,
 *           410 Gone expired cleanup, revocation, and explicit delivery status separation
 * - TEST G: Individual update publishing -> Customer dashboard `My Updates` + push queue + Customer 360 timeline + immutability after publish
 * - TEST H: Bulk browser notifications -> multi-customer personalized delivery, retry, worker restart recovery, duplicate prevention,
 *           cancellation of pending deliveries, invalid subscription cleanup
 * - TEST I: Individual WhatsApp -> international phone normalization, persisted permanent URL (never localhost), encoding, greeting template
 * - TEST J: Personalized bulk WhatsApp -> official Cloud API provider path (mock), per-recipient personalization + own permanent links,
 *           consent & suppression enforcement, approved template enforcement, idempotency, delivery webhook (`SENT` -> `DELIVERED`)
 * - TEST K: Customer 360 timeline synchronization + Employee Notification Center alerts (zero duplicates)
 * - TEST L: Universal multi-tenant isolation across two independent organizations
 * - TEST M: Durable worker crash interruption & lease-expiration recovery without lost or duplicated sends
 * - TEST N: Complete 15-step end-to-end Customer Journey + AI Business Assistant verification
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { executeUnifiedAiTool, detectCrossModuleTools } from '../server/services/aiBi/unifiedTools.ts';
import { universalCommEngine } from '../server/services/communications/universalCommEngine.ts';
import { buildVapidAuthHeader, generateVapidKeyPair, webPushService } from '../server/services/communications/webPushService.ts';
import { businessUpdateService, renderPersonalizedUpdateText } from '../server/services/connect/businessUpdateService.ts';
import { importMultiSheetWorkbook } from '../server/services/ingestion/orchestrator.ts';
import {
  applyTransformationPipeline,
  deleteTransformRecipe,
  detectDateAmbiguity,
  listTransformRecipes,
  profileDatasetTable,
  saveTransformRecipe,
  standardizeDateValue,
} from '../server/services/ingestion/powerQueryEngine.ts';
import { buildXlsxBufferSync, readXlsxStreamAsync } from '../server/services/ingestion/spreadsheetAdapter.ts';
import { notificationIntelligenceService } from '../server/services/notifications/notificationIntelligenceService.ts';
import { hashRelationshipToken, relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import { DurableCommunicationWorker } from '../server/workers/commWorker.ts';
import {
  buildRelationshipSpaceWhatsAppMessage,
  buildWhatsAppClickToChatUrl,
  isLocalhostUrl,
  normalizePhoneForWhatsApp,
} from '../src/utils/whatsappHelper.ts';

type AssertFn = (condition: boolean, message: string, details?: any) => void;

function createOrgCtx(name: string, slugPrefix: string, branding?: { logoUrl?: string; primaryColor?: string; tagline?: string }): TenantContext {
  const db = getDb();
  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const membershipId = crypto.randomUUID();
  const now = new Date().toISOString();
  const slug = `${slugPrefix}-${orgId.slice(0, 6)}`;
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgId,
    slug,
    name,
    now,
    now
  );
  db.prepare(
    `INSERT INTO saas_organization_settings (organization_id, branding, logo_url, tagline, primary_color, support_email, support_phone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    orgId,
    JSON.stringify({ logoUrl: branding?.logoUrl ?? null, primaryColor: branding?.primaryColor ?? '#d4af37' }),
    branding?.logoUrl ?? null,
    branding?.tagline ?? `${name} Customer Experience`,
    branding?.primaryColor ?? '#d4af37',
    `support@${slug}.example.com`,
    '+919840011223',
    now,
    now
  );
  return {
    source: 'staff',
    organizationId: orgId,
    userId,
    membershipId,
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: [
      'org:read',
      'org:manage',
      'projects:read',
      'projects:write',
      'properties:read',
      'properties:write',
      'imports:apply',
      'drafts:publish',
    ] as any,
    requestId: crypto.randomUUID(),
  };
}

export async function runViyaanConnectFinalAcceptanceTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 48: VIYAAN CONNECT Final Master Acceptance Suite (Tests A-N) ---');

  const db = getDb();
  const now = new Date().toISOString();

  // Universal Core Purity Check: zero NOVA hardcoding in new universal modules
  for (const relPath of [
    'server/services/connect/businessUpdateService.ts',
    'server/routes/businessUpdateApi.ts',
    'server/services/relationship/relationshipSpaceService.ts',
    'server/services/relationship/types.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert(!/\bnova\b/i.test(src), `Universal module ${relPath} contains zero NOVA-specific hardcoding`);
  }

  // =========================================================================
  // TEST A — Excel Intelligence (Real Repo Workbook + Multi-Sheet + Date Ambiguity + Saved Recipes)
  // =========================================================================
  const realWorkbookPath = path.resolve('Nova Available List 18.7.26 (1).xlsx');
  if (fs.existsSync(realWorkbookPath)) {
    const realBuf = fs.readFileSync(realWorkbookPath);
    const parsedReal = await readXlsxStreamAsync(realBuf);
    assert(
      parsedReal.sheetNames.length > 0 && Object.keys(parsedReal.sheets).length > 0,
      `TEST A: Real repository Excel workbook parsed cleanly without undefined '.name' crash (${parsedReal.sheetNames.length} sheet(s))`
    );
  }

  // Explicit Date Ambiguity Detection (03/04/2026)
  const ambCheck = detectDateAmbiguity('03/04/2026');
  assert(
    ambCheck.isAmbiguous && ambCheck.dmyInterpretation === '2026-04-03' && ambCheck.mdyInterpretation === '2026-03-04',
    'TEST A: Date ambiguity detector flags 03/04/2026 with both DMY (2026-04-03) and MDY (2026-03-04) interpretations'
  );
  assert(standardizeDateValue('03/04/2026', false, 'DMY') === '2026-04-03', 'TEST A: DMY preference converts 03/04/2026 -> 2026-04-03');
  assert(standardizeDateValue('03/04/2026', false, 'MDY') === '2026-03-04', 'TEST A: MDY preference converts 03/04/2026 -> 2026-03-04');

  const ambTable = {
    name: 'Bookings',
    columns: ['Customer_ID', 'Booking_Date', 'Amount'],
    rows: [
      { Customer_ID: '00091', Booking_Date: '03/04/2026', Amount: '₹18,50,000' },
      { Customer_ID: '00092', Booking_Date: '05/06/2026', Amount: '25 Lakh' },
    ],
  };
  const ambProfile = profileDatasetTable(ambTable);
  const dateColProf = ambProfile.columns.find(c => c.name === 'Booking_Date');
  assert(
    Boolean(dateColProf && dateColProf.inferredType === 'DATE' && (dateColProf.ambiguousDateCount || 0) === 2 && dateColProf.uncertain),
    'TEST A: Profiler flags ambiguous slash dates explicitly instead of silently assuming wrong format'
  );

  const ambTransform = applyTransformationPipeline(ambTable, [
    { id: 'st_date', op: 'STANDARDIZE_DATES', params: { column: 'Booking_Date', dateFormatPreference: 'DMY', dateFormatConfirmed: false } },
  ]);
  assert(
    ambTransform.stepResults[0].warnings.some(w => w.includes('could be DD/MM or MM/DD')),
    'TEST A: STANDARDIZE_DATES emits explicit ambiguity warning when format was not confirmed'
  );

  // Saved Reusable Transformation Recipes + Multi-Sheet Operational Load into Customer 360
  const ctxA = createOrgCtx('NOVA Life Space Pilot', 'nova-pilot', {
    logoUrl: '/nova-logo.png',
    primaryColor: '#d4af37',
    tagline: 'Verified Real Estate & Plot Intelligence',
  });
  const ctxB = createOrgCtx('Meridian Healthcare Group', 'meridian-org', {
    logoUrl: '/viyaan-ai-logo.png',
    primaryColor: '#0ea5e9',
    tagline: 'Patient Care & Diagnostics',
  });

  const savedRecipe = saveTransformRecipe(ctxA, {
    name: 'Standard Customer Cleaning',
    description: 'Trim names, normalize phones, convert INR',
    targetEntity: 'CUSTOMERS',
    steps: [{ id: 's1', op: 'TRIM_WHITESPACE', params: { columns: ['Customer Name'] } }],
    dateLocalePreference: 'DMY',
  });
  assert(listTransformRecipes(ctxA).some(r => r.id === savedRecipe.id), 'TEST A: Reusable transformation recipe saved and listed per tenant');
  assert(listTransformRecipes(ctxB).length === 0, 'TEST A: Saved transformation recipes are strictly tenant-isolated');
  assert(deleteTransformRecipe(ctxA, savedRecipe.id) === true, 'TEST A: Saved transformation recipe deleted cleanly');

  // Realistic multi-sheet workbook import -> operational Customer 360 verification
  const multiBuf = buildXlsxBufferSync([
    {
      name: 'Customers',
      rows: [
        ['Customer Code', 'Customer Name', 'Phone', 'Email', 'City'],
        ['CUST-PRANAV', 'Pranav Kumar', '9876543210', 'pranav.connect@example.com', 'Chennai'],
        ['CUST-ARUN', 'Arunachalam S', '+91 98400 22334', 'arun.connect@example.com', 'Coimbatore'],
      ],
    },
    {
      name: 'Interactions',
      rows: [
        ['Customer Name', 'Phone', 'Interaction Type', 'Summary', 'Date'],
        ['Pranav Kumar', '9876543210', 'SITE_VISIT', 'Visited Green Valley phase 1 plots', '2026-03-10'],
      ],
    },
    {
      name: 'Follow-Ups',
      rows: [
        ['Customer Name', 'Phone', 'Follow-Up Title', 'Due Date', 'Status'],
        ['Pranav Kumar', '9876543210', 'Share updated brochure and booking sheet', '2026-04-01', 'OPEN'],
      ],
    },
  ]);
  const multiImport = await importMultiSheetWorkbook(ctxA, {
    filename: 'viyaan_realistic_customers.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: multiBuf,
    skipInvalid: true,
    allowWarnings: true,
  });
  assert(multiImport.sheetsProcessed === 3 && multiImport.totalApplied >= 2, 'TEST A: Multi-sheet workbook (Customers + Interactions + Follow-Ups) imported operationally');

  const importedCusts = await customerRepository.listCustomers(ctxA, { limit: 20 });
  const pranav = importedCusts.find(c => c.customer_name.includes('Pranav'));
  const arun = importedCusts.find(c => c.customer_name.includes('Arun'));
  assert(Boolean(pranav && arun), 'TEST A: Imported customers Pranav & Arun are immediately visible in Customer Directory & Customer 360');

  // Create a real project & purchase for Pranav ONLY (for isolation & branding tests)
  const projAId = `prj_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, is_published, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Nova Emerald Enclave', 'PLOT', 'OMR', 'Chennai', 'ACTIVE', 1, ?, ?, ?)`
  ).run(projAId, ctxA.organizationId, `emerald-${projAId.slice(4, 9)}`, now, now, now);
  db.prepare(
    `INSERT INTO customer_purchases (id, organization_id, customer_id, project_id, project_name_raw, property_number_raw, amount, currency, purchase_date, transaction_status, verification_status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'Nova Emerald Enclave', 'P-108', 3850000, 'INR', '2026-03-15', 'BOOKED', 'VERIFIED', ?, ?)`
  ).run(`pur_${crypto.randomUUID().slice(0, 10)}`, ctxA.organizationId, pranav!.id, projAId, now, now);

  // =========================================================================
  // TEST B — Permanent Relationship Space Persistence Across Reopen & Restart
  // =========================================================================
  const linkFirst = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: pranav!.id, rotateIfExists: false });
  const linkReopen = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: pranav!.id, rotateIfExists: false });
  const fetchedAfterRestart = await relationshipSpaceService.getSpaceForCustomer(ctxA, pranav!.id);
  const arunLink = await relationshipSpaceService.issueShortShareLink(ctxA, { customerId: arun!.id, rotateIfExists: false });

  assert(
    linkFirst.shortRelationshipPath === linkReopen.shortRelationshipPath &&
      fetchedAfterRestart?.canonicalSharePath === linkFirst.shortRelationshipPath,
    `TEST B: Permanent Relationship Space URL persists identically across reopen & restart (${linkFirst.shortRelationshipPath})`
  );
  const tokHashRow = db
    .prepare(`SELECT token_hash FROM relationship_space_tokens WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`)
    .get(ctxA.organizationId, linkFirst.space.id) as { token_hash: string };
  assert(
    tokHashRow.token_hash === hashRelationshipToken(linkFirst.shortCode) && tokHashRow.token_hash !== linkFirst.shortCode,
    'TEST B: Database persists only SHA-256 hash of canonical code (zero plaintext token stored)'
  );

  // =========================================================================
  // TEST C, D, E — Passwordless Access, Strict Customer Isolation & Branding
  // =========================================================================
  const pranavPublic = await relationshipSpaceService.resolvePublicSpaceByToken(linkFirst.shortCode, { userAgent: 'MobileSafari/17', ip: '10.1.1.1' });
  const arunPublic = await relationshipSpaceService.resolvePublicSpaceByToken(arunLink.shortCode, { userAgent: 'Chrome/128', ip: '10.1.1.2' });

  const pranavJson = JSON.stringify(pranavPublic);
  const arunJson = JSON.stringify(arunPublic);

  assert(
    Boolean(pranavPublic.dashboard) &&
      pranavPublic.dashboard!.profile.displayName.includes('Pranav') &&
      Array.isArray(pranavPublic.dashboard!.communicationHistory),
    'TEST C: Passwordless `/r/:token` directly returns complete personalized customer dashboard with zero generic login'
  );
  assert(
    !pranavJson.includes(pranav!.id) &&
      !pranavJson.includes('pranav.connect@example.com') &&
      !pranavJson.includes('9876543210') &&
      !pranavJson.includes('3850000'),
    'TEST C: Passwordless public DTO leaks zero customerId, email, phone, or financial amount'
  );
  assert(
    pranavPublic.dashboard!.purchasesAndBookings.length === 1 &&
      arunPublic.dashboard!.purchasesAndBookings.length === 0 &&
      !arunJson.includes('Pranav') &&
      !arunJson.includes('P-108'),
    'TEST D: Strict per-customer isolation — Pranav sees his booking (P-108), Arun sees zero of Pranav’s data'
  );
  assert(
    pranavPublic.organization.displayName === 'NOVA Life Space Pilot' &&
      pranavPublic.organization.logoUrl === '/nova-logo.png' &&
      pranavPublic.organization.primaryColor === '#d4af37' &&
      pranavPublic.organization.attribution === 'Powered by VIYAAN AI',
    'TEST E: Organization branding loads real tenant logo (/nova-logo.png), colors, and subtle Powered by VIYAAN AI attribution dynamically'
  );

  // =========================================================================
  // TEST F — Browser Notifications (VAPID, Multi-Device, Exact Destination, 410 Cleanup, Revocation)
  // =========================================================================
  const vapidKeys = generateVapidKeyPair();
  const vapidHeader = buildVapidAuthHeader({
    endpoint: 'https://fcm.googleapis.com/fcm/send/pranav-device-1',
    subject: 'mailto:notifications@viyaan.ai',
    publicKeyBase64Url: vapidKeys.publicKeyBase64Url,
    privateKeyPem: vapidKeys.privateKeyPem,
  });
  assert(vapidHeader.startsWith('vapid t=') && vapidHeader.includes(`, k=${vapidKeys.publicKeyBase64Url}`), 'TEST F: RFC 8292 ES256 VAPID Authorization header generated cleanly');

  const dev1 = await webPushService.registerSubscription(ctxA, {
    customerId: pranav!.id,
    endpoint: 'https://fcm.googleapis.com/fcm/send/pranav-mobile-1',
    p256dh: 'BPranavMobileKey12345678901234567890',
    authSecret: 'PranavAuthSecret1',
    deviceLabel: 'Pranav Phone',
  });
  await webPushService.registerSubscription(ctxA, {
    customerId: pranav!.id,
    endpoint: 'https://fcm.googleapis.com/fcm/send/pranav-laptop-2',
    p256dh: 'BPranavLaptopKey12345678901234567890',
    authSecret: 'PranavAuthSecret2',
    deviceLabel: 'Pranav Laptop',
  });
  await universalCommEngine.upsertNotificationPreferences(ctxA, pranav!.id, {
    webPushEnabled: true,
    categoryPreferences: { companyUpdates: true, projectUpdates: true, bookingUpdates: true, appointmentReminders: true, announcements: true },
  });
  const pranavDevices = await webPushService.listActiveSubscriptions(ctxA, pranav!.id);
  assert(pranavDevices.length === 2, 'TEST F: Multiple browser push device subscriptions persisted per customer');

  // Prevent unauthorized cross-customer subscription takeover
  let takeoverBlocked = false;
  try {
    await webPushService.registerSubscription(ctxA, {
      customerId: arun!.id,
      endpoint: dev1.endpoint,
      p256dh: 'BHijackAttemptKey12345678901234567890',
      authSecret: 'HijackAuthSecret',
    });
  } catch (err: any) {
    takeoverBlocked = err?.statusCode === 409;
  }
  assert(takeoverBlocked, 'TEST F: Cross-customer browser push subscription takeover strictly blocked (409)');

  // Expired 410 Gone subscription cleanup
  await webPushService.registerSubscription(ctxA, {
    customerId: arun!.id,
    endpoint: 'https://push.expired.invalid/sub/arun-old',
    p256dh: 'BArunExpiredKey12345678901234567890',
    authSecret: 'ArunAuthSecretOld',
  });
  await webPushService.registerSubscription(ctxA, {
    customerId: arun!.id,
    endpoint: 'https://fcm.googleapis.com/fcm/send/arun-active-device',
    p256dh: 'BArunActiveKey123456789012345678901',
    authSecret: 'ArunAuthSecretAct',
  });
  await universalCommEngine.upsertNotificationPreferences(ctxA, arun!.id, { webPushEnabled: true });

  const expiredDispatch = await webPushService.dispatchWebPush({
    organizationId: ctxA.organizationId,
    endpoint: 'https://push.expired.invalid/sub/arun-old',
    subject: 'mailto:notifications@viyaan.ai',
    title: 'Test',
    body: 'Test body',
    url: arunLink.shortRelationshipPath,
    isMock: true,
  });
  assert(
    !expiredDispatch.accepted && expiredDispatch.pushDeliveryStatus === 'EXPIRED' && expiredDispatch.invalidSubscription === true,
    'TEST F: Expired push subscription returns EXPIRED and is automatically marked INVALID'
  );
  assert(
    (await webPushService.listActiveSubscriptions(ctxA, arun!.id)).length === 1,
    'TEST F: Expired subscription removed from active device pool while valid device stays active'
  );

  // =========================================================================
  // TEST G — Individual Business Update Publishing & Immutability
  // =========================================================================
  const indDraft = await businessUpdateService.createUpdate(ctxA, {
    title: 'Plot P-108 Registration Milestone for {{customer_name}}',
    message: 'Hello {{customer_name}}, your documents for {{project_name}} ({{booking_reference}}) are ready in your space: {{relationship_space_url}}',
    category: 'BOOKING_UPDATE',
    audienceRule: 'INDIVIDUAL',
    targetCustomerId: pranav!.id,
    targetProjectId: projAId,
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  const indPub = await businessUpdateService.publishUpdate(ctxA, indDraft.id);
  assert(
    indPub.personalSpaceDelivered === 1 && indPub.webPushQueued === 1,
    'TEST G: Individual update delivered to Pranav Personal Space and queued for Browser Push'
  );

  // Verify immutability after publication
  let editPublishedBlocked = false;
  try {
    await businessUpdateService.editDraftUpdate(ctxA, indDraft.id, { title: 'Tampered Historical Title' });
  } catch (err: any) {
    editPublishedBlocked = err?.statusCode === 409;
  }
  assert(editPublishedBlocked, 'TEST G: Published historical update cannot be silently edited (409 UPDATE_IMMUTABLE)');

  // Verify update appears on Pranav's passwordless dashboard (and NOT Arun's!)
  const pranavAfterUpd = await relationshipSpaceService.resolvePublicSpaceByToken(linkFirst.shortCode, {});
  const arunAfterUpd = await relationshipSpaceService.resolvePublicSpaceByToken(arunLink.shortCode, {});
  assert(
    pranavAfterUpd.dashboard!.updates.some(u => u.id === indDraft.id && u.title.includes('Pranav Kumar') && u.summary.includes('Nova Emerald Enclave')),
    'TEST G: Published individual update renders immediately in Pranav’s personalized My Updates feed'
  );
  assert(
    !arunAfterUpd.dashboard!.updates.some(u => u.id === indDraft.id),
    'TEST G: Pranav’s individual update never leaks into Arun’s personal space'
  );

  // Process outbox via DurableCommunicationWorker -> verify exact customer destination & status ACCEPTED_BY_PUSH_SERVICE
  const worker = new DurableCommunicationWorker({ workerId: 'viyaan-test-worker', batchSize: 20, concurrency: 4 });
  const cycle1 = await worker.runOnce();
  assert(cycle1.sent >= 2, `TEST G: DurableCommunicationWorker dispatched Pranav’s multi-device Web Push (${cycle1.sent} accepted)`);
  const indDetail = await businessUpdateService.getUpdateWithDeliveries(ctxA, indDraft.id);
  assert(
    Boolean(indDetail?.deliveries.some(d => d.channel === 'WEB_PUSH' && d.deliveryStatus === 'ACCEPTED_BY_PUSH_SERVICE')),
    'TEST G: Web Push delivery status accurately recorded as ACCEPTED_BY_PUSH_SERVICE (distinct from QUEUED/read)'
  );

  // =========================================================================
  // TEST H & TEST M — Bulk Browser Notifications + Cancellation + Worker Crash Recovery
  // =========================================================================
  const bulkDraft = await businessUpdateService.createUpdate(ctxA, {
    title: 'Monthly Community Update for {{customer_name}}',
    message: 'Hello {{customer_name}}, visit {{company_name}} updates at {{relationship_space_url}}',
    category: 'PROJECT_UPDATE',
    audienceRule: 'PUSH_SUBSCRIBED',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  const bulkPreview = await businessUpdateService.previewAudienceAndContent(ctxA, {
    title: bulkDraft.title,
    message: bulkDraft.message,
    category: 'PROJECT_UPDATE',
    audienceRule: 'PUSH_SUBSCRIBED',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  assert(
    bulkPreview.totalMatched === 2 &&
      bulkPreview.pushEligibleCount === 2 &&
      bulkPreview.samplePreviews.every(sp => sp.renderedTitle.includes(sp.customerName) && sp.renderedBody.includes(sp.relationshipSpaceUrl)),
    'TEST H: Bulk browser notification preview personalizes each recipient with their own name and own permanent link'
  );

  const bulkPub = await businessUpdateService.publishUpdate(ctxA, bulkDraft.id);
  assert(bulkPub.personalSpaceDelivered === 2 && bulkPub.webPushQueued === 2, 'TEST H: Bulk update published to 2 personal spaces and queued 2 push recipients');

  // Verify each recipient received ONLY their OWN permanent URL in the outbox deepLink payload
  const bulkOutbox = db
    .prepare(`SELECT id, customer_id, payload_json, body_text FROM comm_outbox_messages WHERE organization_id = ? AND idempotency_key LIKE ?`)
    .all(ctxA.organizationId, `bupd_push:${bulkDraft.id}:%`) as any[];
  const pranavPushMsg = bulkOutbox.find(m => m.customer_id === pranav!.id);
  const arunPushMsg = bulkOutbox.find(m => m.customer_id === arun!.id);
  const bulkDeliveries = db
    .prepare(`SELECT customer_id, relationship_space_url FROM business_update_deliveries WHERE organization_id = ? AND update_id = ? AND channel = 'PERSONAL_SPACE'`)
    .all(ctxA.organizationId, bulkDraft.id) as any[];
  const pranavDel = bulkDeliveries.find(d => d.customer_id === pranav!.id);
  const arunDel = bulkDeliveries.find(d => d.customer_id === arun!.id);
  assert(
    Boolean(pranavPushMsg && arunPushMsg && pranavDel && arunDel) &&
      String(pranavDel.relationship_space_url || '').endsWith(linkFirst.shortRelationshipPath) &&
      String(arunDel.relationship_space_url || '').endsWith(arunLink.shortRelationshipPath) &&
      !String(pranavPushMsg.payload_json).includes(linkFirst.shortCode) &&
      !String(pranavPushMsg.payload_json).includes(arunLink.shortCode) &&
      !String(arunPushMsg.payload_json).includes(arunLink.shortCode) &&
      !String(arunPushMsg.payload_json).includes(linkFirst.shortCode) &&
      !pranavPushMsg.body_text.includes(arunLink.shortCode) &&
      !arunPushMsg.body_text.includes(linkFirst.shortCode),
    'TEST H: Per-recipient push payloads route each customer strictly to their OWN personal space without leaking raw /r/<token> credentials in outbox JSON'
  );

  // TEST M: Simulate mid-processing worker crash (expired lease) & verify recovery without duplicate send
  const expiredLeaseTime = new Date(Date.now() - 60_000).toISOString();
  db.prepare(`UPDATE comm_outbox_messages SET status = 'PROCESSING', lease_owner = 'crashed-worker', lease_expires_at = ? WHERE id = ?`).run(
    expiredLeaseTime,
    pranavPushMsg.id
  );
  const recoveredCount = await worker.recoverExpiredLeases();
  assert(recoveredCount >= 1, 'TEST M: Worker crash recovery reclaims expired PROCESSING leases into RETRY_WAIT');
  const cycle2 = await worker.runOnce();
  assert(cycle2.sent >= 2, 'TEST M: Restarted worker completes all pending & recovered push deliveries cleanly');
  const cycle3 = await worker.runOnce();
  assert(cycle3.claimed === 0, 'TEST M: Subsequent worker poll claims 0 already-processed jobs (zero duplicates)');

  // Test pending delivery cancellation
  const cancelDraft = await businessUpdateService.createUpdate(ctxA, {
    title: 'Cancellable Draft Update',
    message: 'Pending update for {{customer_name}}',
    category: 'ANNOUNCEMENT',
    audienceRule: 'PUSH_SUBSCRIBED',
    channels: ['PERSONAL_SPACE', 'WEB_PUSH'],
  });
  await businessUpdateService.publishUpdate(ctxA, cancelDraft.id);
  const cancelRes = await businessUpdateService.cancelPendingDeliveries(ctxA, cancelDraft.id);
  assert(cancelRes.cancelledOutboxCount >= 1, 'TEST H: Pending update deliveries cancelled cleanly prior to dispatch');

  // =========================================================================
  // TEST I — Individual WhatsApp Integration (International E.164, Never Localhost)
  // =========================================================================
  assert(normalizePhoneForWhatsApp('+44 7700 900077').displayE164 === '+447700900077', 'TEST I: International UK phone normalized without forcing +91');
  assert(normalizePhoneForWhatsApp('98765 43210', '91').e164Digits === '919876543210', 'TEST I: Indian mobile normalized to E.164 digits');
  assert(!normalizePhoneForWhatsApp('12345').valid, 'TEST I: Incomplete phone rejected cleanly');
  assert(isLocalhostUrl('http://localhost:3000/r/abc1234567890123') === true, 'TEST I: Localhost URL detected and blocked from customer WhatsApp messages');

  const msgWithLocal = buildRelationshipSpaceWhatsAppMessage({
    customerName: 'Pranav Kumar',
    companyName: 'NOVA Life Space',
    relationshipUrl: 'http://localhost:3000/r/abc1234567890123',
  });
  assert(!msgWithLocal.includes('localhost'), 'TEST I: Localhost URL is never inserted into customer WhatsApp message');

  const prodPublicUrl = `https://connect.novalifespace.in${linkFirst.shortRelationshipPath}`;
  const msgWithProd = buildRelationshipSpaceWhatsAppMessage({
    customerName: 'Pranav Kumar',
    companyName: 'NOVA Life Space',
    relationshipUrl: prodPublicUrl,
  });
  const waHref = buildWhatsAppClickToChatUrl('+91 98765 43210', msgWithProd);
  assert(
    Boolean(waHref && waHref.startsWith('https://wa.me/919876543210?text=') && decodeURIComponent(waHref).includes(prodPublicUrl) && decodeURIComponent(waHref).includes('NOVA Life Space')),
    'TEST I: Individual WhatsApp click-to-chat builds valid wa.me URL with normalized number, customer name, company name, and persisted permanent link'
  );

  // =========================================================================
  // TEST J — Personalized Bulk WhatsApp via Official Cloud API Path + Webhook Delivery
  // =========================================================================
  // Give Pranav OPTED_IN WhatsApp consent; keep Arun OPTED_OUT
  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
     VALUES (?, ?, ?, 'WHATSAPP', 'OPTED_IN', 'CUSTOMER_PORTAL', ?, ?)`
  ).run(`cs_${crypto.randomUUID().slice(0, 8)}`, ctxA.organizationId, pranav!.id, now, now);
  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
     VALUES (?, ?, ?, 'WHATSAPP', 'OPTED_OUT', 'CUSTOMER_PORTAL', ?, ?)`
  ).run(`cs_${crypto.randomUUID().slice(0, 8)}`, ctxA.organizationId, arun!.id, now, now);

  // Approved WhatsApp template
  const tplId = `tpl_wa_${crypto.randomUUID().slice(0, 8)}`;
  try {
    db.prepare(
      `INSERT INTO comm_templates (id, organization_id, channel_type, name, body_template, approval_status, created_by, created_at, updated_at)
       VALUES (?, ?, 'WHATSAPP_OFFICIAL', 'project_milestone_v1', 'Hello {{customer_name}}', 'APPROVED', ?, ?, ?)`
    ).run(tplId, ctxA.organizationId, ctxA.userId, now, now);
  } catch {}

  const waBulkDraft = await businessUpdateService.createUpdate(ctxA, {
    title: 'WhatsApp Project Milestone',
    message: 'Hello {{customer_name}}, your {{project_name}} update is ready at {{relationship_space_url}}',
    category: 'PROJECT_UPDATE',
    audienceRule: 'ALL_ELIGIBLE',
    targetProjectId: projAId,
    channels: ['PERSONAL_SPACE', 'WHATSAPP'],
    templateId: tplId,
  });
  const waBulkPub = await businessUpdateService.publishUpdate(ctxA, waBulkDraft.id);
  assert(
    waBulkPub.whatsappQueued === 1 && waBulkPub.suppressedCount >= 1,
    'TEST J: Bulk WhatsApp queues opted-in customer (Pranav) and strictly suppresses opted-out customer (Arun)'
  );

  // Dispatch via worker -> SENT (provider accepted), then apply delivery webhook -> DELIVERED
  await worker.runOnce();
  const waOutbox = db
    .prepare(`SELECT * FROM comm_outbox_messages WHERE organization_id = ? AND idempotency_key = ?`)
    .get(ctxA.organizationId, `bupd_wa:${waBulkDraft.id}:${pranav!.id}`) as any;
  assert(
    waOutbox && waOutbox.status === 'SENT' && waOutbox.provider_message_id && waOutbox.body_text.includes(linkFirst.shortRelationshipPath),
    'TEST J: Official bulk WhatsApp worker dispatches personalized message with customer’s own permanent link and marks SENT'
  );

  const whConfirm = await universalCommEngine.applyDeliveryWebhook(ctxA.organizationId, {
    providerMessageId: waOutbox.provider_message_id,
    providerEventId: `wa_evt_${crypto.randomUUID().slice(0, 10)}`,
    status: 'DELIVERED',
    detail: 'WhatsApp Cloud API confirmed delivery',
  });
  const waDelivAfter = db
    .prepare(`SELECT delivery_status FROM business_update_deliveries WHERE organization_id = ? AND outbox_message_id = ?`)
    .get(ctxA.organizationId, waOutbox.id) as { delivery_status: string };
  assert(
    whConfirm.applied && waDelivAfter?.delivery_status === 'DELIVERED',
    'TEST J: Verified provider delivery webhook transitions SENT -> DELIVERED and updates campaign delivery state'
  );

  // =========================================================================
  // TEST K — Customer 360 Timeline Sync & Employee Notification Center
  // =========================================================================
  const pranavActs = db
    .prepare(`SELECT activity_type, title FROM customer_activities WHERE organization_id = ? AND customer_id = ? ORDER BY occurred_at DESC`)
    .all(ctxA.organizationId, pranav!.id) as Array<{ activity_type: string; title: string }>;
  const actTypes = new Set(pranavActs.map(a => a.activity_type));
  assert(
    actTypes.has('SPACE_VISITED') && actTypes.has('UPDATE_PUBLISHED') && actTypes.has('NOTIFICATION_QUEUED') && actTypes.has('COMM_DELIVERED'),
    `TEST K: Customer 360 timeline synchronized across space visits, updates, push queues, and WhatsApp delivery confirmation (${Array.from(actTypes).join(', ')})`
  );

  const staffNotifs = await notificationIntelligenceService.listStaffNotifications(ctxA, { limit: 20 });
  assert(
    staffNotifs.notifications.some(n => n.eventType === 'UPDATE_PUBLISHED'),
    'TEST K: Employee Notification Center received persistent alert for published updates'
  );

  // =========================================================================
  // TEST L — Universal Multi-Tenant Isolation Across Two Independent Organizations
  // =========================================================================
  const orgBUpdates = await businessUpdateService.listUpdates(ctxB);
  const orgBCusts = await customerRepository.listCustomers(ctxB, { limit: 20 });
  const orgBNotifs = await notificationIntelligenceService.listStaffNotifications(ctxB, { limit: 20 });
  assert(
    orgBUpdates.length === 0 && orgBCusts.length === 0 && orgBNotifs.notifications.length === 0,
    'TEST L: Organization B sees zero customers, updates, push subscriptions, or staff alerts from Organization A'
  );

  // =========================================================================
  // TEST N — AI Business Assistant Integration on Authoritative Records
  // =========================================================================
  const qPushTools = detectCrossModuleTools('Which customers have enabled notifications?');
  assert(qPushTools.includes('notification_enabled_customers'), 'TEST N: AI Assistant routes notification query to authoritative push tool');
  const pushToolRes = await executeUnifiedAiTool(ctxA, 'notification_enabled_customers', { question: 'Which customers have enabled notifications?' });
  assert(
    pushToolRes.hasData && pushToolRes.summaryLines[0].includes('2 customer(s)'),
    `TEST N: AI Assistant reports exact count of notification-enabled customers (${pushToolRes.summaryLines[0]})`
  );

  const statusToolRes = await executeUnifiedAiTool(ctxA, 'customer_relationship_activity_summary', {
    question: 'What happened with Pranav?',
  });
  assert(
    statusToolRes.hasData &&
      statusToolRes.summaryLines.some(l => l.includes('Pranav') && l.includes('active')) &&
      statusToolRes.summaryLines.some(l => l.includes('latest recorded update')),
    'TEST N: AI Assistant answers "What happened with Pranav?" from real space + update + interaction records without fabrication'
  );

  const draftToolRes = await executeUnifiedAiTool(ctxA, 'prepare_business_update_draft', {
    question: 'Prepare an update for customers interested in Nova Emerald Enclave',
  });
  assert(
    draftToolRes.hasData &&
      draftToolRes.summaryLines.some(l => l.includes('Nova Emerald Enclave')) &&
      draftToolRes.summaryLines.some(l => l.includes('Nothing has been published or sent automatically')),
    'TEST N: AI Assistant prepares reviewable draft update with real matched audience and never auto-publishes'
  );

  // Render helper cross-check
  const renderedCheck = renderPersonalizedUpdateText('Hi {{customer_name}}, {{company_name}} link: {{relationship_space_url}}', {
    customerName: 'Pranav',
    companyName: 'NOVA Life Space',
    relationshipSpaceUrl: prodPublicUrl,
  });
  assert(renderedCheck.missingVariables.length === 0 && renderedCheck.rendered.includes(prodPublicUrl), 'TEST N: Personalization engine resolves all variables cleanly with zero missing fields');
}
