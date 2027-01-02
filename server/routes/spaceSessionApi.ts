/**
 * Tenant-Scoped Customer App Public Routes:
 * - GET  /api/public/brand-assets/:organizationId/:filename
 * - GET  /api/public/tenants/:orgSlug/branding
 * - GET  /api/public/tenants/:orgSlug/manifest.webmanifest
 * - GET  /api/public/app-shell/:orgSlug
 * - POST /api/public/space-session/exchange
 * - GET/POST/PUT/DELETE /api/public/space-session/:orgSlug/*
 *
 * Security invariants:
 * - Zero raw customer URL tokens in manifests, HTML shells, or public branding JSON.
 * - Cookie is HttpOnly, SameSite=Lax (+ Secure in HTTPS/prod), path-scoped to `/api/public/space-session/<orgSlug>`.
 * - All state-changing session routes enforce `assertSpaceSessionCsrf(req)`.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express, { Request, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import {
  buildTenantWebAppManifest,
  renderTenantAppShellHtml,
  resolvePublicTenantBrandingBySlug,
  toPublicTenantBrandingDto,
} from '../services/branding/tenantBrandingService.ts';
import { fcmPushService, getFcmRuntimeStatus } from '../services/communications/fcmPushService.ts';
import { universalCommEngine } from '../services/communications/universalCommEngine.ts';
import { getRuntimeVapidKeys, webPushService } from '../services/communications/webPushService.ts';
import { issueWsTicket } from '../services/connect/realtimeGateway.ts';
import { updateRecallService } from '../services/connect/updateRecallService.ts';
import { notificationIntelligenceService } from '../services/notifications/notificationIntelligenceService.ts';
import { buildPublicSpaceOverviewForResolvedIdentity } from '../services/relationship/relationshipSpaceService.ts';
import {
  assertSpaceSessionCsrf,
  buildClearSpaceSessionCookieHeader,
  buildSpaceSessionCookieHeader,
  createDeviceSessionFromRawToken,
  isRequestSecureForCookie,
  readSpaceSessionCookie,
  resolveActiveDeviceSession,
  revokeDeviceSession,
} from '../services/relationship/spaceSessionService.ts';
import { getLocalPublicTenantBrandAsset } from '../services/storage/objectStorage.ts';
import { isValidUuid, TenantDomainError } from '../services/tenant/types.ts';

export const tenantPwaPublicRouter = express.Router();

let cachedIndexHtmlTemplate: { path: string; mtimeMs: number; html: string } | null = null;
let cachedRemoteIndexHtml: { url: string; fetchedAt: number; html: string } | null = null;
const REMOTE_SHELL_TTL_MS = 60_000;

export function loadSpaIndexHtmlTemplate(): string {
  const candidates = [
    path.resolve(process.cwd(), 'dist', 'index.html'),
    path.resolve(process.cwd(), 'index.html'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const stat = fs.statSync(p);
      if (cachedIndexHtmlTemplate && cachedIndexHtmlTemplate.path === p && cachedIndexHtmlTemplate.mtimeMs === stat.mtimeMs) {
        return cachedIndexHtmlTemplate.html;
      }
      const html = fs.readFileSync(p, 'utf8');
      cachedIndexHtmlTemplate = { path: p, mtimeMs: stat.mtimeMs, html };
      return html;
    } catch {}
  }
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><meta name="theme-color" content="#0a0d12" /><title>Customer Space</title><meta name="description" content="Customer Space" /><meta property="og:title" content="Customer Space" /><meta property="og:description" content="Customer Space" /><link rel="icon" type="image/png" href="/viyaan-ai-logo.png" /><link rel="manifest" href="/manifest.webmanifest" /><link rel="apple-touch-icon" href="/viyaan-ai-logo.png" /><meta name="apple-mobile-web-app-title" content="Customer Space" /></head><body><div id="root"></div></body></html>`;
}

/**
 * In split Vercel (frontend CDN) + Render (backend API) production deployments,
 * Vite asset hashes in `index.html` depend on build-time `VITE_*` env vars configured on Vercel.
 * Fetch `${PUBLIC_APP_URL}/index.html` (strictly server-configured HTTPS origin, never from request headers)
 * with a 60s cache + 2.5s timeout so `/s/:orgSlug` always references Vercel's live `/assets/*` bundle hashes,
 * gracefully falling back to local `dist/index.html` in dev/test or on upstream timeout.
 */
