import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { config } from '../config.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { resolveCanonicalFrontendOrigin } from '../services/communications/notificationDestinationPolicy.ts';
import { isBackendServiceOrigin } from '../services/relationship/publicUrlPolicy.ts';
import { getAllProjects, getProjectBySlug, getProjectLayout, getProjectBuildings } from '../services/projectService.ts';
import { getProperties, getPropertyById, compareProperties } from '../services/propertyService.ts';
import { officialWebsiteService } from '../services/officialWebsiteService.ts';
import { layoutAnalysisService } from '../services/layoutAnalysisService.ts';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { PublicContext, publicWorkspaceRepository } from '../repositories/index.ts';
import { tenantDomainService } from '../services/tenantDomainService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { tenantPwaPublicRouter } from './spaceSessionApi.ts';

export const publicRouter = Router();

interface PublicRequest extends Request {
  publicContext?: PublicContext;
  sqlitePublicOrgId?: string;
  publicWorkspace?: {
    slug: string;
    displayName: string;
    branding: Record<string, unknown>;
    locale: string;
    timezone: string;
  };
}

async function resolvePublicWorkspace(req: PublicRequest, res: Response, next: NextFunction) {
  const slugHeader = typeof req.headers['x-organization-slug'] === 'string' ? req.headers['x-organization-slug'].trim() : '';
  const slugQuery = typeof req.query.workspace === 'string'
    ? req.query.workspace.trim()
    : (typeof req.query.organizationSlug === 'string' ? req.query.organizationSlug.trim() : '');
  const requestedSlug = slugHeader || slugQuery;

  if (!isPostgresEnabled()) {
    try {
      const db = getDb();
      const hasSaasOrgs = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='saas_organizations'`)
        .get();
      if (hasSaasOrgs) {
        const orgRow = requestedSlug
          ? (db
              .prepare(
                `SELECT o.id, o.slug, o.display_name, s.branding, s.public_catalog_enabled
                 FROM saas_organizations o
                 LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
                 WHERE LOWER(o.slug) = LOWER(?) AND o.status = 'ACTIVE'
                 LIMIT 1`
              )
              .get(requestedSlug) as any)
          : (db
              .prepare(
                `SELECT o.id, o.slug, o.display_name, s.branding, s.public_catalog_enabled
                 FROM saas_organizations o
                 LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
                 WHERE o.status = 'ACTIVE' AND COALESCE(s.public_catalog_enabled, 1) = 1
                 ORDER BY CASE WHEN LOWER(o.slug) = 'nova' THEN 0 ELSE 1 END, o.created_at ASC
                 LIMIT 1`
              )
              .get() as any);

        if (requestedSlug && (!orgRow || orgRow.public_catalog_enabled === 0)) {
          return res.status(404).json({ success: false, error: 'Public storefront not found or disabled.', code: 'PUBLIC_WORKSPACE_NOT_FOUND' });
        }
        if (orgRow) {
          req.sqlitePublicOrgId = orgRow.id;
          let parsedBranding: Record<string, unknown> = {};
          try { parsedBranding = orgRow.branding ? JSON.parse(orgRow.branding) : {}; } catch {}
          req.publicWorkspace = {
            slug: orgRow.slug,
            displayName: orgRow.display_name,
            branding: parsedBranding,
            locale: 'en-IN',
            timezone: 'Asia/Kolkata',
          };
        }
      }
    } catch {
      // Legacy test DB without saas tables continues cleanly
    }
    return next();
  }

  try {
    const workspace = requestedSlug
      ? await publicWorkspaceRepository.resolvePublicWorkspaceBySlug(requestedSlug)
      : await publicWorkspaceRepository.resolveDefaultPublicWorkspace();

    req.publicContext = workspace.context;
    req.publicWorkspace = {
      slug: requestedSlug || 'nova',
      displayName: workspace.displayName,
      branding: workspace.branding,
      locale: workspace.locale,
      timezone: workspace.timezone,
    };
    next();
  } catch (err) {
    if (err instanceof TenantDomainError) {
      return res.status(err.statusCode).json({ success: false, error: err.message, code: err.code });
    }
    console.error('[Public Workspace Error]:', err instanceof Error ? err.message : err);
    return res.status(500).json({ success: false, error: 'Failed to resolve public workspace.' });
  }
}

// Best-effort, HMAC-signed Service Worker Web Push Delivery Telemetry
// Mounted before resolvePublicWorkspace so signed receipt tokens work for every tenant
// regardless of default public catalog settings (zero customerId or endpoint in URL).
const pushTelemetrySchema = z
  .object({
    receiptToken: z.string().trim().min(20).max(512),
    event: z.enum([
      'SERVICE_WORKER_RECEIVED',
      'NOTIFICATION_DISPLAY_REQUEST_SUCCEEDED',
      'NOTIFICATION_CLICKED',
    ]),
  })
  .strict();

publicRouter.post(
  '/push-telemetry',
  rateLimit('public_push_telemetry', 120, 60_000),
  validateBody(pushTelemetrySchema),
  async (req: PublicRequest, res: Response) => {
    try {
      const { webPushService } = await import('../services/communications/webPushService.ts');
      const result = await webPushService.recordClientPushTelemetry({
        receiptToken: req.body.receiptToken,
        event: req.body.event,
      });
      if (!result.accepted) {
        const status =
          result.reason === 'TOKEN_EXPIRED' || result.reason === 'INVALID_SIGNATURE' ? 401 : 400;
        return res.status(status).json({ success: false, code: result.reason || 'INVALID_TELEMETRY' });
      }
      return res.status(result.deduplicated ? 200 : 202).json({
        success: true,
        event: result.event,
        deduplicated: result.deduplicated,
      });
    } catch {
      return res.status(500).json({ success: false, code: 'TELEMETRY_ERROR' });
    }
  }
);

function isBrowserHtmlNavigation(req: Request): boolean {
  const accept = String(req.headers.accept || '').toLowerCase();
  const fetchMode = String(req.headers['sec-fetch-mode'] || '').toLowerCase();
  const fetchDest = String(req.headers['sec-fetch-dest'] || '').toLowerCase();
  if (accept.includes('application/json') && !accept.includes('text/html')) {
    return false;
  }
  return accept.includes('text/html') || fetchMode === 'navigate' || fetchDest === 'document';
}

function escapeRecoveryHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildPushOpenFrontendUrl(req: Request, safeRelativePath: string): string {
  const cleanRel = safeRelativePath.startsWith('/') && !safeRelativePath.startsWith('//') ? safeRelativePath : '/';
  const canonicalOrigin = resolveCanonicalFrontendOrigin();
  const reqHost = String(req.get('host') || req.hostname || '').trim();
  if (canonicalOrigin && reqHost && isBackendServiceOrigin(reqHost)) {
    return `${canonicalOrigin}${cleanRel}`;
  }
  return cleanRel;
}

function renderPushOpenRecoveryHtml(input: {
  title: string;
  message: string;
  actionLabel: string;
  actionHref: string;
}): string {
  const safeTitle = escapeRecoveryHtml(input.title);
  const safeMsg = escapeRecoveryHtml(input.message);
  const safeBtn = escapeRecoveryHtml(input.actionLabel);
  const safeHref = escapeRecoveryHtml(input.actionHref);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeTitle}</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070b14;color:#f8fafc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:20px}
    .card{max-width:440px;width:100%;background:#0f172a;border:1px solid rgba(148,163,184,0.22);border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,0.45)}
    h1{margin:0 0 10px;font-size:1.25rem;color:#fff}
    p{margin:0 0 22px;font-size:0.94rem;line-height:1.55;color:#cbd5e1}
    a.btn{display:inline-block;padding:11px 18px;border-radius:10px;background:#d4af37;color:#0a0d12;font-weight:700;text-decoration:none;font-size:0.92rem}
    .foot{margin-top:18px;font-size:0.75rem;color:#64748b}
  </style>
</head>
<body>
  <main class="card">
    <h1>${safeTitle}</h1>
    <p>${safeMsg}</p>
    <a class="btn" href="${safeHref}">${safeBtn}</a>
    <div class="foot">Powered by VIYAAN AI</div>
  </main>
</body>
</html>`;
}

function sendPushOpenError(
  req: Request,
  res: Response,
  opts: {
    status: number;
    code: string;
    error: string;
    htmlTitle: string;
    htmlMessage: string;
    recoveryPath?: string;
    actionLabel?: string;
  }
) {
  if (isBrowserHtmlNavigation(req)) {
    const recoveryHref = buildPushOpenFrontendUrl(req, opts.recoveryPath || '/');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    return res.status(opts.status).send(
      renderPushOpenRecoveryHtml({
        title: opts.htmlTitle,
        message: opts.htmlMessage,
        actionLabel: opts.actionLabel || 'Open Application',
        actionHref: recoveryHref,
      })
    );
  }
  return res.status(opts.status).json({
    success: false,
    code: opts.code,
    error: opts.error,
  });
}

// Zero-token-leak Customer Push Notification Deep-Link Launcher (`GET /api/public/push-open?t=<signedToken>`)
// Mounted before resolvePublicWorkspace so Android/desktop notification clicks securely resolve the
// customer's active Relationship Space server-side WITHOUT ever putting raw `/r/<token>` credentials
// inside third-party FCM payloads, push requests, or outbox rows.
publicRouter.get(
  '/push-open',
  rateLimit('public_push_open', 120, 60_000),
  async (req: PublicRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');

    const rawToken = typeof req.query.t === 'string' ? req.query.t.trim() : '';
    if (!rawToken) {
      return sendPushOpenError(req, res, {
        status: 400,
        code: 'MISSING_LAUNCH_TOKEN',
        error: 'Missing notification link token.',
        htmlTitle: 'Notification Link Incomplete',
        htmlMessage: 'This notification link is missing required verification details. Please open your Customer Space directly using the personal link shared by your company.',
      });
    }

    try {
      const { verifyPushLaunchToken } = await import('../services/communications/webPushService.ts');
      const verified = verifyPushLaunchToken(rawToken);
      if (!verified.valid) {
        return sendPushOpenError(req, res, {
          status: 401,
          code: verified.reason || 'INVALID_LAUNCH_TOKEN',
          error: 'This notification link is invalid or has expired.',
          htmlTitle: 'Notification Link Expired',
          htmlMessage: 'For your security, notification deep links expire automatically. Open your personal Customer Space link or installed company app to view your latest updates.',
        });
      }

      const { organizationId, customerId, updateId, section } = verified;
      const { isPostgresEnabled, withPostgresTransaction } = await import('../db/postgres/index.ts');
      const { getDb } = await import('../db/database.ts');

      // Fail-closed authorization check: customer MUST be active (not deleted/merged) and
      // MUST already possess an ACTIVE Relationship Space & ACTIVE token (never reactivate revoked spaces).
      let isActiveSpace = false;
      let orgSlug: string | null = null;
      if (isPostgresEnabled()) {
        const check = await withPostgresTransaction(
          { readOnly: true, tenantContext: { source: 'system', organizationId } },
          async pg => {
            const r = await pg.query<{ ok: number; org_slug: string | null }>(
              `SELECT 1 AS ok, o.slug AS org_slug
               FROM customers c
               JOIN organizations o ON o.id = c.organization_id
               JOIN customer_relationship_spaces s
                 ON s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
               JOIN relationship_space_tokens t
                 ON t.organization_id = s.organization_id AND t.relationship_space_id = s.id AND t.status = 'ACTIVE'
               WHERE c.organization_id = $1::uuid
                 AND c.id = $2
                 AND c.deleted_at IS NULL
                 AND COALESCE(UPPER(c.customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
               LIMIT 1`,
              [organizationId, customerId]
            );
            return r.rows[0] || null;
          }
        );
        isActiveSpace = Boolean(check?.ok);
        orgSlug = check?.org_slug ? String(check.org_slug).trim() : null;
      } else {
        const row = getDb()
          .prepare(
            `SELECT 1 AS ok, o.slug AS org_slug
             FROM customers c
             LEFT JOIN saas_organizations o ON o.id = c.organization_id
             JOIN customer_relationship_spaces s
               ON s.organization_id = c.organization_id AND s.customer_id = c.id AND s.status = 'ACTIVE'
             JOIN relationship_space_tokens t
               ON t.organization_id = s.organization_id AND t.relationship_space_id = s.id AND t.status = 'ACTIVE'
             WHERE c.organization_id = ?
               AND c.id = ?
               AND c.deleted_at IS NULL
               AND COALESCE(UPPER(c.customer_status), 'ACTIVE') NOT IN ('DELETED', 'MERGED')
             LIMIT 1`
          )
          .get(organizationId, customerId) as { ok?: number; org_slug?: string | null } | undefined;
        isActiveSpace = Boolean(row?.ok);
        orgSlug = row?.org_slug ? String(row.org_slug).trim() : null;
      }

      if (!isActiveSpace) {
        return sendPushOpenError(req, res, {
          status: 404,
          code: 'RELATIONSHIP_SPACE_UNAVAILABLE',
          error: 'This customer Relationship Space is no longer active.',
          htmlTitle: 'Customer Space Access Updated',
          htmlMessage: 'Your previous access link is no longer active or has been revoked. Please contact the company to receive your updated personal Customer Space link.',
        });
      }

      const { relationshipSpaceService } = await import('../services/relationship/relationshipSpaceService.ts');
      const sysUid = '00000000-0000-4000-8000-000000000001';
      // CRITICAL: PostgreSQL validateTenantContext() enforces strict UUID format on requestId.
      // Using crypto.randomUUID() prevents HTTP 500 PUSH_OPEN_ERROR crashes on PostgreSQL production.
      const systemCtx = {
        source: 'staff' as const,
        organizationId,
        userId: sysUid,
        membershipId: sysUid,
        membershipVersion: 1,
        roleKeys: ['SYSTEM_PUSH_LAUNCHER'] as readonly string[],
        permissions: ['org:read'] as any,
        requestId: crypto.randomUUID(),
      };

      const linkRes = await relationshipSpaceService.issueShortShareLink(systemCtx, {
        customerId,
        rotateIfExists: false,
      });
      const shortPath = String(linkRes.shortRelationshipPath || '').trim();
      if (!shortPath.startsWith('/r/') || shortPath.startsWith('//')) {
        return sendPushOpenError(req, res, {
          status: 404,
          code: 'RELATIONSHIP_SPACE_UNAVAILABLE',
          error: 'Unable to resolve customer Relationship Space.',
          htmlTitle: 'Customer Space Unavailable',
          htmlMessage: 'We could not open your Customer Space from this notification right now. Please reopen your personal link shared by the company.',
          recoveryPath: orgSlug ? `/s/${encodeURIComponent(orgSlug)}` : '/',
          actionLabel: orgSlug ? 'Open Customer Space' : 'Open Application',
        });
      }

      const queryParams = new URLSearchParams();
      if (updateId) queryParams.set('update', updateId);
      if (section) queryParams.set('section', section);
      const queryPart = queryParams.toString() ? `?${queryParams.toString()}` : '';
      const hashPart = section ? `#${section}` : '';
      const relativeTarget = `${shortPath}${queryPart}${hashPart}`;
      const redirectTarget = buildPushOpenFrontendUrl(req, relativeTarget);
      return res.redirect(302, redirectTarget);
    } catch (err: any) {
      console.error('[Public Push Open Error]', {
        message: err instanceof Error ? err.message.slice(0, 180) : 'unknown error',
      });
      return sendPushOpenError(req, res, {
        status: 500,
        code: 'PUSH_OPEN_ERROR',
        error: 'Unable to open notification destination.',
        htmlTitle: 'Unable to Open Notification',
        htmlMessage: 'We could not open your notification destination right now. Please tap below to open the application or try again in a moment.',
      });
    }
  }
);

// Publicly fetchable non-confidential notification banner images (local/fallback store when Supabase Storage is inactive)
// Strictly limited to content-addressed PNG/JPG/WebP filenames; never accesses /uploads/* or private tenant data.
publicRouter.get(
  '/notification-media/:filename',
  rateLimit('public_notification_media', 240, 60_000),
  async (req: PublicRequest, res: Response) => {
    try {
      const { getLocalPublicNotificationImage } = await import('../services/storage/objectStorage.ts');
      const asset = getLocalPublicNotificationImage(String(req.params.filename || ''));
      if (!asset) {
        return res.status(404).json({ success: false, error: 'Notification image not found.' });
      }
      res.setHeader('Content-Type', asset.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      return res.status(200).send(asset.buffer);
    } catch {
      return res.status(500).json({ success: false, error: 'Unable to load notification image.' });
    }
  }
);

// Multi-tenant public branding, dynamic PWA manifest, initial HTML shell & HttpOnly customer device sessions
// (each route enforces its own endpoint-specific / session-scoped limiter without overlapping outer caps)
publicRouter.use(tenantPwaPublicRouter);

// Public storefront catalog endpoints share one dedicated storefront IP limiter
publicRouter.use(rateLimit('public_storefront', Number(process.env.PUBLIC_RATE_LIMIT || 180), 60_000, { keyStrategy: 'ip' }));
publicRouter.use(resolvePublicWorkspace);

// 0. Public storefront brand metadata (safe public fields only; zero employee/private data)
publicRouter.get('/storefront', (req: PublicRequest, res: Response) => {
  res.json({
    success: true,
    storefront: req.publicWorkspace || {
      slug: 'nova',
      displayName: 'NOVA Life Space',
      branding: {},
      locale: 'en-IN',
      timezone: 'Asia/Kolkata',
    },
  });
});

// 1. Get all published projects (strictly scoped to active public tenant)
publicRouter.get('/projects', async (req: PublicRequest, res: Response) => {
  try {
    const projects = req.publicContext
      ? await tenantDomainService.listProjects(req.publicContext, false)
      : getAllProjects(false, req.sqlitePublicOrgId);
    res.json({ success: true, projects });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch projects.' });
  }
});

// 2. Get project details by slug (strictly scoped to active public tenant)
publicRouter.get('/projects/:slug', async (req: PublicRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    const project = req.publicContext
      ? await tenantDomainService.getProjectBySlug(req.publicContext, slug, false)
      : getProjectBySlug(slug, false, req.sqlitePublicOrgId);
    if (!project) {
      return res.status(404).json({ success: false, error: `Project '${slug}' not found or not published.` });
    }
    res.json({ success: true, project });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch project.' });
  }
});

// 3. Get project layout plan (SVG & dimensions)
publicRouter.get('/projects/:slug/layout', async (req: PublicRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (req.publicContext) {
      const project = await tenantDomainService.getProjectBySlug(req.publicContext, slug, false);
      if (!project) return res.status(404).json({ success: false, error: `Project '${slug}' not found or not published.` });
      const layout = await tenantDomainService.getActiveLayout(req.publicContext, project.id);
      return res.json({ success: true, layout });
    }
    const project = getProjectBySlug(slug, false, req.sqlitePublicOrgId);
    if (!project) {
      return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
    }
    const layout = getProjectLayout(project.id);
    res.json({ success: true, layout });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch layout.' });
  }
});

// 3b. Get project structured layout analysis (roads, entrances, parks, amenities)
publicRouter.get('/projects/:slug/layout-analysis', async (req: PublicRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (req.publicContext) {
      const project = await tenantDomainService.getProjectBySlug(req.publicContext, slug, false);
      if (!project) {
        return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
      }
      const analysis = await tenantDomainService.getLayoutAnalysis(req.publicContext, project.id);
      return res.json({ success: true, analysis });
    }
    const project = getProjectBySlug(slug, false, req.sqlitePublicOrgId);
    if (!project) {
      return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
    }
    const analysis = layoutAnalysisService.getLayoutAnalysis(project.id);
    res.json({ success: true, analysis });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch layout analysis.' });
  }
});

