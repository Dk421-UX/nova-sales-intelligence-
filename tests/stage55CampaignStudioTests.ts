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
import { retentionRouter } from '../server/routes/retentionApi.ts';
import { saasRouter } from '../server/routes/saasApi.ts';
import { aiBiRepository } from '../server/repositories/aiBiRepository.ts';
import { campaignStudioRepository } from '../server/repositories/campaignStudioRepository.ts';
import {
  DEFAULT_CAMPAIGN_POLICY,
  assertValidCampaignTransition,
  canTransitionCampaignStatus,
  evaluateCampaignAudience,
  extractTemplateVariables,
  renderPersonalizedTemplate,
  validateCampaignForApproval,
} from '../server/services/campaigns/campaignStudioEngine.ts';
import { TenantContext, TenantDomainError } from '../server/services/tenant/types.ts';

type AssertFn = (condition: boolean, message: string) => void;

export async function runStage55CampaignStudioTests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 30: Stage 5.5 Intelligent Campaign Studio (Acceptance Suite) ---');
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

  // 1. Lifecycle state machine transitions
  assert(
    canTransitionCampaignStatus('DRAFT', 'AUDIENCE_CONFIGURED') &&
      canTransitionCampaignStatus('PENDING_APPROVAL', 'APPROVED') &&
      canTransitionCampaignStatus('APPROVED', 'READY_FOR_EXECUTION') &&
      !canTransitionCampaignStatus('DRAFT', 'READY_FOR_EXECUTION') &&
      !canTransitionCampaignStatus('ARCHIVED', 'DRAFT'),
    'Campaign lifecycle state machine allows valid transitions and blocks invalid jumps'
  );
  let invalidTransThrew = false;
  try {
    assertValidCampaignTransition('DRAFT', 'APPROVED');
  } catch (err) {
    invalidTransThrew = err instanceof TenantDomainError && err.statusCode === 409 && err.code === 'INVALID_CAMPAIGN_TRANSITION';
  }
  assert(invalidTransThrew, 'assertValidCampaignTransition throws HTTP 409 INVALID_CAMPAIGN_TRANSITION on illegal jump');

  // 2. Audience eligibility: channel-specific consent, opt-out, expired consent, invalid/missing contacts, duplicate dedupe
  const nowMs = Date.UTC(2026, 6, 15, 10, 0, 0);
  const audEval = evaluateCampaignAudience({
    channelType: 'WHATSAPP_OFFICIAL',
    nowMs,
    candidates: [
      {
        customerId: 'c_ok',
        customerName: 'Arjun Kumar',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        contacts: [{ contactType: 'PHONE', rawValue: '+91 98401 11223', normalizedValue: '+919840111223' }],
        channelConsent: { status: 'OPTED_IN', updatedAt: new Date(nowMs - 86400_000).toISOString() },
      },
      {
        customerId: 'c_dup',
        customerName: 'Arjun Duplicate',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        contacts: [{ contactType: 'PHONE', rawValue: '9840111223', normalizedValue: '9840111223' }],
        channelConsent: { status: 'OPTED_IN', updatedAt: new Date(nowMs - 86400_000).toISOString() },
      },
      {
        customerId: 'c_optout',
        customerName: 'Priya OptOut',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        contacts: [{ contactType: 'PHONE', rawValue: '9840222334', normalizedValue: '9840222334' }],
        channelConsent: { status: 'OPTED_OUT', updatedAt: new Date(nowMs - 3600_000).toISOString() },
      },
      {
        customerId: 'c_unspec',
        customerName: 'Karthik Unspecified',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        contacts: [{ contactType: 'PHONE', rawValue: '9840333445', normalizedValue: '9840333445' }],
        channelConsent: null,
      },
      {
        customerId: 'c_expired',
        customerName: 'Meena Expired',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        contacts: [{ contactType: 'PHONE', rawValue: '9840444556', normalizedValue: '9840444556' }],
        channelConsent: { status: 'OPTED_IN', expiresAt: new Date(nowMs - 3600_000).toISOString() },
      },
      {
        customerId: 'c_email_only',
        customerName: 'Suresh EmailOnly',
        city: 'Chennai',
        lifecycleStage: 'ACTIVE_CUSTOMER',
        customerStatus: 'ACTIVE',
        inclusionReasons: ['Matched segment'],
        supportingSources: ['Segment:1'],
        // Has email but NO phone — WhatsApp channel must NEVER silently switch to email!
        contacts: [{ contactType: 'EMAIL', rawValue: 'suresh@example.test', normalizedValue: 'suresh@example.test' }],
        channelConsent: { status: 'OPTED_IN', updatedAt: new Date(nowMs - 86400_000).toISOString() },
      },
    ],
  });
  assert(
    audEval.totalMatchedCrm === 6 &&
      audEval.eligibleCount === 1 &&
      audEval.optedOutCount === 1 &&
      audEval.unspecifiedConsentCount === 1 &&
      audEval.expiredConsentCount === 1 &&
      audEval.invalidContactCount === 1 &&
      audEval.duplicateContactCount === 1 &&
      Boolean(audEval.members.find(m => m.customerId === 'c_ok')?.eligible) &&
      Boolean(audEval.members.find(m => m.customerId === 'c_email_only')?.exclusionCodes.includes('CONTACT_MISSING')),
    'Audience engine enforces opt-in, excludes opt-out/unspecified/expired/duplicate contacts, and never silently switches channels'
  );

  // 3. Personalization engine: verified vars, missing-field review flag, unknown variable & template injection guard
  const varSafety = extractTemplateVariables('Hello {{customer_name}}, {{bad_var}} ${process.exit(1)} <script>alert(1)</script>');
  assert(
    varSafety.hasUnsafeSyntax === true && varSafety.unknownVariables.includes('bad_var'),
    'Template parser detects unsafe script/expression injection and unknown variables'
  );
  const rendered = renderPersonalizedTemplate({
    bodyTemplate: 'Hello {{customer_name}}, update on {{project_name}} by {{organization_name}}. Contact {{relationship_owner}}.',
    values: { customer_name: 'Arjun Kumar', organization_name: 'Acme Realty', project_name: null },
  });
  assert(
    rendered.renderedBody.includes('Arjun Kumar') &&
      rendered.renderedBody.includes('our customer relationship team') &&
      rendered.missingVariables.includes('project_name') &&
      rendered.requiresHumanReview === true,
    'Personalization renders verified fields, uses safe fallbacks, and flags missing fields without fabricating data'
  );

  // 4. Deterministic validation: ungrounded claims blocked, Tamil warning raised
  const blockedVal = validateCampaignForApproval({
    objective: 'Announce new phase',
    campaignType: 'NEW_PROJECT_ANNOUNCEMENT',
    primaryChannel: 'WHATSAPP_OFFICIAL',
    channelConfigured: true,
    hasAudienceSnapshot: true,
    eligibleCount: 5,
    optedOutInEligibleCount: 0,
    unspecifiedConsentInEligibleCount: 0,
    duplicateContactsInEligibleCount: 0,
    bodyTemplate: 'Hello {{customer_name}}, get 25% discount and guaranteed returns! Reply STOP to opt out.',
    languageCode: 'ta',
    approvedFactualNotes: null,
    policy: DEFAULT_CAMPAIGN_POLICY,
  });
  assert(
    blockedVal.status === 'BLOCKED' &&
      blockedVal.blockingIssues.some(i => i.code === 'UNGROUNDED_DISCOUNT') &&
      blockedVal.blockingIssues.some(i => i.code === 'UNGROUNDED_GUARANTEE') &&
      blockedVal.warnings.some(w => w.code === 'TAMIL_HUMAN_REVIEW_REQUIRED'),
    'Validation engine blocks ungrounded discount/guarantee claims and flags Tamil content for fluent human review'
  );

  // 5. Strict Stage 5.5 boundary: campaignStudioRouter must expose ZERO send/execute endpoints
  const registeredPaths = (campaignStudioRouter as any).stack
    .filter((l: any) => l.route?.path)
    .map((l: any) => String(l.route.path));
  assert(
    registeredPaths.every((p: string) => !/send|execute|dispatch/i.test(p)),
    'Strict Stage 5.5 boundary verified: campaignStudioRouter has zero message sending or dispatch routes'
  );

  // 6. Full HTTP API End-to-End Acceptance: Audience -> Snapshot -> Personalization -> Groq -> Templates -> Validation -> Approval -> Cross-Tenant Isolation
  const app = express();
  app.use(express.json());
  app.use('/api/saas', saasRouter);
  app.use('/api/crm/customers', customerRouter);
  app.use('/api/crm/retention', retentionRouter);
  app.use('/api/crm/communications', communicationRouter);
  app.use('/api/crm/campaign-studio', campaignStudioRouter);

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
          companyName: `Stage55 Alpha Homes ${suffix}`,
          account: { displayName: 'Alpha Creator', email: `s55.a.${suffix}@alpha.test`, password: 'StrongPassword123!' },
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
          companyName: `Stage55 Beta Estates ${suffix}`,
          account: { displayName: 'Beta Owner', email: `s55.b.${suffix}@beta.test`, password: 'StrongPassword123!' },
        }),
      })
    ).json()) as any;
    const tokenB = orgBData.token as string;
    const orgBId = orgBData.organization.id as string;

    const headersA = { Authorization: `Bearer ${tokenA}`, 'X-Organization-Id': orgAId, 'Content-Type': 'application/json' };
    const headersB = { Authorization: `Bearer ${tokenB}`, 'X-Organization-Id': orgBId, 'Content-Type': 'application/json' };

    // Create 2 customers in Org A: C1 opted-in with phone, C2 opted-out with phone
    const c1 = ((await (await fetch(`${base}/api/crm/customers`, { method: 'POST', headers: headersA, body: JSON.stringify({ customerName: 'Lakshmi Narayanan', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '+919840555666', isPrimary: true }] }) })).json()) as any).customer;
    const c2 = ((await (await fetch(`${base}/api/crm/customers`, { method: 'POST', headers: headersA, body: JSON.stringify({ customerName: 'Vikram OptOut', city: 'Chennai', contacts: [{ contactType: 'PHONE', value: '+919840777888', isPrimary: true }] }) })).json()) as any).customer;

    await fetch(`${base}/api/crm/communications/consents/${c1.id}`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_IN', consentSource: 'WEBSITE_FORM' }),
    });
    await fetch(`${base}/api/crm/communications/consents/${c2.id}`, {
      method: 'PUT',
      headers: headersA,
      body: JSON.stringify({ channelType: 'WHATSAPP_OFFICIAL', consentStatus: 'OPTED_OUT', consentSource: 'STOP_REPLY' }),
    });

    // Saved CRM segment in Org A (Chennai customers)
    const segRes = (await (
      await fetch(`${base}/api/crm/retention/segments`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          name: 'Chennai Prospects',
          logicOperator: 'AND',
          conditions: [{ field: 'city', operator: 'eq', value: 'Chennai' }],
        }),
      })
    ).json()) as any;
    const segId = segRes.segment.id as string;

    // Template Library: create v1 -> edit to v2 -> duplicate -> archive copy
    const tpl1 = ((await (
      await fetch(`${base}/api/crm/campaign-studio/templates`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          channelType: 'WHATSAPP_OFFICIAL',
          name: 'Verified Project Update',
          languageCode: 'en',
          bodyTemplate: 'Hello {{customer_name}}, verified update from {{organization_name}}. Reply STOP to opt out.',
        }),
      })
    ).json()) as any).template;
    assert(tpl1.currentVersion === 1, 'Versioned template created at v1');

    const tpl1v2 = ((await (
      await fetch(`${base}/api/crm/campaign-studio/templates/${tpl1.id}`, {
        method: 'PATCH',
        headers: headersA,
        body: JSON.stringify({
          bodyTemplate: 'Hello {{customer_name}}, here is the latest verified update from {{organization_name}}. Contact {{relationship_owner}}. Reply STOP to opt out.',
          changeNote: 'Added relationship owner fallback',
        }),
      })
    ).json()) as any).template;
    assert(tpl1v2.currentVersion === 2 && tpl1v2.versionsCount === 2, 'Template edit increments version to v2 and preserves v1 history');

    const tplCopy = ((await (
      await fetch(`${base}/api/crm/campaign-studio/templates/${tpl1.id}/duplicate`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ name: 'Verified Project Update Copy' }),
      })
    ).json()) as any).template;
    assert(Boolean(tplCopy?.id) && tplCopy.id !== tpl1.id, 'Template duplication creates independent template');

    // Create campaign -> save immutable audience snapshot using saved segment
    const camp = ((await (
      await fetch(`${base}/api/crm/campaign-studio/campaigns`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          name: 'Chennai Verified Launch Update',
          objective: 'Share verified project update with opted-in Chennai contacts',
          campaignType: 'NEW_PROJECT_ANNOUNCEMENT',
          primaryChannel: 'WHATSAPP_OFFICIAL',
          templateId: tpl1.id,
          templateVersion: 2,
          bodyTemplate: tpl1v2.body_template,
        }),
      })
    ).json()) as any).campaign;
    assert(camp.status === 'DRAFT', 'New studio campaign starts in DRAFT status');

    const snapData = (await (
      await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/audience-snapshot`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ criteria: { segmentId: segId } }),
      })
    ).json()) as any;
    assert(
      snapData.snapshot.total_matched_crm === 2 &&
        snapData.snapshot.eligible_count === 1 &&
        snapData.snapshot.opted_out_count === 1 &&
        snapData.campaign.status === 'AUDIENCE_CONFIGURED',
      'Immutable audience snapshot integrates saved segment, allows opted-in C1, excludes opted-out C2, and advances to AUDIENCE_CONFIGURED'
    );

    // Customer personalization preview
    const prevData = (await (
      await fetch(`${base}/api/crm/campaign-studio/personalization/preview`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ campaignId: camp.id }),
      })
    ).json()) as any;
    assert(
      prevData.previews.length === 1 && prevData.previews[0].preview.renderedBody.includes('Lakshmi Narayanan'),
      'Customer-specific personalization preview resolves verified Customer 360 identity accurately'
    );

    // Groq Content Studio: when disabled -> preserves draft, returns clear error, never fabricates!
    const groqDisabled = (await (
      await fetch(`${base}/api/crm/campaign-studio/content/generate`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({ campaignId: camp.id, action: 'DRAFT', existingBody: tpl1v2.body_template }),
      })
    ).json()) as any;
    assert(
      groqDisabled.generated === false &&
        groqDisabled.preserveExistingDraft === true &&
        groqDisabled.errorCode === 'GROQ_NOT_ENABLED',
      'Groq Content Studio preserves existing draft and returns clear error when external AI is disabled'
    );

    // Groq Content Studio: mocked Groq success + mocked 429 failure preservation
    const ctxCreatorA: TenantContext = Object.freeze({
      organizationId: orgAId,
      membershipId: crypto.randomUUID(),
      userId: orgAData.user.id,
      roleKeys: Object.freeze(['OWNER']),
      permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'properties:write']),
      membershipVersion: 1,
      requestId: crypto.randomUUID(),
      source: 'staff' as const,
    });
    await aiBiRepository.updateAiSettings(ctxCreatorA, {
      providerType: 'groq',
      modelName: 'llama-3.3-70b-versatile',
      externalAiEnabled: true,
    });
    const prevGroqKey = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'test-groq-55-secret';
    try {
      const groqOk = await campaignStudioRepository.generateContentWithGroq(ctxCreatorA, {
        campaignId: camp.id,
        action: 'TRANSLATE_TAMIL_ENGLISH',
        languageCode: 'ta',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      'SUBJECT: புதிய திட்ட அறிவிப்பு\nBODY:\nவணக்கம் {{customer_name}}, {{organization_name}} சார்பாக அதிகாரப்பூர்வ தகவல். நிறுத்த STOP என பதிலளிக்கவும்.',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )) as any,
      });
      assert(
        groqOk.generated === true &&
          groqOk.bodySuggestion!.includes('{{customer_name}}') &&
          Boolean(groqOk.languageReviewNotice),
        'Groq Content Studio produces grounded Tamil variant preserving placeholders and requiring fluent human review'
      );

      const groq429 = await campaignStudioRepository.generateContentWithGroq(ctxCreatorA, {
        campaignId: camp.id,
        action: 'REWRITE',
        fetchImpl: (async () => new Response('rate limited', { status: 429 })) as any,
      });
      assert(
        groq429.generated === false &&
          groq429.preserveExistingDraft === true &&
          groq429.errorCode === 'PROVIDER_RATE_LIMITED',
        'Groq HTTP 429 preserves existing draft without fabricating fallback content'
      );
    } finally {
      if (prevGroqKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroqKey;
    }

    // Submit for approval -> self-approval blocked by default policy (two-person control!) -> second manager approves -> READY_FOR_EXECUTION
    const subRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ action: 'SUBMIT', reason: 'Ready for manager review' }),
    });
    assert(subRes.status === 200, 'Validated campaign submits cleanly to PENDING_APPROVAL');

    const selfApproveRes = await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, {
      method: 'POST',
      headers: headersA,
      body: JSON.stringify({ action: 'APPROVE', reason: 'Trying to self-approve' }),
    });
    assert(selfApproveRes.status === 403, 'Default organization policy blocks campaign creator from self-approving (HTTP 403)');

    // Second authorized manager approves cleanly
    const ctxApproverA: TenantContext = Object.freeze({
      organizationId: orgAId,
      membershipId: crypto.randomUUID(),
      userId: crypto.randomUUID(), // distinct approver user ID
      roleKeys: Object.freeze(['ADMIN']),
      permissions: Object.freeze(['org:read', 'org:manage', 'projects:read', 'properties:read', 'properties:write']),
      membershipVersion: 1,
      requestId: crypto.randomUUID(),
      source: 'staff' as const,
    });
    const approvedDet = await campaignStudioRepository.executeApprovalAction(ctxApproverA, camp.id, {
      action: 'APPROVE',
      reason: 'Verified consent snapshot and wording',
    });
    assert(approvedDet.campaign.status === 'APPROVED', 'Second authorized manager approves campaign cleanly');

    const readyDet = await campaignStudioRepository.executeApprovalAction(ctxApproverA, camp.id, {
      action: 'MARK_READY',
      reason: 'Prepared for Stage 5.6 execution',
    });
    assert(
      readyDet.campaign.status === 'READY_FOR_EXECUTION' && readyDet.approvalHistory.length >= 3,
      'Approved campaign transitions to READY_FOR_EXECUTION with complete auditable approval history'
    );

    // Overview analytics preparation reports planning metrics ONLY (zero fabricated delivery/revenue metrics)
    const ovData = (await (
      await fetch(`${base}/api/crm/campaign-studio/overview`, { headers: headersA })
    ).json()) as any;
    assert(
      ovData.planningMetrics.readyForExecutionCount === 1 &&
        ovData.planningMetrics.totalEligibleAudience === 1 &&
        ovData.planningMetrics.metricsNotice.includes('never fabricated') &&
        ovData.planningMetrics.sentCount === undefined &&
        ovData.planningMetrics.revenue === undefined,
      'Campaign Studio overview reports planning metrics only with zero fabricated delivery or revenue metrics'
    );

    // Cross-tenant security: Org B cannot read, validate, preview, or approve Org A campaign or templates
    const crossGet = await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}`, { headers: headersB });
    const crossApprove = await fetch(`${base}/api/crm/campaign-studio/campaigns/${camp.id}/approval`, {
      method: 'POST',
      headers: headersB,
      body: JSON.stringify({ action: 'ARCHIVE' }),
    });
    const crossTpls = (await (await fetch(`${base}/api/crm/campaign-studio/templates`, { headers: headersB })).json()) as any;
    assert(
      crossGet.status === 404 && crossApprove.status === 404 && crossTpls.templates.length === 0,
      'Cross-tenant isolation blocks Org B from reading, mutating, or viewing Org A campaigns and templates'
    );

    // Real NOVA read-only inventory & zero synthetic customer check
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
            `Real NOVA pilot baseline untouched (${projCount} projects, ${propCount} properties, ${custCount} customers preserved with zero synthetic customers added)`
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