async function loadCanonicalSpaIndexHtmlTemplate(): Promise<string> {
  if (process.env.NODE_ENV !== 'production') {
    return loadSpaIndexHtmlTemplate();
  }
  const rawBase = String(process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (!rawBase.startsWith('https://')) {
    return loadSpaIndexHtmlTemplate();
  }
  let targetUrl: string;
  try {
    const u = new URL(rawBase);
    targetUrl = `${u.origin}/index.html`;
  } catch {
    return loadSpaIndexHtmlTemplate();
  }

  const now = Date.now();
  if (cachedRemoteIndexHtml && cachedRemoteIndexHtml.url === targetUrl && now - cachedRemoteIndexHtml.fetchedAt < REMOTE_SHELL_TTL_MS) {
    return cachedRemoteIndexHtml.html;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      headers: { Accept: 'text/html' },
      signal: ctrl.signal,
    });
    if (resp.ok) {
      const ct = String(resp.headers.get('content-type') || '').toLowerCase();
      const text = await resp.text();
      if (ct.includes('text/html') && text.length > 100 && text.length < 65_536 && text.includes('id="root"')) {
        cachedRemoteIndexHtml = { url: targetUrl, fetchedAt: now, html: text };
        return text;
      }
    }
  } catch {
    // Serve last known good remote shell if available before falling back to local dist/index.html
    if (cachedRemoteIndexHtml && cachedRemoteIndexHtml.url === targetUrl) {
      return cachedRemoteIndexHtml.html;
    }
  } finally {
    clearTimeout(timer);
  }
  return loadSpaIndexHtmlTemplate();
}

function handleSessionError(res: Response, err: unknown, fallback = 'Customer session request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ success: false, error: err.message, code: err.code });
  }
  console.error('[Space Session API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ success: false, error: fallback });
}