// 4. Get apartment project buildings and floors
publicRouter.get('/projects/:slug/buildings', async (req: PublicRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (req.publicContext) {
      const project = await tenantDomainService.getProjectBySlug(req.publicContext, slug, false);
      if (!project) return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
      const buildings = await tenantDomainService.getProjectBuildings(req.publicContext, project.id);
      return res.json({ success: true, buildings });
    }
    const project = getProjectBySlug(slug, false, req.sqlitePublicOrgId);
    if (!project) {
      return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
    }
    const buildings = getProjectBuildings(project.id);
    res.json({ success: true, buildings });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch buildings.' });
  }
});

// 5. Search / filter published properties
publicRouter.get('/properties', async (req: PublicRequest, res: Response) => {
  try {
    const filter = {
      organizationId: req.sqlitePublicOrgId,
      projectSlug: req.query.project_slug ? String(req.query.project_slug) : undefined,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      facing: req.query.facing ? String(req.query.facing) : undefined,
      minArea: req.query.minArea ? parseFloat(String(req.query.minArea)) : undefined,
      maxArea: req.query.maxArea ? parseFloat(String(req.query.maxArea)) : undefined,
      propertyType: req.query.propertyType as any,
      buildingId: req.query.buildingId ? String(req.query.buildingId) : undefined,
      floorId: req.query.floorId ? String(req.query.floorId) : undefined,
      unitType: req.query.unitType ? String(req.query.unitType) : undefined,
      search: req.query.search ? String(req.query.search) : undefined,
      includeSuperseded: false,
      includeArchived: false,
      includeDrafts: false,
      limit: req.query.limit ? parseInt(String(req.query.limit), 10) : 500,
      offset: req.query.offset ? parseInt(String(req.query.offset), 10) : 0,
    };

    const result = req.publicContext
      ? await tenantDomainService.listProperties(req.publicContext, filter)
      : getProperties(filter);
    res.json({ success: true, total: result.total, properties: result.properties });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to search properties.' });
  }
});

