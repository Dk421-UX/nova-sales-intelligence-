import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import express from 'express';
import http from 'http';
import os from 'os';
import { getDb } from '../server/db/database.ts';
import {
  classifyPostgresError,
  resolvePostgresTlsCaConfig,
} from '../server/db/postgres/pool.ts';
import { createCompressionMiddleware } from '../server/middleware/compression.ts';
import {
  webPushService,
  buildVapidAuthHeader,
  encryptWebPushPayloadAes128Gcm,
  decryptWebPushPayloadAes128Gcm,
  generateVapidKeyPair,
  getRuntimeVapidKeys,
  loadAndValidateVapidKeyPair,
  validateVapidSubject,
} from '../server/services/communications/webPushService.ts';
import {
  createPushOperationCoordinator,
  doesSubscriptionMatchVapidKey,
  ensureBrowserPushSubscription,
  reconcileBrowserPushSubscription,
  syncRotatedPushSubscription,
  urlBase64ToUint8Array,
} from '../src/utils/webPushClient.ts';
import {
  calculateSmsSegments,
  fetchMetaWhatsAppTemplates,
  parseVendorEmailWebhookEvents,
  submitVendorEmail,
  submitVendorSms,
  testProviderLiveConnection,
} from '../server/services/communications/providers/vendorOperations.ts';
import {
  ConfigurableEmailProvider,
  IndiaDltSmsProvider,
  MetaWhatsAppProvider,
  TelegramBotProvider,
} from '../server/services/communications/providers/adapters.ts';
import {
  generateGroundedPersonalizedMessage,
  SUPPORTED_PERSONALIZATION_TOKENS,
} from '../server/services/communications/personalizer.ts';
import { executionRepository } from '../server/repositories/executionRepository.ts';
import { customerRepository } from '../server/repositories/customerRepository.ts';
import { notificationIntelligenceService } from '../server/services/notifications/notificationIntelligenceService.ts';
import { universalBusinessInsightsService } from '../server/services/intelligence/universalBusinessInsightsService.ts';
import { TenantContext } from '../server/services/tenant/types.ts';
import { buildSidebarNavGroups } from '../src/components/CRM/AppShell.tsx';

type AssertFn = (condition: boolean, testName: string, details?: any) => void;

function makeMockFetch(
  handler: (url: string, init?: RequestInit) => { status: number; body?: any; headers?: Record<string, string> }
) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const res = handler(url, init);
    const bodyText = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {});
    return new Response(bodyText, {
      status: res.status,
      headers: { 'content-type': 'application/json', ...(res.headers || {}) },
    });
  }) as typeof fetch;
}

