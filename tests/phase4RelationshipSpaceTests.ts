import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDb } from '../server/db/database.ts';
import { intelligenceRepository } from '../server/repositories/intelligenceRepository.ts';
import { portalAuthService } from '../server/services/connect/portalAuthService.ts';
import {
  generateOpaqueRelationshipToken,
  hashRelationshipToken,
  relationshipSpaceService,
} from '../server/services/relationship/relationshipSpaceService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

function makeStaffCtx(orgId: string, permissions: string[]): TenantContext {
  return {
    source: 'staff',
    organizationId: orgId,
    userId: crypto.randomUUID(),
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER'],
    permissions: permissions as any,
    requestId: crypto.randomUUID(),
  };
}

export async function runPhase4RelationshipSpaceTests(assert: AssertFn) {
  console.log('\n--- Test Group 41: Phase 4 Permanent Customer Relationship URLs ---');

  // 1. Universal core isolation check
  const relTypesSrc = fs.readFileSync(path.resolve('server/services/relationship/types.ts'), 'utf8');
  const relSvcSrc = fs.readFileSync(path.resolve('server/services/relationship/relationshipSpaceService.ts'), 'utf8');
  assert(!/\bnova\b/i.test(relTypesSrc), 'Relationship types.ts contains zero tenant-specific brand terms');
  assert(!/\bnova\b/i.test(relSvcSrc), 'Relationship service contains zero tenant-specific brand terms');

  // 2. Cryptographic token entropy (>=256 bits) & hashing
  const sampleToken = generateOpaqueRelationshipToken();
  assert(sampleToken.length >= 43, 'Opaque relationship token has >=256 bits of base64url entropy');
  assert(hashRelationshipToken(sampleToken).length === 64, 'Token hash is a 64-char SHA-256 hex digest');

  // Setup isolated tenants, projects, properties, and customers
  const db = getDb();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const now = new Date().toISOString();
  const slugA = `rel-a-${orgA.slice(0, 6)}`;
  const slugB = `rel-b-${orgB.slice(0, 6)}`;

  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Horizon Estates', 'ACTIVE', ?, ?)`).run(orgA, slugA, now, now);
  db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Other Org B', 'ACTIVE', ?, ?)`).run(orgB, slugB, now, now);

  const projA1 = `prj_${crypto.randomUUID().slice(0, 10)}`;
  const projA2 = `prj_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, is_published, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Horizon Park', 'PLOT', 'ECR', 'Chennai', 'ACTIVE', 1, ?, ?, ?)`
  ).run(projA1, orgA, `hpark-${projA1.slice(4, 9)}`, now, now, now);
  db.prepare(
    `INSERT INTO projects (id, organization_id, slug, name, project_type, location, city, status, is_published, last_verified_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Horizon Enclave', 'APARTMENT', 'OMR', 'Chennai', 'ACTIVE', 1, ?, ?, ?)`
  ).run(projA2, orgA, `henc-${projA2.slice(4, 9)}`, now, now, now);

  const propA1 = `prop_${crypto.randomUUID().slice(0, 10)}`;
  const propA2 = `prop_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, 'H-101', 'PLOT', 'AVAILABLE', 1200, 'EAST', 2400000, 0, ?, ?, ?, ?)`
  ).run(propA1, orgA, projA1, now, now, now, now);
  db.prepare(
    `INSERT INTO properties (id, organization_id, project_id, property_number, property_type, status, area_sqft, facing, price, is_archived, last_verified_at, published_at, created_at, updated_at)
     VALUES (?, ?, ?, 'H-202', 'APARTMENT', 'AVAILABLE', 1450, 'NORTH', 5200000, 0, ?, ?, ?, ?)`
  ).run(propA2, orgA, projA2, now, now, now, now);

  const cust1 = `cust_${crypto.randomUUID().slice(0, 10)}`;
  const cust2 = `cust_${crypto.randomUUID().slice(0, 10)}`;
  const histCust = `cust_${crypto.randomUUID().slice(0, 10)}`;
  const cust1Email = `priya.${cust1.slice(-5)}@example.com`;
  const cust2Email = `arjun.${cust2.slice(-5)}@example.com`;
  const histEmail = `ravi.${histCust.slice(-5)}@example.com`;

  db.prepare(`INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at) VALUES (?, ?, 'Priya Nair', 'priya nair', 'Chennai', 'ACTIVE', 'VERIFIED', ?, ?)`).run(cust1, orgA, now, now);
  db.prepare(`INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at) VALUES (?, ?, 'Arjun Das', 'arjun das', 'Chennai', 'ACTIVE', 'VERIFIED', ?, ?)`).run(cust2, orgA, now, now);
  db.prepare(`INSERT INTO customers (id, organization_id, customer_name, normalized_name, city, customer_status, verification_status, created_at, updated_at) VALUES (?, ?, 'Ravi Historical', 'ravi historical', 'Madurai', 'ACTIVE', 'VERIFIED', ?, ?)`).run(histCust, orgA, now, now);

  db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'EMAIL', ?, ?, 1, ?)`).run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, cust1Email, cust1Email, now);
  db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'PHONE', '+919876543210', '+919876543210', 0, ?)`).run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgA, cust1, now);
  db.prepare(`INSERT INTO customer_contacts (id, organization_id, customer_id, contact_type, raw_value, normalized_value, is_primary, created_at) VALUES (?, ?, ?, 'EMAIL', ?, ?, 1, ?)`).run(`ct_${crypto.randomUUID().slice(0, 8)}`, orgA, histCust, histEmail, histEmail, now);

  const ctxA = makeStaffCtx(orgA, ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write']);
  const ctxB = makeStaffCtx(orgB, ['org:read', 'org:manage', 'projects:read', 'projects:write', 'properties:read', 'properties:write']);

  // 3. Permanent relationship creation & token hashing (plaintext NEVER stored in DB)
  const prov1 = await relationshipSpaceService.ensureRelationshipSpace(ctxA, { customerId: cust1 });
  assert(prov1.created === true && Boolean(prov1.opaqueToken) && Boolean(prov1.relationshipPath), 'Provisioning creates permanent relationship space and returns one-time opaque URL');
  assert(!prov1.opaqueToken!.includes(cust1) && !prov1.opaqueToken!.includes('9876543210'), 'Opaque URL token leaks zero customer IDs or phone numbers');

  const storedTokRow = db.prepare(`SELECT token_hash FROM relationship_space_tokens WHERE relationship_space_id = ?`).get(prov1.space.id) as { token_hash: string };
  assert(storedTokRow.token_hash === hashRelationshipToken(prov1.opaqueToken!) && storedTokRow.token_hash !== prov1.opaqueToken, 'Only SHA-256 token hash is persisted in database');

  // Re-provisioning returns existing permanent space (no duplicate identity)
  const prov1Again = await relationshipSpaceService.ensureRelationshipSpace(ctxA, { customerId: cust1 });
  assert(prov1Again.created === false && prov1Again.space.id === prov1.space.id && prov1Again.opaqueToken === null, 'Repeated provisioning preserves single permanent relationship identity without duplicating URL');

  // 4. Booking transition to BOOKED + multiple purchases + duplicate booking idempotency
  const book1 = await relationshipSpaceService.handleBookingConfirmedEvent(ctxA, {
    customerId: cust1,
    projectId: projA1,
    propertyId: propA1,
    bookingRef: 'bk_1',
  });
  assert(book1.duplicateEvent === false && book1.space.id === prov1.space.id, 'First booking links to existing permanent relationship space');

  // Duplicate BOOKED event for same property+customer is idempotent
  const book1Dup = await relationshipSpaceService.handleBookingConfirmedEvent(ctxA, {
    customerId: cust1,
    projectId: projA1,
    propertyId: propA1,
    bookingRef: 'bk_1',
  });
  assert(book1Dup.duplicateEvent === true && book1Dup.space.id === prov1.space.id, 'Duplicate BOOKED event is ignored idempotently without creating duplicate URL');

  // Second purchase/booking in a DIFFERENT project via live updateInventoryStatusWithHistory hook
  await intelligenceRepository.updateInventoryStatusWithHistory(ctxA, propA2, {
    newStatus: 'BOOKED',
    newPrice: 5200000,
    ownerCustomerId: cust1,
    reason: 'Second booking confirmation',
  });
  const spaceAfter2 = await relationshipSpaceService.getSpaceForCustomer(ctxA, cust1);
  assert(spaceAfter2 !== null && spaceAfter2.space.id === prov1.space.id && spaceAfter2.tokens.length === 1, 'Multiple purchases across different projects share the same permanent relationship space and stable URL');

  // 5. Public DTO privacy & multi-device access
  const pubDevice1 = await relationshipSpaceService.resolvePublicSpaceByToken(prov1.opaqueToken!, {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)',
    ip: '10.0.0.1',
  });
  const pubDevice2 = await relationshipSpaceService.resolvePublicSpaceByToken(prov1.opaqueToken!, {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126',
    ip: '10.0.0.2',
  });
  const pubJson = JSON.stringify(pubDevice1);
  assert(pubDevice1.requiresVerification === true && pubDevice1.greetingName === 'Priya', 'Public DTO returns safe greeting and requiresVerification=true');
  assert(!pubJson.includes(cust1) && !pubJson.includes(cust1Email) && !pubJson.includes('9876543210') && !pubJson.includes('5200000'), 'Public DTO leaks zero customer IDs, emails, phone numbers, or purchase amounts');
  assert(pubDevice2.organization.displayName === 'Horizon Estates', 'Multiple devices can access the same permanent relationship URL');

  const eventsAfterDevices = (await relationshipSpaceService.getSpaceForCustomer(ctxA, cust1))!.events;
  const distinctDeviceFps = new Set(eventsAfterDevices.filter(e => e.eventType === 'PUBLIC_ACCESSED').map(e => e.deviceFingerprint));
  assert(distinctDeviceFps.size >= 2, 'Multi-device accesses are tracked with distinct hashed device fingerprints');

  // 6. Verified Relationship Space: authentication enforcement + INTERNAL_NOTE stripping
  let unauthBlocked = false;
  try {
    await relationshipSpaceService.resolveVerifiedSpaceByToken(prov1.opaqueToken!, '');
  } catch (err: any) {
    unauthBlocked = err?.statusCode === 401;
  }
  assert(unauthBlocked, 'Possession of URL alone is rejected with 401 for verified workspace');

  // Register portal accounts for cust1 and cust2 in orgA
  const reg1 = await portalAuthService.registerCustomer(slugA, { email: cust1Email, password: 'PortalPass#2026!', displayName: 'Priya Nair' });
  const reg2 = await portalAuthService.registerCustomer(slugA, { email: cust2Email, password: 'PortalPass#2026!', displayName: 'Arjun Das' });
  // Ensure portal_customer_accounts link directly to cust1 and cust2
  db.prepare(`UPDATE portal_customer_accounts SET customer_id = ? WHERE organization_id = ? AND email = ?`).run(cust1, orgA, cust1Email);
  db.prepare(`UPDATE portal_customer_accounts SET customer_id = ? WHERE organization_id = ? AND email = ?`).run(cust2, orgA, cust2Email);
  const login1 = await portalAuthService.loginCustomer(slugA, { email: cust1Email, password: 'PortalPass#2026!' });
  const login2 = await portalAuthService.loginCustomer(slugA, { email: cust2Email, password: 'PortalPass#2026!' });

  // Wrong customer's Portal JWT is blocked (403)
  let wrongCustBlocked = false;
  try {
    await relationshipSpaceService.resolveVerifiedSpaceByToken(prov1.opaqueToken!, login2.token);
  } catch (err: any) {
    wrongCustBlocked = err?.statusCode === 403;
  }
  assert(wrongCustBlocked && Boolean(reg1) && Boolean(reg2), 'Another customer cannot access Priya relationship space even with valid portal JWT (403)');

  // Seed a PUBLIC message and an INTERNAL_NOTE for cust1
  const convId = `conv_${crypto.randomUUID().slice(0, 10)}`;
  db.prepare(
    `INSERT INTO connect_conversations (id, organization_id, customer_id, subject, channel_type, status, priority, created_at, updated_at)
     VALUES (?, ?, ?, 'Booking Welcome', 'PORTAL_CHAT', 'OPEN', 'NORMAL', ?, ?)`
  ).run(convId, orgA, cust1, now, now);
  db.prepare(
    `INSERT INTO connect_messages (id, organization_id, conversation_id, sender_type, sender_id, visibility, body_text, created_at)
     VALUES (?, ?, ?, 'STAFF', 'staff_1', 'PUBLIC', 'Welcome to Horizon Park! Your booking is confirmed.', ?)`
  ).run(`msg_${crypto.randomUUID().slice(0, 8)}`, orgA, convId, now);
  db.prepare(
    `INSERT INTO connect_messages (id, organization_id, conversation_id, sender_type, sender_id, visibility, body_text, created_at)
     VALUES (?, ?, ?, 'STAFF', 'staff_1', 'INTERNAL_NOTE', 'CONFIDENTIAL INTERNAL MARGIN 22% DO NOT SHARE', ?)`
  ).run(`msg_${crypto.randomUUID().slice(0, 8)}`, orgA, convId, now);

  const verifiedWs = await relationshipSpaceService.resolveVerifiedSpaceByToken(prov1.opaqueToken!, login1.token);
  const verifiedJson = JSON.stringify(verifiedWs);
  assert(verifiedWs.profile.displayName === 'Priya Nair' && verifiedWs.purchasesAndBookings.length >= 1, 'Verified customer accesses their bookings and profile');
  assert(verifiedWs.communicationHistory.some(m => m.bodyText.includes('Welcome to Horizon Park')), 'Verified space includes PUBLIC team messages');
  assert(!verifiedJson.includes('CONFIDENTIAL INTERNAL MARGIN'), 'Verified space strictly strips INTERNAL_NOTE messages');

  // 7. Token rotation & revocation
  const rotated = await relationshipSpaceService.rotateToken(ctxA, cust1, 'Security rotation test');
  assert(rotated.space.activeTokenVersion === 2 && rotated.opaqueToken !== prov1.opaqueToken, 'Token rotation increments version and issues new opaque token');

  let oldTokenBlocked = false;
  try {
    await relationshipSpaceService.resolvePublicSpaceByToken(prov1.opaqueToken!);
  } catch (err: any) {
    oldTokenBlocked = err?.statusCode === 404;
  }
  assert(oldTokenBlocked, 'Rotated old URL token is immediately rejected (404)');
  const rotatedOk = await relationshipSpaceService.resolvePublicSpaceByToken(rotated.opaqueToken);
  assert(rotatedOk.greetingName === 'Priya', 'New rotated URL resolves cleanly');

  await relationshipSpaceService.revokeToken(ctxA, cust1, 'Customer requested link disable');
  let revokedBlocked = false;
  try {
    await relationshipSpaceService.resolvePublicSpaceByToken(rotated.opaqueToken);
  } catch (err: any) {
    revokedBlocked = err?.statusCode === 404;
  }
  assert(revokedBlocked, 'Revoked URL token is immediately rejected (404)');

  // 8. Historical customer onboarding with strict consent enforcement
  const onboardNoConsent = await relationshipSpaceService.onboardHistoricalCustomer(ctxA, histCust);
  assert(onboardNoConsent.spaceCreated === true && onboardNoConsent.notification.status === 'BLOCKED_NO_CONSENT', 'Historical customer onboarding blocks silent outbound contact when consent is missing');

  db.prepare(
    `INSERT INTO customer_comm_consents (id, organization_id, customer_id, channel_type, consent_status, updated_at, created_at)
     VALUES (?, ?, ?, 'EMAIL', 'OPTED_IN', ?, ?)`
  ).run(`con_${crypto.randomUUID().slice(0, 8)}`, orgA, histCust, now, now);

  const onboardWithConsent = await relationshipSpaceService.onboardHistoricalCustomer(ctxA, histCust);
  assert(onboardWithConsent.spaceCreated === false && onboardWithConsent.space.id === onboardNoConsent.space.id && onboardWithConsent.notification.status === 'PREPARED_DRAFT', 'Historical customer with explicit consent preserves existing space and prepares authorized notification draft');

  // 9. Tenant isolation (Org B cannot inspect or provision Org A's customer)
  const orgBRead = await relationshipSpaceService.getSpaceForCustomer(ctxB, cust1);
  assert(orgBRead === null, 'Cross-tenant relationship lookup returns null');
  let orgBProvBlocked = false;
  try {
    await relationshipSpaceService.ensureRelationshipSpace(ctxB, { customerId: cust1 });
  } catch (err: any) {
    orgBProvBlocked = err?.statusCode === 404;
  }
  assert(orgBProvBlocked, 'Cross-tenant relationship provisioning is blocked (404)');
}
