import crypto from 'crypto';
import { communicationRepository } from '../server/repositories/communicationRepository.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { retentionRepository } from '../server/repositories/retentionRepository.ts';
import {
  buildUnifiedRelationshipTimeline,
  classifyInactivityState,
  computeCustomerDataReliability,
} from '../server/services/customer/customer360Intelligence.ts';
import { buildImmutableTenantContext, PERMISSION_CATALOG } from '../server/services/tenant/index.ts';
import { onboardCompanyWorkspace } from '../server/services/tenant/saasAuthService.ts';
import type { TenantContext } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, testName: string, failureDetails?: unknown) => void;
const ALL_PERMS = PERMISSION_CATALOG.map(p => p.key);

function makeCtx(organizationId: string, userId: string): TenantContext {
  return buildImmutableTenantContext({
    organizationId,
    userId,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    roleKeys: ['OWNER', 'ADMIN'],
    permissions: ALL_PERMS,
  });
}

export async function runStage53Customer360Tests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 28: Stage 5.3 Customer 360, Provenance, Timeline, Inactivity, Preferences & Segment Consent ---');

  // 1. Pure domain unit tests: Profile Reliability (Completeness separated from Data Trust)
  const rel = computeCustomerDataReliability({
    customer: { id: 'c1', customer_name: 'Lakshmi Devi', city: 'Chennai', address: null, verification_status: 'UNVERIFIED' },
    contacts: [{ contact_type: 'PHONE', normalized_value: '+919840123456' }],
    provenance: [{ id: 'prov_1' }],
    qualityIssues: [{ status: 'OPEN', field_name: 'phone' }],
    preferences: null,
  });
  assert(
    rel.completenessScore > 0 &&
      rel.completenessScore < 100 &&
      rel.overallTrustStatus === 'CONFLICTING' &&
      rel.completenessNotice.toLowerCase().includes('does not prove factual accuracy') &&
      rel.attributeTrust.some(a => a.attribute === 'phone' && a.trustLevel === 'CONFLICTING'),
    'Profile reliability separates completeness score from data trust and flags conflicting attributes accurately'
  );

  // 2. Pure domain unit tests: Inactivity classification (NO_RECORDED vs NO_RECENT vs CONFIRMED)
  const noRec = classifyInactivityState({ customerStatus: 'ACTIVE', interactionTimestamps: [] });
  const noRecent = classifyInactivityState({
    customerStatus: 'ACTIVE',
    interactionTimestamps: ['2025-01-01T00:00:00.000Z'],
    inactivityDays: 60,
    nowMs: Date.parse('2026-01-01T00:00:00.000Z'),
  });
  const confirmed = classifyInactivityState({ customerStatus: 'INACTIVE', interactionTimestamps: [] });
  assert(
    noRec.classification === 'NO_RECORDED_INTERACTION' &&
      noRecent.classification === 'NO_RECENT_INTERACTION' &&
      confirmed.classification === 'CONFIRMED_INACTIVITY',
    'Lifecycle inactivity classifier distinguishes NO_RECORDED_INTERACTION, NO_RECENT_INTERACTION, and CONFIRMED_INACTIVITY'
  );

  // 3. Pure domain unit tests: Unified timeline deterministic ordering + missing timestamp handling + pagination
  const timeline = buildUnifiedRelationshipTimeline(
    {
      customer: { id: 'c1', customer_name: 'Lakshmi', created_at: '2026-01-01T00:00:00.000Z' },
      purchases: [{ id: 'p1', purchase_date: null, created_at: null, transaction_status: 'COMPLETED' }],
      enquiries: [],
      activities: [{ id: 'a1', title: 'Site Visit', activity_type: 'SITE_VISIT', occurred_at: '2026-03-01T00:00:00.000Z' }],
      followups: [],
      lifecycleEvents: [],
      communications: [],
      consents: [],
    },
    { offset: 0, limit: 2 }
  );
  assert(
    timeline.total === 3 &&
      timeline.events.length === 2 &&
      timeline.events[0].eventId === 'ev_act_a1' &&
      timeline.events[1].eventId === 'ev_cust_c1',
    'Unified timeline paginates deterministically with newest timestamp first and missing timestamps sorted safely last'
  );

  // 4. End-to-end Repository & Cross-Tenant Isolation Tests
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const orgA = await onboardCompanyWorkspace({
    account: { email: `c360-a-${suffix}@alpha.test`, password: 'StrongPassword#2026', displayName: 'C360 Owner A' },
    companyName: `C360 Alpha ${suffix}`,
    businessCategory: 'real_estate',
  });
  const orgB = await onboardCompanyWorkspace({
    account: { email: `c360-b-${suffix}@beta.test`, password: 'StrongPassword#2026', displayName: 'C360 Owner B' },
    companyName: `C360 Beta ${suffix}`,
    businessCategory: 'real_estate',
  });
  const ctxA = makeCtx(orgA.organization.id, orgA.user!.id);
  const ctxB = makeCtx(orgB.organization.id, orgB.user!.id);

  const { customer: custA } = await customerRepository.createCustomer(ctxA, {
    customerName: 'Sundar Rajan',
    city: 'Chennai',
    contacts: [
      { contactType: 'PHONE', value: '+919840123999', isPrimary: true },
      { contactType: 'EMAIL', value: `sundar.${suffix}@example.com`, isPrimary: true },
    ],
  });

  // Add multiple source-system identifiers reusing customer_aliases
  const id1 = await customerRepository.addSourceIdentifier(ctxA, custA.id, {
    aliasType: 'EXTERNAL_CODE',
    rawValue: 'TALLY-CUST-901',
    sourceSystem: 'Tally ERP',
    verificationStatus: 'SOURCE_BACKED',
  });
  const id2 = await customerRepository.addSourceIdentifier(ctxA, custA.id, {
    aliasType: 'ALTERNATE_NAME',
    rawValue: 'S. Rajan',
    sourceSystem: 'Legacy Excel',
    verificationStatus: 'UNVERIFIED',
  });
  assert(Boolean(id1?.id) && Boolean(id2?.id) && id1.source_system === 'Tally ERP', 'Multiple source-system identifiers stored via extended customer_aliases');

  // Upsert explicit customer preferences
  const pref = await customerRepository.upsertCustomerPreferences(ctxA, custA.id, {
    preferredCities: ['Chennai', 'Coimbatore'],
    budgetMin: 1500000,
    budgetMax: 3500000,
    preferredAreaMinSqft: 1200,
    preferredFacing: 'East',
    preferredChannel: 'WHATSAPP_OFFICIAL',
    preferenceSource: 'STAFF_RECORDED',
    notes: 'Prefers corner residential plots',
  });
  assert(
    pref.preferred_facing === 'East' && Number(pref.budget_max) === 3500000 && pref.preferred_cities.includes('Chennai'),
    'Explicit customer preferences persisted and retrieved cleanly'
  );

  // Record 2 purchases across 2 projects + channel consent to verify full Customer 360 aggregation
  await customerRepository.createPurchase(ctxA, {
    customerId: custA.id,
    projectNameRaw: 'Nova Diya Gardens',
    propertyNumberRaw: 'Plot 14',
    amount: 1800000,
    purchaseDate: '2025-05-10',
  });
  await customerRepository.createPurchase(ctxA, {
    customerId: custA.id,
    projectNameRaw: 'Nova Pinnacle',
    propertyNumberRaw: 'Plot 22',
    amount: 2200000,
    purchaseDate: '2026-01-12',
  });
  await communicationRepository.setCustomerConsent(ctxA, custA.id, {
    channelType: 'WHATSAPP_OFFICIAL',
    consentStatus: 'OPTED_IN',
    consentSource: 'WRITTEN_FORM',
  });

  const c360 = await customerRepository.getCustomer360(ctxA, custA.id);
  assert(
    Boolean(c360) &&
      c360!.aliases.length >= 2 &&
      c360!.preferences?.preferred_facing === 'East' &&
      c360!.consents.some((c: any) => c.channel_type === 'WHATSAPP_OFFICIAL' && c.consent_status === 'OPTED_IN') &&
      c360!.relationshipTimeline.total >= 4 &&
      c360!.relationshipInsights.some((i: any) => i.insightType === 'MULTI_TRANSACTION_CUSTOMER') &&
      c360!.relationshipInsights.some((i: any) => i.insightType === 'MULTI_PROJECT_RELATIONSHIP') &&
      !c360!.relationshipInsights.some((i: any) => i.insightType === 'MISSING_COMM_CONSENT'),
    'Customer 360 aggregates aliases, preferences, consents, unified timeline, and verified multi-transaction/multi-project insights'
  );

  // Segment preview with AND/OR + explicit consentSummary distinguishing CRM segment from marketing audience
  const { customer: custNoConsent } = await customerRepository.createCustomer(ctxA, {
    customerName: 'Revathi Balasubramanian',
    city: 'Chennai',
  });
  const segPreview = await retentionRepository.previewSegment(ctxA, {
    logicOperator: 'OR',
    conditions: [
      { field: 'city', operator: 'eq', value: 'Chennai' },
      { field: 'min_purchases', operator: 'gte', value: 2 },
    ],
  });
  assert(
    segPreview.memberCount >= 2 &&
      segPreview.consentSummary.optedIn === 1 &&
      segPreview.consentSummary.unspecified >= 1 &&
      segPreview.consentSummary.notice.toLowerCase().includes('does not grant marketing permission'),
    'Segment preview evaluates OR rules and returns explicit consentSummary separating CRM segment from marketing audience'
  );
  void custNoConsent;

  // Cross-tenant isolation on Customer 360, identifiers, and preferences
  const crossProfile = await customerRepository.getCustomer360(ctxB, custA.id);
  let crossIdBlocked = false;
  let crossPrefBlocked = false;
  try {
    await customerRepository.addSourceIdentifier(ctxB, custA.id, { aliasType: 'EXTERNAL_CODE', rawValue: 'INJECTED' });
  } catch (err: any) {
    crossIdBlocked = err?.statusCode === 404;
  }
  try {
    await customerRepository.upsertCustomerPreferences(ctxB, custA.id, { preferredFacing: 'West' });
  } catch (err: any) {
    crossPrefBlocked = err?.statusCode === 404;
  }
  assert(
    crossProfile === null && crossIdBlocked && crossPrefBlocked,
    'Cross-tenant isolation: Org B cannot read Org A Customer 360 or modify Org A source identifiers or preferences'
  );
}