// 6. Get single property details
publicRouter.get('/properties/:id', async (req: PublicRequest, res: Response) => {
  try {
    const property = req.publicContext
      ? await tenantDomainService.getPropertyById(req.publicContext, req.params.id as string, false)
      : getPropertyById(req.params.id as string);
    if (!property || property.is_archived || property.is_superseded) {
      return res.status(404).json({ success: false, error: 'Property not found or is no longer available.' });
    }
    res.json({ success: true, property });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to fetch property.' });
  }
});

// 7. Compare properties
publicRouter.post('/properties/compare', async (req: PublicRequest, res: Response) => {
  try {
    const { propertyIds } = req.body;
    if (!Array.isArray(propertyIds) || propertyIds.length === 0) {
      return res.status(400).json({ success: false, error: 'propertyIds array is required.' });
    }
    const comparison = req.publicContext
      ? await tenantDomainService.compareProperties(req.publicContext, propertyIds)
      : compareProperties(propertyIds);
    res.json({ success: true, comparison });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err.message || 'Failed to compare properties.' });
  }
});

const publicEnquirySchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  propertyId: z.string().trim().max(160).nullable().optional(),
  customerName: z.string().trim().min(1).max(160),
  customerPhone: z.string().trim().min(6).max(40),
  customerEmail: z.string().trim().email().max(254).nullable().optional().or(z.literal('')),
  message: z.string().trim().max(2000).optional(),
});

