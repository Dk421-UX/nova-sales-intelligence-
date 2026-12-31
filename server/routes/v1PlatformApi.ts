/**
 * Phase 8 — Complete Versioned Universal Platform Public API (`/api/v1/*`)
 *
 * Exposes safe, tenant-isolated, paginated, audited endpoints authenticated via
 * Tenant API Keys (`X-API-Key: vyk_...` / `Authorization: ApiKey ...`) with
 * least-privilege scopes OR authenticated Staff JWT sessions.
 */
import crypto from 'crypto';
import express, { NextFunction, Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/database.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { runScopedRead } from '../repositories/types.ts';
import { ALL_API_KEY_SCOPES, commApiKeyService, CommApiKeyScope } from '../services/communications/commApiKeyService.ts';
import { campaignLifecycleService } from '../services/campaigns/campaignLifecycleService.ts';
import { universalBusinessInsightsService } from '../services/intelligence/universalBusinessInsightsService.ts';
import { operationalMonitoringService } from '../services/monitoring/operationalMonitoringService.ts';
import { companyOnboardingService } from '../services/onboarding/companyOnboardingService.ts';
import { TenantContext, TenantDomainError } from '../services/tenant/types.ts';
import { outboundWebhookService, SUPPORTED_WEBHOOK_EVENTS } from '../services/webhooks/outboundWebhookService.ts';
import { withSaasTenant } from './saasApi.ts';

function handleV1Error(res: Response, err: unknown, fallback = 'Unable to complete this request right now.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: { code: err.code, message: err.message } });
  }
  console.error('[V1 Platform API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: { code: 'PLATFORM_API_ERROR', message: fallback } });
}

function mapApiKeyScopesToPermissions(scopes: readonly string[]): string[] {
  const perms = new Set<string>(['org:read']);
  for (const s of scopes || []) {
    if (s === 'customers:read' || s === 'catalog:read' || s === 'campaigns:read' || s === 'insights:read' || s === 'messages:read') {
      perms.add('projects:read');
      perms.add('properties:read');
    }
    if (s === 'customers:write' || s === 'messages:send' || s === 'campaigns:write') {
      perms.add('projects:read');
      perms.add('properties:read');
      perms.add('projects:write');
      perms.add('properties:write');
    }
    if (s === 'webhooks:manage' || s === 'admin:manage') {
      perms.add('org:manage');
    }
  }
  return Array.from(perms);
}

function authenticatePlatformAccess(requiredScope: CommApiKeyScope, staffPerm: 'org:read' | 'org:manage' | 'projects:write') {
  const staffGuard = withSaasTenant(staffPerm);
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const rawHeaderKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    const authHeader = String(req.headers.authorization || '').trim();
    const apiKey = rawHeaderKey || (authHeader.startsWith('ApiKey ') ? authHeader.slice(7).trim() : '');

    if (apiKey) {
      try {
        const verified = await commApiKeyService.authenticateApiKey(apiKey, requiredScope);
        const derivedPermissions = mapApiKeyScopesToPermissions((verified as any).scopes || [requiredScope]);
        const ctx: TenantContext = {
          source: 'staff',
          organizationId: verified.organizationId,
          userId: verified.apiKeyId,
          membershipId: verified.apiKeyId,
          membershipVersion: 1,
          roleKeys: ['API_KEY'],
          permissions: derivedPermissions as any,
          requestId: String((req as any).requestId || crypto.randomUUID()),
        };
        req.tenantContext = ctx;
        return next();
      } catch (err) {
        return handleV1Error(res, err, 'API key authentication failed.');
      }
    }

    return authenticateToken(req, res, () => {
      void staffGuard(req, res, next);
    });
  };
}

function parsePagination(query: any): { limit: number; offset: number } {
  const limit = Math.max(1, Math.min(100, Number(query?.limit || 25) || 25));
  const offset = Math.max(0, Number(query?.offset || 0) || 0);
  return { limit, offset };
}

const createWebhookSchema = z.object({
  name: z.string().trim().min(2).max(120),
  targetUrl: z.string().trim().url().max(1000),
  eventTypes: z.array(z.string().trim().min(1).max(80)).min(1).max(25).optional(),
  maxRetries: z.number().int().min(1).max(10).optional(),
}).strict();

const updateWebhookStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'PAUSED', 'DISABLED']),
}).strict();