async function recordCustomerSessionActivity(input: {
  organizationId: string;
  customerId: string;
  activityType: string;
  title: string;
  details: Record<string, unknown>;
  dedupeKey: string;
  occurredAt: string;
}): Promise<void> {
  const activityId = `act_${crypto.randomUUID().slice(0, 12)}`;
  if (isPostgresEnabled()) {
    try {
      await withPostgresTransaction(
        { tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          await db.query(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, 'RELATIONSHIP_SPACE', $7, NULL, $8::timestamptz, $8::timestamptz)
             ON CONFLICT (organization_id, dedupe_key) DO NOTHING`,
            [
              activityId,
              input.organizationId,
              input.customerId,
              input.activityType,
              input.title,
              JSON.stringify(input.details),
              input.dedupeKey,
              input.occurredAt,
            ]
          );
        }
      );
    } catch {}
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT OR IGNORE INTO customer_activities (
           id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
      )
      .run(
        activityId,
        input.organizationId,
        input.customerId,
        input.activityType,
        input.title,
        JSON.stringify(input.details),
        input.dedupeKey,
        input.occurredAt,
        input.occurredAt
      );
  } catch {}
}

// 1. Public Brand Asset Server (local-dev / explicit local driver; strictly validated content-addressed images)
tenantPwaPublicRouter.get(
  '/brand-assets/:organizationId/:filename',
  rateLimit('public_brand_assets', 240, 60_000),
  (req: Request, res: Response) => {
    const asset = getLocalPublicTenantBrandAsset(
      String(req.params.organizationId || ''),
      String(req.params.filename || '')
    );
    if (!asset) {
      return res.status(404).json({ success: false, error: 'Brand asset not found.' });
    }
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.status(200).send(asset.buffer);
  }
);

// 2. Public Tenant Branding Metadata (strictly non-confidential brand fields; zero PII)
tenantPwaPublicRouter.get(
  '/tenants/:orgSlug/branding',
  rateLimit('public_tenant_branding', 600, 60_000),
  async (req: Request, res: Response) => {
    try {
      const branding = await resolvePublicTenantBrandingBySlug(String(req.params.orgSlug || ''));
      if (!branding) {
        return res.status(404).json({ success: false, code: 'TENANT_NOT_FOUND', error: 'Company workspace not found.' });
      }
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json({ success: true, branding: toPublicTenantBrandingDto(branding) });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to load company branding.');
    }
  }
);

// 3. Dynamic Multi-Tenant Web App Manifest (ZERO customer tokens or PII)
tenantPwaPublicRouter.get(
  '/tenants/:orgSlug/manifest.webmanifest',
  rateLimit('public_tenant_manifest', 600, 60_000),
  async (req: Request, res: Response) => {
    try {
      const branding = await resolvePublicTenantBrandingBySlug(String(req.params.orgSlug || ''));
      if (!branding) {
        return res.status(404).json({ success: false, code: 'TENANT_NOT_FOUND', error: 'Company manifest not found.' });
      }
      const manifest = buildTenantWebAppManifest(branding);
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(JSON.stringify(manifest, null, 2));
    } catch (err) {
      return handleSessionError(res, err, 'Unable to generate company app manifest.');
    }
  }
);

// 4. Server-Rendered Initial HTML Shell for `/s/:orgSlug` (injects tenant manifest, title, theme-color, apple-touch-icon before JS boots)
tenantPwaPublicRouter.get(
  '/app-shell/:orgSlug',
  rateLimit('public_tenant_app_shell', 600, 60_000),
  async (req: Request, res: Response) => {
    try {
      const branding = await resolvePublicTenantBrandingBySlug(String(req.params.orgSlug || ''));
      const baseHtml = await loadCanonicalSpaIndexHtmlTemplate();
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('Vary', 'Origin');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!branding) {
        return res.status(200).send(baseHtml);
      }
      return res.status(200).send(renderTenantAppShellHtml(baseHtml, branding));
    } catch {
      return res.status(200).send(loadSpaIndexHtmlTemplate());
    }
  }
);

const exchangeSchema = z.object({
  token: z.string().trim().min(16).max(128),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
}).strict();

// 5. Secure Customer Token -> HttpOnly Device Session Exchange
tenantPwaPublicRouter.post(
  '/space-session/exchange',
  rateLimit('space_session_exchange', 120, 60_000, { keyStrategy: 'space_session' }),
  validateBody(exchangeSchema),
  async (req: Request, res: Response) => {
    try {
      const created = await createDeviceSessionFromRawToken({
        rawToken: req.body.token,
        deviceLabel: req.body.deviceLabel ?? null,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      });

      const overview = await buildPublicSpaceOverviewForResolvedIdentity({
        organizationId: created.organizationId,
        orgSlug: created.orgSlug,
        orgName: created.orgName,
        customerId: created.customerId,
        customerName: created.customerName,
        customerCity: created.customerCity,
        spaceStatus: created.spaceStatus,
        requiresVerification: created.requiresVerification,
        purchaseCount: created.purchaseCount,
      });

      res.setHeader(
        'Set-Cookie',
        buildSpaceSessionCookieHeader({
          orgSlug: created.orgSlug,
          rawSessionToken: created.rawSessionToken,
          isSecure: isRequestSecureForCookie(req),
        })
      );
      res.setHeader('Cache-Control', 'no-store, private');
      return res.status(200).json({
        success: true,
        orgSlug: created.orgSlug,
        appPath: `/s/${encodeURIComponent(created.orgSlug)}`,
        expiresAt: created.expiresAt,
        overview,
      });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to start customer device session.');
    }
  }
);

// Helper to require an active device session for `/space-session/:orgSlug/*`
async function requireActiveSession(req: Request, res: Response, requireCsrf: boolean) {
  const orgSlug = String(req.params.orgSlug || '').trim().toLowerCase();
  if (requireCsrf) {
    assertSpaceSessionCsrf(req);
  }
  const rawCookie = readSpaceSessionCookie(req);
  const session = await resolveActiveDeviceSession({ rawSessionToken: rawCookie, orgSlug });
  if (!session) {
    res.setHeader('Cache-Control', 'no-store, private');
    const branding = await resolvePublicTenantBrandingBySlug(orgSlug).catch(() => null);
    res.status(401).json({
      success: false,
      code: 'SPACE_SESSION_REQUIRED',
      error: 'Your device session has expired or been signed out. Please reopen using your personal link from the company.',
      branding: branding ? toPublicTenantBrandingDto(branding) : null,
    });
    return null;
  }
  return session;
}

// 6. Load Active Device Session Overview (`GET /api/public/space-session/:orgSlug`)
tenantPwaPublicRouter.get(
  '/space-session/:orgSlug',
  rateLimit('space_session_read', 90, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      let purchaseCount = 0;
      if (isPostgresEnabled()) {
        purchaseCount = await withPostgresTransaction(
          { readOnly: true, tenantContext: { organizationId: session.organizationId, source: 'system' } },
          async db => {
            const r = await db.query<{ c: number }>(
              `SELECT COUNT(*)::int AS c FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = $2`,
              [session.organizationId, session.customerId]
            );
            return Number(r.rows[0]?.c || 0);
          }
        );
      } else {
        const r = getDb()
          .prepare(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`)
          .get(session.organizationId, session.customerId) as { c: number } | undefined;
        purchaseCount = Number(r?.c || 0);
      }
      const overview = await buildPublicSpaceOverviewForResolvedIdentity({
        organizationId: session.organizationId,
        orgSlug: session.orgSlug,
        orgName: session.orgName,
        customerId: session.customerId,
        customerName: session.customerName,
        customerCity: session.customerCity,
        spaceStatus: session.spaceStatus,
        requiresVerification: session.requiresVerification,
        purchaseCount,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({
        success: true,
        overview,
        session: {
          expiresAt: session.expiresAt,
          orgSlug: session.orgSlug,
        },
      });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to load customer workspace.');
    }
  }
);

const logoutBodySchema = z.object({
  fcmToken: z.string().trim().min(60).max(4096).optional(),
  pushEndpoint: z.string().trim().url().max(1000).optional(),
}).strict();

// 7. Sign Out of This Device (revokes ONLY current device session & optional push binding on this browser)
tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/logout',
  rateLimit('space_session_logout', 30, 60_000, { keyStrategy: 'space_session' }),
  validateBody(logoutBodySchema),
  async (req: Request, res: Response) => {
    try {
      assertSpaceSessionCsrf(req);
      const orgSlug = String(req.params.orgSlug || '').trim().toLowerCase();
      const rawCookie = readSpaceSessionCookie(req);
      const session = await resolveActiveDeviceSession({ rawSessionToken: rawCookie, orgSlug });
      if (session) {
        if (req.body.fcmToken) {
          await fcmPushService
            .revokeCustomerToken(session.systemCtx, {
              customerId: session.customerId,
              token: req.body.fcmToken,
            })
            .catch(() => {});
        }
        if (req.body.pushEndpoint) {
          await webPushService
            .unsubscribe(session.systemCtx, {
              customerId: session.customerId,
              endpoint: req.body.pushEndpoint,
            })
            .catch(() => {});
        }
        await revokeDeviceSession({ rawSessionToken: rawCookie, orgSlug, reason: 'CUSTOMER_DEVICE_SIGN_OUT' });
      }
      res.setHeader('Set-Cookie', buildClearSpaceSessionCookieHeader(orgSlug, isRequestSecureForCookie(req)));
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, signedOut: true });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to sign out of this device.');
    }
  }
);

// 8. Cookie-Session WS Ticket, Notifications, Preferences, Push/FCM, Requests & Engagement
tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/ws-ticket',
  rateLimit('space_session_ws', 30, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const ticketData = issueWsTicket({
        organizationId: session.organizationId,
        subjectType: 'PORTAL_CUSTOMER',
        subjectId: session.customerId,
        displayName: session.customerName || 'Customer',
      });
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, ...ticketData });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to issue realtime connection ticket.');
    }
  }
);

tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/notifications',
  rateLimit('space_session_notifs', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const rawLimit = Number(req.query.limit);
      const rawOffset = Number(req.query.offset);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.floor(rawLimit)) : 25;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.min(10_000, Math.floor(rawOffset)) : 0;
      const unreadOnly = String(req.query.unreadOnly || '').toLowerCase() === 'true';
      const [notifData, prefs, devices, fcmDevices, pushDiagnostics] = await Promise.all([
        notificationIntelligenceService.listCustomerNotifications(session.organizationId, session.customerId, {
          limit,
          offset,
          unreadOnly,
        }),
        universalCommEngine.getNotificationPreferences(session.systemCtx, session.customerId),
        webPushService.listActiveSubscriptions(session.systemCtx, session.customerId),
        fcmPushService.listPublicCustomerDevices(session.systemCtx, session.customerId),
        webPushService.getCustomerPushDiagnostics(session.systemCtx, session.customerId),
      ]);
      const vapid = getRuntimeVapidKeys();
      const fcmStatus = getFcmRuntimeStatus();
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({
        success: true,
        ...notifData,
        preferences: prefs,
        activeDeviceCount: devices.length + fcmDevices.length,
        activeVapidDeviceCount: devices.length,
        activeFcmDeviceCount: fcmDevices.length,
        fcmReady: fcmStatus.productionReady,
        fcmDevices,
        vapidPublicKey: vapid.publicKey,
        vapidReady: pushDiagnostics.vapidReady,
        pushDiagnostics,
      });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to load customer notifications.');
    }
  }
);

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/notifications/:id/read',
  rateLimit('space_session_notifs_read', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const notification = await notificationIntelligenceService.markRead(
        session.organizationId,
        'CUSTOMER',
        String(req.params.id),
        { customerId: session.customerId }
      );
      return res.json({ success: true, notification });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to mark notification as read.');
    }
  }
);

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/notifications/read-all',
  rateLimit('space_session_notifs_read', 30, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const updatedCount = await notificationIntelligenceService.markAllRead(session.organizationId, 'CUSTOMER', {
        customerId: session.customerId,
      });
      return res.json({ success: true, updatedCount });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to mark all notifications as read.');
    }
  }
);

const sessionPrefSchema = z.object({
  whatsappEnabled: z.boolean().optional(),
  smsEnabled: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  emailEnabled: z.boolean().optional(),
  webPushEnabled: z.boolean().optional(),
  quietHoursStart: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  quietHoursEnd: z.string().regex(/^\d{1,2}:\d{2}$/).nullable().optional(),
  optedOutAll: z.boolean().optional(),
  categoryPreferences: z.object({
    companyUpdates: z.boolean().optional(),
    projectUpdates: z.boolean().optional(),
    bookingUpdates: z.boolean().optional(),
    documentUpdates: z.boolean().optional(),
    appointmentReminders: z.boolean().optional(),
    announcements: z.boolean().optional(),
  }).strict().optional(),
}).strict();

tenantPwaPublicRouter.put(
  '/space-session/:orgSlug/notifications/preferences',
  rateLimit('space_session_prefs', 30, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionPrefSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const preferences = await universalCommEngine.upsertNotificationPreferences(session.systemCtx, session.customerId, req.body);
      return res.json({ success: true, preferences });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to save notification preferences.');
    }
  }
);

const sessionFcmTokenSchema = z.object({
  token: z.string().trim().min(60).max(4096),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
  platform: z.enum(['ANDROID_CHROME', 'WINDOWS_CHROME', 'EDGE', 'IOS_PWA', 'WEB']).optional(),
  previousToken: z.string().trim().min(60).max(4096).nullable().optional(),
  replacedVapidEndpoint: z.string().trim().url().max(1000).nullable().optional(),
}).strict();

const sessionFcmStatusSchema = z.object({
  token: z.string().trim().min(60).max(4096),
}).strict();

const sessionFcmDeleteSchema = z.object({
  token: z.string().trim().min(60).max(4096).optional(),
}).strict();

const sessionPushSubSchema = z.object({
  endpoint: z.string().trim().url().max(1000),
  p256dh: z.string().trim().min(10).max(512),
  authSecret: z.string().trim().min(8).max(256),
  deviceLabel: z.string().trim().max(120).nullable().optional(),
}).strict();

const sessionPushUnsubSchema = z.object({
  endpoint: z.string().trim().url().max(1000).optional(),
}).strict();

const sessionRequestSchema = z.object({
  subject: z.string().trim().min(2).max(160).optional(),
  message: z.string().trim().min(2).max(2000),
}).strict();

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/notifications/fcm-token',
  rateLimit('space_session_fcm', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionFcmTokenSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const { device, replacedPrevious } = await fcmPushService.registerCustomerToken(session.systemCtx, {
        customerId: session.customerId,
        relationshipSpaceId: session.relationshipSpaceId,
        token: req.body.token,
        deviceLabel: req.body.deviceLabel ?? null,
        platform: req.body.platform,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
        previousToken: req.body.previousToken ?? null,
      });
      if (req.body.replacedVapidEndpoint) {
        await webPushService
          .unsubscribe(session.systemCtx, { customerId: session.customerId, endpoint: req.body.replacedVapidEndpoint })
          .catch(() => {});
      }
      await universalCommEngine.upsertNotificationPreferences(session.systemCtx, session.customerId, {
        webPushEnabled: true,
        optedOutAll: false,
      });
      const now = new Date().toISOString();
      await recordCustomerSessionActivity({
        organizationId: session.organizationId,
        customerId: session.customerId,
        activityType: 'NOTIFICATIONS_ENABLED',
        title: 'Customer enabled Firebase browser notifications',
        details: { deviceId: device.id, deviceLabel: device.deviceLabel, platform: device.platform, provider: 'FCM' },
        dedupeKey: `fcm_sub:${device.id}:${now.slice(0, 10)}`,
        occurredAt: now,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      return res.status(201).json({ success: true, device, replacedPrevious });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to register Firebase notification token.');
    }
  }
);

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/notifications/fcm-token/status',
  rateLimit('space_session_fcm_status', 60, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionFcmStatusSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const statusRes = await fcmPushService.verifyCustomerTokenStatus(session.systemCtx, {
        customerId: session.customerId,
        token: req.body.token,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, ...statusRes });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to verify notification registration status.');
    }
  }
);

tenantPwaPublicRouter.delete(
  '/space-session/:orgSlug/notifications/fcm-token',
  rateLimit('space_session_fcm_del', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionFcmDeleteSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const revokedCount = await fcmPushService.revokeCustomerToken(session.systemCtx, {
        customerId: session.customerId,
        token: req.body?.token,
      });
      const [remainingVapid, remainingFcm] = await Promise.all([
        webPushService.listActiveSubscriptions(session.systemCtx, session.customerId),
        fcmPushService.listActiveCustomerTokens(session.systemCtx, session.customerId),
      ]);
      const remainingTotal = remainingVapid.length + remainingFcm.length;
      if (remainingTotal === 0) {
        await universalCommEngine.upsertNotificationPreferences(session.systemCtx, session.customerId, { webPushEnabled: false });
      }
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, revokedCount, remainingActiveDevices: remainingTotal });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to disable Firebase notifications.');
    }
  }
);

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/notifications/push-subscribe',
  rateLimit('space_session_push_sub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionPushSubSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const subscription = await webPushService.registerSubscription(session.systemCtx, {
        customerId: session.customerId,
        ...req.body,
        userAgent: req.headers['user-agent'] || null,
      });
      await universalCommEngine.upsertNotificationPreferences(session.systemCtx, session.customerId, {
        webPushEnabled: true,
        optedOutAll: false,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      return res.status(201).json({
        success: true,
        subscription: {
          id: subscription.id,
          deviceLabel: subscription.deviceLabel,
          status: subscription.status,
          updatedAt: subscription.updatedAt,
        },
      });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to enable browser notifications.');
    }
  }
);

tenantPwaPublicRouter.delete(
  '/space-session/:orgSlug/notifications/push-subscribe',
  rateLimit('space_session_push_unsub', 20, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionPushUnsubSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      await webPushService.unsubscribe(session.systemCtx, {
        customerId: session.customerId,
        endpoint: req.body?.endpoint,
      });
      const [remainingVapid, remainingFcm] = await Promise.all([
        webPushService.listActiveSubscriptions(session.systemCtx, session.customerId),
        fcmPushService.listActiveCustomerTokens(session.systemCtx, session.customerId),
      ]);
      const remainingTotal = remainingVapid.length + remainingFcm.length;
      if (remainingTotal === 0) {
        await universalCommEngine.upsertNotificationPreferences(session.systemCtx, session.customerId, { webPushEnabled: false });
      }
      return res.json({ success: true, remainingActiveDevices: remainingTotal });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to disable browser notifications.');
    }
  }
);

tenantPwaPublicRouter.post(
  '/space-session/:orgSlug/requests',
  rateLimit('space_session_request', 15, 60_000, { keyStrategy: 'space_session' }),
  validateBody(sessionRequestSchema),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, true);
      if (!session) return;
      const subject = (req.body.subject || 'Customer Inquiry from Personal Space').trim();
      const message = req.body.message.trim();
      const now = new Date().toISOString();
      const reqId = `creq_${crypto.randomUUID().slice(0, 12)}`;
      await recordCustomerSessionActivity({
        organizationId: session.organizationId,
        customerId: session.customerId,
        activityType: 'CUSTOMER_REQUEST',
        title: `Customer submitted a request: ${subject}`,
        details: { requestId: reqId, subject, message },
        dedupeKey: `cust_req:${reqId}`,
        occurredAt: now,
      });
      await notificationIntelligenceService.emitNotification(session.systemCtx, {
        audienceType: 'STAFF',
        customerId: session.customerId,
        eventType: 'NEW_INQUIRY',
        priority: 'IMPORTANT',
        title: `New Customer Request — ${session.customerName}`,
        body: `${subject}: ${message.slice(0, 260)}`,
        deepLink: `/workspaces/${session.organizationId}/customers`,
        groupKey: `cust-request:${session.customerId}`,
        dedupeKey: `staff-cust-req:${reqId}`,
      });
      return res.status(201).json({
        success: true,
        requestId: reqId,
        message: 'Thank you. Your request has been shared with our team.',
      });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to submit your request right now.');
    }
  }
);

for (const [suffix, action] of [
  ['opened', 'OPENED'],
  ['viewed', 'VIEWED'],
  ['acknowledge', 'ACKNOWLEDGED'],
] as const) {
  tenantPwaPublicRouter.post(
    `/space-session/:orgSlug/updates/:updateId/${suffix}`,
    rateLimit(`space_session_upd_${suffix}`, 60, 60_000, { keyStrategy: 'space_session' }),
    async (req: Request, res: Response) => {
      try {
        const session = await requireActiveSession(req, res, true);
        if (!session) return;
        const result = await updateRecallService.recordUpdateEngagement({
          organizationId: session.organizationId,
          customerId: session.customerId,
          updateId: String(req.params.updateId || '').trim(),
          action,
        });
        return res.json({ success: true, ...result });
      } catch (err) {
        return handleSessionError(res, err, `Unable to record update ${suffix} state.`);
      }
    }
  );
}

// Session-Authenticated Customer Private Documents & Personal QR routes (`/api/public/space-session/:orgSlug/*`)
tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/documents',
  rateLimit('space_session_docs_list', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const { customerDocumentService } = await import('../services/relationship/customerDocumentService.ts');
      const documents = await customerDocumentService.listVisibleForCustomer(session.organizationId, session.customerId);
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, documents });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to load shared documents.');
    }
  }
);

tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/documents/:documentId/download',
  rateLimit('space_session_docs_dl', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const { customerDocumentService } = await import('../services/relationship/customerDocumentService.ts');
      const mode = String(req.query.mode || 'download') === 'view' ? 'view' : 'download';
      const dl = await customerDocumentService.authorizeCustomerDownload({
        organizationId: session.organizationId,
        customerId: session.customerId,
        documentId: String(req.params.documentId || '').trim(),
        mode,
      });
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.query.format === 'json') {
        return res.json({
          success: true,
          provider: dl.provider,
          signedUrl: dl.signedUrl,
          expiresInSeconds: dl.expiresInSeconds,
          filename: dl.filename,
          mimeType: dl.mimeType,
          document: dl.document,
        });
      }
      if (dl.signedUrl) {
        return res.redirect(302, dl.signedUrl);
      }
      const disp = mode === 'view' ? 'inline' : 'attachment';
      res.setHeader('Content-Type', dl.mimeType);
      res.setHeader('Content-Disposition', `${disp}; filename="${dl.filename.replace(/["\\]/g, '_')}"`);
      return res.status(200).send(dl.buffer);
    } catch (err) {
      return handleSessionError(res, err, 'Unable to access document.');
    }
  }
);

tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/qr/meta',
  rateLimit('space_session_qr_meta', 60, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const qr = await customerQrService.getMetadataForCustomer(session.organizationId, session.customerId);
      res.setHeader('Cache-Control', 'no-store, private');
      return res.json({ success: true, qr });
    } catch (err) {
      return handleSessionError(res, err, 'Unable to load personal QR details.');
    }
  }
);

tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/qr/image.png',
  rateLimit('space_session_qr_img', 40, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const download = req.query.download === '1';
      const artifact = await customerQrService.generateQrArtifactForCustomer({
        organizationId: session.organizationId,
        customerId: session.customerId,
        variant: 'qr',
        recordDownload: download,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      return res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      return handleSessionError(res, err, 'Unable to generate personal QR image.');
    }
  }
);

tenantPwaPublicRouter.get(
  '/space-session/:orgSlug/qr/card.png',
  rateLimit('space_session_qr_card', 40, 60_000, { keyStrategy: 'space_session' }),
  async (req: Request, res: Response) => {
    try {
      const session = await requireActiveSession(req, res, false);
      if (!session) return;
      const { customerQrService } = await import('../services/relationship/customerQrService.ts');
      const download = req.query.download === '1';
      const artifact = await customerQrService.generateQrArtifactForCustomer({
        organizationId: session.organizationId,
        customerId: session.customerId,
        variant: 'card',
        recordDownload: download,
      });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      return res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      return handleSessionError(res, err, 'Unable to generate personal QR card.');
    }
  }
);

export { isValidUuid };