function safePublicError(err: any, fallback: string): string {
  const status = err?.statusCode || 500;
  if (config.nodeEnv === 'production' && status >= 500) {
    return fallback;
  }
  return err?.message || fallback;
}

// 8. Submit customer enquiry
publicRouter.post('/enquiries', rateLimit('public_enquiries', 10, 15 * 60_000), validateBody(publicEnquirySchema), async (req: PublicRequest, res: Response) => {
  try {
    const { projectId, propertyId, customerName, customerPhone, customerEmail, message } = req.body;

    if (req.publicContext) {
      const result = await tenantDomainService.submitEnquiry(req.publicContext, {
        projectId,
        propertyId: propertyId || null,
        customerName,
        customerPhone,
        customerEmail: customerEmail || null,
        message: message || '',
      });
      import('../services/notifications/notificationIntelligenceService.ts')
        .then(m =>
          m.notificationIntelligenceService.emitNotification(
            {
              organizationId: req.publicContext!.organizationId,
              userId: '00000000-0000-4000-8000-000000000003',
              membershipId: '00000000-0000-4000-8000-000000000003',
              membershipVersion: 1,
              requestId: crypto.randomUUID(),
              roleKeys: ['SYSTEM'],
              permissions: ['org:manage'],
              source: 'system',
            } as any,
            {
              audienceType: 'STAFF',
              eventType: 'NEW_INQUIRY',
              priority: 'IMPORTANT',
              title: `New Customer Inquiry: ${customerName}`,
              body: `${customerName} (${customerPhone}) submitted an inquiry${propertyId ? ` for property ${propertyId}` : ''}.`,
              deepLink: `/workspaces/${req.publicContext!.organizationId}/customers`,
            }
          )
        )
        .catch(() => {});
      return res.json({
        success: true,
        enquiryId: result.enquiryId,
        message: 'Thank you! Our property specialist will get in touch with you shortly.',
      });
    }

    const db = getDb();
    const id = `enq_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO enquiries (id, project_id, property_id, customer_name, customer_phone, customer_email, message, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'NEW', ?)
    `).run(id, projectId, propertyId || null, customerName, customerPhone, customerEmail || null, message || '', now);

    if (req.sqlitePublicOrgId) {
      import('../services/notifications/notificationIntelligenceService.ts')
        .then(m =>
          m.notificationIntelligenceService.emitNotification(
            {
              organizationId: req.sqlitePublicOrgId!,
              userId: '00000000-0000-4000-8000-000000000003',
              membershipId: '00000000-0000-4000-8000-000000000003',
              membershipVersion: 1,
              requestId: crypto.randomUUID(),
              roleKeys: ['SYSTEM'],
              permissions: ['org:manage'],
              source: 'system',
            } as any,
            {
              audienceType: 'STAFF',
              eventType: 'NEW_INQUIRY',
              priority: 'IMPORTANT',
              title: `New Customer Inquiry: ${customerName}`,
              body: `${customerName} (${customerPhone}) submitted an inquiry${propertyId ? ` for property ${propertyId}` : ''}.`,
              deepLink: `/workspaces/${req.sqlitePublicOrgId!}/customers`,
            }
          )
        )
        .catch(() => {});
    }

    res.json({ success: true, enquiryId: id, message: 'Thank you! Our Nova property specialist will get in touch with you shortly.' });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: safePublicError(err, 'Failed to submit enquiry.') });
  }
});

// 9. Get Official Branding
publicRouter.get('/branding', (req: PublicRequest, res: Response) => {
  try {
    if (req.publicWorkspace) {
      return res.json({
        success: true,
        branding: {
          ...officialWebsiteService.getBranding(),
          name: req.publicWorkspace.displayName,
          ...req.publicWorkspace.branding,
        },
      });
    }
    const branding = officialWebsiteService.getBranding();
    res.json({ success: true, branding });
  } catch (err: any) {
    res.status(500).json({ success: false, error: safePublicError(err, 'Failed to fetch official branding.') });
  }
});

// 10. Get Official Website Project Content
publicRouter.get('/projects/:slug/official-content', async (req: PublicRequest, res: Response) => {
  try {
    const slug = req.params.slug as string;
    if (req.publicContext) {
      const content = await tenantDomainService.getOfficialProjectContent(req.publicContext, slug);
      if (!content) return res.status(404).json({ success: false, error: `Project '${slug}' not found.` });
      return res.json({ success: true, content });
    }
    const content = officialWebsiteService.getProjectContent(slug);
    res.json({ success: true, content });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: safePublicError(err, 'Failed to fetch official project content.') });
  }
});