export async function runViyaanMasterUpgradeTests(assert: AssertFn) {
  console.log('\n[TEST GROUP 54] VIYAAN AI Master Production Upgrade — Performance, Providers, RFC 8291 Web Push, Analytics & Security');

  const db = getDb();
  const now = new Date().toISOString();
  const orgA = crypto.randomUUID();
  const orgB = crypto.randomUUID();
  const userA1 = crypto.randomUUID();
  const userA2 = crypto.randomUUID();
  const userB1 = crypto.randomUUID();

  db.prepare(
    `INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Apex Realty Group', 'ACTIVE', ?, ?)`
  ).run(orgA, `apex-${orgA.slice(-6)}`, now, now);
  db.prepare(
    `INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, ?, 'Rival Estates Ltd', 'ACTIVE', ?, ?)`
  ).run(orgB, `rival-${orgB.slice(-6)}`, now, now);

  const makeCtx = (organizationId: string, userId: string): TenantContext => ({
    source: 'staff',
    organizationId,
    userId,
    membershipId: crypto.randomUUID(),
    membershipVersion: 1,
    requestId: `req_${crypto.randomUUID().slice(0, 8)}`,
    roleKeys: ['OWNER', 'ADMIN'],
    permissions: ['org:read', 'org:manage', 'properties:read', 'properties:write', 'customers:read', 'customers:write', 'audit:read'],
  });
  const ctxA1 = makeCtx(orgA, userA1);
  const ctxA2 = makeCtx(orgA, userA2);
  const ctxB1 = makeCtx(orgB, userB1);

  // =========================================================================
  // 1. HTTP Brotli & Gzip Compression Middleware
  // =========================================================================
  {
    const miniApp = express();
    miniApp.use(createCompressionMiddleware());
    miniApp.get('/big', (_req, res) => {
      res.json({ rows: Array.from({ length: 80 }, (_, i) => ({ id: i, label: 'VIYAAN AI performance payload test string' })) });
    });
    miniApp.get('/small', (_req, res) => {
      res.json({ ok: true });
    });

    const srv = await new Promise<http.Server>(resolve => {
      const s = miniApp.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = srv.address() as { port: number };
    const fetchRaw = (urlPath: string, acceptEncoding: string) =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port: addr.port, path: urlPath, headers: { 'Accept-Encoding': acceptEncoding } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', c => chunks.push(Buffer.from(c)));
            res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
          })
          .on('error', reject);
      });

    try {
      const brRes = await fetchRaw('/big', 'br, gzip');
      const brDecoded = zlib.brotliDecompressSync(brRes.body).toString('utf8');
      assert(
        brRes.status === 200 &&
          brRes.headers['content-encoding'] === 'br' &&
          String(brRes.headers['vary'] || '').toLowerCase().includes('accept-encoding') &&
          JSON.parse(brDecoded).rows.length === 80 &&
          brRes.body.length < brDecoded.length / 2,
        `Compression middleware serves valid Brotli (${brRes.body.length}B vs ${brDecoded.length}B raw)`
      );

      const gzRes = await fetchRaw('/big', 'gzip');
      const gzDecoded = zlib.gunzipSync(gzRes.body).toString('utf8');
      assert(
        gzRes.status === 200 && gzRes.headers['content-encoding'] === 'gzip' && JSON.parse(gzDecoded).rows.length === 80,
        'Compression middleware serves valid Gzip when client requests gzip'
      );

      const smRes = await fetchRaw('/small', 'br, gzip');
      assert(
        smRes.status === 200 && !smRes.headers['content-encoding'],
        'Compression middleware skips tiny responses below threshold'
      );
    } finally {
      await new Promise<void>(r => srv.close(() => r()));
    }
  }

  // =========================================================================
  // 2. RFC 8291 (aes128gcm) Web Push Encryption + VAPID ES256 + Fail-Closed
  // =========================================================================
  {
    const uaEcdh = crypto.createECDH('prime256v1');
    uaEcdh.generateKeys();
    const p256dh = uaEcdh.getPublicKey().toString('base64url');
    const authSecret = crypto.randomBytes(16).toString('base64url');
    const samplePayload = JSON.stringify({
      title: 'VIYAAN Alert',
      body: 'Encrypted plot inquiry from Chennai',
      url: '/workspaces/demo/notifications',
      playSound: true,
    });

    const encrypted = encryptWebPushPayloadAes128Gcm({
      plaintext: samplePayload,
      p256dhBase64Url: p256dh,
      authSecretBase64Url: authSecret,
    });
    assert(
      Buffer.isBuffer(encrypted.body) &&
        encrypted.body.length > 86 &&
        !encrypted.body.toString('utf8').includes('Encrypted plot inquiry'),
      'RFC 8291 aes128gcm payload encryption produces opaque ciphertext (never plaintext)'
    );

    const decrypted = decryptWebPushPayloadAes128Gcm({
      encryptedBody: encrypted.body,
      uaPrivateKeyEcdh: uaEcdh,
      authSecretBase64Url: authSecret,
    });
    assert(
      decrypted.toString('utf8') === samplePayload,
      'RFC 8291 aes128gcm round-trip decryption recovers exact original JSON payload'
    );

    const devKeys = getRuntimeVapidKeys();
    const vapidHeader = buildVapidAuthHeader({
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
      subject: 'mailto:alerts@viyaan.ai',
      publicKeyBase64Url: devKeys.publicKey,
      privateKeyPem: devKeys.privateKeyPem!,
    });
    assert(
      vapidHeader.startsWith('vapid t=') && vapidHeader.includes(', k=') && vapidHeader.split('t=')[1].split(',')[0].split('.').length === 3,
      'VAPID RFC 8292 Authorization header produces valid 3-part ES256 JWT + public key'
    );

    // Must refuse unencrypted fallback when keys are missing (real path via fetchImpl; fetchImpl must NOT be called)
    let plaintextAttempted = false;
    const noKeyRes = await webPushService.dispatchWebPush({
      organizationId: orgA,
      endpoint: 'https://fcm.googleapis.com/fcm/send/missing-keys',
      p256dh: '',
      authSecret: '',
      title: 'Must Fail',
      body: 'No plaintext fallback allowed',
      fetchImpl: makeMockFetch(() => {
        plaintextAttempted = true;
        return { status: 201 };
      }),
    });
    assert(
      noKeyRes.accepted === false &&
        noKeyRes.errorCode === 'PUSH_ENCRYPTION_KEYS_MISSING' &&
        plaintextAttempted === false,
      `Web Push dispatch fails closed and refuses plaintext fallback when p256dh/authSecret are absent (code=${noKeyRes.errorCode})`
    );

    // Production VAPID enforcement
    const prevNodeEnv = process.env.NODE_ENV;
    const prevPub = process.env.VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY_PEM;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.VAPID_PUBLIC_KEY;
      delete process.env.VAPID_PRIVATE_KEY_PEM;
      const prodStatus = getRuntimeVapidKeys();
      assert(
        prodStatus.configuredViaEnv === false &&
          prodStatus.productionReady === false &&
          !prodStatus.publicKey &&
          Boolean(prodStatus.diagnosticMessage),
        'Production mode refuses ephemeral VAPID key generation and reports explicit VAPID diagnostic'
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevPub !== undefined) process.env.VAPID_PUBLIC_KEY = prevPub;
      if (prevPriv !== undefined) process.env.VAPID_PRIVATE_KEY_PEM = prevPriv;
    }
  }

  // =========================================================================
  // 3. Staff Web Push Subscriptions, Ownership Guard, Preferences, Test Push & 410 Cleanup
  // =========================================================================
  {
    const uaEcdh = crypto.createECDH('prime256v1');
    uaEcdh.generateKeys();
    const p256dh = uaEcdh.getPublicKey().toString('base64url');
    const authSecret = crypto.randomBytes(16).toString('base64url');
    const endpoint = `https://fcm.googleapis.com/fcm/send/staff_sub_${crypto.randomUUID().slice(0, 8)}`;

    const sub = await webPushService.registerStaffSubscription(ctxA1, {
      endpoint,
      p256dh,
      authSecret,
      deviceLabel: 'Chrome on Windows',
      userAgent: 'TestChrome/130',
    });
    assert(Boolean(sub.id) && sub.deviceLabel === 'Chrome on Windows', 'Staff user can register encrypted browser push subscription');

    // Ownership hijack guard: User A2 cannot overwrite User A1's endpoint
    let hijackBlocked = false;
    try {
      await webPushService.registerStaffSubscription(ctxA2, { endpoint, p256dh, authSecret });
    } catch (err: any) {
      hijackBlocked = err?.statusCode === 409 && err?.code === 'SUBSCRIPTION_OWNED_BY_OTHER_USER';
    }
    assert(hijackBlocked, 'Staff Web Push rejects cross-user endpoint hijacking with 409 SUBSCRIPTION_OWNED_BY_OTHER_USER');

    // Cross-tenant isolation: Org B cannot see Org A's staff subscriptions
    const orgBSubs = await webPushService.listActiveStaffSubscriptions(ctxB1);
    assert(orgBSubs.length === 0, 'Staff Web Push subscriptions are strictly isolated per tenant');

    // Preferences & sound persistence
    const updatedPrefs = await webPushService.updateStaffPreferences(ctxA1, {
      soundEnabled: true,
      categories: { campaignFailed: false, newInquiry: true },
    });
    assert(
      updatedPrefs.soundEnabled === true &&
        updatedPrefs.categories.campaignFailed === false &&
        updatedPrefs.categories.newInquiry === true,
      'Staff notification preferences persist opt-in sound and per-category toggles'
    );

    // Real encrypted test push (mocked push gateway verifying aes128gcm + vapid header)
    let capturedPushHeaders: Record<string, string> = {};
    let capturedBodyBytes = 0;
    const okPushFetch = makeMockFetch((_url, init) => {
      const h = (init?.headers || {}) as Record<string, string>;
      capturedPushHeaders = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), String(v)]));
      capturedBodyBytes = init?.body ? Buffer.byteLength(init.body as any) : 0;
      return { status: 201, body: '' };
    });

    const testPushRes = await notificationIntelligenceService.sendTestPushForStaff(ctxA1, okPushFetch);
    assert(
      testPushRes.totalDevices === 1 &&
        testPushRes.deliveredDevices === 1 &&
        capturedPushHeaders['content-encoding'] === 'aes128gcm' &&
        String(capturedPushHeaders['authorization'] || '').startsWith('vapid t=') &&
        capturedBodyBytes > 86,
      'End-to-end staff Test Push sends RFC 8291 aes128gcm ciphertext + VAPID auth header and reports real delivery'
    );

    // Expired 410 subscription cleanup
    const goneFetch = makeMockFetch(() => ({ status: 410, body: 'Gone' }));
    const goneRes = await notificationIntelligenceService.sendTestPushForStaff(ctxA1, goneFetch);
    const afterGoneSubs = await webPushService.listActiveStaffSubscriptions(ctxA1);
    assert(
      goneRes.expiredDevices === 1 && afterGoneSubs.length === 0,
      'Expired 410 push subscription is automatically deactivated and removed from active devices'
    );

    // Clear notifications strictly scoped to user & org
    await notificationIntelligenceService.emitNotification(ctxB1, {
      audienceType: 'STAFF',
      eventType: 'NEW_CUSTOMER',
      title: 'Org B Customer',
      body: 'Should stay intact',
    });
    const clearedCount = await notificationIntelligenceService.clearStaffNotifications(ctxA1);
    const orgBNotifs = await notificationIntelligenceService.listStaffNotifications(ctxB1);
    assert(
      clearedCount >= 1 && orgBNotifs.notifications.length >= 1,
      'Clearing staff notification history removes only calling org/user notifications'
    );
  }

  // =========================================================================
  // 4. Real Provider Adapters (WhatsApp, Email, SMS, Telegram) + Live Tests + SSRF Guard
  // =========================================================================
  {
    const gsm = calculateSmsSegments('Hello Viyaan buyer, Plot 101 is available.');
    const tamil = calculateSmsSegments('வணக்கம்! பிளாட் 101 கிடைக்கிறது.');
    const over = calculateSmsSegments('A'.repeat(700));
    assert(
      gsm.encoding === 'GSM-7' &&
        gsm.segments === 1 &&
        tamil.encoding === 'UCS-2' &&
        tamil.segments === 1 &&
        over.exceedsLimit === true,
      'SMS segment engine distinguishes GSM-7 vs UCS-2 Tamil Unicode and enforces length limits'
    );

    const waFetch = makeMockFetch(url => {
      if (url.includes('/message_templates')) {
        return {
          status: 200,
          body: { data: [{ id: 'tpl1', name: 'plot_update_v1', status: 'APPROVED', category: 'UTILITY', language: 'en' }] },
        };
      }
      return { status: 200, body: { id: '1234567890', verified_name: 'Apex Realty', display_phone_number: '+91 98400 11111' } };
    });
    const waCfg: any = {
      id: 'wa1',
      organizationId: orgA,
      channelType: 'WHATSAPP_OFFICIAL',
      providerName: 'meta_whatsapp_cloud',
      displayLabel: 'WhatsApp',
      isEnabled: true,
      isMock: false,
      senderIdentifier: '1234567890',
      senderVerified: true,
      businessAccountId: '9988776655',
      apiVersion: 'v21.0',
      endpointUrl: null,
      rateLimitPerMinute: 60,
      secretValue: 'EAAG_TEST_TOKEN',
      webhookSecret: 'wh_secret',
      metadata: {},
    };
    const waConn = await testProviderLiveConnection(waCfg, waFetch);
    const waTemplates = await fetchMetaWhatsAppTemplates(waCfg, waFetch);
    assert(
      Boolean(
        waConn.ok &&
          waConn.verifiedIdentity?.includes('Apex Realty') &&
          waTemplates.ok &&
          waTemplates.templates.length === 1 &&
          waTemplates.templates[0].name === 'plot_update_v1'
      ),
      'Meta WhatsApp live Graph connection test & WABA template synchronization work end-to-end'
    );

    let lastEmailUrl = '';
    const emailFetch = makeMockFetch(url => {
      lastEmailUrl = url;
      if (url.includes('resend.com')) return { status: 200, body: { id: 're_123' } };
      if (url.includes('brevo.com')) return { status: 201, body: { messageId: 'br_456' } };
      if (url.includes('sendgrid.com')) return { status: 202, body: '', headers: { 'x-message-id': 'sg_789' } };
      return { status: 200, body: { ok: true } };
    });
    const baseEmailCfg: any = {
      id: 'em1',
      organizationId: orgA,
      channelType: 'EMAIL_SMTP',
      providerName: 'configurable_email',
      displayLabel: 'Email',
      isEnabled: true,
      isMock: false,
      senderIdentifier: 'updates@apexrealty.in',
      senderVerified: true,
      businessAccountId: null,
      apiVersion: null,
      endpointUrl: null,
      rateLimitPerMinute: 60,
      secretValue: 're_test_api_key',
      webhookSecret: null,
      metadata: { emailVendor: 'resend', senderName: 'Apex Realty' },
    };
    const resendRes = await submitVendorEmail(
      { config: baseEmailCfg, recipientAddress: 'buyer@example.com', subject: 'Plot Update', bodyText: 'Hello buyer', isMarketing: false, fetchImpl: emailFetch } as any,
      'buyer@example.com'
    );
    const brevoRes = await submitVendorEmail(
      { config: { ...baseEmailCfg, metadata: { emailVendor: 'brevo' } }, recipientAddress: 'buyer@example.com', subject: 'Plot Update', bodyText: 'Hello buyer', isMarketing: false, fetchImpl: emailFetch } as any,
      'buyer@example.com'
    );
    const sgRes = await submitVendorEmail(
      { config: { ...baseEmailCfg, metadata: { emailVendor: 'sendgrid' } }, recipientAddress: 'buyer@example.com', subject: 'Plot Update', bodyText: 'Hello buyer', isMarketing: false, fetchImpl: emailFetch } as any,
      'buyer@example.com'
    );
    assert(
      resendRes.outcome === 'ACCEPTED' &&
        resendRes.providerMessageId === 're_123' &&
        brevoRes.outcome === 'ACCEPTED' &&
        brevoRes.providerMessageId === 'br_456' &&
        sgRes.outcome === 'ACCEPTED' &&
        sgRes.providerMessageId === 'sg_789' &&
        lastEmailUrl.includes('sendgrid.com'),
      'Real Email vendor adapters (Resend, Brevo, SendGrid) format provider-specific requests and parse message IDs'
    );

    const parsedVendorWebhooks = [
      ...parseVendorEmailWebhookEvents({ type: 'email.bounced', data: { email_id: 're_123', to: ['bad@example.com'] } }),
      ...parseVendorEmailWebhookEvents({ event: 'hard_bounce', 'message-id': 'br_456', email: 'bounce@example.com' }),
      ...parseVendorEmailWebhookEvents([{ event: 'delivered', sg_message_id: 'sg_789.filter1', email: 'good@example.com' }]),
    ].filter(ev => ev.kind === 'DELIVERY_EVENT');
    assert(
      parsedVendorWebhooks.length === 3 &&
        parsedVendorWebhooks[0].suppressRecipient === true &&
        parsedVendorWebhooks[1].suppressRecipient === true &&
        parsedVendorWebhooks[2].normalizedStatus === 'DELIVERED',
      'Email webhook parser normalizes Resend, Brevo, and SendGrid delivery/bounce events'
    );

    const smsFetch = makeMockFetch(url => {
      if (url.includes('twilio.com')) return { status: 201, body: { sid: 'SM123456', status: 'queued' } };
      if (url.includes('msg91.com')) return { status: 200, body: { type: 'success', request_id: 'msg91_req_1' } };
      return { status: 200, body: { id: 'sms_ok' } };
    });
    const twilioRes = await submitVendorSms(
      {
        config: {
          ...baseEmailCfg,
          channelType: 'SMS_DLT',
          providerName: 'india_dlt_sms',
          senderIdentifier: '+15551234567',
          businessAccountId: 'AC1234567890abcdef',
          secretValue: 'twilio_auth_token',
          metadata: { smsVendor: 'twilio' },
        },
        recipientAddress: '+919840012345',
        bodyText: 'Site visit confirmed',
        isMarketing: false,
        fetchImpl: smsFetch,
      } as any,
      '+919840012345'
    );
    const msg91Res = await submitVendorSms(
      {
        config: {
          ...baseEmailCfg,
          channelType: 'SMS_DLT',
          providerName: 'india_dlt_sms',
          senderIdentifier: 'APEXRL',
          secretValue: 'msg91_auth_key',
          metadata: { smsVendor: 'msg91', peId: '1101234567890123456' },
        },
        recipientAddress: '+919840012345',
        bodyText: 'Site visit confirmed',
        dltTemplateId: 'flow_123',
        isMarketing: false,
        fetchImpl: smsFetch,
      } as any,
      '+919840012345'
    );
    assert(
      twilioRes.outcome === 'ACCEPTED' &&
        twilioRes.providerMessageId === 'SM123456' &&
        msg91Res.outcome === 'ACCEPTED' &&
        msg91Res.providerMessageId === 'msg91_req_1',
      'Real SMS vendor adapters (Twilio & MSG91) authenticate and submit messages cleanly'
    );

    const tgFetch = makeMockFetch(() => ({ status: 200, body: { ok: true, result: { id: 99, username: 'viyaan_realty_bot', first_name: 'ViyaanBot' } } }));
    const tgCfg: any = {
      ...baseEmailCfg,
      channelType: 'TELEGRAM_BOT',
      providerName: 'telegram_bot',
      secretValue: '123456:ABCDEF_BOT_TOKEN',
      metadata: {},
    };
    const tgConn = await testProviderLiveConnection(tgCfg, tgFetch);
    const tgProv = new TelegramBotProvider();
    assert(
      Boolean(
        tgConn.ok &&
          tgConn.verifiedIdentity === '@viyaan_realty_bot' &&
          tgProv.validateRecipient('-1001234567890').valid &&
          tgProv.validateRecipient('@apex_updates').valid &&
          !tgProv.validateRecipient('+919840012345').valid
      ),
      'Telegram Bot live getMe verification & chat_id/group/@channel validation work'
    );

    // SSRF Protection on custom relay endpoints (blocks localhost & cloud metadata)
    const ssrfLocal = await testProviderLiveConnection({
      ...baseEmailCfg,
      endpointUrl: 'http://127.0.0.1:8080/internal-relay',
      metadata: { emailVendor: 'custom_relay' },
    });
    const ssrfMeta = await submitVendorEmail(
      {
        config: { ...baseEmailCfg, endpointUrl: 'http://169.254.169.254/latest/meta-data', metadata: { emailVendor: 'custom_relay' } },
        recipientAddress: 'buyer@example.com',
        subject: 'Test',
        bodyText: 'Body',
        isMarketing: false,
      } as any,
      'buyer@example.com'
    );
    assert(
      ssrfLocal.ok === false &&
        ssrfMeta.outcome === 'FAILED' &&
        String(ssrfMeta.errorCode || '').includes('SSRF'),
      `SSRF guard blocks private localhost and 169.254.169.254 cloud metadata endpoints (code=${ssrfMeta.errorCode})`
    );
  }

  // =========================================================================
  // 5. All 9 Personalization Tokens + Safe Fallbacks
  // =========================================================================
  {
    const template =
      'Hi {{customer_name}} from {{company_name}}! Interest: {{property_name}} ({{plot_number}}, {{plot_size}}), bought {{purchase_date}}, type {{investment_interest}}, status {{customer_status}}, city {{location}}.';
    const rendered = generateGroundedPersonalizedMessage({
      companyName: 'Apex Realty',
      customerName: 'Karthik Subramanian',
      previousProjects: ['Diya Gardens'],
      purchaseCount: 1,
      propertyName: 'Diya Gardens',
      plotNumber: 'Plot 42',
      plotSize: '1800',
      purchaseDate: '2026-04-10',
      investmentInterest: 'Corner Villa Plots',
      customerStatus: 'REPEAT_BUYER',
      location: 'Coimbatore',
      purpose: 'PROJECT_UPDATE',
      templateBody: template,
    });
    const fallback = generateGroundedPersonalizedMessage({
      companyName: '',
      customerName: '',
      previousProjects: [],
      purchaseCount: 0,
      purpose: 'PROJECT_UPDATE',
      templateBody: template,
    });
    assert(
      SUPPORTED_PERSONALIZATION_TOKENS.length === 9 &&
        rendered.body.includes('Karthik Subramanian') &&
        rendered.body.includes('Plot 42') &&
        rendered.body.includes('1800 sq.ft') &&
        rendered.body.includes('Corner Villa Plots') &&
        !rendered.body.includes('{{') &&
        !fallback.body.includes('{{') &&
        fallback.body.includes('Valued Customer'),
      'Personalization engine supports all 9 tokens with safe missing-field fallbacks and zero leaked braces'
    );
  }

  // =========================================================================
  // 6. Provider Disconnect & Encrypted Secret Wipe
  // =========================================================================
  {
    await executionRepository.upsertProviderConfig(ctxA1, {
      channelType: 'TELEGRAM_BOT',
      providerName: 'telegram_bot',
      displayLabel: 'Apex Telegram Bot',
      isEnabled: true,
      secretValue: '999888:SECRET_BOT_TOKEN_TEST',
      webhookSecret: 'tg_wh_secret_123',
      senderIdentifier: '@apex_bot',
    });
    const disconnected = await executionRepository.disconnectProviderConfig(ctxA1, 'TELEGRAM_BOT');
    const rawRow = db
      .prepare(
        `SELECT is_enabled, encrypted_secret, secret_masked_hint, encrypted_webhook_secret, webhook_secret_masked_hint FROM comm_provider_configs WHERE organization_id = ? AND channel_type = 'TELEGRAM_BOT'`
      )
      .get(orgA) as any;
    assert(
      disconnected.disconnected === true &&
        rawRow &&
        rawRow.is_enabled === 0 &&
        rawRow.encrypted_secret === null &&
        rawRow.secret_masked_hint === null &&
        rawRow.encrypted_webhook_secret === null &&
        rawRow.webhook_secret_masked_hint === null,
      'Provider disconnect wipes encrypted secrets, masked hints, and webhook secrets at rest'
    );
  }

  // =========================================================================
  // 7. Advanced Analytics Series — Real DB Metrics, Truthful Funnel & Tenant Isolation
  // =========================================================================
  {
    await customerRepository.createCustomer(ctxA1, {
      customerName: 'Meera Natarajan',
      city: 'Chennai',
      customerStatus: 'ACTIVE',
    });

    const seriesA = await universalBusinessInsightsService.getAdvancedAnalyticsSeries(ctxA1, { days: 30 });
    const seriesB = await universalBusinessInsightsService.getAdvancedAnalyticsSeries(ctxB1, { days: 30 });

    const allSegA = seriesA.customerSegments.find(s => s.key === 'ALL');
    const allSegB = seriesB.customerSegments.find(s => s.key === 'ALL');
    assert(
      seriesA.customerGrowthSeries.length > 0 &&
        seriesA.engagementSeries.length > 0 &&
        seriesA.customerSegments.length === 9 &&
        allSegA?.count === 1 &&
        allSegB?.count === 0 &&
        seriesA.campaignFunnel.readTrackingAvailable === false &&
        seriesA.campaignFunnel.read === null &&
        seriesA.factsVsInterpretation.measuredFacts.length >= 3,
      'Advanced Analytics Series computes truthful tenant-isolated segments, time-series, non-fabricated read status, and separated facts vs interpretations'
    );
  }

  // =========================================================================
  // 8. Migration 0041 RLS/Grants Security & Unified Enterprise Navigation
  // =========================================================================
  {
    const mig41Path = path.resolve('server', 'db', 'postgres', 'migrations', '0041_staff_web_push_and_notif_prefs.sql');
    const mig41Sql = fs.readFileSync(mig41Path, 'utf8');
    assert(
      mig41Sql.includes('CREATE TABLE IF NOT EXISTS public.staff_web_push_subscriptions') &&
        mig41Sql.includes('CREATE TABLE IF NOT EXISTS public.staff_notification_preferences') &&
        mig41Sql.includes('ENABLE ROW LEVEL SECURITY') &&
        mig41Sql.includes('FORCE ROW LEVEL SECURITY') &&
        mig41Sql.includes('app_current_tenant_mode()') &&
        mig41Sql.includes('nova_app') &&
        mig41Sql.includes('nova_worker'),
      'PostgreSQL migration 0041 enforces ENABLE + FORCE RLS with migration-0040 tenant mode and restricted role grants'
    );

    const reAdminLabels = buildSidebarNavGroups({
      propertiesEnabled: true,
      canManageTeam: true,
      projectCount: 2,
      unreadNotificationsCount: 4,
    }).flatMap(g => g.items.map(i => i.label));
    const expectedAll10 = [
      'Overview',
      'Customers',
      'Customer Intelligence',
      'Properties',
      'Campaigns',
      'Analytics',
      'Notifications',
      'Integrations',
      'Documentation',
      'Settings',
    ];
    const preserved = ['Purchases', 'Communication Center', 'Follow-ups', 'Data Hub', 'AI Assistant', 'Team & Permissions'];
    assert(
      expectedAll10.every(l => reAdminLabels.includes(l)) &&
        preserved.every(l => reAdminLabels.includes(l)) &&
        !reAdminLabels.includes('Projects') &&
        !reAdminLabels.includes('Plot Inventory'),
      'Unified enterprise sidebar surfaces all 10 top-level destinations + preserved modules without fragmented Projects/Plot Inventory entries'
    );

    assert(
      Boolean(new MetaWhatsAppProvider()) &&
        Boolean(new ConfigurableEmailProvider()) &&
        Boolean(new IndiaDltSmsProvider()),
      'All real communication provider adapters instantiate cleanly'
    );
  }

  // =========================================================================
  // 9. PostgreSQL TLS Certificate-Chain Resolution (SELF_SIGNED_CERT_IN_CHAIN Fix)
  // =========================================================================
  {
    const samplePem =
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestcertdata1234567890\n-----END CERTIFICATE-----';
    const savedEnv = {
      DATABASE_CA_CERT: process.env.DATABASE_CA_CERT,
      DATABASE_SSL_CA: process.env.DATABASE_SSL_CA,
      DATABASE_CA_CERT_BASE64: process.env.DATABASE_CA_CERT_BASE64,
      DATABASE_CA_CERT_PATH: process.env.DATABASE_CA_CERT_PATH,
      PGSSLROOTCERT: process.env.PGSSLROOTCERT,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    };
    const clearCaEnv = () => {
      delete process.env.DATABASE_CA_CERT;
      delete process.env.DATABASE_SSL_CA;
      delete process.env.DATABASE_CA_CERT_BASE64;
      delete process.env.DATABASE_CA_CERT_PATH;
      delete process.env.PGSSLROOTCERT;
      delete process.env.NODE_EXTRA_CA_CERTS;
    };
    const tmpCaFile = path.join(os.tmpdir(), `viyaan_test_ca_${Date.now()}.crt`);
    try {
      // Escaped-newline inline PEM
      clearCaEnv();
      process.env.DATABASE_CA_CERT = samplePem.replace(/\n/g, '\\n');
      const rInline = resolvePostgresTlsCaConfig({ isSupabaseHost: true });
      assert(
        rInline.certificates.length === 1 && !rInline.error && rInline.source === 'DATABASE_CA_CERT',
        'TLS CA loader parses \\n-escaped inline DATABASE_CA_CERT cleanly'
      );

      // Base64 PEM
      clearCaEnv();
      process.env.DATABASE_CA_CERT_BASE64 = Buffer.from(samplePem, 'utf8').toString('base64');
      const rB64 = resolvePostgresTlsCaConfig({ isSupabaseHost: true });
      assert(
        rB64.certificates.length === 1 && !rB64.error && rB64.source === 'DATABASE_CA_CERT_BASE64',
        'TLS CA loader decodes DATABASE_CA_CERT_BASE64 cleanly'
      );

      // NODE_EXTRA_CA_CERTS file path fallback (fixes dotenv late-load bug)
      clearCaEnv();
      fs.writeFileSync(tmpCaFile, samplePem, 'utf8');
      process.env.NODE_EXTRA_CA_CERTS = tmpCaFile;
      const rExtra = resolvePostgresTlsCaConfig({ isSupabaseHost: true });
      assert(
        rExtra.certificates.length === 1 && !rExtra.error && String(rExtra.source).includes('NODE_EXTRA_CA_CERTS'),
        'TLS CA loader reads NODE_EXTRA_CA_CERTS file directly into pg.Pool ssl.ca'
      );

      // Malformed CA fails closed
      clearCaEnv();
      process.env.DATABASE_CA_CERT = 'NOT_A_VALID_CERTIFICATE';
      const rBad = resolvePostgresTlsCaConfig({ isSupabaseHost: true });
      assert(
        Boolean(rBad.error) && rBad.certificates.length === 0,
        'TLS CA loader fails closed on invalid DATABASE_CA_CERT content'
      );

      // SELF_SIGNED_CERT_IN_CHAIN diagnostic
      const cls = classifyPostgresError({
        code: 'SELF_SIGNED_CERT_IN_CHAIN',
        message: 'self-signed certificate in certificate chain',
      });
      assert(
        cls.code === 'TLS_CERTIFICATE_ERROR' &&
          String(cls.hint || '').includes('prod-ca-2021.crt') &&
          String(cls.hint || '').includes('DATABASE_SSL=true'),
        'SELF_SIGNED_CERT_IN_CHAIN classifies as TLS_CERTIFICATE_ERROR with secure prod-ca-2021.crt remediation'
      );
    } finally {
      try { fs.unlinkSync(tmpCaFile); } catch {}
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete (process.env as any)[k];
        else (process.env as any)[k] = v;
      }
    }
  }

  // =========================================================================
  // 10. Stage 1: Dual-Format VAPID Cryptography & Customer Subscription Lifecycle
  // =========================================================================
  {
    // Helper to extract raw 32-byte base64url private scalar from a generated P-256 PEM key
    const pair1 = generateVapidKeyPair();
    const pair2 = generateVapidKeyPair();
    const pair1Jwk = crypto.createPrivateKey(pair1.privateKeyPem).export({ format: 'jwk' }) as { d: string; x: string; y: string };
    const pair2Jwk = crypto.createPrivateKey(pair2.privateKeyPem).export({ format: 'jwk' }) as { d: string };
    const rawPriv1 = pair1Jwk.d; // 43-char base64url P-256 scalar
    const rawPriv2 = pair2Jwk.d;

    // 10a. Valid PEM keypair loads and produces cryptographically verifiable ES256 VAPID JWT
    const pemLoaded = loadAndValidateVapidKeyPair({
      publicKeyBase64Url: pair1.publicKeyBase64Url,
      privateKeyInput: pair1.privateKeyPem,
    });
    const pemAuth = buildVapidAuthHeader({
      endpoint: 'https://fcm.googleapis.com/fcm/send/stage1-pem',
      subject: 'mailto:alerts@viyaan.ai',
      publicKeyBase64Url: pair1.publicKeyBase64Url,
      privateKeyPem: pair1.privateKeyPem,
    });
    const pemJwt = pemAuth.split('t=')[1].split(',')[0];
    const [pH, pP, pS] = pemJwt.split('.');
    const pubKeyObj1 = crypto.createPublicKey(pemLoaded.keyObject);
    const pemSigValid = crypto.verify(
      'sha256',
      Buffer.from(`${pH}.${pP}`),
      { key: pubKeyObj1, dsaEncoding: 'ieee-p1363' },
      Buffer.from(pS, 'base64url')
    );
    assert(
      pemLoaded.format === 'pem' && pemSigValid === true,
      'Stage 1: Valid PKCS#8 PEM VAPID keypair loads and produces cryptographically valid ES256 JWT'
    );

    // 10b. Valid raw 32-byte base64url (43-char) private key loads and produces verifiable ES256 VAPID JWT
    const rawLoaded = loadAndValidateVapidKeyPair({
      publicKeyBase64Url: pair1.publicKeyBase64Url,
      privateKeyInput: rawPriv1,
    });
    const rawAuth = buildVapidAuthHeader({
      endpoint: 'https://fcm.googleapis.com/fcm/send/stage1-raw',
      subject: 'mailto:alerts@viyaan.ai',
      publicKeyBase64Url: pair1.publicKeyBase64Url,
      privateKeyPem: rawPriv1,
    });
    const rawJwt = rawAuth.split('t=')[1].split(',')[0];
    const [rH, rP, rS] = rawJwt.split('.');
    const rawSigValid = crypto.verify(
      'sha256',
      Buffer.from(`${rH}.${rP}`),
      { key: pubKeyObj1, dsaEncoding: 'ieee-p1363' },
      Buffer.from(rS, 'base64url')
    );
    assert(
      rawPriv1.length === 43 && rawLoaded.format === 'raw_base64url' && rawSigValid === true,
      'Stage 1: Valid 43-char raw base64url VAPID private key loads via JWK and produces cryptographically valid ES256 JWT'
    );

    // 10c. Invalid private key rejected safely without leaking key material
    let invalidRejected = false;
    let leakedSecret = false;
    const fakeSecret = 'SUPER_SECRET_INVALID_KEY_VALUE_12345';
    try {
      loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: fakeSecret });
    } catch (err: any) {
      invalidRejected = true;
      leakedSecret = String(err?.message || '').includes(fakeSecret);
    }
    assert(invalidRejected && !leakedSecret, 'Stage 1: Malformed VAPID private key is rejected safely without exposing input');

    // 10d. Mismatched public/private key pairs (both PEM and raw base64url) rejected safely
    let pemMismatchRejected = false;
    let rawMismatchRejected = false;
    try {
      loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: pair2.privateKeyPem });
    } catch (err: any) {
      pemMismatchRejected = String(err?.message || '').includes('matching P-256 key pair');
    }
    try {
      loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: rawPriv2 });
    } catch (err: any) {
      rawMismatchRejected = String(err?.message || '').includes('matching P-256 key pair');
    }
    assert(
      pemMismatchRejected && rawMismatchRejected,
      'Stage 1: Mismatched PEM and raw base64url VAPID keypairs are both rejected safely'
    );

    // 10e. getRuntimeVapidKeys fails closed on mismatched env keys
    const prevPub = process.env.VAPID_PUBLIC_KEY;
    const prevPriv = process.env.VAPID_PRIVATE_KEY_PEM;
    try {
      process.env.VAPID_PUBLIC_KEY = pair1.publicKeyBase64Url;
      process.env.VAPID_PRIVATE_KEY_PEM = rawPriv2;
      const badRuntime = getRuntimeVapidKeys();
      assert(
        badRuntime.productionReady === false && badRuntime.publicKey === '' && badRuntime.privateKeyPem === null,
        'Stage 1: getRuntimeVapidKeys fails closed when env VAPID public/private keys do not match'
      );
    } finally {
      if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
      else process.env.VAPID_PUBLIC_KEY = prevPub;
      if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY_PEM;
      else process.env.VAPID_PRIVATE_KEY_PEM = prevPriv;
    }

    // 10f. Browser subscription lifecycle: first-time, reuse matching, replace mismatched, denied, unsupported
    const key1Bytes = urlBase64ToUint8Array(pair1.publicKeyBase64Url);
    const key2Bytes = urlBase64ToUint8Array(pair2.publicKeyBase64Url);
    const makeFakeSub = (endpoint: string, appKey: Uint8Array<ArrayBuffer>) => {
      let unsubscribed = false;
      return {
        endpoint,
        options: { applicationServerKey: appKey.buffer },
        toJSON: () => ({ endpoint, keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) } }),
        unsubscribe: async () => {
          unsubscribed = true;
          return true;
        },
        wasUnsubscribed: () => unsubscribed,
      };
    };

    // First-time subscribe
    let subscribeCalls = 0;
    const firstRes = await ensureBrowserPushSubscription(pair1.publicKeyBase64Url, {
      isSupported: () => true,
      requestPermission: async () => 'granted',
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async opts => {
            subscribeCalls++;
            return makeFakeSub('https://fcm.googleapis.com/fcm/send/new_1', opts.applicationServerKey);
          },
        },
      }),
      detectLabel: () => 'Chrome on Windows',
      getUserAgent: () => 'TestUA',
    });
    assert(
      subscribeCalls === 1 && firstRes.reusedExisting === false && firstRes.replacedStaleSubscription === false,
      'Stage 1: First-time browser subscription creates and extracts keys cleanly'
    );

    // Existing valid matching subscription is reused without redundant subscribe()
    const matchingSub = makeFakeSub('https://fcm.googleapis.com/fcm/send/existing_match', key1Bytes);
    let reuseSubCalls = 0;
    const reuseRes = await ensureBrowserPushSubscription(pair1.publicKeyBase64Url, {
      isSupported: () => true,
      requestPermission: async () => 'granted',
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => matchingSub,
          subscribe: async opts => {
            reuseSubCalls++;
            return makeFakeSub('https://fcm.googleapis.com/fcm/send/should_not_run', opts.applicationServerKey);
          },
        },
      }),
    });
    assert(
      doesSubscriptionMatchVapidKey(matchingSub, pair1.publicKeyBase64Url) &&
        reuseRes.reusedExisting === true &&
        reuseRes.replacedStaleSubscription === false &&
        reuseSubCalls === 0 &&
        !matchingSub.wasUnsubscribed(),
      'Stage 1: Existing matching VAPID subscription is reused cleanly without duplicate subscribe calls'
    );

    // Mismatched VAPID public key triggers unsubscribe + fresh re-subscribe
    const staleSub = makeFakeSub('https://fcm.googleapis.com/fcm/send/stale_old_key', key1Bytes);
    let replaceSubCalls = 0;
    const replacedRes = await ensureBrowserPushSubscription(pair2.publicKeyBase64Url, {
      isSupported: () => true,
      requestPermission: async () => 'granted',
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => staleSub,
          subscribe: async opts => {
            replaceSubCalls++;
            return makeFakeSub('https://fcm.googleapis.com/fcm/send/fresh_new_key', opts.applicationServerKey);
          },
        },
      }),
    });
    assert(
      !doesSubscriptionMatchVapidKey(staleSub, pair2.publicKeyBase64Url) &&
        staleSub.wasUnsubscribed() &&
        replaceSubCalls === 1 &&
        replacedRes.replacedStaleSubscription === true &&
        replacedRes.endpoint.includes('fresh_new_key'),
      'Stage 1: Stale VAPID public-key mismatch unsubscribes old subscription and creates fresh subscription'
    );

    // Permission denied & unsupported browser
    let deniedErr = '';
    try {
      await ensureBrowserPushSubscription(pair1.publicKeyBase64Url, {
        isSupported: () => true,
        requestPermission: async () => 'denied',
      });
    } catch (e: any) {
      deniedErr = String(e?.message || '');
    }
    let unsupportedErr = '';
    try {
      await ensureBrowserPushSubscription(pair1.publicKeyBase64Url, { isSupported: () => false });
    } catch (e: any) {
      unsupportedErr = String(e?.message || '');
    }
    assert(
      deniedErr.toLowerCase().includes('blocked') && unsupportedErr.toLowerCase().includes('does not support'),
      'Stage 1: Permission denied and unsupported browser fail with clear customer-friendly messages'
    );

    // 10g. Service Worker rotation sync + deduplication + persistence failure propagation
    let persistedPayloads: any[] = [];
    const rot1 = await syncRotatedPushSubscription(
      {
        type: 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/rotated_1',
          keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
        },
      },
      {
        vapidPublicKey: pair1.publicKeyBase64Url,
        permission: 'granted',
        lastSyncedEndpoint: null,
        persistSubscription: async p => {
          persistedPayloads.push(p);
        },
      }
    );
    const rotDup = await syncRotatedPushSubscription(
      {
        type: 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED',
        subscription: {
          endpoint: 'https://fcm.googleapis.com/fcm/send/rotated_1',
          keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
        },
      },
      {
        vapidPublicKey: pair1.publicKeyBase64Url,
        permission: 'granted',
        lastSyncedEndpoint: rot1.endpoint,
        persistSubscription: async p => {
          persistedPayloads.push(p);
        },
      }
    );
    let persistErrCaught = false;
    try {
      await syncRotatedPushSubscription(
        {
          type: 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED',
          subscription: {
            endpoint: 'https://fcm.googleapis.com/fcm/send/rotated_fail',
            keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
          },
        },
        {
          vapidPublicKey: pair1.publicKeyBase64Url,
          permission: 'granted',
          persistSubscription: async () => {
            throw new Error('Backend persistence failed');
          },
        }
      );
    } catch {
      persistErrCaught = true;
    }
    assert(
      rot1.synced === true &&
        persistedPayloads.length === 1 &&
        rotDup.synced === false &&
        rotDup.reason === 'ALREADY_SYNCED' &&
        persistErrCaught === true,
      'Stage 1: Service worker subscription rotation persists once, deduplicates repeats, and surfaces persistence errors'
    );

    // 10h. End-to-end Customer Relationship Space push payload & /r/:token destination verification
    const custUaEcdh = crypto.createECDH('prime256v1');
    custUaEcdh.generateKeys();
    const custP256dh = custUaEcdh.getPublicKey().toString('base64url');
    const custAuthSecret = crypto.randomBytes(16).toString('base64url');
    const custDeepLink = '/r/cust_rel_token_stage1';
    let capturedCiphertext: Buffer | null = null;
    let capturedAuth = '';
    const custPushFetch = makeMockFetch((_url, init) => {
      const h = (init?.headers || {}) as Record<string, string>;
      capturedAuth = h.Authorization || h.authorization || '';
      capturedCiphertext = init?.body ? Buffer.from(init.body as Uint8Array) : null;
      return { status: 201, body: '' };
    });

    const prevPub2 = process.env.VAPID_PUBLIC_KEY;
    const prevPriv2 = process.env.VAPID_PRIVATE_KEY_PEM;
    try {
      process.env.VAPID_PUBLIC_KEY = pair1.publicKeyBase64Url;
      process.env.VAPID_PRIVATE_KEY_PEM = rawPriv1;
      const custDispatch = await webPushService.dispatchWebPush({
        organizationId: orgA,
        endpoint: 'https://fcm.googleapis.com/fcm/send/customer_rel_sub_1',
        p256dh: custP256dh,
        authSecret: custAuthSecret,
        title: 'Plot 101 Update',
        body: 'Your booking document is ready in your Relationship Space.',
        url: custDeepLink,
        fetchImpl: custPushFetch,
      });
      const decryptedCustPayload = capturedCiphertext
        ? JSON.parse(
            decryptWebPushPayloadAes128Gcm({
              encryptedBody: capturedCiphertext,
              uaPrivateKeyEcdh: custUaEcdh,
              authSecretBase64Url: custAuthSecret,
            }).toString('utf8')
          )
        : null;
      const swSrc = fs.readFileSync(path.resolve('public', 'sw.js'), 'utf8');
      assert(
        custDispatch.accepted === true &&
          capturedAuth.startsWith('vapid t=') &&
          decryptedCustPayload?.url === custDeepLink &&
          decryptedCustPayload?.title === 'Plot 101 Update' &&
          swSrc.includes('VIYAAN_PUSH_SUBSCRIPTION_CHANGED') &&
          swSrc.includes('new URL(rawTarget, self.location.origin)'),
        'Stage 1: Customer Web Push signs with raw base64url VAPID key, encrypts /r/:token deep link in aes128gcm, and sw.js resolves click navigation'
      );
    } finally {
      if (prevPub2 === undefined) delete process.env.VAPID_PUBLIC_KEY;
      else process.env.VAPID_PUBLIC_KEY = prevPub2;
      if (prevPriv2 === undefined) delete process.env.VAPID_PRIVATE_KEY_PEM;
      else process.env.VAPID_PRIVATE_KEY_PEM = prevPriv2;
    }

    // 10i. Stage 1 Corrective Patch — Findings 1, 2, 3 & Final Findings A & B Regression Tests
    // Finding 1 + A: Closed-tab rotation followed by customer revisit + old endpoint cleaned up
    const rotatedSubClosedTab = makeFakeSub('https://fcm.googleapis.com/fcm/send/closed_tab_rotated_new', key1Bytes);
    const persistedCalls: string[] = [];
    const cleanedCalls: string[] = [];
    const revisitRes = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair1.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: null,
      previousKnownEndpoint: 'https://fcm.googleapis.com/fcm/send/closed_tab_old',
      getExistingSubscription: async () => rotatedSubClosedTab,
      persistSubscription: async p => {
        persistedCalls.push(p.endpoint);
      },
      cleanupPreviousEndpoint: async oldEp => {
        cleanedCalls.push(oldEp);
      },
    });
    assert(
      revisitRes.action === 'SYNCED_EXISTING' &&
        revisitRes.endpoint === 'https://fcm.googleapis.com/fcm/send/closed_tab_rotated_new' &&
        persistedCalls.length === 1 &&
        cleanedCalls.length === 1 &&
        cleanedCalls[0] === 'https://fcm.googleapis.com/fcm/send/closed_tab_old',
      'Stage 1 Patch (Finding 1): Closed-tab subscription rotation is synchronized on next customer visit and old endpoint cleaned up'
    );

    // Same-session duplicate synchronization safety (once confirmed in THIS page load)
    const dupCheckRes = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair1.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: 'https://fcm.googleapis.com/fcm/send/closed_tab_rotated_new',
      previousKnownEndpoint: 'https://fcm.googleapis.com/fcm/send/closed_tab_rotated_new',
      getExistingSubscription: async () => rotatedSubClosedTab,
      persistSubscription: async p => {
        persistedCalls.push(p.endpoint);
      },
    });
    assert(
      dupCheckRes.action === 'ALREADY_SYNCED' && persistedCalls.length === 1,
      'Stage 1 Patch (Finding 1): Already-synchronized subscription skips redundant writes within the same page session'
    );

    // Finding A: Multi-device / stale localStorage marker NEVER suppresses authoritative sync on a new page load
    // (even when another device is active on the backend and previousKnownEndpoint matches existing.endpoint!)
    const multiDeviceSub = makeFakeSub('https://fcm.googleapis.com/fcm/send/device_b_missing_on_backend', key1Bytes);
    const newPageLoadRes = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair1.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: null, // Fresh page load!
      previousKnownEndpoint: 'https://fcm.googleapis.com/fcm/send/device_b_missing_on_backend', // Stale localStorage marker!
      getExistingSubscription: async () => multiDeviceSub,
      persistSubscription: async p => {
        persistedCalls.push(p.endpoint);
      },
    });
    assert(
      newPageLoadRes.action === 'SYNCED_EXISTING' &&
        newPageLoadRes.endpoint === 'https://fcm.googleapis.com/fcm/send/device_b_missing_on_backend' &&
        persistedCalls.length === 2,
      'Stage 1 Patch (Finding A): Fresh page load authoritatively syncs current browser endpoint even when localStorage marker matches and another device is active'
    );

    // Failed synchronization followed by successful retry
    let failOnce = true;
    let firstSyncFailed = false;
    try {
      await reconcileBrowserPushSubscription({
        vapidPublicKey: pair1.publicKeyBase64Url,
        permission: 'granted',
        sessionSyncedEndpoint: null,
        previousKnownEndpoint: null,
        getExistingSubscription: async () => rotatedSubClosedTab,
        persistSubscription: async () => {
          if (failOnce) {
            failOnce = false;
            throw new Error('Transient 503');
          }
        },
      });
    } catch {
      firstSyncFailed = true;
    }
    const retryRes = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair1.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: null,
      previousKnownEndpoint: null,
      getExistingSubscription: async () => rotatedSubClosedTab,
      persistSubscription: async () => {},
    });
    assert(
      firstSyncFailed === true && retryRes.action === 'SYNCED_EXISTING',
      'Stage 1 Patch (Finding 1/A): Failed synchronization surfaces error and succeeds cleanly on subsequent retry'
    );

    // Finding 2: Stale VAPID-key replacement cleans up previous endpoint AFTER persisting new; cleanup failure preserves new subscription
    const staleOldSub = makeFakeSub('https://fcm.googleapis.com/fcm/send/stale_vapid_old', key1Bytes);
    const callOrder: string[] = [];
    const replaceWithCleanup = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair2.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: null,
      previousKnownEndpoint: staleOldSub.endpoint,
      getExistingSubscription: async () => staleOldSub,
      ensureSubscription: async () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/replacement_vapid_new',
        p256dh: 'B'.repeat(87),
        authSecret: 'A'.repeat(22),
        deviceLabel: 'Chrome on Windows',
        userAgent: 'TestUA',
        replacedStaleSubscription: true,
        reusedExisting: false,
        previousEndpoint: staleOldSub.endpoint,
      }),
      persistSubscription: async p => {
        callOrder.push(`persist:${p.endpoint}`);
      },
      cleanupPreviousEndpoint: async oldEp => {
        callOrder.push(`cleanup:${oldEp}`);
      },
    });
    assert(
      replaceWithCleanup.action === 'REPLACED_STALE' &&
        replaceWithCleanup.cleanedPreviousEndpoint === true &&
        callOrder[0] === 'persist:https://fcm.googleapis.com/fcm/send/replacement_vapid_new' &&
        callOrder[1] === 'cleanup:https://fcm.googleapis.com/fcm/send/stale_vapid_old',
      'Stage 1 Patch (Finding 2): Stale VAPID replacement persists new endpoint first and removes previous endpoint after'
    );

    const replaceCleanupFail = await reconcileBrowserPushSubscription({
      vapidPublicKey: pair2.publicKeyBase64Url,
      permission: 'granted',
      sessionSyncedEndpoint: null,
      previousKnownEndpoint: staleOldSub.endpoint,
      getExistingSubscription: async () => staleOldSub,
      ensureSubscription: async () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/replacement_survives_cleanup_err',
        p256dh: 'B'.repeat(87),
        authSecret: 'A'.repeat(22),
        deviceLabel: 'Chrome on Windows',
        userAgent: 'TestUA',
        replacedStaleSubscription: true,
        reusedExisting: false,
        previousEndpoint: staleOldSub.endpoint,
      }),
      persistSubscription: async () => {},
      cleanupPreviousEndpoint: async () => {
        throw new Error('Cleanup HTTP 500');
      },
    });
    assert(
      replaceCleanupFail.action === 'REPLACED_STALE' &&
        replaceCleanupFail.endpoint === 'https://fcm.googleapis.com/fcm/send/replacement_survives_cleanup_err' &&
        replaceCleanupFail.cleanedPreviousEndpoint === false &&
        Boolean(replaceCleanupFail.cleanupError),
      'Stage 1 Patch (Finding 2): Old endpoint cleanup failure does not lose the newly persisted subscription'
    );

    // Finding B: Shared concurrency coordinator serializes simultaneous reconcile + manual enable + SW rotation
    const coord = createPushOperationCoordinator();
    let inFlightNow = 0;
    let maxConcurrent = 0;
    const timeline: string[] = [];
    let sessionEp: string | null = null;
    const persistedEndpoints: string[] = [];
    const deletedEndpoints: string[] = [];

    const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    const pReconcile = coord.run(async () => {
      inFlightNow++;
      maxConcurrent = Math.max(maxConcurrent, inFlightNow);
      timeline.push('reconcile:start');
      await delay(25);
      persistedEndpoints.push('https://fcm.googleapis.com/fcm/send/ep_1');
      sessionEp = 'https://fcm.googleapis.com/fcm/send/ep_1';
      timeline.push('reconcile:end');
      inFlightNow--;
      return 'reconciled';
    });
    const pManual = coord.run(async () => {
      inFlightNow++;
      maxConcurrent = Math.max(maxConcurrent, inFlightNow);
      timeline.push('manual:start');
      // Sees sessionEp already synced by reconcile — skips duplicate write!
      if (sessionEp !== 'https://fcm.googleapis.com/fcm/send/ep_1') {
        persistedEndpoints.push('https://fcm.googleapis.com/fcm/send/ep_1');
      }
      timeline.push('manual:end');
      inFlightNow--;
      return 'manual_reused';
    });
    const pRotation = coord.run(async () => {
      inFlightNow++;
      maxConcurrent = Math.max(maxConcurrent, inFlightNow);
      timeline.push('rotation:start');
      const prev = sessionEp;
      const next = 'https://fcm.googleapis.com/fcm/send/ep_2_rotated';
      persistedEndpoints.push(next);
      sessionEp = next;
      if (prev && prev !== next) deletedEndpoints.push(prev);
      timeline.push('rotation:end');
      inFlightNow--;
      return 'rotated';
    });
    const [r1, r2, r3] = await Promise.all([pReconcile, pManual, pRotation]);
    assert(
      maxConcurrent === 1 &&
        coord.isBusy() === false &&
        timeline.join(',') === 'reconcile:start,reconcile:end,manual:start,manual:end,rotation:start,rotation:end' &&
        r1.isLatest() === false &&
        r2.isLatest() === false &&
        r3.isLatest() === true &&
        persistedEndpoints.length === 2 &&
        deletedEndpoints.length === 1 &&
        deletedEndpoints[0] === 'https://fcm.googleapis.com/fcm/send/ep_1' &&
        !deletedEndpoints.includes('https://fcm.googleapis.com/fcm/send/ep_2_rotated'),
      'Stage 1 Patch (Finding B): Shared coordinator serializes simultaneous reconcile + manual enable + SW rotation with zero overlap, stale-epoch detection, and safe cleanup'
    );

    // Coordinator releases lock cleanly after error so subsequent retries succeed without deadlocking
    let errThrown = false;
    try {
      await coord.run(async () => {
        throw new Error('Simulated failure');
      });
    } catch {
      errThrown = true;
    }
    const afterErr = await coord.run(async () => 'recovered');
    assert(
      errThrown === true && afterErr.result === 'recovered' && coord.isBusy() === false,
      'Stage 1 Patch (Finding B): Coordinator releases lock on failure so subsequent retries never deadlock'
    );

    // Multi-customer isolation & cross-customer 409 ownership protection preserved on backend upsert
    const cust1 = await customerRepository.createCustomer(ctxA1, { customerName: 'Customer One', city: 'Chennai', customerStatus: 'ACTIVE' });
    const cust2 = await customerRepository.createCustomer(ctxA1, { customerName: 'Customer Two', city: 'Chennai', customerStatus: 'ACTIVE' });
    const sharedEp = `https://fcm.googleapis.com/fcm/send/iso_${crypto.randomUUID().slice(0, 8)}`;
    await webPushService.registerSubscription(ctxA1, {
      customerId: cust1.customer.id,
      endpoint: sharedEp,
      p256dh: 'B'.repeat(87),
      authSecret: 'A'.repeat(22),
      deviceLabel: 'Customer 1 Phone',
    });
    let crossCustBlocked = false;
    try {
      await webPushService.registerSubscription(ctxA1, {
        customerId: cust2.customer.id,
        endpoint: sharedEp,
        p256dh: 'B'.repeat(87),
        authSecret: 'A'.repeat(22),
        deviceLabel: 'Customer 2 Hijack',
      });
    } catch (e: any) {
      crossCustBlocked = e?.statusCode === 409 && e?.code === 'SUBSCRIPTION_OWNED_BY_OTHER_CUSTOMER';
    }
    assert(
      crossCustBlocked === true,
      'Stage 1 Patch: Multi-customer subscription isolation blocks cross-customer endpoint hijacking (HTTP 409)'
    );

    // Finding 3 (7, 8): Padded base64url key acceptance & invalid padding rejection
    const paddedLoaded = loadAndValidateVapidKeyPair({
      publicKeyBase64Url: `${pair1.publicKeyBase64Url}=`,
      privateKeyInput: `${rawPriv1}=`,
    });
    let invalidDoublePadRejected = false;
    let invalidTriplePadRejected = false;
    let invalidMidPadRejected = false;
    try { loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: `${rawPriv1}==` }); } catch { invalidDoublePadRejected = true; }
    try { loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: `${rawPriv1}===` }); } catch { invalidTriplePadRejected = true; }
    try { loadAndValidateVapidKeyPair({ publicKeyBase64Url: pair1.publicKeyBase64Url, privateKeyInput: `${rawPriv1.slice(0, 10)}=${rawPriv1.slice(11)}` }); } catch { invalidMidPadRejected = true; }
    assert(
      paddedLoaded.format === 'raw_base64url' &&
        invalidDoublePadRejected &&
        invalidTriplePadRejected &&
        invalidMidPadRejected,
      'Stage 1 Patch (Finding 3): Valid padded base64url VAPID keys are accepted and malformed padding is rejected'
    );

    // Finding 3 (9, 10, 11): Valid mailto:/https:// subjects accepted; invalid subjects rejected early
    const okMailto = validateVapidSubject('mailto:alerts@viyaan.ai');
    const okHttps = validateVapidSubject('https://nova-property-explorer.onrender.com');
    let httpRejected = false;
    let bareEmailRejected = false;
    let emptySubRejected = false;
    try { validateVapidSubject('http://insecure.example.com'); } catch { httpRejected = true; }
    try { validateVapidSubject('alerts@viyaan.ai'); } catch { bareEmailRejected = true; }
    try { validateVapidSubject(''); } catch { emptySubRejected = true; }
    assert(
      okMailto === 'mailto:alerts@viyaan.ai' &&
        okHttps === 'https://nova-property-explorer.onrender.com' &&
        httpRejected &&
        bareEmailRejected &&
        emptySubRejected,
      'Stage 1 Patch (Finding 3): RFC 8292 VAPID subject validation accepts mailto:/https:// and rejects invalid schemes early'
    );
  }
}
