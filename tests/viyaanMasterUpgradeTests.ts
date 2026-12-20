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
  getRuntimeVapidKeys,
} from '../server/services/communications/webPushService.ts';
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
}