const updateOnboardingStepSchema = z.object({
  status: z.enum(['PENDING', 'COMPLETED', 'SKIPPED']),
}).strict();

const createUniversalApiKeySchema = z.object({
  name: z.string().trim().min(2).max(100),
  scopes: z.array(z.enum(ALL_API_KEY_SCOPES as [CommApiKeyScope, ...CommApiKeyScope[]])).min(1).max(10).optional(),
  rateLimitPerMin: z.number().int().min(5).max(1000).optional(),
}).strict();

export const v1PlatformRouter = express.Router();

// 1. Customers (paginated, tenant-scoped)
v1PlatformRouter.get(
  '/customers',
  authenticatePlatformAccess('customers:read', 'org:read'),
  rateLimit('v1-customers', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const { limit, offset } = parsePagination(req.query);
      const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase().slice(0, 120) : '';
      const orgId = req.tenantContext!.organizationId;

      let total = 0;
      let rows: any[] = [];
      if (isPostgresEnabled()) {
        const resPg = await runScopedRead(req.tenantContext!, async db => {
          const where = search
            ? `WHERE organization_id = $1::uuid AND (LOWER(customer_name) LIKE $2 OR LOWER(COALESCE(city, '')) LIKE $2)`
            : `WHERE organization_id = $1::uuid`;
          const params = search ? [orgId, `%${search}%`] : [orgId];
          const tot = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customers ${where}`, params);
          const list = await db.query<any>(
            `SELECT id, customer_name, city, customer_status, verification_status, created_at, updated_at
             FROM customers ${where} ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
          );
          return { total: Number(tot.rows[0]?.c || 0), rows: list.rows };
        });
        total = resPg.total;
        rows = resPg.rows;
      } else {
        const db = getDb();
        const where = search
          ? `WHERE organization_id = ? AND (LOWER(customer_name) LIKE ? OR LOWER(COALESCE(city, '')) LIKE ?)`
          : `WHERE organization_id = ?`;
        const params = search ? [orgId, `%${search}%`, `%${search}%`] : [orgId];
        const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM customers ${where}`).get(...params) as { c?: number };
        total = Number(totalRow?.c || 0);
        rows = db
          .prepare(
            `SELECT id, customer_name, city, customer_status, verification_status, created_at, updated_at
             FROM customers ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
          )
          .all(...params, limit, offset) as any[];
      }

      res.json({
        apiVersion: 'v1',
        data: rows.map(r => ({
          id: String(r.id),
          name: String(r.customer_name),
          city: r.city ?? null,
          status: String(r.customer_status || 'ACTIVE'),
          verificationStatus: String(r.verification_status || 'UNVERIFIED'),
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        })),
        pagination: { total, limit, offset },
      });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load customers.');
    }
  }
);

