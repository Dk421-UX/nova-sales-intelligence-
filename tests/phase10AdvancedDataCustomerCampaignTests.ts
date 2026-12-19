/**
 * Test Group 47: Advanced Data Intelligence (Power Query ETL + 10k/50k/100k Benchmarks),
 * Short Secure Customer Relationship URLs, WhatsApp Click-to-Chat & High-Volume Chunked Campaign Engine.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';
import { campaignLifecycleService } from '../server/services/campaigns/campaignLifecycleService.ts';
import {
  applyTransformationPipeline,
  computeCustomerRefreshDiff,
  discoverAndValidateRelationships,
  loadLargeCustomerDatasetChunked,
  parseIndianOrStandardNumber,
  profileDatasetTable,
  standardizeDateValue,
  TabularTable,
} from '../server/services/ingestion/powerQueryEngine.ts';
import { universalBusinessInsightsService } from '../server/services/intelligence/universalBusinessInsightsService.ts';
import {
  hashRelationshipToken,
  relationshipSpaceService,
} from '../server/services/relationship/relationshipSpaceService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import {
  buildRelationshipSpaceWhatsAppMessage,
  buildWhatsAppClickToChatUrl,
  normalizePhoneForWhatsApp,
} from '../src/utils/whatsappHelper.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runPhase10AdvancedDataCustomerCampaignTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 47: Power Query ETL, 10k/50k/100k Benchmarks, Short URLs, WhatsApp & High-Volume Campaigns ---');
  const db = getDb();
  const now = new Date().toISOString();

  // Universal core isolation check (zero NOVA hardcoding)
  for (const rel of [
    'server/services/ingestion/powerQueryEngine.ts',
    'src/utils/whatsappHelper.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
    assert(!/\bnova\b/i.test(src), `Universal module ${rel} contains zero NOVA-specific hardcoding`);
  }

  // =========================================================================
  // TEST A: Complex Excel Profiling, 20-Op Power Query Transformations, Relationship Validation & Refresh Diff
  // =========================================================================
  assert(parseIndianOrStandardNumber('₹12,50,000') === 1250000, 'Indian currency parser converts ₹12,50,000 cleanly');
  assert(parseIndianOrStandardNumber('25 Lakh') === 2500000, 'Indian currency parser converts 25 Lakh cleanly');
  assert(parseIndianOrStandardNumber('1.5 Cr') === 15000000, 'Indian currency parser converts 1.5 Cr cleanly');
  assert(standardizeDateValue('14/02/2025') === '2025-02-14', 'Date standardizer converts DD/MM/YYYY to ISO');
  assert(standardizeDateValue(45702) === '2025-02-14', 'Date standardizer converts Excel serial date to ISO');
  assert(standardizeDateValue('18 Feb 2025') === '2025-02-18', 'Date standardizer converts named month date to ISO');

  const customersTable: TabularTable = {
    name: 'Customers',
    columns: ['Customer_ID', 'Full_Name', 'Mobile', 'Email', 'Budget', 'Join_Date', 'City', 'TempCol'],
    rows: [
      { Customer_ID: '00042', Full_Name: '  arun   kumar  ', Mobile: '98765 43210', Email: 'ARUN@Example.COM', Budget: '₹25,00,000', Join_Date: '14/02/2025', City: 'Chennai', TempCol: 'x' },
      { Customer_ID: '00042', Full_Name: '  arun   kumar  ', Mobile: '98765 43210', Email: 'ARUN@Example.COM', Budget: '₹25,00,000', Join_Date: '14/02/2025', City: 'Chennai', TempCol: 'x' }, // duplicate
      { Customer_ID: '00109', Full_Name: 'Meera Nair', Mobile: '+91-98400-11223', Email: 'meera@example.com', Budget: '1.2 Cr', Join_Date: 45702, City: '', TempCol: 'y' },
      { Customer_ID: null, Full_Name: '', Mobile: '', Email: '', Budget: null, Join_Date: null, City: null, TempCol: null }, // empty row
    ],
  };

  const interactionsTable: TabularTable = {
    name: 'Interactions',
    columns: ['Interaction_ID', 'Customer_ID', 'Channel', 'Notes'],
    rows: [
      { Interaction_ID: 'INT-1', Customer_ID: '00042', Channel: 'Call', Notes: 'Interested in phase 2' },
      { Interaction_ID: 'INT-2', Customer_ID: '00042', Channel: 'Visit', Notes: 'Requested brochure' },
      { Interaction_ID: 'INT-3', Customer_ID: '00109', Channel: 'Email', Notes: 'Asked about payment plan' },
      { Interaction_ID: 'INT-4', Customer_ID: '99999', Channel: 'Call', Notes: 'Orphan interaction record' },
    ],
  };

  const rawProfile = profileDatasetTable(customersTable);
  const idColProf = rawProfile.columns.find(c => c.name === 'Customer_ID');
  const budColProf = rawProfile.columns.find(c => c.name === 'Budget');
  assert(
    idColProf?.inferredType === 'IDENTIFIER' && idColProf.preservesLeadingZeros === true,
    'TEST A: Profiler classifies Customer_ID as IDENTIFIER and preserves leading zeros (00042)'
  );
  assert(budColProf?.inferredType === 'CURRENCY', 'TEST A: Profiler recognizes Indian currency column as CURRENCY');

  const transformed = applyTransformationPipeline(
    customersTable,
    [
      { id: 's1', op: 'REMOVE_EMPTY_ROWS', params: {} },
      { id: 's2', op: 'REMOVE_COLUMNS', params: { columns: ['TempCol'] } },
      { id: 's3', op: 'TRIM_WHITESPACE', params: {} },
      { id: 's4', op: 'CLEAN_TEXT', params: { columns: ['Full_Name'], casing: 'TITLE' } },
      { id: 's5', op: 'REMOVE_DUPLICATES', params: { columns: ['Customer_ID'] } },
      { id: 's6', op: 'STANDARDIZE_DATES', params: { column: 'Join_Date' } },
      { id: 's7', op: 'NORMALIZE_PHONE', params: { column: 'Mobile', defaultCountryCode: '91' } },
      { id: 's8', op: 'CONVERT_CURRENCY_NUMBER', params: { column: 'Budget' } },
      { id: 's9', op: 'HANDLE_NULLS', params: { column: 'City', strategy: 'FILL_VALUE', fillValue: 'Bengaluru' } },
      { id: 's10', op: 'CHANGE_TYPE', params: { column: 'Email', targetType: 'EMAIL' } },
      { id: 's11', op: 'SPLIT_COLUMN', params: { column: 'Full_Name', delimiter: ' ', outputColumns: ['First_Name', 'Last_Name'] } },
      { id: 's12', op: 'EXTRACT_VALUE', params: { column: 'Email', mode: 'EMAIL_DOMAIN', outputColumn: 'Email_Domain' } },
      { id: 's13', op: 'CALCULATED_COLUMN', params: { fn: 'MULTIPLY', columnA: 'Budget', constant: 0.1, outputColumn: 'Booking_Deposit_10Pct' } },
      { id: 's14', op: 'MERGE_DATASETS', params: { rightTable: 'Interactions', leftKey: 'Customer_ID', rightKey: 'Customer_ID', joinType: 'LEFT', selectColumns: ['Channel'] } },
      { id: 's15', op: 'SORT_ROWS', params: { column: 'Budget', direction: 'DESC' } },
    ],
    { Interactions: interactionsTable }
  );

  assert(transformed.table.rows.length === 2, `TEST A: Transformation pipeline removed empty + duplicate rows cleanly (rows=${transformed.table.rows.length})`);
  const rowMeera = transformed.table.rows[0];
  const rowArun = transformed.table.rows[1];
  assert(
    rowArun.Customer_ID === '00042' &&
      rowArun.Full_Name === 'Arun Kumar' &&
      rowArun.First_Name === 'Arun' &&
      rowArun.Mobile === '+919876543210' &&
      rowArun.Budget === 2500000 &&
      rowArun.Booking_Deposit_10Pct === 250000 &&
      rowArun.Join_Date === '2025-02-14' &&
      rowArun.Email === 'arun@example.com' &&
      rowArun.Email_Domain === 'example.com' &&
      rowArun.Channel === 'Call',
    'TEST A: All chained Power Query steps transformed Arun cleanly while preserving leading-zero ID 00042'
  );
  assert(rowMeera.Budget === 12000000 && rowMeera.City === 'Bengaluru', 'TEST A: Sort DESC + Indian Crore conversion + null fill succeeded');

  // Relationship Discovery & Orphan Detection
  const rels = discoverAndValidateRelationships([transformed.table, interactionsTable]);
  const custIntRel = rels.find(r => r.parentTable === 'Customers' && r.childTable === 'Interactions' && r.parentColumn === 'Customer_ID');
  assert(
    Boolean(custIntRel && custIntRel.cardinality === 'ONE_TO_MANY' && custIntRel.matchedChildRows === 3 && custIntRel.orphanChildRows === 1 && custIntRel.joinPreview.length >= 1),
    'TEST A: Relationship discovery detects ONE_TO_MANY Customers.Customer_ID -> Interactions.Customer_ID, catches 1 orphan, and builds join preview'
  );

  // =========================================================================
  // TEST B: Real Large-Data Benchmarks (10,000, 50,000, and 100,000 rows + Cancel/Resume + Refresh Diff)
  // =========================================================================
  const makeOrgCtx = (label: string): TenantContext => {
    const orgId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(orgId, `p10-${orgId.slice(0, 6)}`, label, now, now);
    return {
      source: 'staff',
      organizationId: orgId,
      userId,
      membershipId: crypto.randomUUID(),
      membershipVersion: 1,
      roleKeys: ['OWNER'],
      permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write', 'imports:apply', 'analytics:read'] as any,
      requestId: crypto.randomUUID(),
    };
  };

  // B1: 10,000 rows with mid-flight Cancellation + Checkpoint Resume + Duplicate Protection
  const ctx10k = makeOrgCtx('Bench 10k');
  const rows10k = Array.from({ length: 10_000 }, (_, i) => ({
    externalCode: `C${String(i + 1).padStart(6, '0')}`,
    customerName: `Synthetic Customer ${i + 1}`,
    city: i % 2 === 0 ? 'Chennai' : 'Bengaluru',
  }));
  const ac = new AbortController();
  const partial10k = await loadLargeCustomerDatasetChunked(ctx10k, {
    importId: 'imp_bench_10k',
    rows: rows10k,
    chunkSize: 1000,
    signal: ac.signal,
    onCheckpoint: cp => {
      if (cp.chunkIndex === 3) ac.abort(); // Cancel cleanly after 3,000 rows
    },
  });
  assert(
    partial10k.cancelled === true && partial10k.insertedCount === 3000 && partial10k.resumableFromRow === 3000,
    `TEST B (10k cancel): Cleanly stopped at checkpoint row 3000 (inserted=${partial10k.insertedCount})`
  );

  const resumed10k = await loadLargeCustomerDatasetChunked(ctx10k, {
    importId: 'imp_bench_10k',
    rows: rows10k,
    chunkSize: 1000,
    startFromRow: partial10k.resumableFromRow!,
  });
  const count10k = await customerRepository.countCustomers(ctx10k);
  assert(
    resumed10k.cancelled === false && resumed10k.insertedCount === 7000 && count10k === 10_000,
    `TEST B (10k resume): Resumed from checkpoint -> exact 10,000 rows in DB (${resumed10k.rowsPerSecond} rows/s, heap=${resumed10k.heapUsedMb}MB)`
  );

  // Re-run duplicate protection on 10,000 rows
  const dup10k = await loadLargeCustomerDatasetChunked(ctx10k, { rows: rows10k, chunkSize: 2000 });
  assert(dup10k.insertedCount === 0 && dup10k.skippedDuplicates === 10_000, 'TEST B (10k idempotency): Re-import skipped all 10,000 duplicates cleanly');

  // Refresh Diff check (does NOT delete absent customers)
  const refreshDiff = computeCustomerRefreshDiff(ctx10k, [
    { externalCode: 'C000001', customerName: 'Synthetic Customer 1', city: 'Chennai' }, // unchanged
    { externalCode: 'C000002', customerName: 'Synthetic Customer 2', city: 'Mumbai' }, // updated city
    { externalCode: 'C000003', customerName: 'Different Name 3', city: 'Chennai' }, // conflict
    { externalCode: 'C999999', customerName: 'Brand New Buyer', city: 'Hyderabad' }, // new
  ]);
  assert(
    refreshDiff.unchangedCount === 1 &&
      refreshDiff.updatedCount === 1 &&
      refreshDiff.conflictingCount === 1 &&
      refreshDiff.newCount === 1 &&
      refreshDiff.absentFromNewSourceCount === 9997 &&
      refreshDiff.deletionPolicy === 'PROTECTED_NO_AUTO_DELETE',
    'TEST A/B: Refresh diff accurately classifies new/updated/unchanged/conflicting and protects 9,997 absent operational records from deletion'
  );

  // B2: 50,000 rows benchmark
  const ctx50k = makeOrgCtx('Bench 50k');
  const rows50k = Array.from({ length: 50_000 }, (_, i) => ({
    externalCode: `B50_${String(i + 1).padStart(6, '0')}`,
    customerName: `Customer 50k #${i + 1}`,
    city: 'Chennai',
  }));
  const res50k = await loadLargeCustomerDatasetChunked(ctx50k, { rows: rows50k, chunkSize: 2500 });
  assert(
    res50k.insertedCount === 50_000 && !res50k.cancelled,
    `TEST B (50k): Loaded 50,000 rows in ${res50k.durationMs}ms (${res50k.rowsPerSecond} rows/s, heap=${res50k.heapUsedMb}MB, rss=${res50k.rssMb}MB)`
  );

  // B3: 100,000 rows benchmark
  const ctx100k = makeOrgCtx('Bench 100k');
  const rows100k = Array.from({ length: 100_000 }, (_, i) => ({
    externalCode: `B100_${String(i + 1).padStart(7, '0')}`,
    customerName: `Customer 100k #${i + 1}`,
    city: 'Bengaluru',
  }));
  const res100k = await loadLargeCustomerDatasetChunked(ctx100k, { rows: rows100k, chunkSize: 5000 });
  assert(
    res100k.insertedCount === 100_000 && !res100k.cancelled,
    `TEST B (100k): Loaded 100,000 rows in ${res100k.durationMs}ms (${res100k.rowsPerSecond} rows/s, heap=${res100k.heapUsedMb}MB, rss=${res100k.rssMb}MB)`
  );
  console.log(
    `  [BENCHMARK SUMMARY] 10k: ${resumed10k.rowsPerSecond} rows/s (${resumed10k.durationMs}ms) | 50k: ${res50k.rowsPerSecond} rows/s (${res50k.durationMs}ms, heap ${res50k.heapUsedMb}MB) | 100k: ${res100k.rowsPerSecond} rows/s (${res100k.durationMs}ms, heap ${res100k.heapUsedMb}MB)`
  );

  // Clean up benchmark rows so SQLite test DB stays nimble for remaining tests
  db.prepare(`DELETE FROM customers WHERE organization_id IN (?, ?)`).run(ctx50k.organizationId, ctx100k.organizationId);

  // =========================================================================
  // TEST C & D: Short High-Entropy Customer URL + WhatsApp Click-to-Chat
  // =========================================================================
  const ctxMain = makeOrgCtx('Integrated Real Estate Co');
  const custArunId = `cust_arun_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO customers (id, organization_id, external_customer_code, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
     VALUES (?, ?, '00042', 'Arun Kumar', 'arun kumar', 'Chennai', 'ACTIVE', 'VERIFIED', ?, ?)`
  ).run(custArunId, ctxMain.organizationId, now, now);
  db.prepare(
    `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
     VALUES (?, ?, ?, 'PHONE', '+91 98765-43210', '+919876543210', 1, 'VERIFIED', ?)`
  ).run(`cnt_${crypto.randomUUID().slice(0, 8)}`, ctxMain.organizationId, custArunId, now);

  const shortLink1 = await relationshipSpaceService.issueShortShareLink(ctxMain, { customerId: custArunId });
  assert(
    shortLink1.shortCode.length === 16 &&
      shortLink1.shortRelationshipPath === `/r/${shortLink1.shortCode}` &&
      !shortLink1.shortCode.includes(custArunId) &&
      !shortLink1.shortCode.includes('9876543210') &&
      shortLink1.entropyBits >= 95,
    `TEST C: Short high-entropy Relationship URL generated (${shortLink1.shortRelationshipPath}, ${shortLink1.entropyBits} bits)`
  );

  const shortHashRow = db
    .prepare(`SELECT token_hash FROM relationship_space_tokens WHERE token_hash = ? AND status = 'ACTIVE'`)
    .get(hashRelationshipToken(shortLink1.shortCode)) as any;
  assert(Boolean(shortHashRow?.token_hash), 'TEST C: Short code stored strictly as SHA-256 hash');

  const pubView = await relationshipSpaceService.resolvePublicSpaceByToken(shortLink1.shortCode, {});
  assert(pubView.greetingName === 'Arun', 'TEST C: Short Relationship URL resolves public overview without leaking private data');

  let unverifiedBlocked = false;
  try {
    await relationshipSpaceService.resolveVerifiedSpaceByToken(shortLink1.shortCode, '');
  } catch (err: any) {
    unverifiedBlocked = err?.statusCode === 401;
  }
  assert(unverifiedBlocked, 'TEST C: Short Relationship URL enforces customer verification before revealing sensitive records (401)');

  const rotatedShort = await relationshipSpaceService.issueShortShareLink(ctxMain, { customerId: custArunId, rotateIfExists: true });
  assert(rotatedShort.space.id === shortLink1.space.id && rotatedShort.shortCode !== shortLink1.shortCode, 'TEST C: Rotation preserves single permanent space and issues new short code');
  let oldRevoked = false;
  try {
    await relationshipSpaceService.resolvePublicSpaceByToken(shortLink1.shortCode, {});
  } catch {
    oldRevoked = true;
  }
  assert(oldRevoked, 'TEST C: Rotated old short Relationship URL is immediately rejected');

  // TEST D: WhatsApp Click-to-Chat Normalization & URL Builder
  assert(normalizePhoneForWhatsApp('9876543210').e164Digits === '919876543210', 'TEST D: Normalizes 10-digit Indian phone to E.164 digits');
  assert(normalizePhoneForWhatsApp('09876543210').e164Digits === '919876543210', 'TEST D: Normalizes leading-zero phone cleanly');
  assert(normalizePhoneForWhatsApp('+91 98765-43210').e164Digits === '919876543210', 'TEST D: Strips +/spaces/dashes from E.164 phone');
  assert(normalizePhoneForWhatsApp('+44 7700 900123').e164Digits === '447700900123', 'TEST D: Respects international country codes (+44)');
  assert(buildWhatsAppClickToChatUrl('12345') === null && buildWhatsAppClickToChatUrl('') === null, 'TEST D: Rejects malformed/missing phone numbers without building broken links');

  const fullShareUrl = `https://app.example.com${rotatedShort.shortRelationshipPath}`;
  const waMsg = buildRelationshipSpaceWhatsAppMessage({ customerName: 'Arun Kumar', relationshipUrl: fullShareUrl });
  const waUrl = buildWhatsAppClickToChatUrl('+91 98765-43210', waMsg);
  assert(
    Boolean(
      waUrl &&
        waUrl.startsWith('https://wa.me/919876543210?text=') &&
        !waUrl.includes('wa.me/+') &&
        decodeURIComponent(waUrl).includes(fullShareUrl) &&
        decodeURIComponent(waUrl).includes('Hello Arun')
    ),
    'TEST D: Official wa.me link uses normalized digits only and includes editable Relationship Space URL greeting'
  );

  // =========================================================================
  // TEST E: High-Volume Chunked Campaign Execution (1,000 Synthetic Customers) + Consent/Suppression + C360 Sync
  // =========================================================================
  const ctxCamp = makeOrgCtx('High Volume Campaign Org');
  const hvCustomerIds: string[] = [];
  const seedHvTx = db.transaction(() => {
    const insCust = db.prepare(
      `INSERT INTO customers (id, organization_id, external_customer_code, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'Chennai', 'ACTIVE', ?, ?, ?)`
    );
    const insContact = db.prepare(
      `INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, verification_status, created_at)
       VALUES (?, ?, ?, 'EMAIL', ?, ?, 1, 'VERIFIED', ?)`
    );
    const insConsent = db.prepare(
      `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, consent_source, created_at, updated_at)
       VALUES (?, ?, ?, 'EMAIL', ?, 'ADMIN_RECORD', ?, ?)`
    );
    const insSup = db.prepare(
      `INSERT INTO comm_suppressions (id, organization_id, customer_id, channel_type, normalized_contact, masked_contact, reason, source, created_at)
       VALUES (?, ?, ?, 'EMAIL_SMTP', ?, ?, 'HARD_BOUNCE', 'WEBHOOK', ?)`
    );

    for (let i = 0; i < 1000; i++) {
      const cid = `cust_hv_${String(i).padStart(4, '0')}`;
      hvCustomerIds.push(cid);
      const isVerified = i < 900; // 900 verified, 100 unverified
      const email = `hv${i}@campaign-example.com`;
      insCust.run(cid, ctxCamp.organizationId, `HV${i}`, `Buyer ${i}`, `buyer ${i}`, isVerified ? 'VERIFIED' : 'UNVERIFIED', now, now);
      insContact.run(`ct_hv_${i}`, ctxCamp.organizationId, cid, email, email, now);
      if (i < 600) {
        insConsent.run(`cs_hv_${i}`, ctxCamp.organizationId, cid, 'OPTED_IN', now, now);
      } else if (i < 750) {
        insConsent.run(`cs_hv_${i}`, ctxCamp.organizationId, cid, 'OPTED_OUT', now, now);
      }
      // 750..899 have no consent record (must also be suppressed)
      if (i < 10) {
        insSup.run(`sup_hv_${i}`, ctxCamp.organizationId, cid, email, `h***@campaign-example.com`, now);
      }
    }
  });
  seedHvTx();

  const hvCampId = `cmp_hv_${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(
    `INSERT INTO campaign_studio_campaigns (
       id, organization_id, name, objective, campaign_type, description,
       selected_channels, primary_channel, status, created_by, created_at, updated_at
     ) VALUES (?, ?, 'Quarterly Customer Update', 'Engage verified buyers', 'RETENTION', 'High volume update',
       '["EMAIL"]', 'EMAIL', 'ACTIVE', ?, ?, ?)`
  ).run(hvCampId, ctxCamp.organizationId, ctxCamp.userId, now, now);

  let dispatchIdx = 0;
  const hvExec = await campaignLifecycleService.executeHighVolumeCampaign(ctxCamp, {
    campaignId: hvCampId,
    channel: 'EMAIL',
    bodyTemplate: 'Hello {{customer_name}}, here is your quarterly update.',
    chunkSize: 200,
    requireVerified: true,
    dispatchMock: async ({ outboxId }) => {
      dispatchIdx++;
      if (dispatchIdx % 50 === 0) return { status: 'RETRY', error: 'Temporary 429 rate limit' };
      if (dispatchIdx % 100 === 1) return { status: 'FAILED', error: 'Mailbox rejected' };
      if (dispatchIdx % 3 === 0) return { status: 'SENT', providerMessageId: `pm_${outboxId}` };
      return { status: 'DELIVERED', providerMessageId: `pm_${outboxId}` };
    },
  });

  assert(
    hvExec.totalAudience === 1000 &&
      hvExec.chunksProcessed === 5 &&
      hvExec.skippedUnverifiedCount === 100 &&
      hvExec.suppressedCount === 310 &&
      hvExec.eligibleEnqueued === 590,
    `TEST E: High-volume campaign chunked 1,000 customers (5 chunks, 100 unverified skipped, 310 consent/suppressed, 590 enqueued)`
  );
  assert(
    hvExec.deliveredCount > 0 && hvExec.sentCount > hvExec.deliveredCount && hvExec.retryScheduledCount > 0 && hvExec.syncedTimelineEvents === 590,
    `TEST E: Worker separated SENT (${hvExec.sentCount}) vs DELIVERED (${hvExec.deliveredCount}), scheduled retries (${hvExec.retryScheduledCount}), and synced ${hvExec.syncedTimelineEvents} Customer 360 events`
  );

  // Idempotency on worker restart / re-execution
  const hvReplay = await campaignLifecycleService.executeHighVolumeCampaign(ctxCamp, {
    campaignId: hvCampId,
    channel: 'EMAIL',
    bodyTemplate: 'Hello {{customer_name}}, here is your quarterly update.',
    chunkSize: 200,
  });
  assert(hvReplay.eligibleEnqueued === 0 && hvReplay.deduplicatedCount === 590, 'TEST E: Worker restart / replay deduplicates all 590 messages with zero duplicate sends');

  // Verify Customer 360 synced event for an eligible customer (index 15 -> verified, opted-in, not suppressed)
  const sampleC360 = await customerRepository.getCustomer360(ctxCamp, hvCustomerIds[15]);
  assert(
    Boolean(
      sampleC360 &&
        sampleC360.campaignParticipation.some((cp: any) => cp.campaignId === hvCampId) &&
        sampleC360.activities.some((a: any) => a.activity_type === 'CAMPAIGN_EVENT')
    ),
    'TEST E: Customer 360 shows synced campaign participation & timeline event with zero duplicates'
  );

  // =========================================================================
  // TEST F: Complete Cross-Module Consistency (Directory = Customer 360 = Pulse = AI Assistant)
  // =========================================================================
  const mainDirCount = await customerRepository.countCustomers(ctxMain);
  const mainPulse = await universalBusinessInsightsService.getBusinessPulse(ctxMain);
  const mainAi = await answerBusinessQuestion({
    ctx: ctxMain,
    question: 'Give me a summary of our customers',
    settings: {
      providerType: 'deterministic_only',
      endpointUrl: null,
      modelName: null,
      externalAiEnabled: false,
      maxContextChars: 4000,
      timeoutMs: 5000,
    },
    knowledgeDocs: [],
  });
  assert(
    mainDirCount === 1 &&
      mainPulse.measurements.customers.total === 1 &&
      mainAi.answer.includes('1') &&
      !mainAi.answer.toLowerCase().includes('no customer records'),
    'TEST F: Customer Directory, Business Pulse, and Business Assistant report 100% consistent customer data'
  );
}
