import crypto from 'crypto';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { communicationRepository } from '../server/repositories/communicationRepository.ts';
import {
  dispatchChannelMessage,
  isChannelLiveConfigured,
} from '../server/services/communications/channelAdapters.ts';
import { generateGroundedPersonalizedMessage } from '../server/services/communications/personalizer.ts';
import { answerBusinessQuestion } from '../server/services/aiBi/orchestrator.ts';
import { onboardCompanyWorkspace } from '../server/services/tenant/saasAuthService.ts';
import { buildImmutableTenantContext, PERMISSION_CATALOG } from '../server/services/tenant/index.ts';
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

export async function runNovaOperatingSystemTests(assert: AssertFn) {
  console.log('\n--- TEST GROUP 25: Project NOVA Operating System, Customer Edit & Personalized Communications ---');

  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const novaOrg = await onboardCompanyWorkspace({
    account: {
      email: `nova-os-owner-${suffix}@novalifespace.in`,
      password: 'NovaOsTestPassword#2026',
      displayName: 'NOVA OS Owner',
    },
    companyName: `NOVA OS Test ${suffix}`,
    businessCategory: 'real_estate',
  });
  const otherOrg = await onboardCompanyWorkspace({
    account: {
      email: `other-os-owner-${suffix}@viyaan-test.ai`,
      password: 'OtherOsTestPassword#2026',
      displayName: 'Other Org Owner',
    },
    companyName: `Other Tenant ${suffix}`,
    businessCategory: 'real_estate',
  });

  const novaCtx = makeCtx(novaOrg.organization.id, novaOrg.user!.id);
  const otherCtx = makeCtx(otherOrg.organization.id, otherOrg.user!.id);

  // 1. Customer Edit, Archive & Restore + Cross-Org Isolation
  const { customer: created } = await customerRepository.createCustomer(novaCtx, {
    customerName: 'Arjun Subramanian',
    city: 'Chennai',
    state: 'Tamil Nadu',
    notes: 'Interested in gated plots',
    contacts: [
      { contactType: 'PHONE', value: '+919840112233', isPrimary: true },
      { contactType: 'EMAIL', value: `arjun.${suffix}@example.com`, isPrimary: true },
    ],
  });

  const updated = await customerRepository.updateCustomer(novaCtx, created.id, {
    customerName: 'Arjun S. Iyer',
    city: 'Coimbatore',
    notes: 'Updated site visit preference',
    verificationStatus: 'VERIFIED',
  });
  assert(
    updated.customer_name === 'Arjun S. Iyer' &&
      updated.first_name === 'Arjun' &&
      updated.last_name === 'S. Iyer' &&
      updated.city === 'Coimbatore' &&
      updated.verification_status === 'VERIFIED',
    'Customer edit updates name, split first/last name, city, and verification status'
  );

  const archived = await customerRepository.updateCustomer(novaCtx, created.id, { customerStatus: 'ARCHIVED' });
  assert(archived.customer_status === 'ARCHIVED', 'Customer archive sets customer_status to ARCHIVED without deleting data');

  const restored = await customerRepository.updateCustomer(novaCtx, created.id, { customerStatus: 'ACTIVE' });
  assert(restored.customer_status === 'ACTIVE', 'Customer restore returns customer_status to ACTIVE');

  let crossOrgEditBlocked = false;
  try {
    await customerRepository.updateCustomer(otherCtx, created.id, { city: 'Injected' });
  } catch (err: any) {
    crossOrgEditBlocked = err?.statusCode === 404 || err?.code === 'CUSTOMER_NOT_FOUND';
  }
  assert(crossOrgEditBlocked, 'Cross-organization customer update is rejected with 404 CUSTOMER_NOT_FOUND');

  // 2. Grounded Personalizer Unit Tests
  const grounded = generateGroundedPersonalizedMessage({
    companyName: 'NOVA Life Space',
    customerName: 'Arjun S. Iyer',
    previousProjects: ['Nova Diya Gardens'],
    purchaseCount: 1,
    targetProjectName: 'Nova Pinnacle',
    targetProjectLocation: 'Coimbatore',
    purpose: 'NEW_PROJECT_ANNOUNCEMENT',
  });
  assert(
    grounded.body.includes('Arjun') &&
      grounded.body.includes('Nova Diya Gardens') &&
      grounded.body.includes('Nova Pinnacle') &&
      grounded.body.includes('STOP') &&
      !/discount|%\s*off|guaranteed return/i.test(grounded.body),
    'Grounded personalizer uses verified history, includes opt-out notice, and never invents discounts or guarantees'
  );

  const templated = generateGroundedPersonalizedMessage({
    companyName: 'NOVA Life Space',
    customerName: 'Arjun S. Iyer',
    previousProjects: ['Nova Diya Gardens'],
    purchaseCount: 1,
    targetProjectName: 'Nova Pinnacle',
    targetProjectLocation: 'Coimbatore',
    templateSubject: 'Hello {{first_name}} from {{company_name}}',
    templateBody: 'Dear {{customer_name}}, thank you for {{previous_project}}. Explore {{target_project}} in {{target_location}}.',
    purpose: 'PROJECT_UPDATE',
  });
  assert(
    templated.subject === 'Hello Arjun from NOVA Life Space' &&
      templated.body.includes('Nova Diya Gardens') &&
      templated.body.includes('Nova Pinnacle in Coimbatore'),
    'Template personalizer safely interpolates verified placeholders only'
  );

  // 3. Official Channel Adapters Unit Tests (No live network calls; injectable fetchImpl)
  const prevWaToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const prevWaPhone = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const prevEmailRelay = process.env.EMAIL_RELAY_URL;
  const prevEmailFrom = process.env.EMAIL_FROM_ADDRESS;
  try {
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    delete process.env.EMAIL_RELAY_URL;
    delete process.env.EMAIL_FROM_ADDRESS;

    const disabledRes = await dispatchChannelMessage({
      channel: { channelType: 'WHATSAPP_OFFICIAL', isEnabled: false, senderIdentifier: '12345' },
      recipientAddress: '+919840112233',
      bodyText: 'Test',
    });
    assert(!disabledRes.sent && disabledRes.errorCode === 'CHANNEL_DISABLED', 'Disabled channel refuses dispatch cleanly');

    const uncfgWa = await dispatchChannelMessage({
      channel: { channelType: 'WHATSAPP_OFFICIAL', isEnabled: true, senderIdentifier: '12345' },
      recipientAddress: '+919840112233',
      bodyText: 'Test',
    });
    assert(
      !uncfgWa.sent && uncfgWa.errorCode === 'CHANNEL_NOT_CONFIGURED' && !isChannelLiveConfigured({ channelType: 'WHATSAPP_OFFICIAL', isEnabled: true, senderIdentifier: '12345' }),
      'Official WhatsApp adapter reports CHANNEL_NOT_CONFIGURED when server token is absent (never fakes sent)'
    );

    const uncfgEmail = await dispatchChannelMessage({
      channel: { channelType: 'EMAIL_SMTP', isEnabled: true, senderIdentifier: 'hello@novalifespace.in' },
      recipientAddress: 'arjun@example.com',
      subject: 'Hello',
      bodyText: 'Test',
    });
    assert(!uncfgEmail.sent && uncfgEmail.errorCode === 'CHANNEL_NOT_CONFIGURED', 'Email adapter reports CHANNEL_NOT_CONFIGURED when relay/SMTP is absent');

    // Configure process-only mock credentials to test adapter response handling
    process.env.WHATSAPP_ACCESS_TOKEN = 'test_meta_token_non_secret';
    process.env.WHATSAPP_PHONE_NUMBER_ID = '1000999888';

    const okWa = await dispatchChannelMessage({
      channel: { channelType: 'WHATSAPP_OFFICIAL', isEnabled: true, senderIdentifier: '1000999888' },
      recipientAddress: '+91 98401 12233',
      bodyText: 'Hello Arjun',
      providerTemplateName: 'nova_project_update',
      languageCode: 'en',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ messages: [{ id: 'wamid.test_001' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    assert(okWa.sent && okWa.providerMessageId === 'wamid.test_001', 'Official WhatsApp Cloud API adapter captures providerMessageId on HTTP 200');

    const errWa = await dispatchChannelMessage({
      channel: { channelType: 'WHATSAPP_OFFICIAL', isEnabled: true, senderIdentifier: '1000999888' },
      recipientAddress: '+919840112233',
      bodyText: 'Hello',
      fetchImpl: (async () => new Response('Rate limited', { status: 429 })) as typeof fetch,
    });
    assert(!errWa.sent && errWa.errorCode === 'WHATSAPP_HTTP_429', 'Official WhatsApp adapter reports HTTP 429 rejection accurately');

    const timeoutWa = await dispatchChannelMessage({
      channel: { channelType: 'WHATSAPP_OFFICIAL', isEnabled: true, senderIdentifier: '1000999888' },
      recipientAddress: '+919840112233',
      bodyText: 'Hello',
      fetchImpl: (async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch,
    });
    assert(!timeoutWa.sent && timeoutWa.errorCode === 'PROVIDER_TIMEOUT', 'Official WhatsApp adapter maps AbortError to PROVIDER_TIMEOUT');

    // 4. End-to-End Communications Workflow, Consent Enforcement, Duplicate Prevention & Webhooks
    const { customer: custOptOut } = await customerRepository.createCustomer(novaCtx, {
      customerName: 'Meera Krishnan',
      contacts: [{ contactType: 'PHONE', value: '+919840445566', isPrimary: true }],
    });
    const { customer: custUnspec } = await customerRepository.createCustomer(novaCtx, {
      customerName: 'Karthik Raman',
      contacts: [{ contactType: 'PHONE', value: '+919840778899', isPrimary: true }],
    });

    await communicationRepository.upsertChannel(novaCtx, {
      channelType: 'WHATSAPP_OFFICIAL',
      displayLabel: 'NOVA Official WhatsApp',
      providerName: 'Meta WhatsApp Cloud API',
      senderIdentifier: '1000999888',
      businessAccountId: 'WABA_TEST_01',
      isEnabled: true,
    });
    const { executionRepository } = await import('../server/repositories/executionRepository.ts');
    await executionRepository.upsertProviderConfig(novaCtx, {
      channelType: 'WHATSAPP_OFFICIAL',
      providerName: 'meta_whatsapp',
      displayLabel: 'NOVA Official WhatsApp',
      senderIdentifier: '1000999888',
      businessAccountId: 'WABA_TEST_01',
      secretValue: 'test_wa_token_encrypted_12345',
      senderVerified: true,
      isEnabled: true,
    });

    await communicationRepository.setCustomerConsent(novaCtx, created.id, {
      channelType: 'WHATSAPP_OFFICIAL',
      consentStatus: 'OPTED_IN',
      consentSource: 'WRITTEN_FORM',
    });
    await communicationRepository.setCustomerConsent(novaCtx, custOptOut.id, {
      channelType: 'WHATSAPP_OFFICIAL',
      consentStatus: 'OPTED_OUT',
      consentSource: 'CUSTOMER_REQUEST',
    });
    // custUnspec intentionally remains UNSPECIFIED

    const draftTpl = await communicationRepository.createTemplate(novaCtx, {
      channelType: 'WHATSAPP_OFFICIAL',
      purpose: 'NEW_PROJECT_ANNOUNCEMENT',
      name: 'NOVA Pinnacle Preview',
      providerTemplateName: 'nova_pinnacle_preview',
      languageCode: 'en',
      approvalStatus: 'DRAFT',
      bodyTemplate: 'Hello {{first_name}}, verified update from {{company_name}} regarding {{target_project}}. Reply STOP to opt out.',
    });

    let unapprovedTplRejected = false;
    try {
      await communicationRepository.createCampaignWithPersonalizedDrafts(novaCtx, {
        name: 'Should Reject Unapproved Template',
        channelType: 'WHATSAPP_OFFICIAL',
        purpose: 'NEW_PROJECT_ANNOUNCEMENT',
        customerIds: [created.id],
        templateId: draftTpl.id,
      });
    } catch (err: any) {
      unapprovedTplRejected = err?.code === 'TEMPLATE_NOT_APPROVED';
    }
    assert(unapprovedTplRejected, 'WhatsApp campaign creation rejects unapproved DRAFT template');

    const approvedTpl = await communicationRepository.updateTemplateStatus(novaCtx, draftTpl.id, 'APPROVED');
    assert(approvedTpl.approval_status === 'APPROVED', 'Template approval transitions status to APPROVED');

    const createdCampaign = await communicationRepository.createCampaignWithPersonalizedDrafts(novaCtx, {
      name: 'NOVA Q4 Verified Launch',
      channelType: 'WHATSAPP_OFFICIAL',
      purpose: 'NEW_PROJECT_ANNOUNCEMENT',
      customerIds: [created.id, custOptOut.id, custUnspec.id, created.id], // intentional duplicate customerId
      templateId: approvedTpl.id,
    });

    assert(
      createdCampaign.campaign.total_recipients === 3 &&
        createdCampaign.campaign.eligible_count === 1 &&
        createdCampaign.campaign.blocked_consent_count === 2,
      'Campaign deduplicates recipients and enforces strict consent (only OPTED_IN eligible; OPTED_OUT and UNSPECIFIED blocked)'
    );

    const eligibleMsg = createdCampaign.messages.find((m: any) => m.customer_id === created.id);
    const optedOutMsg = createdCampaign.messages.find((m: any) => m.customer_id === custOptOut.id);
    const unspecMsg = createdCampaign.messages.find((m: any) => m.customer_id === custUnspec.id);
    assert(
      eligibleMsg?.delivery_status === 'DRAFT' &&
        optedOutMsg?.delivery_status === 'BLOCKED_CONSENT' &&
        unspecMsg?.delivery_status === 'BLOCKED_CONSENT',
      'OPTED_OUT and UNSPECIFIED messages are explicitly marked BLOCKED_CONSENT even for OWNER'
    );

    const editedMsg = await communicationRepository.updateMessageDraft(novaCtx, eligibleMsg.id, {
      personalizedBody: 'Hello Arjun, personally reviewed verified update from NOVA Life Space. Reply STOP to opt out.',
    });
    assert(editedMsg.personalized_body.includes('personally reviewed'), 'Staff can review and edit individual personalized drafts before approval');

    let unapprovedExecBlocked = false;
    try {
      await communicationRepository.executeCampaign(novaCtx, createdCampaign.campaign.id, { confirmed: true });
    } catch (err: any) {
      unapprovedExecBlocked = err?.code === 'CAMPAIGN_NOT_APPROVED';
    }
    assert(unapprovedExecBlocked, 'Campaign execution is blocked until explicit human approval');

    await communicationRepository.approveCampaign(novaCtx, createdCampaign.campaign.id);

    let unconfirmedExecBlocked = false;
    try {
      await communicationRepository.executeCampaign(novaCtx, createdCampaign.campaign.id, { confirmed: false });
    } catch (err: any) {
      unconfirmedExecBlocked = err?.code === 'CONFIRMATION_REQUIRED';
    }
    assert(unconfirmedExecBlocked, 'Approved campaign execution still requires confirmed=true');

    let providerCallCount = 0;
    const mockWaFetch = (async () => {
      providerCallCount++;
      return new Response(JSON.stringify({ messages: [{ id: `wamid.live_${providerCallCount}` }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const execRes = await communicationRepository.executeCampaign(novaCtx, createdCampaign.campaign.id, {
      confirmed: true,
      fetchImpl: mockWaFetch,
    });
    assert(
      execRes.sentCount === 1 && execRes.blockedCount === 2 && execRes.failedCount === 0 && providerCallCount === 1,
      'Campaign executes only for eligible OPTED_IN recipient via official adapter and leaves blocked recipients unsent'
    );

    const replayRes = await communicationRepository.executeCampaign(novaCtx, createdCampaign.campaign.id, {
      confirmed: true,
      fetchImpl: mockWaFetch,
    });
    assert(
      Boolean(replayRes.idempotentReplay) && providerCallCount === 1,
      'Duplicate-send prevention: re-executing a COMPLETED campaign is an idempotent replay with zero extra sends'
    );

    // Webhook Delivery + Reply + Automatic STOP Opt-Out
    const webhookRes = await communicationRepository.recordDeliveryOrReplyEvent(novaCtx, {
      providerMessageId: 'wamid.live_1',
      status: 'DELIVERED',
      replyText: 'STOP please remove me',
    });
    assert(webhookRes.updated && webhookRes.autoOptedOut, 'Delivery/reply webhook records reply and auto-honors STOP opt-out');

    const consentsAfterStop = await communicationRepository.listConsents(novaCtx, 'WHATSAPP_OFFICIAL');
    const arjunConsent = consentsAfterStop.find((c: any) => c.customer_id === created.id);
    assert(arjunConsent?.consent_status === 'OPTED_OUT', 'STOP reply automatically transitions customer consent to OPTED_OUT');

    // Live send-time opt-out check: customer opts in, campaign drafted & approved, then customer opts out BEFORE execute
    await communicationRepository.setCustomerConsent(novaCtx, created.id, {
      channelType: 'WHATSAPP_OFFICIAL',
      consentStatus: 'OPTED_IN',
      consentSource: 'RE_OPTED_IN',
    });
    const cmp2 = await communicationRepository.createCampaignWithPersonalizedDrafts(novaCtx, {
      name: 'Live Re-Check Opt-Out Campaign',
      channelType: 'WHATSAPP_OFFICIAL',
      purpose: 'SERVICE_UPDATE',
      customerIds: [created.id],
    });
    await communicationRepository.approveCampaign(novaCtx, cmp2.campaign.id);
    await communicationRepository.setCustomerConsent(novaCtx, created.id, {
      channelType: 'WHATSAPP_OFFICIAL',
      consentStatus: 'OPTED_OUT',
      consentSource: 'PRE_SEND_OPTOUT',
    });
    const exec2 = await communicationRepository.executeCampaign(novaCtx, cmp2.campaign.id, {
      confirmed: true,
      fetchImpl: mockWaFetch,
    });
    assert(
      exec2.sentCount === 0 && exec2.blockedCount === 1 && providerCallCount === 1,
      'Send-time consent re-verification blocks dispatch if customer opted out after draft creation'
    );

    // Campaign Cancellation
    const cmp3 = await communicationRepository.createCampaignWithPersonalizedDrafts(novaCtx, {
      name: 'Cancelable Campaign',
      channelType: 'WHATSAPP_OFFICIAL',
      purpose: 'FEEDBACK_REQUEST',
      customerIds: [created.id],
    });
    const cancelled = await communicationRepository.cancelCampaign(novaCtx, cmp3.campaign.id);
    assert(cancelled.status === 'CANCELLED', 'Campaign cancellation transitions DRAFT campaign to CANCELLED');

    // Stage 4.7 Ask Your Business integration for campaign replies
    const aiAnswer = await answerBusinessQuestion({
      ctx: novaCtx,
      question: 'Which campaigns produced replies?',
      settings: {
        providerMode: 'DETERMINISTIC_ONLY',
        modelName: null,
        baseUrl: null,
        apiKeyConfigured: false,
      } as any,
      knowledgeDocs: [],
    });
    assert(
      aiAnswer.executedOperations.includes('communications_and_campaigns_summary') &&
        aiAnswer.answer.includes('NOVA Q4 Verified Launch') &&
        aiAnswer.evidenceReferences.some(e => e.sourceId === createdCampaign.campaign.id),
      'Stage 4.7 Ask Your Business answers campaign reply questions with verified communication evidence'
    );

    // Cross-Organization Isolation for Communications
    const otherCampaigns = await communicationRepository.listCampaigns(otherCtx);
    const otherTemplates = await communicationRepository.listTemplates(otherCtx);
    const otherConsents = await communicationRepository.listConsents(otherCtx);
    let crossOrgDetailBlocked = false;
    try {
      await communicationRepository.getCampaignDetail(otherCtx, createdCampaign.campaign.id);
    } catch (err: any) {
      crossOrgDetailBlocked = err?.statusCode === 404;
    }
    assert(
      otherCampaigns.length === 0 &&
        otherTemplates.length === 0 &&
        otherConsents.length === 0 &&
        crossOrgDetailBlocked,
      'Cross-organization isolation: unrelated organization sees zero NOVA campaigns, templates, or consents and cannot fetch by ID'
    );
  } finally {
    if (prevWaToken === undefined) delete process.env.WHATSAPP_ACCESS_TOKEN;
    else process.env.WHATSAPP_ACCESS_TOKEN = prevWaToken;
    if (prevWaPhone === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID;
    else process.env.WHATSAPP_PHONE_NUMBER_ID = prevWaPhone;
    if (prevEmailRelay === undefined) delete process.env.EMAIL_RELAY_URL;
    else process.env.EMAIL_RELAY_URL = prevEmailRelay;
    if (prevEmailFrom === undefined) delete process.env.EMAIL_FROM_ADDRESS;
    else process.env.EMAIL_FROM_ADDRESS = prevEmailFrom;
  }
}