// 2. Universal Catalog (Products / Projects / Properties)
v1PlatformRouter.get(
  '/catalog',
  authenticatePlatformAccess('catalog:read', 'org:read'),
  rateLimit('v1-catalog', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const { limit, offset } = parsePagination(req.query);
      const status = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      const orgId = req.tenantContext!.organizationId;

      let groups: any[] = [];
      let items: any[] = [];
      let total = 0;

      if (isPostgresEnabled()) {
        const resPg = await runScopedRead(req.tenantContext!, async db => {
          const g = await db.query<any>(
            `SELECT id, name, slug, project_type, location, city, status, updated_at
             FROM projects WHERE organization_id = $1::uuid ORDER BY name ASC LIMIT 100`,
            [orgId]
          );
          const where = status
            ? `WHERE organization_id = $1::uuid AND is_archived = FALSE AND UPPER(status) = $2`
            : `WHERE organization_id = $1::uuid AND is_archived = FALSE`;
          const params = status ? [orgId, status] : [orgId];
          const tot = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM properties ${where}`, params);
          const it = await db.query<any>(
            `SELECT id, project_id, property_type, property_number, status, area_sqft, price, facing, section_or_phase, updated_at
             FROM properties ${where} ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
          );
          return { groups: g.rows, items: it.rows, total: Number(tot.rows[0]?.c || 0) };
        });
        groups = resPg.groups;
        items = resPg.items;
        total = resPg.total;
      } else {
        const db = getDb();
        groups = db
          .prepare(`SELECT id, name, slug, project_type, location, city, status, updated_at FROM projects WHERE organization_id = ? ORDER BY name ASC LIMIT 100`)
          .all(orgId) as any[];
        const where = status
          ? `WHERE organization_id = ? AND is_archived = 0 AND UPPER(status) = ?`
          : `WHERE organization_id = ? AND is_archived = 0`;
        const params = status ? [orgId, status] : [orgId];
        const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM properties ${where}`).get(...params) as { c?: number };
        total = Number(totalRow?.c || 0);
        items = db
          .prepare(
            `SELECT id, project_id, property_type, property_number, status, area_sqft, price, facing, section_or_phase, updated_at
             FROM properties ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`
          )
          .all(...params, limit, offset) as any[];
      }

      res.json({
        apiVersion: 'v1',
        groups: groups.map(g => ({
          id: String(g.id),
          name: String(g.name),
          slug: String(g.slug),
          category: String(g.project_type || 'GENERAL'),
          location: g.location ?? null,
          city: g.city ?? null,
          status: String(g.status || 'ACTIVE'),
          updatedAt: String(g.updated_at),
        })),
        items: items.map(i => ({
          id: String(i.id),
          groupId: String(i.project_id),
          itemType: String(i.property_type || 'ITEM'),
          code: String(i.property_number),
          status: String(i.status),
          price: i.price ?? null,
          attributes: { areaSqft: i.area_sqft ?? null, facing: i.facing ?? null, section: i.section_or_phase ?? null },
          updatedAt: String(i.updated_at),
        })),
        pagination: { total, limit, offset },
      });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load catalog records.');
    }
  }
);

// 3. Purchases (paginated, tenant-scoped)
v1PlatformRouter.get(
  '/purchases',
  authenticatePlatformAccess('customers:read', 'org:read'),
  rateLimit('v1-purchases', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const { limit, offset } = parsePagination(req.query);
      const customerId = typeof req.query.customerId === 'string' ? req.query.customerId.trim() : '';
      const orgId = req.tenantContext!.organizationId;

      let total = 0;
      let rows: any[] = [];
      if (isPostgresEnabled()) {
        const resPg = await runScopedRead(req.tenantContext!, async db => {
          const where = customerId ? `WHERE organization_id = $1::uuid AND customer_id = $2` : `WHERE organization_id = $1::uuid`;
          const params = customerId ? [orgId, customerId] : [orgId];
          const tot = await db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM customer_purchases ${where}`, params);
          const list = await db.query<any>(
            `SELECT id, customer_id, project_id, project_name_raw, property_id, property_number_raw,
                    purchase_date, amount, currency, transaction_status, created_at
             FROM customer_purchases ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
          );
          return { total: Number(tot.rows[0]?.c || 0), rows: list.rows };
        });
        total = resPg.total;
        rows = resPg.rows;
      } else {
        const db = getDb();
        const where = customerId ? `WHERE organization_id = ? AND customer_id = ?` : `WHERE organization_id = ?`;
        const params = customerId ? [orgId, customerId] : [orgId];
        const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM customer_purchases ${where}`).get(...params) as { c?: number };
        total = Number(totalRow?.c || 0);
        rows = db
          .prepare(
            `SELECT id, customer_id, project_id, project_name_raw, property_id, property_number_raw,
                    purchase_date, amount, currency, transaction_status, created_at
             FROM customer_purchases ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
          )
          .all(...params, limit, offset) as any[];
      }

      res.json({
        apiVersion: 'v1',
        data: rows.map(r => ({
          id: String(r.id),
          customerId: String(r.customer_id),
          groupId: r.project_id ?? null,
          groupName: r.project_name_raw ?? null,
          itemId: r.property_id ?? null,
          itemCode: r.property_number_raw ?? null,
          purchaseDate: r.purchase_date ?? null,
          amount: r.amount ?? null,
          currency: String(r.currency || 'INR'),
          status: String(r.transaction_status || 'RECORDED'),
          createdAt: String(r.created_at),
        })),
        pagination: { total, limit, offset },
      });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load purchase history.');
    }
  }
);

// 4. Relationship Spaces metadata (NEVER exposes raw opaque tokens or token hashes)
v1PlatformRouter.get(
  '/relationship-spaces',
  authenticatePlatformAccess('customers:read', 'org:read'),
  rateLimit('v1-relspaces', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const { limit, offset } = parsePagination(req.query);
      const orgId = req.tenantContext!.organizationId;

      let total = 0;
      let rows: any[] = [];
      if (isPostgresEnabled()) {
        const resPg = await runScopedRead(req.tenantContext!, async db => {
          const tot = await db.query<{ c: string }>(
            `SELECT COUNT(*)::text AS c FROM customer_relationship_spaces WHERE organization_id = $1::uuid`,
            [orgId]
          );
          const list = await db.query<any>(
            `SELECT id, customer_id, status, active_token_version, requires_verification, last_accessed_at, created_at, updated_at
             FROM customer_relationship_spaces WHERE organization_id = $1::uuid
             ORDER BY updated_at DESC LIMIT $2 OFFSET $3`,
            [orgId, limit, offset]
          );
          return { total: Number(tot.rows[0]?.c || 0), rows: list.rows };
        });
        total = resPg.total;
        rows = resPg.rows;
      } else {
        const db = getDb();
        const totalRow = db
          .prepare(`SELECT COUNT(*) AS c FROM customer_relationship_spaces WHERE organization_id = ?`)
          .get(orgId) as { c?: number };
        total = Number(totalRow?.c || 0);
        rows = db
          .prepare(
            `SELECT id, customer_id, status, active_token_version, requires_verification, last_accessed_at, created_at, updated_at
             FROM customer_relationship_spaces WHERE organization_id = ?
             ORDER BY updated_at DESC LIMIT ? OFFSET ?`
          )
          .all(orgId, limit, offset) as any[];
      }

      res.json({
        apiVersion: 'v1',
        data: rows.map(r => ({
          id: String(r.id),
          customerId: String(r.customer_id),
          status: String(r.status),
          activeTokenVersion: Number(r.active_token_version || 1),
          requiresVerification: Boolean(r.requires_verification),
          lastAccessedAt: r.last_accessed_at ?? null,
          createdAt: String(r.created_at),
          updatedAt: String(r.updated_at),
        })),
        pagination: { total, limit, offset },
      });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load relationship spaces.');
    }
  }
);

// 5. Campaigns (managed list + performance)
v1PlatformRouter.get(
  '/campaigns',
  authenticatePlatformAccess('campaigns:read', 'org:read'),
  rateLimit('v1-campaigns', 120, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const clampedLimit = Math.max(1, Math.min(100, Number(req.query.limit) || 50));
      const campaigns = await campaignLifecycleService.listManagedCampaigns(req.tenantContext!, {
        search: typeof req.query.search === 'string' ? req.query.search.slice(0, 120) : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        includeArchived: req.query.includeArchived === 'true',
        includeDeleted: false,
        limit: clampedLimit,
      });
      res.json({ apiVersion: 'v1', data: campaigns });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load campaigns.');
    }
  }
);

// 6. Business Insights Pulse
v1PlatformRouter.get(
  '/insights/pulse',
  authenticatePlatformAccess('analytics:read', 'org:read'),
  rateLimit('v1-insights', 60, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const pulse = await universalBusinessInsightsService.getBusinessPulse(req.tenantContext!, {
        from: typeof req.query.from === 'string' ? req.query.from : undefined,
        to: typeof req.query.to === 'string' ? req.query.to : undefined,
      });
      res.json({ apiVersion: 'v1', pulse });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load business insights.');
    }
  }
);

// 7. Universal API Keys management (Staff Admin only)
v1PlatformRouter.get('/api-keys', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const keys = await commApiKeyService.listApiKeys(req.tenantContext!);
    res.json({ apiVersion: 'v1', keys, availableScopes: ALL_API_KEY_SCOPES });
  } catch (err) {
    handleV1Error(res, err, 'Unable to load API keys.');
  }
});

v1PlatformRouter.post(
  '/api-keys',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(createUniversalApiKeySchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const created = await commApiKeyService.createApiKey(req.tenantContext!, req.body);
      res.status(201).json({ apiVersion: 'v1', ...created });
    } catch (err) {
      handleV1Error(res, err, 'Unable to create API key.');
    }
  }
);

v1PlatformRouter.post('/api-keys/:keyId/rotate', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const rotated = await commApiKeyService.rotateApiKey(req.tenantContext!, String(req.params.keyId));
    res.json({ apiVersion: 'v1', ...rotated });
  } catch (err) {
    handleV1Error(res, err, 'Unable to rotate API key.');
  }
});

v1PlatformRouter.delete('/api-keys/:keyId', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    await commApiKeyService.revokeApiKey(req.tenantContext!, String(req.params.keyId));
    res.json({ apiVersion: 'v1', revoked: true });
  } catch (err) {
    handleV1Error(res, err, 'Unable to revoke API key.');
  }
});

// 8. Outbound Webhooks management + delivery history + test dispatch
v1PlatformRouter.get(
  '/webhooks',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const endpoints = await outboundWebhookService.listEndpoints(req.tenantContext!);
      res.json({ apiVersion: 'v1', endpoints, supportedEvents: SUPPORTED_WEBHOOK_EVENTS });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load webhook endpoints.');
    }
  }
);

v1PlatformRouter.post(
  '/webhooks',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  rateLimit('v1-webhooks-write', 30, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(createWebhookSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const created = await outboundWebhookService.createEndpoint(req.tenantContext!, req.body);
      res.status(201).json({ apiVersion: 'v1', ...created });
    } catch (err) {
      handleV1Error(res, err, 'Unable to create webhook endpoint.');
    }
  }
);

v1PlatformRouter.patch(
  '/webhooks/:endpointId',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  validateBody(updateWebhookStatusSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const endpoint = await outboundWebhookService.updateEndpointStatus(
        req.tenantContext!,
        String(req.params.endpointId),
        req.body.status
      );
      res.json({ apiVersion: 'v1', endpoint });
    } catch (err) {
      handleV1Error(res, err, 'Unable to update webhook status.');
    }
  }
);

v1PlatformRouter.post(
  '/webhooks/:endpointId/rotate-secret',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const rotated = await outboundWebhookService.rotateSigningSecret(req.tenantContext!, String(req.params.endpointId));
      res.json({ apiVersion: 'v1', ...rotated });
    } catch (err) {
      handleV1Error(res, err, 'Unable to rotate webhook signing secret.');
    }
  }
);

v1PlatformRouter.delete(
  '/webhooks/:endpointId',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await outboundWebhookService.deleteEndpoint(req.tenantContext!, String(req.params.endpointId));
      res.json({ apiVersion: 'v1', ...result });
    } catch (err) {
      handleV1Error(res, err, 'Unable to delete webhook endpoint.');
    }
  }
);

v1PlatformRouter.get(
  '/webhooks/:endpointId/deliveries',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  async (req: AuthRequest, res: Response) => {
    try {
      const clampedLimit = Math.max(1, Math.min(100, Number(req.query.limit) || 30));
      const deliveries = await outboundWebhookService.listDeliveries(
        req.tenantContext!,
        String(req.params.endpointId),
        clampedLimit
      );
      res.json({ apiVersion: 'v1', deliveries });
    } catch (err) {
      handleV1Error(res, err, 'Unable to load webhook deliveries.');
    }
  }
);

v1PlatformRouter.post(
  '/webhooks/:endpointId/test',
  authenticatePlatformAccess('webhooks:manage', 'org:manage'),
  rateLimit('v1-webhooks-test', 20, 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await outboundWebhookService.dispatchEvent(req.tenantContext!, {
        eventType: 'webhook.test',
        endpointId: String(req.params.endpointId),
        payload: { message: 'Test event from VIYAAN AI', triggeredBy: 'workspace_admin' },
      });
      res.json({ apiVersion: 'v1', ...result });
    } catch (err) {
      handleV1Error(res, err, 'Unable to deliver test webhook event.');
    }
  }
);

// 9. Persistent 10-Step Company Onboarding API
v1PlatformRouter.get('/onboarding/status', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const onboarding = await companyOnboardingService.getOnboardingStatus(req.tenantContext!);
    res.json({ apiVersion: 'v1', onboarding });
  } catch (err) {
    handleV1Error(res, err, 'Unable to load company setup progress.');
  }
});

v1PlatformRouter.patch(
  '/onboarding/steps/:stepKey',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(updateOnboardingStepSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const onboarding = await companyOnboardingService.updateStepStatus(
        req.tenantContext!,
        String(req.params.stepKey),
        req.body.status
      );
      res.json({ apiVersion: 'v1', onboarding });
    } catch (err) {
      handleV1Error(res, err, 'Unable to update setup progress.');
    }
  }
);

// 10. Operational Monitoring Status (Authenticated Admins only — zero secrets/PII)
v1PlatformRouter.get('/operations/status', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const operations = await operationalMonitoringService.getOperationalStatus(req.tenantContext!);
    res.json({ apiVersion: 'v1', operations });
  } catch (err) {
    handleV1Error(res, err, 'Unable to load operational status.');
  }
});
