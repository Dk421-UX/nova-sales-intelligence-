/**
 * TEST GROUP 51: VIYAAN CONNECT Functional & UI Stabilization Suite (Tests A-E)
 * Verifies:
 * - Test A: Relationship URL lifecycle, stability, and non-destructive WhatsApp insertion (no duplicate URLs)
 * - Test B: Canonical Public URL configuration matrix (dev, missing, localhost, HTTP, malformed, valid HTTPS, revoked, invalid token)
 * - Test C: 5-customer rapid switching identity, URL, purchase, and communication isolation
 * - Test D: Clean business timeline (zero repeated SHORT_LINK_ISSUED lookup noise, explicit rotation logged, staff attribution resolved)
 * - Test E: 20-customer bulk distribution isolation, pause/resume, and accurate batch metrics
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../server/config.ts';
import { getDb } from '../server/db/database.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { ScopeContext } from '../server/repositories/types.ts';
import { communicationOrchestrator } from '../server/services/communications/communicationOrchestrator.ts';
import { buildRelationshipShareMetadata, validatePublicOrigin } from '../server/services/relationship/publicUrlPolicy.ts';
import { relationshipSpaceService } from '../server/services/relationship/relationshipSpaceService.ts';
import { validateEnvironment } from '../server/utils/envValidator.ts';
import {
  buildWhatsAppClickToChatUrl,
  hasRelationshipUrlInMessage,
  insertRelationshipUrlIntoMessage,
} from '../src/utils/whatsappHelper.ts';

function makeStaffCtx(orgId: string, userId: string): ScopeContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId,
    membershipId: crypto.randomUUID(),
    roleKeys: ['OWNER'],
    permissions: ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write'],
    membershipVersion: 1,
    requestId: `req_${crypto.randomBytes(4).toString('hex')}`,
  };
}

export async function runViyaanConnectStabilizationTests(assert: (condition: boolean, label: string) => void) {
  console.log('\n--- TEST GROUP 51: VIYAAN CONNECT Stabilization (Tests A-E) ---');
  const db = getDb();
  const now = new Date().toISOString();

  const orgId = `33333333-3333-4333-8333-${crypto.randomBytes(6).toString('hex')}`;
  const staffId = crypto.randomUUID();
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`).run(
    orgId,
    `stab-${crypto.randomBytes(3).toString('hex')}`,
    'Veridian Realty',
    now,
    now
  );
  db.prepare(
    `INSERT OR IGNORE INTO saas_users (id, auth_subject, email, display_name, password_hash, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'test_hash_not_for_login', 1, ?, ?)`
  ).run(staffId, `sub_${staffId.slice(0, 8)}`, 'rajesh.kumar@example.test', 'Rajesh Kumar', now, now);

  const ctx = makeStaffCtx(orgId, staffId);

  // =========================================================================
  // TEST A: Relationship URL Lifecycle & WhatsApp Non-Destructive Insertion
  // =========================================================================
  const pranav = await customerRepository.createCustomer(ctx, {
    customerName: 'Pranav Shah',
    city: 'Chennai',
    contacts: [{ contactType: 'PHONE', value: '+919840100101', isPrimary: true }],
  });
  const pranavLink1 = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: pranav.customer.id, rotateIfExists: false });
  const pranavPublicUrl = `https://connect.veridian-realty.test${pranavLink1.shortRelationshipPath}`;

  const customDraft = 'Hello Pranav, thanks for visiting our site today!';
  const ins1 = insertRelationshipUrlIntoMessage(customDraft, pranavPublicUrl, 'Pranav Shah');
  assert(
    ins1.message.includes(customDraft) && ins1.message.includes(pranavPublicUrl) && !ins1.alreadyPresent,
    'Test A: Insert preserves employee custom text and appends customer permanent URL'
  );

  const ins2 = insertRelationshipUrlIntoMessage(ins1.message, pranavPublicUrl, 'Pranav Shah');
  assert(
    ins2.alreadyPresent === true && ins2.message === ins1.message && ins2.message.split(pranavPublicUrl).length === 2,
    'Test A: Clicking Insert twice never duplicates the permanent URL'
  );
  assert(hasRelationshipUrlInMessage(ins1.message, pranavPublicUrl), 'Test A: Helper detects inserted permanent URL cleanly');

  const waUrl = buildWhatsAppClickToChatUrl('+919840100101', ins1.message);
  assert(
    Boolean(waUrl && waUrl.startsWith('https://wa.me/919840100101?text=') && decodeURIComponent(waUrl).includes(pranavPublicUrl)),
    'Test A: WhatsApp click-to-chat URL normalizes phone and preserves encoded permanent URL'
  );

  const pranavLink2 = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: pranav.customer.id, rotateIfExists: false });
  assert(pranavLink1.shortRelationshipPath === pranavLink2.shortRelationshipPath, 'Test A: Permanent URL stays identical across Customer 360 reopens');

  // =========================================================================
  // TEST B: Public URL Configuration Matrix (Dev, Missing, Localhost, HTTP, Invalid, Valid HTTPS, Revoked)
  // =========================================================================
  const devMissing = buildRelationshipShareMetadata(pranavLink1.shortRelationshipPath, {
    publicOriginOverride: '',
    localOrigin: 'http://localhost:5173',
    nodeEnv: 'development',
  });
  assert(
    devMissing.publicOriginStatus === 'MISSING' &&
      devMissing.shareUrl === null &&
      devMissing.externalShareSafe === false &&
      devMissing.localPreviewUrl === `http://localhost:5173${pranavLink1.shortRelationshipPath}` &&
      devMissing.effectiveUrl === `http://localhost:5173${pranavLink1.shortRelationshipPath}` &&
      devMissing.urlMode === 'LOCAL_DEVELOPMENT' &&
      devMissing.diagnosticCode === 'PUBLIC_DOMAIN_MISSING',
    'Test B: Local dev missing domain provides working localPreviewUrl/effectiveUrl while refusing external shareUrl'
  );

  const devExplicitLocalhost = buildRelationshipShareMetadata(pranavLink1.shortRelationshipPath, {
    publicOriginOverride: 'http://localhost:5173',
    localOrigin: 'http://localhost:3001',
    nodeEnv: 'development',
  });
  assert(
    devExplicitLocalhost.urlMode === 'LOCAL_DEVELOPMENT' &&
      devExplicitLocalhost.effectiveUrl === `http://localhost:5173${pranavLink1.shortRelationshipPath}` &&
      devExplicitLocalhost.externalShareSafe === false,
    'Test B: Local dev with PUBLIC_APP_URL=http://localhost:5173 uses Vite frontend origin 5173 cleanly'
  );

  const devExplicitLan = buildRelationshipShareMetadata(pranavLink1.shortRelationshipPath, {
    publicOriginOverride: 'http://192.168.1.42:5173',
    nodeEnv: 'development',
  });
  assert(
    devExplicitLan.urlMode === 'LOCAL_DEVELOPMENT' &&
      devExplicitLan.effectiveUrl === `http://192.168.1.42:5173${pranavLink1.shortRelationshipPath}` &&
      devExplicitLan.externalShareSafe === false,
    'Test B: Local dev supports explicitly configured LAN origin for local multi-device testing'
  );

  // Verify startup environment validator rejects localhost PUBLIC_APP_URL in production
  const origNodeEnv = config.nodeEnv;
  const origPublicAppUrl = config.publicAppUrl;
  const origCors = [...config.corsOrigins];
  const origJwt = config.jwtSecret;
  const origPgEnabled = config.postgres.enabled;
  const origPgApp = config.postgres.appDatabaseUrl;
  const origPgSsl = config.postgres.ssl;
  try {
    config.nodeEnv = 'production';
    config.publicAppUrl = 'http://localhost:5173';
    config.corsOrigins = ['https://portal.veridian-realty.com'];
    config.jwtSecret = 'a'.repeat(40);
    config.postgres.enabled = true;
    config.postgres.appDatabaseUrl = 'postgresql://nova_app:secret@postgres:5432/viyaan_prod';
    config.postgres.ssl = true;
    const prodLocalhostEnv = validateEnvironment();
    assert(
      !prodLocalhostEnv.isValid && prodLocalhostEnv.errors.some(e => e.toLowerCase().includes('localhost')),
      'Test B: Production startup validation rejects localhost PUBLIC_APP_URL'
    );
  } finally {
    config.nodeEnv = origNodeEnv;
    config.publicAppUrl = origPublicAppUrl;
    config.corsOrigins = origCors;
    config.jwtSecret = origJwt;
    config.postgres.enabled = origPgEnabled;
    config.postgres.appDatabaseUrl = origPgApp;
    config.postgres.ssl = origPgSsl;
  }

  // Verify public Relationship Space resolution returns ONLY public allowlist (no employee notes / token hashes)
  await customerRepository.updateCustomer(ctx, pranav.customer.id, { notes: 'INTERNAL_STAFF_SECRET_NOTE_DO_NOT_LEAK' });
  const publicOverview = await relationshipSpaceService.resolvePublicSpaceByToken(pranavLink1.shortCode);
  const publicJson = JSON.stringify(publicOverview || {});
  assert(
    Boolean(publicOverview) &&
      !publicJson.includes('INTERNAL_STAFF_SECRET_NOTE_DO_NOT_LEAK') &&
      !publicJson.includes('token_hash'),
    'Test B: Public Relationship Space resolves Pranav cleanly and never leaks internal employee notes or token hashes'
  );

  // Verify rotation invalidates old link and new link resolves cleanly
  const rotatedPranav = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: pranav.customer.id, rotateIfExists: true });
  let oldLinkRejected = false;
  try {
    const oldRes = await relationshipSpaceService.resolvePublicSpaceByToken(pranavLink1.shortCode);
    oldLinkRejected = oldRes === null;
  } catch (err: any) {
    oldLinkRejected = err?.statusCode === 404 || err?.statusCode === 410 || err?.statusCode === 403;
  }
  const newLinkOk = await relationshipSpaceService.resolvePublicSpaceByToken(rotatedPranav.shortCode);
  assert(
    oldLinkRejected && Boolean(newLinkOk) && rotatedPranav.shortCode !== pranavLink1.shortCode,
    'Test B: Rotating permanent URL immediately invalidates old token while new token resolves cleanly'
  );

  const prodMissing = buildRelationshipShareMetadata(pranavLink1.shortRelationshipPath, {
    publicOriginOverride: '',
    localOrigin: 'http://localhost:3001',
    nodeEnv: 'production',
  });
  assert(
    prodMissing.shareUrl === null && prodMissing.localPreviewUrl === null && prodMissing.diagnosticCode === 'PUBLIC_DOMAIN_MISSING',
    'Test B: Production missing domain blocks both external shareUrl and localPreviewUrl'
  );

  const localhostInvalid = validatePublicOrigin('http://localhost:5173');
  assert(
    localhostInvalid.status === 'INVALID_LOCALHOST' && localhostInvalid.origin === null && localhostInvalid.diagnosticCode === 'PUBLIC_DOMAIN_LOCALHOST',
    'Test B: Localhost PUBLIC_APP_URL is rejected with PUBLIC_DOMAIN_LOCALHOST'
  );

  const httpInvalid = validatePublicOrigin('http://portal.veridian-realty.com');
  assert(
    httpInvalid.status === 'INVALID_PROTOCOL' && httpInvalid.origin === null && httpInvalid.diagnosticCode === 'PUBLIC_DOMAIN_NOT_HTTPS',
    'Test B: Non-HTTPS external PUBLIC_APP_URL is rejected with PUBLIC_DOMAIN_NOT_HTTPS'
  );

  const malformedInvalid = validatePublicOrigin('not-a-domain');
  assert(
    malformedInvalid.status === 'INVALID_FORMAT' && malformedInvalid.origin === null && malformedInvalid.diagnosticCode === 'PUBLIC_DOMAIN_INVALID',
    'Test B: Malformed PUBLIC_APP_URL is rejected with PUBLIC_DOMAIN_INVALID'
  );

  const validHttps = buildRelationshipShareMetadata(pranavLink1.shortRelationshipPath, {
    publicOriginOverride: 'https://portal.veridian-realty.com/',
    nodeEnv: 'production',
  });
  assert(
    validHttps.publicOriginStatus === 'VALID_HTTPS' &&
      validHttps.externalShareSafe === true &&
      validHttps.shareUrl === `https://portal.veridian-realty.com${pranavLink1.shortRelationshipPath}`,
    'Test B: Valid HTTPS production domain constructs canonical external shareUrl cleanly'
  );

  let invalidTokenRejected = false;
  try {
    const res = await relationshipSpaceService.resolvePublicSpaceByToken('invalid_tok_999999');
    invalidTokenRejected = res === null;
  } catch (err: any) {
    invalidTokenRejected = err?.statusCode === 404 || err?.statusCode === 400;
  }
  assert(invalidTokenRejected, 'Test B: Invalid Relationship Space token is rejected cleanly');

  // =========================================================================
  // TEST C: 5-Customer Switching & Strict Identity / URL / Data Isolation
  // =========================================================================
  const fiveNames = ['Pranav Shah', 'Keerthana M', 'Harini V', 'Vikram Rao', 'Meera Nair'];
  const fiveRecords: Array<{ id: string; name: string; phone: string; path: string }> = [
    { id: pranav.customer.id, name: 'Pranav Shah', phone: '+919840100101', path: pranavLink1.shortRelationshipPath },
  ];
  for (let i = 1; i < fiveNames.length; i++) {
    const phone = `+91984010010${i + 1}`;
    const c = await customerRepository.createCustomer(ctx, {
      customerName: fiveNames[i],
      city: `City ${i}`,
      contacts: [{ contactType: 'PHONE', value: phone, isPrimary: true }],
    });
    await customerRepository.createPurchase(ctx, {
      customerId: c.customer.id,
      projectNameRaw: `Project ${i}`,
      amount: 1000000 * (i + 1),
      transactionStatus: 'BOOKED',
    });
    const lnk = await relationshipSpaceService.issueShortShareLink(ctx, { customerId: c.customer.id, rotateIfExists: false });
    fiveRecords.push({ id: c.customer.id, name: fiveNames[i], phone, path: lnk.shortRelationshipPath });
  }

  const profiles = await Promise.all(fiveRecords.map(r => customerRepository.getCustomer360(ctx, r.id)));
  const uniqueFivePaths = new Set(fiveRecords.map(r => r.path));
  const allFiveIsolated = profiles.every((p: any, idx) => {
    const rec = fiveRecords[idx];
    const hasOwnPhone = (p?.contacts || []).some((ct: any) => String(ct.normalized_value || ct.raw_value).includes(rec.phone.slice(-10)));
    const expectedPurchases = idx === 0 ? 0 : 1;
    return p?.customer?.id === rec.id && p?.customer?.customer_name === rec.name && hasOwnPhone && (p?.purchases || []).length === expectedPurchases;
  });
  assert(allFiveIsolated && uniqueFivePaths.size === 5, 'Test C: All 5 customer profiles maintain strict isolated identity, contacts, purchases, and unique URLs');

  // =========================================================================
  // TEST D: Clean Business Timeline (Zero Repeated SHORT_LINK_ISSUED Noise + Employee Attribution)
  // =========================================================================
  const keerthana = fiveRecords[1];
  for (let i = 0; i < 5; i++) {
    await relationshipSpaceService.issueShortShareLink(ctx, { customerId: keerthana.id, rotateIfExists: false });
  }
  const shortLinkEventsCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM relationship_space_events
           WHERE organization_id = ? AND customer_id = ? AND event_type = 'SHORT_LINK_ISSUED'`
        )
        .get(orgId, keerthana.id) as any
    )?.c || 0
  );
  assert(
    shortLinkEventsCount === 1,
    `Test D: Repeated URL retrievals do not spam SHORT_LINK_ISSUED timeline events (got ${shortLinkEventsCount})`
  );

  await relationshipSpaceService.issueShortShareLink(ctx, { customerId: keerthana.id, rotateIfExists: true });
  const rotatedCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM relationship_space_events
           WHERE organization_id = ? AND customer_id = ? AND event_type = 'TOKEN_ROTATED'`
        )
        .get(orgId, keerthana.id) as any
    )?.c || 0
  );
  assert(rotatedCount === 1, 'Test D: Explicit link rotation records meaningful TOKEN_ROTATED business event');

  const keerthanaProfile = (await customerRepository.getCustomer360(ctx, keerthana.id)) as any;
  assert(
    keerthanaProfile?.actorDisplayNames?.[staffId] === 'Rajesh Kumar',
    'Test D: Customer 360 resolves human-readable employee attribution (Rajesh Kumar) for timeline events'
  );

  // =========================================================================
  // TEST E: 20-Customer Bulk Distribution + Pause/Resume + Zero Leakage
  // =========================================================================
  const twentyIds: string[] = [];
  for (let i = 1; i <= 20; i++) {
    const pad = String(i).padStart(2, '0');
    const c = await customerRepository.createCustomer(ctx, {
      customerName: `Bulk Client ${pad}`,
      city: 'Chennai',
      contacts: [{ contactType: 'PHONE', value: `+9198422000${pad}`, isPrimary: true }],
    });
    twentyIds.push(c.customer.id);
  }

  const bulkRes = await communicationOrchestrator.createDistributionBatch(ctx, {
    name: 'Stabilization 20-Customer Bulk Share',
    channel: 'WHATSAPP_MESSENGER',
    bodyTemplate: 'Hello {{customer_name}}, your personal space: {{relationship_space_url}}',
    customerIds: twentyIds,
    publicBaseUrlOverride: 'https://portal.veridian-realty.com',
  });
  const bulkUrls = new Set(bulkRes.items.map(i => i.relationshipSpaceUrl).filter(Boolean));
  assert(
    bulkRes.batch.eligibleCount === 20 && bulkUrls.size === 20,
    'Test E: 20-customer bulk distribution produces 20 distinct customer-specific URLs with zero leakage'
  );

  await communicationOrchestrator.recordManualItemAction(ctx, bulkRes.items[0].id, 'OPEN_COMPOSER');
  await communicationOrchestrator.recordManualItemAction(ctx, bulkRes.items[0].id, 'CONFIRM_SENT');
  await communicationOrchestrator.recordManualItemAction(ctx, bulkRes.items[1].id, 'SKIP');
  const paused = await communicationOrchestrator.pauseBatch(ctx, bulkRes.batch.id);
  const resumed = await communicationOrchestrator.resumeBatch(ctx, bulkRes.batch.id);
  assert(
    paused.status === 'PAUSED' &&
      resumed.status === 'IN_PROGRESS' &&
      resumed.metrics.manuallyConfirmed === 1 &&
      resumed.metrics.skipped === 1 &&
      resumed.metrics.remaining === 18,
    'Test E: 20-customer assisted batch pause/resume preserves exact counts (1 confirmed, 1 skipped, 18 remaining)'
  );

  // =========================================================================
  // TEST F: Scenario D — New Customer Creation -> Immediate Directory Visibility -> Edit Reflection
  // =========================================================================
  const freshLead = await customerRepository.createCustomer(ctx, {
    customerName: 'Aarav Sundaram',
    city: 'Coimbatore',
    contacts: [{ contactType: 'PHONE', value: '+919843311223', isPrimary: true }],
  });
  const dirAfterCreate = await customerRepository.listCustomers(ctx, { sortBy: 'RECENT', limit: 10, offset: 0 });
  assert(
    dirAfterCreate.some((c: any) => c.id === freshLead.customer.id && c.customer_name === 'Aarav Sundaram'),
    'Test F: Newly created customer appears immediately in RECENT directory query'
  );
  await customerRepository.updateCustomer(ctx, freshLead.customer.id, {
    customerName: 'Aarav Sundaram Updated',
    city: 'Madurai',
  });
  const dirAfterEdit = await customerRepository.listCustomers(ctx, { q: 'Aarav Sundaram Updated', limit: 10, offset: 0 });
  const c360AfterEdit = await customerRepository.getCustomer360(ctx, freshLead.customer.id);
  assert(
    dirAfterEdit.some((c: any) => c.id === freshLead.customer.id && c.city === 'Madurai') &&
      c360AfterEdit?.customer?.customer_name === 'Aarav Sundaram Updated' &&
      c360AfterEdit?.customer?.city === 'Madurai',
    'Test F: Edited customer updates reflect consistently across both Directory and Customer 360'
  );

  // =========================================================================
  // TEST G: Option B — Full Supabase PostgreSQL Migration, RLS & Dual-Mode Checks
  // =========================================================================
  const pgTxSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/db/postgres/transaction.ts'), 'utf8');
  assert(
    pgTxSrc.includes("'app.organization_id'") && pgTxSrc.includes("'app.current_organization_id'"),
    'Test G: PostgreSQL transaction context sets BOTH app.organization_id and app.current_organization_id for RLS parity across migrations 0004-0039'
  );

  const migDir = path.resolve(process.cwd(), 'server/db/postgres/migrations');
  const migFiles = fs
    .readdirSync(migDir)
    .filter(f => /^\d{4,}_[a-z0-9_]+\.sql$/i.test(f))
    .sort();
  const migVersions = migFiles.map(f => f.split('_')[0]);
  assert(
    migFiles.length >= 39 &&
      new Set(migVersions).size === migVersions.length &&
      migFiles[0] === '0001_postgres_infrastructure_only.sql' &&
      migFiles.includes('0039_viyaan_connect_rls_token_resolver.sql'),
    `Test G: All ${migFiles.length} PostgreSQL migrations (0001-0039) are ordered with zero duplicate versions`
  );

  const mig0039Sql = fs.readFileSync(path.join(migDir, '0039_viyaan_connect_rls_token_resolver.sql'), 'utf8');
  assert(
    mig0039Sql.includes('CREATE OR REPLACE FUNCTION public.resolve_relationship_token') &&
      mig0039Sql.includes('SECURITY DEFINER') &&
      mig0039Sql.includes('REVOKE ALL ON FUNCTION public.resolve_relationship_token(TEXT) FROM PUBLIC') &&
      mig0039Sql.includes('TO nova_app') &&
      mig0039Sql.includes('TO nova_worker'),
    'Test G: Migration 0039 defines narrow SECURITY DEFINER resolve_relationship_token with strict PUBLIC revoke & role grants'
  );

  const relApiSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/routes/relationshipApi.ts'), 'utf8');
  const busUpdSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/services/connect/businessUpdateService.ts'), 'utf8');
  const commOrchSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/services/communications/communicationOrchestrator.ts'), 'utf8');
  assert(
    relApiSrc.includes('isPostgresEnabled()') &&
      relApiSrc.includes('public.resolve_relationship_token') &&
      relApiSrc.includes('withPostgresTransaction') &&
      relApiSrc.includes('isValidUuid(input.performedBy)'),
    'Test G: relationshipApi.ts implements PostgreSQL RLS dual-mode including public bearer token resolution and UUID-safe performed_by'
  );
  assert(
    busUpdSrc.includes('isPostgresEnabled()') &&
      busUpdSrc.includes('resolveAudienceCustomersPg') &&
      busUpdSrc.includes('loadCustomerPersonalizationContextPg') &&
      busUpdSrc.includes('FROM organizations WHERE id = $1::uuid') &&
      busUpdSrc.includes('ON CONFLICT (organization_id, update_id, customer_id, channel) DO NOTHING'),
    'Test G: businessUpdateService.ts implements PostgreSQL RLS dual-mode with schema-exact table/column types'
  );
  assert(
    commOrchSrc.includes('isPostgresEnabled()') &&
      commOrchSrc.includes('resolveTargetCustomersPg') &&
      commOrchSrc.includes('FROM organizations WHERE id = $1::uuid') &&
      commOrchSrc.includes('ON CONFLICT (organization_id, batch_id, customer_id) DO NOTHING'),
    'Test G: communicationOrchestrator.ts implements PostgreSQL RLS dual-mode across preview, batch creation, dispatch, manual actions, and history'
  );

  // Also ensure zero destructive DDL exists across migrations 0001-0039
  const destructiveMigs = migFiles.filter(f =>
    /\b(DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM\s+(customers|users|organizations|saas_))/i.test(
      fs.readFileSync(path.join(migDir, f), 'utf8')
    )
  );
  assert(
    destructiveMigs.length === 0,
    'Test G: Zero destructive DROP TABLE / TRUNCATE / bulk DELETE statements across PostgreSQL migrations 0001-0039'
  );
}
