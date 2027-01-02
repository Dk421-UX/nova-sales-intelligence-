import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { auditRepository } from '../../repositories/auditRepository.ts';
import { assertStaffContext, runScopedRead, runScopedWrite, ScopeContext } from '../../repositories/types.ts';
import { verifyPortalJwt } from '../connect/portalAuthService.ts';
import { DEFAULT_CATEGORY_PREFS } from '../communications/universalCommEngine.ts';
import { getRuntimeVapidKeys } from '../communications/webPushService.ts';
import { notificationIntelligenceService } from '../notifications/notificationIntelligenceService.ts';
import {
  ResolvedTenantBranding,
  resolveTenantBrandingByOrgId,
} from '../branding/tenantBrandingService.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { realEstateRelationshipAdapter } from './realEstateRelationshipAdapter.ts';
import {
  NotificationPreparationResult,
  PublicRelationshipSpaceOverviewDto,
  RelationshipEventRecord,
  RelationshipSpaceDomainAdapter,
  RelationshipSpaceRecord,
  RelationshipSpaceStatus,
  RelationshipTokenMetadata,
  VerifiedRelationshipSpaceDto,
} from './types.ts';

const adapterRegistry = new Map<string, RelationshipSpaceDomainAdapter>();
adapterRegistry.set(realEstateRelationshipAdapter.industry, realEstateRelationshipAdapter);

/**
 * Generates a cryptographically secure >=256-bit opaque URL token (32 random bytes, base64url).
 * Contains zero customer IDs, phone numbers, emails, or tenant PII.
 */
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * Generates a short, readable, cryptographically secure 16-char base62 code (~95.3 bits entropy).
 * Suitable for sharing over WhatsApp/SMS (e.g. `/r/K7mP4xQ9vN2bL8wR`).
 * Contains zero customer IDs, phone numbers, emails, or sequential counters.
 */
export function generateShortRelationshipCode(length = 16): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += BASE62_ALPHABET[bytes[i] % BASE62_ALPHABET.length];
  }
  return out;
}

export function generateOpaqueRelationshipToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function hashRelationshipToken(rawToken: string): string {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

export function buildRelationshipUrlPath(rawToken: string): string {
  return `/r/${rawToken}`;
}

function safeGreetingName(fullName?: string | null): string {
  const cleaned = String(fullName || '').trim();
  if (!cleaned) return 'Valued Customer';
  const first = cleaned.split(/\s+/)[0];
  return first && first.length <= 40 ? first : 'Valued Customer';
}

/** A stable high-entropy code. The database stores only its SHA-256 hash. */
export function buildCanonicalShareCode(organizationId: string, relationshipSpaceId: string, tokenVersion: number): string {
  const secret = process.env.RELATIONSHIP_LINK_SECRET || process.env.JWT_SECRET || 'local-development-link-secret';
  return crypto.createHmac('sha256', secret)
    .update(`relationship-share:v1:${organizationId}:${relationshipSpaceId}:${tokenVersion}`)
    .digest('base64url')
    .slice(0, 16);
}

function isSafePublicUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.includes('private_object_storage') || trimmed.includes('..')) return false;
  return trimmed.startsWith('/') || /^https?:\/\//i.test(trimmed);
}

const CUSTOMER_SAFE_TIMELINE_TYPES = new Set([
  'UPDATE_PUBLISHED',
  'UPDATE_OPENED',
  'UPDATE_VIEWED',
  'UPDATE_ACKNOWLEDGED',
  'DOCUMENT_UPLOADED',
  'DOCUMENT_REPLACED',
  'DOCUMENT_ACCESSED',
  'PROJECT_CREATED',
  'PROJECT_STATUS_CHANGED',
  'BOOKING_CREATED',
  'BOOKING_STATUS_CHANGED',
  'CUSTOMER_REQUEST',
  'SPACE_VISITED',
  'NOTIFICATIONS_ENABLED',
  'PUSH_SUBSCRIBED',
  'PURCHASE_RECORDED',
  'DOCUMENT_SHARED',
  'BOOKING_CONFIRMED',
]);

function toRelationshipOrganizationDto(
  branding: ResolvedTenantBranding | null,
  fallbackSlug: string,
  fallbackName: string
): PublicRelationshipSpaceOverviewDto['organization'] {
  if (!branding) {
    return {
      slug: fallbackSlug,
      displayName: fallbackName,
      shortName: fallbackName.slice(0, 16),
      logoUrl: null,
      icon192Url: '/viyaan-ai-logo.png',
      icon512Url: '/viyaan-ai-logo.png',
      notificationIconUrl: '/viyaan-ai-logo.png',
      tagline: null,
      primaryColor: '#d4af37',
      secondaryColor: '#1e293b',
      accentColor: '#38bdf8',
      backgroundColor: '#070b14',
      surfaceColor: '#0f172a',
      textPrimaryColor: '#f8fafc',
      textSecondaryColor: '#94a3b8',
      buttonColor: '#d4af37',
      buttonTextColor: '#0a0d12',
      themeColor: '#0a0d12',
      supportEmail: null,
      supportPhone: null,
      websiteUrl: null,
      customerAppEnabled: true,
      assetVersion: null,
      attribution: 'Powered by VIYAAN AI',
    };
  }
  return {
    slug: branding.slug,
    displayName: branding.displayName,
    shortName: branding.shortName,
    logoUrl: branding.logoUrl,
    icon192Url: branding.icon192Url,
    icon512Url: branding.icon512Url,
    notificationIconUrl: branding.notificationIconUrl,
    tagline: branding.tagline,
    primaryColor: branding.primaryColor,
    secondaryColor: branding.secondaryColor,
    accentColor: branding.accentColor,
    backgroundColor: branding.backgroundColor,
    surfaceColor: branding.surfaceColor,
    textPrimaryColor: branding.textPrimaryColor,
    textSecondaryColor: branding.textSecondaryColor,
    buttonColor: branding.buttonColor,
    buttonTextColor: branding.buttonTextColor,
    themeColor: branding.themeColor,
    supportEmail: branding.supportEmail,
    supportPhone: branding.supportPhone,
    websiteUrl: branding.websiteUrl,
    customerAppEnabled: branding.customerAppEnabled,
    assetVersion: branding.assetVersion,
    attribution: branding.attribution,
  };
}

export async function buildBearerDashboard(input: {
  organizationId: string;
  customerId: string;
  customerName: string;
  city?: string | null;
  status: RelationshipSpaceStatus;
  organization: PublicRelationshipSpaceOverviewDto['organization'];
}): Promise<NonNullable<PublicRelationshipSpaceOverviewDto['dashboard']>> {
  // The link is a bearer credential, so return ONLY explicitly allowlisted customer-facing fields.
  // Never include customerId, email, phone, financial amounts, internal notes, or private storage paths.
  // Run the three independent read-only data sources concurrently to minimize end-to-end latency.
  const loadSpaceMetadata = async () => {
    const publishedUpdates: NonNullable<PublicRelationshipSpaceOverviewDto['dashboard']>['updates'] = [];
    const publishedDocs: NonNullable<PublicRelationshipSpaceOverviewDto['dashboard']>['authorizedDocuments'] = [];
    const activityTimeline: NonNullable<NonNullable<PublicRelationshipSpaceOverviewDto['dashboard']>['activityTimeline']> = [];
    let activePushDeviceCount = 0;
    let notificationPreferences = {
      webPushEnabled: false,
      optedOutAll: false,
      categoryPreferences: { ...DEFAULT_CATEGORY_PREFS },
    };

    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { readOnly: true, tenantContext: { organizationId: input.organizationId, source: 'system' } },
        async db => {
          try {
            let updRows: any[] = [];
            try {
              await db.query(`SAVEPOINT sp_relspace_upd_v2`);
              const updRes = await db.query<any>(
                `SELECT d.id AS delivery_id, d.update_id, d.rendered_title, d.rendered_body,
                        d.opened_at, d.viewed_at, d.acknowledged_at, d.created_at,
                        u.category, u.image_url, u.attachment_url, u.attachment_name, u.published_at, u.expires_at
                 FROM business_update_deliveries d
                 JOIN business_updates u ON u.id = d.update_id AND u.organization_id = d.organization_id
                 WHERE d.organization_id = $1::uuid AND d.customer_id = $2 AND d.channel = 'PERSONAL_SPACE'
                   AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED')
                   AND u.status IN ('PUBLISHED', 'ARCHIVED')
                 ORDER BY COALESCE(u.published_at, d.created_at) DESC LIMIT 40`,
                [input.organizationId, input.customerId]
              );
              await db.query(`RELEASE SAVEPOINT sp_relspace_upd_v2`);
              updRows = updRes.rows;
            } catch {
              try { await db.query(`ROLLBACK TO SAVEPOINT sp_relspace_upd_v2`); } catch {}
              const updRes = await db.query<any>(
                `SELECT d.id AS delivery_id, d.update_id, d.rendered_title, d.rendered_body, d.viewed_at, d.created_at,
                        u.category, u.image_url, u.attachment_url, u.attachment_name, u.published_at, u.expires_at
                 FROM business_update_deliveries d
                 JOIN business_updates u ON u.id = d.update_id AND u.organization_id = d.organization_id
                 WHERE d.organization_id = $1::uuid AND d.customer_id = $2 AND d.channel = 'PERSONAL_SPACE'
                   AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED')
                   AND u.status IN ('PUBLISHED', 'ARCHIVED')
                 ORDER BY COALESCE(u.published_at, d.created_at) DESC LIMIT 40`,
                [input.organizationId, input.customerId]
              );
              updRows = updRes.rows;
            }
            const nowIso = new Date().toISOString();
            for (const r of updRows) {
              if (r.expires_at && String(r.expires_at) < nowIso) continue;
              const safeImg = isSafePublicUrl(r.image_url) ? r.image_url : null;
              const safeAtt = isSafePublicUrl(r.attachment_url) ? r.attachment_url : null;
              publishedUpdates.push({
                id: String(r.update_id),
                title: String(r.rendered_title),
                summary: String(r.rendered_body),
                occurredAt: String(r.published_at || r.created_at),
                category: String(r.category || 'ANNOUNCEMENT'),
                imageUrl: safeImg,
                attachmentUrl: safeAtt,
                attachmentName: r.attachment_name ? String(r.attachment_name) : null,
                isPublishedUpdate: true,
                deliveryStatus: 'AVAILABLE_IN_PERSONAL_SPACE',
                openedAt: r.opened_at ? String(r.opened_at) : null,
                viewedAt: r.viewed_at ? String(r.viewed_at) : null,
                acknowledgedAt: r.acknowledged_at ? String(r.acknowledged_at) : null,
              });
              if (safeAtt) {
                publishedDocs.push({
                  id: `doc_${r.delivery_id}`,
                  title: String(r.attachment_name || r.rendered_title || 'Shared Document'),
                  documentType: String(r.category || 'DOCUMENT_SHARED'),
                  projectOrGroupName: input.organization.displayName,
                  url: safeAtt,
                  publishedAt: String(r.published_at || r.created_at),
                });
              }
            }
          } catch {}

          try {
            await db.query(`SAVEPOINT sp_relspace_timeline`);
            const actRes = await db.query<any>(
              `SELECT id, activity_type, title, occurred_at
               FROM customer_activities
               WHERE organization_id = $1::uuid AND customer_id = $2
               ORDER BY occurred_at DESC LIMIT 40`,
              [input.organizationId, input.customerId]
            );
            await db.query(`RELEASE SAVEPOINT sp_relspace_timeline`);
            for (const a of actRes.rows) {
              const actType = String(a.activity_type || '').toUpperCase();
              if (!CUSTOMER_SAFE_TIMELINE_TYPES.has(actType)) continue;
              activityTimeline.push({
                id: String(a.id),
                activityType: actType,
                title: String(a.title || actType),
                occurredAt: String(a.occurred_at),
              });
            }
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_relspace_timeline`); } catch {}
          }

          // Collapse VAPID active count + notification preferences into a single PostgreSQL round trip
          try {
            const metaRes = await db.query<any>(
              `SELECT
                 (SELECT COUNT(*)::int FROM customer_web_push_subscriptions WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE') AS vapid_count,
                 (SELECT web_push_enabled FROM customer_notification_preferences WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1) AS web_push_enabled,
                 (SELECT opted_out_all FROM customer_notification_preferences WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1) AS opted_out_all,
                 (SELECT category_prefs_json FROM customer_notification_preferences WHERE organization_id = $1::uuid AND customer_id = $2 LIMIT 1) AS category_prefs_json`,
              [input.organizationId, input.customerId]
            );
            const meta = metaRes.rows[0];
            if (meta) {
              activePushDeviceCount = Number(meta.vapid_count || 0);
              if (meta.web_push_enabled !== null && meta.web_push_enabled !== undefined) {
                const parsedCats = parseJsonSafe<Record<string, boolean>>(meta.category_prefs_json, {});
                notificationPreferences = {
                  webPushEnabled: Boolean(meta.web_push_enabled),
                  optedOutAll: Boolean(meta.opted_out_all),
                  categoryPreferences: {
                    ...DEFAULT_CATEGORY_PREFS,
                    ...parsedCats,
                  },
                };
              }
            }
          } catch {}

          try {
            await db.query(`SAVEPOINT sp_relspace_fcm_cnt`);
            const fcmRes = await db.query<any>(
              `SELECT COUNT(*)::int AS c FROM customer_fcm_tokens WHERE organization_id = $1::uuid AND customer_id = $2 AND status = 'ACTIVE'`,
              [input.organizationId, input.customerId]
            );
            await db.query(`RELEASE SAVEPOINT sp_relspace_fcm_cnt`);
            activePushDeviceCount += Number(fcmRes.rows[0]?.c || 0);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_relspace_fcm_cnt`); } catch {}
          }
        }
      );
    } else {
      const db = getDb();
      try {
        let updRows: any[] = [];
        try {
          updRows = db
            .prepare(
              `SELECT d.id AS delivery_id, d.update_id, d.rendered_title, d.rendered_body,
                      d.opened_at, d.viewed_at, d.acknowledged_at, d.created_at,
                      u.category, u.image_url, u.attachment_url, u.attachment_name, u.published_at, u.expires_at
               FROM business_update_deliveries d
               JOIN business_updates u ON u.id = d.update_id AND u.organization_id = d.organization_id
               WHERE d.organization_id = ? AND d.customer_id = ? AND d.channel = 'PERSONAL_SPACE'
                 AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED')
                 AND u.status IN ('PUBLISHED', 'ARCHIVED')
               ORDER BY COALESCE(u.published_at, d.created_at) DESC LIMIT 40`
            )
            .all(input.organizationId, input.customerId) as any[];
        } catch {
          updRows = db
            .prepare(
              `SELECT d.id AS delivery_id, d.update_id, d.rendered_title, d.rendered_body, d.viewed_at, d.created_at,
                      u.category, u.image_url, u.attachment_url, u.attachment_name, u.published_at, u.expires_at
               FROM business_update_deliveries d
               JOIN business_updates u ON u.id = d.update_id AND u.organization_id = d.organization_id
               WHERE d.organization_id = ? AND d.customer_id = ? AND d.channel = 'PERSONAL_SPACE'
                 AND COALESCE(d.delivery_status, 'DELIVERED') NOT IN ('FAILED', 'CANCELLED', 'PAUSED', 'SUPPRESSED')
                 AND u.status IN ('PUBLISHED', 'ARCHIVED')
               ORDER BY COALESCE(u.published_at, d.created_at) DESC LIMIT 40`
            )
            .all(input.organizationId, input.customerId) as any[];
        }
        const nowIso = new Date().toISOString();
        for (const r of updRows) {
          if (r.expires_at && String(r.expires_at) < nowIso) continue;
          const safeImg = isSafePublicUrl(r.image_url) ? r.image_url : null;
          const safeAtt = isSafePublicUrl(r.attachment_url) ? r.attachment_url : null;
          publishedUpdates.push({
            id: String(r.update_id),
            title: String(r.rendered_title),
            summary: String(r.rendered_body),
            occurredAt: String(r.published_at || r.created_at),
            category: String(r.category || 'ANNOUNCEMENT'),
            imageUrl: safeImg,
            attachmentUrl: safeAtt,
            attachmentName: r.attachment_name ? String(r.attachment_name) : null,
            isPublishedUpdate: true,
            deliveryStatus: 'AVAILABLE_IN_PERSONAL_SPACE',
            openedAt: r.opened_at ? String(r.opened_at) : null,
            viewedAt: r.viewed_at ? String(r.viewed_at) : null,
            acknowledgedAt: r.acknowledged_at ? String(r.acknowledged_at) : null,
          });
          if (safeAtt) {
            publishedDocs.push({
              id: `doc_${r.delivery_id}`,
              title: String(r.attachment_name || r.rendered_title || 'Shared Document'),
              documentType: String(r.category || 'DOCUMENT_SHARED'),
              projectOrGroupName: input.organization.displayName,
              url: safeAtt,
              publishedAt: String(r.published_at || r.created_at),
            });
          }
        }
      } catch {}

      try {
        const actRows = db
          .prepare(
            `SELECT id, activity_type, title, occurred_at
             FROM customer_activities
             WHERE organization_id = ? AND customer_id = ?
             ORDER BY occurred_at DESC LIMIT 40`
          )
          .all(input.organizationId, input.customerId) as any[];
        for (const a of actRows) {
          const actType = String(a.activity_type || '').toUpperCase();
          if (!CUSTOMER_SAFE_TIMELINE_TYPES.has(actType)) continue;
          activityTimeline.push({
            id: String(a.id),
            activityType: actType,
            title: String(a.title || actType),
            occurredAt: String(a.occurred_at),
          });
        }
      } catch {}

      try {
        const devCnt = db
          .prepare(`SELECT COUNT(*) AS c FROM customer_web_push_subscriptions WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`)
          .get(input.organizationId, input.customerId) as { c: number } | undefined;
        activePushDeviceCount = Number(devCnt?.c || 0);
      } catch {}

      try {
        const fcmCnt = db
          .prepare(`SELECT COUNT(*) AS c FROM customer_fcm_tokens WHERE organization_id = ? AND customer_id = ? AND status = 'ACTIVE'`)
          .get(input.organizationId, input.customerId) as { c: number } | undefined;
        activePushDeviceCount += Number(fcmCnt?.c || 0);
      } catch {}

      try {
        const prefRow = db
          .prepare(`SELECT web_push_enabled, opted_out_all, category_prefs_json FROM customer_notification_preferences WHERE organization_id = ? AND customer_id = ?`)
          .get(input.organizationId, input.customerId) as any;
        if (prefRow) {
          const parsedCats = parseJsonSafe<Record<string, boolean>>(prefRow.category_prefs_json, {});
          notificationPreferences = {
            webPushEnabled: Boolean(prefRow.web_push_enabled),
            optedOutAll: Boolean(prefRow.opted_out_all),
            categoryPreferences: {
              ...DEFAULT_CATEGORY_PREFS,
              ...parsedCats,
            },
          };
        }
      } catch {}
    }

    return { publishedUpdates, publishedDocs, activityTimeline, activePushDeviceCount, notificationPreferences };
  };

  const loadPrivateDocuments = async () => {
    const { customerDocumentService } = await import('./customerDocumentService.ts');
    return customerDocumentService
      .listVisibleForCustomer(input.organizationId, input.customerId)
      .catch(() => []);
  };

  const [domain, spaceMeta, privateDocuments] = await Promise.all([
    realEstateRelationshipAdapter.loadVerifiedDomainData({
      organizationId: input.organizationId,
      customerId: input.customerId,
    }),
    loadSpaceMetadata(),
    loadPrivateDocuments(),
  ]);

  const { publishedUpdates, publishedDocs, activityTimeline, activePushDeviceCount, notificationPreferences } = spaceMeta;

  const mergedUpdates = [...publishedUpdates, ...domain.updates];
  const mergedDocs = [
    ...publishedDocs,
    ...domain.authorizedDocuments.filter(doc => isSafePublicUrl(doc.url)),
  ];

  return {
    relationshipStatus: input.status,
    organization: input.organization,
    profile: { displayName: input.customerName || 'Customer', city: input.city || null, preferredChannel: null, memberSince: null },
    // Financial privacy default: expose `amount` ONLY when authorized staff set `showAmountToCustomer = true`.
    purchasesAndBookings: domain.purchasesAndBookings.map(record => {
      if (record.showAmountToCustomer === true) {
        return record;
      }
      const { amount: _hiddenAmount, ...safeRecord } = record;
      return safeRecord;
    }),
    relevantItems: domain.relevantItems,
    updates: mergedUpdates,
    authorizedDocuments: mergedDocs,
    privateDocuments,
    communicationHistory: domain.communicationHistory,
    activityTimeline,
    vapidPublicKey: getRuntimeVapidKeys().publicKey,
    activePushDeviceCount,
    notificationPreferences,
    supportOptions: {
      portalPath: `/portal/${encodeURIComponent(input.organization.slug)}`,
      supportEmail: input.organization.supportEmail,
      supportPhone: input.organization.supportPhone,
      canStartConversation: true,
    },
  };
}

export async function buildPublicSpaceOverviewForResolvedIdentity(input: {
  organizationId: string;
  orgSlug: string;
  orgName: string;
  customerId: string;
  customerName: string;
  customerCity?: string | null;
  spaceStatus: RelationshipSpaceStatus;
  requiresVerification: boolean;
  purchaseCount: number;
}): Promise<PublicRelationshipSpaceOverviewDto> {
  const resolvedBranding = await resolveTenantBrandingByOrgId(input.organizationId);
  const organization = toRelationshipOrganizationDto(resolvedBranding, input.orgSlug, input.orgName);
  const dashboard = await buildBearerDashboard({
    organizationId: input.organizationId,
    customerId: input.customerId,
    customerName: input.customerName,
    city: input.customerCity ?? null,
    status: input.spaceStatus,
    organization,
  });
  return {
    spaceStatus: input.spaceStatus,
    organization,
    greetingName: safeGreetingName(input.customerName),
    requiresVerification: input.requiresVerification,
    portalLoginPath: `/portal/${encodeURIComponent(organization.slug)}`,
    summaryCounts: {
      hasPurchasesOrBookings: input.purchaseCount > 0 || dashboard.purchasesAndBookings.length > 0,
      hasAuthorizedUpdates: dashboard.updates.length > 0 || input.purchaseCount > 0,
      hasAuthorizedDocuments:
        dashboard.authorizedDocuments.length > 0 ||
        (dashboard.privateDocuments?.length || 0) > 0 ||
        input.purchaseCount > 0,
    },
    securityNotice: 'This personal link securely opens your customer space. Keep it private.',
    dashboard,
  };
}

function hashDeviceFingerprint(userAgent?: string | null, ip?: string | null): string {
  return crypto
    .createHash('sha256')
    .update(`${String(userAgent || 'unknown')}|${String(ip || 'unknown')}`)
    .digest('hex')
    .slice(0, 24);
}

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function mapSpaceRow(r: any): RelationshipSpaceRecord {
  return {
    id: String(r.id),
    organizationId: String(r.organization_id),
    customerId: String(r.customer_id),
    status: r.status,
    activeTokenVersion: Number(r.active_token_version || 1),
    requiresVerification: Boolean(r.requires_verification),
    lastAccessedAt: r.last_accessed_at ? String(r.last_accessed_at) : null,
    lastSharedAt: r.last_shared_at ? String(r.last_shared_at) : null,
    createdBy: String(r.created_by || 'system'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapTokenRow(r: any): RelationshipTokenMetadata {
  return {
    id: String(r.id),
    relationshipSpaceId: String(r.relationship_space_id),
    tokenPrefix: String(r.token_prefix),
    tokenVersion: Number(r.token_version || 1),
    status: r.status,
    revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    revokedReason: r.revoked_reason ?? null,
    lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
    createdAt: String(r.created_at),
  };
}

function mapEventRow(r: any): RelationshipEventRecord {
  return {
    id: String(r.id),
    relationshipSpaceId: String(r.relationship_space_id),
    customerId: String(r.customer_id),
    idempotencyKey: r.idempotency_key ?? null,
    eventType: String(r.event_type),
    actorType: r.actor_type,
    actorId: r.actor_id ?? null,
    deviceFingerprint: r.device_fingerprint ?? null,
    metadata: parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
    createdAt: String(r.created_at),
  };
}

async function recordRelationshipAudit(
  ctx: ScopeContext,
  entityId: string,
  action: string,
  newValues: Record<string, unknown>,
  tx?: any
) {
  if (isPostgresEnabled()) {
    await auditRepository.recordAuditLog(
      ctx,
      { entityType: 'CONFIG', entityId, action, newValues },
      tx
    );
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO audit_logs (id, entity_type, entity_id, project_id, action, new_values, performed_by, user_role, created_at)
         VALUES (?, 'CONFIG', ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(
        `aud_${crypto.randomUUID().slice(0, 12)}`,
        entityId,
        action,
        JSON.stringify(newValues),
        'userId' in ctx && ctx.userId ? ctx.userId : 'system',
        'roleKeys' in ctx && ctx.roleKeys?.[0] ? ctx.roleKeys[0] : 'ADMIN',
        new Date().toISOString()
      );
  } catch {
    // Non-blocking audit insert in SQLite
  }
}

function evaluateConsentAndPrepareNotification(
  organizationId: string,
  customerId: string,
  customerName: string,
  orgDisplayName: string
): NotificationPreparationResult {
  const db = getDb();
  const contacts = db
    .prepare(`SELECT contact_type, raw_value, normalized_value FROM customer_contacts WHERE organization_id = ? AND customer_id = ?`)
    .all(organizationId, customerId) as Array<{ contact_type: string; raw_value: string; normalized_value: string | null }>;
  const consents = db
    .prepare(`SELECT channel_type, consent_status FROM customer_comm_consents WHERE organization_id = ? AND customer_id = ?`)
    .all(organizationId, customerId) as Array<{ channel_type: string; consent_status: string }>;

  const hasEmail = contacts.some(c => String(c.contact_type).toUpperCase() === 'EMAIL' && (c.normalized_value || c.raw_value));
  const hasPhone = contacts.some(c => String(c.contact_type).toUpperCase() === 'PHONE' && (c.normalized_value || c.raw_value));

  if (consents.some(c => String(c.consent_status).toUpperCase() === 'SUPPRESSED')) {
    return {
      status: 'BLOCKED_SUPPRESSED',
      channel: null,
      reason: 'Customer is suppressed from outbound communication.',
      draftSubject: null,
      draftPreview: null,
    };
  }
  if (consents.some(c => String(c.consent_status).toUpperCase() === 'OPTED_OUT')) {
    return {
      status: 'BLOCKED_OPTED_OUT',
      channel: null,
      reason: 'Customer has opted out of outbound communication.',
      draftSubject: null,
      draftPreview: null,
    };
  }
  const optedIn = consents.find(c => String(c.consent_status).toUpperCase() === 'OPTED_IN');
  if (!optedIn) {
    return {
      status: 'BLOCKED_NO_CONSENT',
      channel: null,
      reason: 'Explicit communication consent is not recorded; customer will not be contacted silently.',
      draftSubject: null,
      draftPreview: null,
    };
  }
  const channel = hasEmail ? 'EMAIL' : hasPhone ? 'WHATSAPP_OR_SMS' : null;
  if (!channel) {
    return {
      status: 'BLOCKED_NO_CHANNEL',
      channel: null,
      reason: 'No authorized contact channel (email or phone) is recorded for this customer.',
      draftSubject: null,
      draftPreview: null,
    };
  }

  return {
    status: 'PREPARED_DRAFT',
    channel,
    reason: 'Authorized consent and contact channel verified; notification draft prepared for staff review.',
    draftSubject: `Your ${orgDisplayName} Relationship Space is ready`,
    draftPreview: `Hello ${safeGreetingName(customerName)}, access your permanent ${orgDisplayName} relationship space to review your bookings, updates, and authorized documents.`,
  };
}

export const relationshipSpaceService = {
  registerDomainAdapter(adapter: RelationshipSpaceDomainAdapter) {
    adapterRegistry.set(adapter.industry.trim().toLowerCase(), adapter);
  },

  /**
   * Idempotent get-or-create permanent Relationship Space for a customer.
   * Guarantees: one customer -> one permanent relationship identity per tenant.
   * Returns plaintext opaqueToken ONLY when a new space/token is initially created.
   */
  async ensureRelationshipSpace(
    ctx: ScopeContext,
    input: {
      customerId: string;
      idempotencyKey?: string | null;
      source?: string;
    }
  ): Promise<{
    space: RelationshipSpaceRecord;
    tokenMetadata: RelationshipTokenMetadata | null;
    created: boolean;
    opaqueToken: string | null;
    relationshipPath: string | null;
  }> {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const custCheck = await db.query<any>(
          `SELECT id FROM customers WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, input.customerId]
        );
        if (!custCheck.rows[0]) {
          throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
        }

        const existing = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1 AND customer_id = $2`,
          [ctx.organizationId, input.customerId]
        );
        if (existing.rows[0]) {
          const tokRes = await db.query<any>(
            `SELECT * FROM relationship_space_tokens WHERE organization_id = $1 AND relationship_space_id = $2 AND status = 'ACTIVE' ORDER BY created_at DESC LIMIT 1`,
            [ctx.organizationId, existing.rows[0].id]
          );
          return {
            space: mapSpaceRow(existing.rows[0]),
            tokenMetadata: tokRes.rows[0] ? mapTokenRow(tokRes.rows[0]) : null,
            created: false,
            opaqueToken: null,
            relationshipPath: null,
          };
        }

        const spaceId = `rel_${crypto.randomUUID().slice(0, 12)}`;
        const tokId = `rtok_${crypto.randomUUID().slice(0, 12)}`;
        const rawToken = generateOpaqueRelationshipToken();
        const tokenHash = hashRelationshipToken(rawToken);
        const tokenPrefix = rawToken.slice(0, 6);

        const sRes = await db.query<any>(
          `INSERT INTO customer_relationship_spaces (
             id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at
           ) VALUES ($1, $2, $3, 'ACTIVE', 1, TRUE, $4, $5::timestamptz, $5::timestamptz) RETURNING *`,
          [spaceId, ctx.organizationId, input.customerId, actor, now]
        );
        const tRes = await db.query<any>(
          `INSERT INTO relationship_space_tokens (
             id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, 1, 'ACTIVE', $6, $7::timestamptz) RETURNING *`,
          [tokId, ctx.organizationId, spaceId, tokenHash, tokenPrefix, actor, now]
        );
        await db.query(
          `INSERT INTO relationship_space_events (
             id, organization_id, relationship_space_id, customer_id, idempotency_key, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES ($1, $2, $3, $4, $5, 'SPACE_CREATED', 'STAFF', $6, $7::jsonb, $8::timestamptz)
           ON CONFLICT (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
          [
            `revt_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            spaceId,
            input.customerId,
            input.idempotencyKey ?? null,
            actor,
            JSON.stringify({ source: input.source || 'MANUAL', tokenVersion: 1, tokenPrefix }),
            now,
          ]
        );
        await recordRelationshipAudit(
          ctx,
          spaceId,
          'RELATIONSHIP_SPACE_CREATED',
          { customerId: input.customerId, tokenPrefix, tokenVersion: 1 },
          db
        );
        return {
          space: mapSpaceRow(sRes.rows[0]),
          tokenMetadata: mapTokenRow(tRes.rows[0]),
          created: true,
          opaqueToken: rawToken,
          relationshipPath: buildRelationshipUrlPath(rawToken),
        };
      });
    }

    const db = getDb();
    const cust = db
      .prepare(`SELECT id FROM customers WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, input.customerId);
    if (!cust) {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
    }

    const existing = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
      .get(ctx.organizationId, input.customerId) as any;

    if (existing) {
      const tok = db
        .prepare(
          `SELECT * FROM relationship_space_tokens
           WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(ctx.organizationId, existing.id) as any;
      return {
        space: mapSpaceRow(existing),
        tokenMetadata: tok ? mapTokenRow(tok) : null,
        created: false,
        opaqueToken: null,
        relationshipPath: null,
      };
    }

    const spaceId = `rel_${crypto.randomUUID().slice(0, 12)}`;
    const tokId = `rtok_${crypto.randomUUID().slice(0, 12)}`;
    const rawToken = generateOpaqueRelationshipToken();
    const tokenHash = hashRelationshipToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 6);

    db.transaction(() => {
      db.prepare(
        `INSERT INTO customer_relationship_spaces (
           id, organization_id, customer_id, status, active_token_version, requires_verification, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'ACTIVE', 1, 1, ?, ?, ?)`
      ).run(spaceId, ctx.organizationId, input.customerId, actor, now, now);

      db.prepare(
        `INSERT INTO relationship_space_tokens (
           id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, 1, 'ACTIVE', ?, ?)`
      ).run(tokId, ctx.organizationId, spaceId, tokenHash, tokenPrefix, actor, now);

      db.prepare(
        `INSERT OR IGNORE INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, idempotency_key, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'SPACE_CREATED', 'STAFF', ?, ?, ?)`
      ).run(
        `revt_${crypto.randomUUID().slice(0, 12)}`,
        ctx.organizationId,
        spaceId,
        input.customerId,
        input.idempotencyKey ?? null,
        actor,
        JSON.stringify({ source: input.source || 'MANUAL', tokenVersion: 1, tokenPrefix }),
        now
      );
    })();

    await recordRelationshipAudit(ctx, spaceId, 'RELATIONSHIP_SPACE_CREATED', {
      customerId: input.customerId,
      tokenPrefix,
      tokenVersion: 1,
    });

    const spaceRow = db.prepare(`SELECT * FROM customer_relationship_spaces WHERE id = ?`).get(spaceId);
    const tokRow = db.prepare(`SELECT * FROM relationship_space_tokens WHERE id = ?`).get(tokId);
    return {
      space: mapSpaceRow(spaceRow),
      tokenMetadata: mapTokenRow(tokRow),
      created: true,
      opaqueToken: rawToken,
      relationshipPath: buildRelationshipUrlPath(rawToken),
    };
  },

  async getSpaceForCustomer(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    if (isPostgresEnabled()) {
      return runScopedRead(ctx, async db => {
        const sRes = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1 AND customer_id = $2`,
          [ctx.organizationId, customerId]
        );
        if (!sRes.rows[0]) return null;
        const space = mapSpaceRow(sRes.rows[0]);
        const [tRes, eRes] = await Promise.all([
          db.query<any>(
            `SELECT * FROM relationship_space_tokens WHERE organization_id = $1 AND relationship_space_id = $2 ORDER BY token_version DESC`,
            [ctx.organizationId, space.id]
          ),
          db.query<any>(
            `SELECT * FROM relationship_space_events WHERE organization_id = $1 AND relationship_space_id = $2 ORDER BY created_at DESC LIMIT 25`,
            [ctx.organizationId, space.id]
          ),
        ]);
        const canonicalCode =
          space.status === 'ACTIVE'
            ? buildCanonicalShareCode(ctx.organizationId, space.id, space.activeTokenVersion)
            : null;
        const canonicalHash = canonicalCode ? hashRelationshipToken(canonicalCode) : null;
        const hasActiveCanonical = Boolean(
          canonicalHash && tRes.rows.some((r: any) => r.status === 'ACTIVE' && String(r.token_hash) === canonicalHash)
        );
        return {
          space,
          tokens: tRes.rows.map(mapTokenRow),
          events: eRes.rows.map(mapEventRow),
          canonicalSharePath: hasActiveCanonical && canonicalCode ? buildRelationshipUrlPath(canonicalCode) : null,
        };
      });
    }

    const db = getDb();
    const sRow = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!sRow) return null;
    const space = mapSpaceRow(sRow);
    const tRows = db
      .prepare(`SELECT * FROM relationship_space_tokens WHERE organization_id = ? AND relationship_space_id = ? ORDER BY token_version DESC`)
      .all(ctx.organizationId, space.id) as any[];
    const eRows = db
      .prepare(`SELECT * FROM relationship_space_events WHERE organization_id = ? AND relationship_space_id = ? ORDER BY created_at DESC LIMIT 25`)
      .all(ctx.organizationId, space.id) as any[];
    const canonicalCode =
      space.status === 'ACTIVE'
        ? buildCanonicalShareCode(ctx.organizationId, space.id, space.activeTokenVersion)
        : null;
    const canonicalHash = canonicalCode ? hashRelationshipToken(canonicalCode) : null;
    const hasActiveCanonical = Boolean(
      canonicalHash && tRows.some((r: any) => r.status === 'ACTIVE' && String(r.token_hash) === canonicalHash)
    );
    return {
      space,
      tokens: tRows.map(mapTokenRow),
      events: eRows.map(mapEventRow),
      canonicalSharePath: hasActiveCanonical && canonicalCode ? buildRelationshipUrlPath(canonicalCode) : null,
    };
  },

  async rotateToken(ctx: ScopeContext, customerId: string, reason = 'Staff token rotation') {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    const rawToken = generateOpaqueRelationshipToken();
    const tokenHash = hashRelationshipToken(rawToken);
    const tokenPrefix = rawToken.slice(0, 6);
    const newTokId = `rtok_${crypto.randomUUID().slice(0, 12)}`;

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const sRes = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1 AND customer_id = $2 FOR UPDATE`,
          [ctx.organizationId, customerId]
        );
        if (!sRes.rows[0]) {
          throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Relationship space not found for this customer.');
        }
        const space = mapSpaceRow(sRes.rows[0]);
        const nextVersion = space.activeTokenVersion + 1;
        await db.query(
          `UPDATE relationship_space_tokens SET status = 'ROTATED', revoked_at = $3::timestamptz, revoked_reason = $4
           WHERE organization_id = $1 AND relationship_space_id = $2 AND status = 'ACTIVE'`,
          [ctx.organizationId, space.id, now, reason]
        );
        await db.query(
          `UPDATE customer_relationship_spaces SET status = 'ACTIVE', active_token_version = $3, updated_at = $4::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, space.id, nextVersion, now]
        );
        const tRes = await db.query<any>(
          `INSERT INTO relationship_space_tokens (
             id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, $8::timestamptz) RETURNING *`,
          [newTokId, ctx.organizationId, space.id, tokenHash, tokenPrefix, nextVersion, actor, now]
        );
        await db.query(
          `INSERT INTO relationship_space_events (
             id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES ($1, $2, $3, $4, 'TOKEN_ROTATED', 'STAFF', $5, $6::jsonb, $7::timestamptz)`,
          [
            `revt_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            space.id,
            customerId,
            actor,
            JSON.stringify({ nextVersion, tokenPrefix, reason }),
            now,
          ]
        );
        await recordRelationshipAudit(ctx, space.id, 'RELATIONSHIP_TOKEN_ROTATED', { customerId, nextVersion, tokenPrefix }, db);
        try {
          await db.query(`SAVEPOINT sp_revoke_sessions_rot`);
          await db.query(
            `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = $3::timestamptz, revoke_reason = 'RELATIONSHIP_TOKEN_ROTATED', updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND relationship_space_id = $2 AND status = 'ACTIVE'`,
            [ctx.organizationId, space.id, now]
          );
          await db.query(`RELEASE SAVEPOINT sp_revoke_sessions_rot`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_revoke_sessions_rot`); } catch {}
        }
        return {
          space: { ...space, status: 'ACTIVE' as const, activeTokenVersion: nextVersion, updatedAt: now },
          tokenMetadata: mapTokenRow(tRes.rows[0]),
          opaqueToken: rawToken,
          relationshipPath: buildRelationshipUrlPath(rawToken),
        };
      });
    }

    const db = getDb();
    const sRow = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!sRow) {
      throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Relationship space not found for this customer.');
    }
    const nextVersion = Number(sRow.active_token_version || 1) + 1;

    db.transaction(() => {
      db.prepare(
        `UPDATE relationship_space_tokens SET status = 'ROTATED', revoked_at = ?, revoked_reason = ?
         WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
      ).run(now, reason, ctx.organizationId, sRow.id);

      db.prepare(
        `UPDATE customer_relationship_spaces SET status = 'ACTIVE', active_token_version = ?, updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(nextVersion, now, ctx.organizationId, sRow.id);

      db.prepare(
        `INSERT INTO relationship_space_tokens (
           id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
      ).run(newTokId, ctx.organizationId, sRow.id, tokenHash, tokenPrefix, nextVersion, actor, now);

      db.prepare(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, 'TOKEN_ROTATED', 'STAFF', ?, ?, ?)`
      ).run(
        `revt_${crypto.randomUUID().slice(0, 12)}`,
        ctx.organizationId,
        sRow.id,
        customerId,
        actor,
        JSON.stringify({ nextVersion, tokenPrefix, reason }),
        now
      );
    })();

    await recordRelationshipAudit(ctx, sRow.id, 'RELATIONSHIP_TOKEN_ROTATED', { customerId, nextVersion, tokenPrefix });
    const { revokeAllSpaceDeviceSessions } = await import('./spaceSessionService.ts');
    await revokeAllSpaceDeviceSessions(ctx.organizationId, sRow.id, 'RELATIONSHIP_TOKEN_ROTATED').catch(() => {});
    const updatedSpace = db.prepare(`SELECT * FROM customer_relationship_spaces WHERE id = ?`).get(sRow.id);
    const tokRow = db.prepare(`SELECT * FROM relationship_space_tokens WHERE id = ?`).get(newTokId);
    return {
      space: mapSpaceRow(updatedSpace),
      tokenMetadata: mapTokenRow(tokRow),
      opaqueToken: rawToken,
      relationshipPath: buildRelationshipUrlPath(rawToken),
    };
  },

  async revokeToken(ctx: ScopeContext, customerId: string, reason = 'Staff token revocation') {
    assertStaffContext(ctx);
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    if (isPostgresEnabled()) {
      return runScopedWrite(ctx, async db => {
        const sRes = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1 AND customer_id = $2 FOR UPDATE`,
          [ctx.organizationId, customerId]
        );
        if (!sRes.rows[0]) {
          throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Relationship space not found for this customer.');
        }
        const space = mapSpaceRow(sRes.rows[0]);
        await db.query(
          `UPDATE relationship_space_tokens SET status = 'REVOKED', revoked_at = $3::timestamptz, revoked_reason = $4
           WHERE organization_id = $1 AND relationship_space_id = $2 AND status = 'ACTIVE'`,
          [ctx.organizationId, space.id, now, reason]
        );
        await db.query(
          `UPDATE customer_relationship_spaces SET status = 'REVOKED', updated_at = $3::timestamptz
           WHERE organization_id = $1 AND id = $2`,
          [ctx.organizationId, space.id, now]
        );
        await db.query(
          `INSERT INTO relationship_space_events (
             id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES ($1, $2, $3, $4, 'TOKEN_REVOKED', 'STAFF', $5, $6::jsonb, $7::timestamptz)`,
          [`revt_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, space.id, customerId, actor, JSON.stringify({ reason }), now]
        );
        await recordRelationshipAudit(ctx, space.id, 'RELATIONSHIP_TOKEN_REVOKED', { customerId, reason }, db);
        try {
          await db.query(`SAVEPOINT sp_revoke_sessions_rev`);
          await db.query(
            `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = $3::timestamptz, revoke_reason = 'RELATIONSHIP_TOKEN_REVOKED', updated_at = $3::timestamptz
             WHERE organization_id = $1::uuid AND relationship_space_id = $2 AND status = 'ACTIVE'`,
            [ctx.organizationId, space.id, now]
          );
          await db.query(`RELEASE SAVEPOINT sp_revoke_sessions_rev`);
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_revoke_sessions_rev`); } catch {}
        }
        return { ...space, status: 'REVOKED' as const, updatedAt: now };
      });
    }

    const db = getDb();
    const sRow = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND customer_id = ?`)
      .get(ctx.organizationId, customerId) as any;
    if (!sRow) {
      throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Relationship space not found for this customer.');
    }

    db.transaction(() => {
      db.prepare(
        `UPDATE relationship_space_tokens SET status = 'REVOKED', revoked_at = ?, revoked_reason = ?
         WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
      ).run(now, reason, ctx.organizationId, sRow.id);

      db.prepare(
        `UPDATE customer_relationship_spaces SET status = 'REVOKED', updated_at = ?
         WHERE organization_id = ? AND id = ?`
      ).run(now, ctx.organizationId, sRow.id);

      db.prepare(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, 'TOKEN_REVOKED', 'STAFF', ?, ?, ?)`
      ).run(
        `revt_${crypto.randomUUID().slice(0, 12)}`,
        ctx.organizationId,
        sRow.id,
        customerId,
        actor,
        JSON.stringify({ reason }),
        now
      );
    })();

    await recordRelationshipAudit(ctx, sRow.id, 'RELATIONSHIP_TOKEN_REVOKED', { customerId, reason });
    const { revokeAllSpaceDeviceSessions } = await import('./spaceSessionService.ts');
    await revokeAllSpaceDeviceSessions(ctx.organizationId, sRow.id, 'RELATIONSHIP_TOKEN_REVOKED').catch(() => {});
    return mapSpaceRow(db.prepare(`SELECT * FROM customer_relationship_spaces WHERE id = ?`).get(sRow.id));
  },

  /**
   * Idempotent handler invoked when a booking transitions to BOOKED.
   * - Creates or retrieves the existing permanent Relationship Space (never duplicates URLs).
   * - Records an idempotent BOOKING_LINKED event + customer timeline activity.
   * - Prepares a consent-checked notification draft (never contacts without consent).
   */
  async handleBookingConfirmedEvent(
    ctx: ScopeContext,
    input: {
      customerId: string;
      projectId?: string | null;
      propertyId: string;
      bookingRef?: string | null;
    }
  ): Promise<{
    duplicateEvent: boolean;
    spaceCreated: boolean;
    space: RelationshipSpaceRecord;
    opaqueToken: string | null;
    relationshipPath: string | null;
    notification: NotificationPreparationResult;
  }> {
    assertStaffContext(ctx);
    const idempotencyKey = `booking:${input.propertyId}:${input.customerId}:BOOKED`;
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    const ensured = await this.ensureRelationshipSpace(ctx, {
      customerId: input.customerId,
      source: 'BOOKING_CONFIRMED',
    });

    const db = getDb();
    const existingEvt = !isPostgresEnabled()
      ? db
          .prepare(`SELECT id FROM relationship_space_events WHERE organization_id = ? AND idempotency_key = ?`)
          .get(ctx.organizationId, idempotencyKey)
      : null;

    if (existingEvt) {
      return {
        duplicateEvent: true,
        spaceCreated: false,
        space: ensured.space,
        opaqueToken: null,
        relationshipPath: null,
        notification: {
          status: 'PREPARED_DRAFT',
          channel: null,
          reason: 'Duplicate BOOKED event ignored idempotently; existing permanent relationship space preserved.',
          draftSubject: null,
          draftPreview: null,
        },
      };
    }

    if (!isPostgresEnabled()) {
      const custRow = db
        .prepare(`SELECT customer_name FROM customers WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, input.customerId) as any;
      const orgRow = db
        .prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`)
        .get(ctx.organizationId) as any;
      const notification = evaluateConsentAndPrepareNotification(
        ctx.organizationId,
        input.customerId,
        custRow?.customer_name || 'Customer',
        orgRow?.display_name || 'Workspace'
      );

      db.transaction(() => {
        db.prepare(
          `INSERT INTO relationship_space_events (
             id, organization_id, relationship_space_id, customer_id, idempotency_key, event_type, actor_type, actor_id, metadata_json, created_at
           ) VALUES (?, ?, ?, ?, ?, 'BOOKING_LINKED', 'SYSTEM', ?, ?, ?)`
        ).run(
          `revt_${crypto.randomUUID().slice(0, 12)}`,
          ctx.organizationId,
          ensured.space.id,
          input.customerId,
          idempotencyKey,
          actor,
          JSON.stringify({
            propertyId: input.propertyId,
            projectId: input.projectId || null,
            bookingRef: input.bookingRef || null,
            notificationStatus: notification.status,
          }),
          now
        );

        // Record in Customer 360 timeline (customer_activities)
        try {
          db.prepare(
            `INSERT INTO customer_activities (
               id, organization_id, customer_id, activity_type, summary, notes, occurred_at, created_by, created_at
             ) VALUES (?, ?, ?, 'BOOKING_RELATIONSHIP_LINKED', ?, ?, ?, ?, ?)`
          ).run(
            `act_${crypto.randomUUID().slice(0, 12)}`,
            ctx.organizationId,
            input.customerId,
            ensured.created
              ? 'Permanent Customer Relationship Space provisioned on booking confirmation'
              : 'New booking linked to existing permanent Customer Relationship Space',
            `Property ${input.propertyId} transitioned to BOOKED. Notification status: ${notification.status}.`,
            now,
            actor,
            now
          );
        } catch {
          // Non-blocking if activity schema differs
        }
      })();

      // Phase 6: Emit unified Customer & Staff notifications (Priority 1 Browser Push + In-App fallback)
      try {
        await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: input.customerId,
          eventType: 'BOOKING_CONFIRMED',
          title: 'Your Booking Is Confirmed',
          body: `Your booking has been linked to your permanent ${orgRow?.display_name || 'company'} Relationship Space.`,
          deepLink: ensured.relationshipPath || null,
          groupKey: `booking:${input.customerId}`,
          dedupeKey: `cust-notif:${idempotencyKey}`,
        });
        await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'STAFF',
          customerId: input.customerId,
          eventType: 'BOOKING_CONFIRMED',
          title: `Booking Confirmed — ${custRow?.customer_name || 'Customer'}`,
          body: `Property ${input.propertyId} transitioned to BOOKED and linked to Relationship Space ${ensured.space.id}.`,
          deepLink: `/workspaces/${ctx.organizationId}/customers`,
          groupKey: `staff-booking:${input.propertyId}`,
          dedupeKey: `staff-notif:${idempotencyKey}`,
        });
      } catch {}

      return {
        duplicateEvent: false,
        spaceCreated: ensured.created,
        space: ensured.space,
        opaqueToken: ensured.opaqueToken,
        relationshipPath: ensured.relationshipPath,
        notification,
      };
    }

    // PostgreSQL path
    return runScopedWrite(ctx, async pg => {
      const dup = await pg.query<any>(
        `SELECT id FROM relationship_space_events WHERE organization_id = $1 AND idempotency_key = $2`,
        [ctx.organizationId, idempotencyKey]
      );
      if (dup.rows[0]) {
        return {
          duplicateEvent: true,
          spaceCreated: false,
          space: ensured.space,
          opaqueToken: null,
          relationshipPath: null,
          notification: {
            status: 'PREPARED_DRAFT' as const,
            channel: null,
            reason: 'Duplicate BOOKED event ignored idempotently; existing permanent relationship space preserved.',
            draftSubject: null,
            draftPreview: null,
          },
        };
      }
      await pg.query(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, idempotency_key, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES ($1, $2, $3, $4, $5, 'BOOKING_LINKED', 'SYSTEM', $6, $7::jsonb, $8::timestamptz)`,
        [
          `revt_${crypto.randomUUID().slice(0, 12)}`,
          ctx.organizationId,
          ensured.space.id,
          input.customerId,
          idempotencyKey,
          actor,
          JSON.stringify({ propertyId: input.propertyId, projectId: input.projectId || null }),
          now,
        ]
      );
      // Phase 6: Emit unified Customer & Staff notifications (Priority 1 Browser Push + In-App fallback)
      try {
        await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'CUSTOMER',
          customerId: input.customerId,
          eventType: 'BOOKING_CONFIRMED',
          title: 'Your Booking Is Confirmed',
          body: 'Your booking has been linked to your permanent Relationship Space.',
          deepLink: ensured.relationshipPath || null,
          groupKey: `booking:${input.customerId}`,
          dedupeKey: `cust-notif:${idempotencyKey}`,
        });
        await notificationIntelligenceService.emitNotification(ctx, {
          audienceType: 'STAFF',
          customerId: input.customerId,
          eventType: 'BOOKING_CONFIRMED',
          title: 'Booking Confirmed',
          body: `Property ${input.propertyId} transitioned to BOOKED and linked to Relationship Space ${ensured.space.id}.`,
          deepLink: `/workspaces/${ctx.organizationId}/customers`,
          groupKey: `staff-booking:${input.propertyId}`,
          dedupeKey: `staff-notif:${idempotencyKey}`,
        });
      } catch {}

      return {
        duplicateEvent: false,
        spaceCreated: ensured.created,
        space: ensured.space,
        opaqueToken: ensured.opaqueToken,
        relationshipPath: ensured.relationshipPath,
        notification: {
          status: 'BLOCKED_NO_CONSENT' as const,
          channel: null,
          reason: 'Explicit communication consent required before sending outbound notice.',
          draftSubject: null,
          draftPreview: null,
        },
      };
    });
  },

  /**
   * Authorized onboarding of historical customers.
   * Preserves historical customer ID & purchases, never silently contacts without consent.
   */
  async onboardHistoricalCustomer(ctx: ScopeContext, customerId: string) {
    assertStaffContext(ctx);
    const ensured = await this.ensureRelationshipSpace(ctx, {
      customerId,
      source: 'HISTORICAL_ONBOARDING',
    });

    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';
    let notification: NotificationPreparationResult = {
      status: 'BLOCKED_NO_CONSENT',
      channel: null,
      reason: 'Explicit consent required before contacting historical customer.',
      draftSubject: null,
      draftPreview: null,
    };

    if (!isPostgresEnabled()) {
      const db = getDb();
      const custRow = db
        .prepare(`SELECT customer_name FROM customers WHERE organization_id = ? AND id = ?`)
        .get(ctx.organizationId, customerId) as any;
      const orgRow = db
        .prepare(`SELECT display_name FROM saas_organizations WHERE id = ?`)
        .get(ctx.organizationId) as any;
      notification = evaluateConsentAndPrepareNotification(
        ctx.organizationId,
        customerId,
        custRow?.customer_name || 'Customer',
        orgRow?.display_name || 'Workspace'
      );

      db.prepare(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, 'HISTORICAL_ONBOARDED', 'STAFF', ?, ?, ?)`
      ).run(
        `revt_${crypto.randomUUID().slice(0, 12)}`,
        ctx.organizationId,
        ensured.space.id,
        customerId,
        actor,
        JSON.stringify({ spaceCreated: ensured.created, notificationStatus: notification.status }),
        now
      );
    }

    return {
      space: ensured.space,
      spaceCreated: ensured.created,
      opaqueToken: ensured.opaqueToken,
      relationshipPath: ensured.relationshipPath,
      notification,
    };
  },

  /**
   * Tenant-scoped resolution by hashed opaque token.
   * Returns STRICT PUBLIC DTO only (zero PII, zero internal notes, zero sensitive details).
   */
  async resolvePublicSpaceByToken(
    rawToken: string,
    deviceContext?: { userAgent?: string | null; ip?: string | null }
  ): Promise<PublicRelationshipSpaceOverviewDto> {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
      throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
    }
    const tokenHash = hashRelationshipToken(rawToken);
    const now = new Date().toISOString();
    const deviceFp = hashDeviceFingerprint(deviceContext?.userAgent, deviceContext?.ip);

    if (isPostgresEnabled()) {
      const resolved = await withPostgresTransaction({}, async db => {
        // Resolve token globally via narrow SECURITY DEFINER function so FORCE RLS stays intact;
        // tenant scope is derived strictly from the verified token row, NEVER from any client header.
        const tRes = await db.query<any>(
          `SELECT token_id, token_status, organization_id, relationship_space_id,
                  customer_id, space_status, requires_verification,
                  org_slug, org_name, customer_name, customer_city
           FROM public.resolve_relationship_token($1)`,
          [tokenHash]
        );
        const row = tRes.rows[0];
        if (!row || row.token_status !== 'ACTIVE' || row.space_status !== 'ACTIVE') {
          throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
        }
        await db.query(`SELECT set_config('app.organization_id', $1, true)`, [row.organization_id]);
        await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [row.organization_id]);
        await db.query(`SELECT set_config('app.tenant_mode', 'system', true)`);
        await db.query(`UPDATE relationship_space_tokens SET last_used_at = $2::timestamptz WHERE id = $1`, [row.token_id, now]);
        await db.query(`UPDATE customer_relationship_spaces SET last_accessed_at = $2::timestamptz WHERE id = $1`, [row.relationship_space_id, now]);
        await db.query(
          `INSERT INTO relationship_space_events (
             id, organization_id, relationship_space_id, customer_id, event_type, actor_type, device_fingerprint, metadata_json, created_at
           ) VALUES ($1, $2::uuid, $3, $4, 'PUBLIC_ACCESSED', 'PUBLIC', $5, '{}'::jsonb, $6::timestamptz)`,
          [`revt_${crypto.randomUUID().slice(0, 12)}`, row.organization_id, row.relationship_space_id, row.customer_id, deviceFp, now]
        );
        const pCnt = await db.query<any>(
          `SELECT COUNT(*)::int AS c FROM customer_purchases WHERE organization_id = $1::uuid AND customer_id = $2`,
          [row.organization_id, row.customer_id]
        );
        return { row, purchaseCount: Number(pCnt.rows[0]?.c || 0) };
      });

      const { row, purchaseCount } = resolved;
      return buildPublicSpaceOverviewForResolvedIdentity({
        organizationId: String(row.organization_id),
        orgSlug: String(row.org_slug),
        orgName: String(row.org_name),
        customerId: String(row.customer_id),
        customerName: String(row.customer_name || 'Customer'),
        customerCity: row.customer_city ? String(row.customer_city) : null,
        spaceStatus: row.space_status,
        requiresVerification: Boolean(row.requires_verification),
        purchaseCount,
      });
    }

    const db = getDb();
    const row = db
      .prepare(
        `SELECT t.id AS token_id, t.status AS token_status, t.organization_id, t.relationship_space_id,
                s.customer_id, s.status AS space_status, s.requires_verification,
                o.slug AS org_slug, o.display_name AS org_name
         FROM relationship_space_tokens t
         JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
         JOIN saas_organizations o ON o.id = t.organization_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as any;

    if (!row || row.token_status !== 'ACTIVE' || row.space_status !== 'ACTIVE') {
      throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
    }

    db.prepare(`UPDATE relationship_space_tokens SET last_used_at = ? WHERE id = ?`).run(now, row.token_id);
    db.prepare(`UPDATE customer_relationship_spaces SET last_accessed_at = ? WHERE id = ?`).run(now, row.relationship_space_id);
    db.prepare(
      `INSERT INTO relationship_space_events (
         id, organization_id, relationship_space_id, customer_id, event_type, actor_type, device_fingerprint, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, 'PUBLIC_ACCESSED', 'PUBLIC', ?, '{}', ?)`
    ).run(`revt_${crypto.randomUUID().slice(0, 12)}`, row.organization_id, row.relationship_space_id, row.customer_id, deviceFp, now);

    // Sync deduplicated personal space visit into Customer 360 timeline (at most once per device per hour)
    try {
      const hourBucket = now.slice(0, 13);
      db.prepare(
        `INSERT OR IGNORE INTO customer_activities (
           id, organization_id, customer_id, activity_type, title, details, source, dedupe_key, performed_by, occurred_at, created_at
         ) VALUES (?, ?, ?, 'SPACE_VISITED', 'Customer opened their personal space', ?, 'RELATIONSHIP_SPACE', ?, 'customer', ?, ?)`
      ).run(
        `act_${crypto.randomUUID().slice(0, 12)}`,
        row.organization_id,
        row.customer_id,
        JSON.stringify({ relationshipSpaceId: row.relationship_space_id, deviceFingerprint: deviceFp }),
        `space_visit:${row.relationship_space_id}:${deviceFp}:${hourBucket}`,
        now,
        now
      );
    } catch {}

    const cust = db
      .prepare(`SELECT customer_name, city FROM customers WHERE organization_id = ? AND id = ?`)
      .get(row.organization_id, row.customer_id) as any;
    const pCnt = db
      .prepare(`SELECT COUNT(*) AS c FROM customer_purchases WHERE organization_id = ? AND customer_id = ?`)
      .get(row.organization_id, row.customer_id) as { c: number };

    return buildPublicSpaceOverviewForResolvedIdentity({
      organizationId: String(row.organization_id),
      orgSlug: String(row.org_slug),
      orgName: String(row.org_name),
      customerId: String(row.customer_id),
      customerName: String(cust?.customer_name || 'Customer'),
      customerCity: cust?.city ? String(cust.city) : null,
      spaceStatus: row.space_status,
      requiresVerification: Boolean(row.requires_verification),
      purchaseCount: Number(pCnt?.c || 0),
    });
  },

  /**
   * Resolves the full VERIFIED Relationship Space DTO.
   * Security invariant: possession of the URL alone is NEVER sufficient.
   * Requires a valid PORTAL_CUSTOMER JWT whose (organizationId, customerId) strictly matches
   * the resolved relationship space.
   */
  async resolveVerifiedSpaceByToken(
    rawToken: string,
    portalAccessToken: string,
    deviceContext?: { userAgent?: string | null; ip?: string | null }
  ): Promise<VerifiedRelationshipSpaceDto> {
    if (!rawToken || rawToken.length < 16 || rawToken.length > 128) {
      throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
    }
    if (!portalAccessToken) {
      throw new TenantDomainError(401, 'VERIFICATION_REQUIRED', 'Customer authentication is required to view sensitive relationship records.');
    }

    const tokenHash = hashRelationshipToken(rawToken);
    const now = new Date().toISOString();
    const deviceFp = hashDeviceFingerprint(deviceContext?.userAgent, deviceContext?.ip);

    if (isPostgresEnabled()) {
      const resolved = await withPostgresTransaction({}, async db => {
        const tRes = await db.query<any>(
          `SELECT token_id, token_status, organization_id, relationship_space_id,
                  customer_id, space_status, org_slug, org_name
           FROM public.resolve_relationship_token($1)`,
          [tokenHash]
        );
        const row = tRes.rows[0];
        if (!row || row.token_status !== 'ACTIVE' || row.space_status !== 'ACTIVE') {
          throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
        }
        return row;
      });

      const portalPayload = await verifyPortalJwt(portalAccessToken, String(resolved.organization_id));
      if (!portalPayload.customerId || String(portalPayload.customerId) !== String(resolved.customer_id)) {
        await withPostgresTransaction(
          { tenantContext: { organizationId: String(resolved.organization_id), source: 'public' } },
          async db => {
            await db.query(
              `INSERT INTO relationship_space_events (
                 id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, device_fingerprint, metadata_json, created_at
               ) VALUES ($1, $2::uuid, $3, $4, 'VERIFICATION_FAILED', 'CUSTOMER', $5, $6, $7::jsonb, $8::timestamptz)`,
              [
                `revt_${crypto.randomUUID().slice(0, 12)}`,
                resolved.organization_id,
                resolved.relationship_space_id,
                resolved.customer_id,
                portalPayload.portalAccountId || null,
                deviceFp,
                JSON.stringify({ reason: 'CUSTOMER_MISMATCH' }),
                now,
              ]
            );
          }
        );
        throw new TenantDomainError(403, 'RELATIONSHIP_ACCESS_DENIED', 'Authenticated customer does not match this relationship space.');
      }

      const pgSnap = await withPostgresTransaction(
        { tenantContext: { organizationId: String(resolved.organization_id), source: 'system' } },
        async db => {
          await db.query(
            `INSERT INTO relationship_space_events (
               id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, device_fingerprint, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, $4, 'VERIFIED_ACCESSED', 'CUSTOMER', $5, $6, '{}'::jsonb, $7::timestamptz)`,
            [
              `revt_${crypto.randomUUID().slice(0, 12)}`,
              resolved.organization_id,
              resolved.relationship_space_id,
              resolved.customer_id,
              portalPayload.portalAccountId || resolved.customer_id,
              deviceFp,
              now,
            ]
          );
          const cRes = await db.query<any>(
            `SELECT customer_name, city, created_at FROM customers WHERE organization_id = $1::uuid AND id = $2`,
            [resolved.organization_id, resolved.customer_id]
          );
          const pRes = await db.query<any>(
            `SELECT preferred_channel FROM customer_preferences WHERE organization_id = $1::uuid AND customer_id = $2`,
            [resolved.organization_id, resolved.customer_id]
          );
          const sRes = await db.query<any>(
            `SELECT branding FROM organization_settings WHERE organization_id = $1::uuid`,
            [resolved.organization_id]
          );
          return {
            cust: cRes.rows[0] || null,
            pref: pRes.rows[0] || null,
            branding: parseJsonSafe<Record<string, any>>(sRes.rows[0]?.branding, {}),
          };
        }
      );

      const adapter = adapterRegistry.get('real_estate') || realEstateRelationshipAdapter;
      const domainData = await adapter.loadVerifiedDomainData({
        organizationId: String(resolved.organization_id),
        customerId: String(resolved.customer_id),
      });
      const portalPath = `/portal/${encodeURIComponent(String(resolved.org_slug))}`;
      return {
        relationshipStatus: resolved.space_status,
        organization: {
          slug: String(resolved.org_slug),
          displayName: String(resolved.org_name),
          tagline: pgSnap.branding?.tagline || null,
          primaryColor: pgSnap.branding?.primaryColor || '#d4af37',
          supportEmail: pgSnap.branding?.supportEmail || null,
          supportPhone: pgSnap.branding?.supportPhone || null,
          websiteUrl: pgSnap.branding?.websiteUrl || null,
        },
        profile: {
          displayName: String(pgSnap.cust?.customer_name || 'Customer'),
          city: pgSnap.cust?.city || null,
          preferredChannel: pgSnap.pref?.preferred_channel || null,
          memberSince: pgSnap.cust?.created_at ? String(pgSnap.cust.created_at) : null,
        },
        purchasesAndBookings: domainData.purchasesAndBookings,
        relevantItems: domainData.relevantItems,
        updates: domainData.updates,
        authorizedDocuments: domainData.authorizedDocuments,
        communicationHistory: domainData.communicationHistory,
        supportOptions: {
          portalPath,
          supportEmail: pgSnap.branding?.supportEmail || null,
          supportPhone: pgSnap.branding?.supportPhone || null,
          canStartConversation: true,
        },
      };
    }

    const db = getDb();
    const row = db
      .prepare(
        `SELECT t.id AS token_id, t.status AS token_status, t.organization_id, t.relationship_space_id,
                s.customer_id, s.status AS space_status,
                o.slug AS org_slug, o.display_name AS org_name
         FROM relationship_space_tokens t
         JOIN customer_relationship_spaces s ON s.id = t.relationship_space_id AND s.organization_id = t.organization_id
         JOIN saas_organizations o ON o.id = t.organization_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as any;

    if (!row || row.token_status !== 'ACTIVE' || row.space_status !== 'ACTIVE') {
      throw new TenantDomainError(404, 'RELATIONSHIP_URL_INVALID', 'This relationship link is invalid or no longer active.');
    }

    // Verify PORTAL_CUSTOMER JWT against the exact organization derived from the token hash
    const portalPayload = await verifyPortalJwt(portalAccessToken, String(row.organization_id));
    if (!portalPayload.customerId || String(portalPayload.customerId) !== String(row.customer_id)) {
      db.prepare(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, device_fingerprint, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, 'VERIFICATION_FAILED', 'CUSTOMER', ?, ?, ?, ?)`
      ).run(
        `revt_${crypto.randomUUID().slice(0, 12)}`,
        row.organization_id,
        row.relationship_space_id,
        row.customer_id,
        portalPayload.portalAccountId || null,
        deviceFp,
        JSON.stringify({ reason: 'CUSTOMER_MISMATCH' }),
        now
      );
      throw new TenantDomainError(403, 'RELATIONSHIP_ACCESS_DENIED', 'Authenticated customer does not match this relationship space.');
    }

    db.prepare(
      `INSERT INTO relationship_space_events (
         id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, device_fingerprint, metadata_json, created_at
       ) VALUES (?, ?, ?, ?, 'VERIFIED_ACCESSED', 'CUSTOMER', ?, ?, '{}', ?)`
    ).run(
      `revt_${crypto.randomUUID().slice(0, 12)}`,
      row.organization_id,
      row.relationship_space_id,
      row.customer_id,
      portalPayload.portalAccountId || row.customer_id,
      deviceFp,
      now
    );

    const cust = db
      .prepare(`SELECT customer_name, city, created_at FROM customers WHERE organization_id = ? AND id = ?`)
      .get(row.organization_id, row.customer_id) as any;
    const pref = db
      .prepare(`SELECT preferred_channel FROM customer_preferences WHERE organization_id = ? AND customer_id = ?`)
      .get(row.organization_id, row.customer_id) as any;
    const settings = db
      .prepare(`SELECT * FROM saas_organization_settings WHERE organization_id = ?`)
      .get(row.organization_id) as any;

    const industry = String(settings?.business_category || 'real_estate').toLowerCase().includes('real')
      ? 'real_estate'
      : 'real_estate';
    const adapter = adapterRegistry.get(industry) || realEstateRelationshipAdapter;
    const domainData = await adapter.loadVerifiedDomainData({
      organizationId: String(row.organization_id),
      customerId: String(row.customer_id),
    });

    const portalPath = `/portal/${encodeURIComponent(String(row.org_slug))}`;
    return {
      relationshipStatus: row.space_status,
      organization: {
        slug: String(row.org_slug),
        displayName: String(row.org_name),
        tagline: settings?.tagline || settings?.brand_tagline || null,
        primaryColor: settings?.primary_color || '#d4af37',
        supportEmail: settings?.support_email || settings?.contact_email || null,
        supportPhone: settings?.support_phone || settings?.contact_phone || null,
        websiteUrl: settings?.website_url || null,
      },
      profile: {
        displayName: String(cust?.customer_name || 'Customer'),
        city: cust?.city || null,
        preferredChannel: pref?.preferred_channel || null,
        memberSince: cust?.created_at || null,
      },
      purchasesAndBookings: domainData.purchasesAndBookings,
      relevantItems: domainData.relevantItems,
      updates: domainData.updates,
      authorizedDocuments: domainData.authorizedDocuments,
      communicationHistory: domainData.communicationHistory,
      supportOptions: {
        portalPath,
        supportEmail: settings?.contact_email || null,
        supportPhone: settings?.contact_phone || null,
        canStartConversation: true,
      },
    };
  },

  /**
   * Issues a short, shareable, high-entropy Relationship URL (`/r/<16-char-base62>`)
   * bound to the customer's single permanent Relationship Space.
   * Stores ONLY the SHA-256 hash in `relationship_space_tokens` (never plaintext).
   */
  async issueShortShareLink(
    ctx: ScopeContext,
    input: { customerId: string; rotateIfExists?: boolean }
  ): Promise<{
    space: RelationshipSpaceRecord;
    shortCode: string;
    shortRelationshipPath: string;
    tokenVersion: number;
    entropyBits: number;
  }> {
    assertStaffContext(ctx);
    const ensured = await this.ensureRelationshipSpace(ctx, { customerId: input.customerId, source: 'SHORT_LINK_SHARE' });
    const now = new Date().toISOString();
    const actor = 'userId' in ctx && ctx.userId ? ctx.userId : 'system';

    if (isPostgresEnabled()) {
      return withPostgresTransaction({ tenantContext: ctx }, async db => {
        const sRes = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, ensured.space.id]
        );
        const spaceRow = sRes.rows[0];
        if (!spaceRow) {
          throw new TenantDomainError(404, 'RELATIONSHIP_NOT_FOUND', 'Relationship space not found.');
        }
        if (String(spaceRow.status).toUpperCase() === 'REVOKED' && !input.rotateIfExists) {
          throw new TenantDomainError(
            409,
            'RELATIONSHIP_SPACE_REVOKED',
            'Access to this personal space was revoked. Rotate/reissue a new link to restore access.'
          );
        }

        const nextVersion = Number(spaceRow.active_token_version || 1) + (input.rotateIfExists ? 1 : 0);
        const shortCode = buildCanonicalShareCode(ctx.organizationId, String(spaceRow.id), nextVersion);
        const tokenHash = hashRelationshipToken(shortCode);
        const tokenPrefix = shortCode.slice(0, 6);

        if (input.rotateIfExists) {
          await db.query(
            `UPDATE relationship_space_tokens
             SET status = 'ROTATED', revoked_at = $1::timestamptz, revoked_reason = 'Rotated for new short share link'
             WHERE organization_id = $2::uuid AND relationship_space_id = $3 AND status = 'ACTIVE'`,
            [now, ctx.organizationId, spaceRow.id]
          );
          await db.query(
            `UPDATE customer_relationship_spaces SET active_token_version = $1, status = 'ACTIVE', updated_at = $2::timestamptz
             WHERE organization_id = $3::uuid AND id = $4`,
            [nextVersion, now, ctx.organizationId, spaceRow.id]
          );
          try {
            await db.query(`SAVEPOINT sp_revoke_sessions_short_rot`);
            await db.query(
              `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = $3::timestamptz, revoke_reason = 'SHORT_LINK_ROTATED', updated_at = $3::timestamptz
               WHERE organization_id = $1::uuid AND relationship_space_id = $2 AND status = 'ACTIVE'`,
              [ctx.organizationId, spaceRow.id, now]
            );
            await db.query(`RELEASE SAVEPOINT sp_revoke_sessions_short_rot`);
          } catch {
            try { await db.query(`ROLLBACK TO SAVEPOINT sp_revoke_sessions_short_rot`); } catch {}
          }
        }

        const existingTokRes = await db.query<any>(
          `SELECT id FROM relationship_space_tokens
           WHERE organization_id = $1::uuid AND relationship_space_id = $2 AND token_hash = $3 AND status = 'ACTIVE'`,
          [ctx.organizationId, spaceRow.id, tokenHash]
        );
        const canonicalAlreadyIssued = Boolean(existingTokRes.rows[0]);
        if (!canonicalAlreadyIssued) {
          await db.query(
            `INSERT INTO relationship_space_tokens (
               id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, $6, 'ACTIVE', $7, $8::timestamptz)`,
            [`rst_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, spaceRow.id, tokenHash, tokenPrefix, nextVersion, actor, now]
          );
        }

        if (input.rotateIfExists || !canonicalAlreadyIssued) {
          await db.query(
            `INSERT INTO relationship_space_events (
               id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
             ) VALUES ($1, $2::uuid, $3, $4, $5, 'STAFF', $6, $7::jsonb, $8::timestamptz)`,
            [
              `rse_${crypto.randomUUID().slice(0, 12)}`,
              ctx.organizationId,
              spaceRow.id,
              input.customerId,
              input.rotateIfExists ? 'TOKEN_ROTATED' : 'SHORT_LINK_ISSUED',
              actor,
              JSON.stringify({ tokenPrefix, tokenVersion: nextVersion, rotated: Boolean(input.rotateIfExists), reused: false }),
              now,
            ]
          );
        }

        const updatedRes = await db.query<any>(
          `SELECT * FROM customer_relationship_spaces WHERE organization_id = $1::uuid AND id = $2`,
          [ctx.organizationId, spaceRow.id]
        );
        return {
          space: mapSpaceRow(updatedRes.rows[0]),
          shortCode,
          shortRelationshipPath: buildRelationshipUrlPath(shortCode),
          tokenVersion: nextVersion,
          entropyBits: 95,
        };
      });
    }

    const db = getDb();

    const spaceRow = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, ensured.space.id) as any;
    if (!spaceRow) {
      throw new TenantDomainError(404, 'RELATIONSHIP_NOT_FOUND', 'Relationship space not found.');
    }
    if (String(spaceRow.status).toUpperCase() === 'REVOKED' && !input.rotateIfExists) {
      throw new TenantDomainError(
        409,
        'RELATIONSHIP_SPACE_REVOKED',
        'Access to this personal space was revoked. Rotate/reissue a new link to restore access.'
      );
    }

    const nextVersion = Number(spaceRow.active_token_version || 1) + (input.rotateIfExists ? 1 : 0);
    const shortCode = buildCanonicalShareCode(ctx.organizationId, String(spaceRow.id), nextVersion);
    const tokenHash = hashRelationshipToken(shortCode);
    const tokenPrefix = shortCode.slice(0, 6);

    if (input.rotateIfExists) {
      db.prepare(
        `UPDATE relationship_space_tokens
         SET status = 'ROTATED', revoked_at = ?, revoked_reason = 'Rotated for new short share link'
         WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
      ).run(now, ctx.organizationId, spaceRow.id);
      db.prepare(
        `UPDATE customer_relationship_spaces SET active_token_version = ?, status = 'ACTIVE', updated_at = ? WHERE organization_id = ? AND id = ?`
      ).run(nextVersion, now, ctx.organizationId, spaceRow.id);
      try {
        db.prepare(
          `UPDATE relationship_space_device_sessions SET status = 'REVOKED', revoked_at = ?, revoke_reason = 'SHORT_LINK_ROTATED', updated_at = ?
           WHERE organization_id = ? AND relationship_space_id = ? AND status = 'ACTIVE'`
        ).run(now, now, ctx.organizationId, spaceRow.id);
      } catch {}
    }

    const canonicalAlreadyIssued = db.prepare(
      `SELECT id FROM relationship_space_tokens WHERE organization_id = ? AND relationship_space_id = ? AND token_hash = ? AND status = 'ACTIVE'`
    ).get(ctx.organizationId, spaceRow.id, tokenHash) as any;
    if (!canonicalAlreadyIssued) {
      db.prepare(
        `INSERT INTO relationship_space_tokens (
           id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
      ).run(`rst_${crypto.randomUUID().slice(0, 12)}`, ctx.organizationId, spaceRow.id, tokenHash, tokenPrefix, nextVersion, actor, now);
    }

    // Only record a relationship_space_events row on meaningful lifecycle changes (initial creation or explicit rotation),
    // NOT on repeated internal read/retrieval lookups when reusing an already-active permanent token.
    if (input.rotateIfExists || !canonicalAlreadyIssued) {
      db.prepare(
        `INSERT INTO relationship_space_events (
           id, organization_id, relationship_space_id, customer_id, event_type, actor_type, actor_id, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'STAFF', ?, ?, ?)`
      ).run(
        `rse_${crypto.randomUUID().slice(0, 12)}`,
        ctx.organizationId,
        spaceRow.id,
        input.customerId,
        input.rotateIfExists ? 'TOKEN_ROTATED' : 'SHORT_LINK_ISSUED',
        actor,
        JSON.stringify({ tokenPrefix, tokenVersion: nextVersion, rotated: Boolean(input.rotateIfExists), reused: false }),
        now
      );
    }

    const updatedSpace = db
      .prepare(`SELECT * FROM customer_relationship_spaces WHERE organization_id = ? AND id = ?`)
      .get(ctx.organizationId, spaceRow.id);

    return {
      space: mapSpaceRow(updatedSpace),
      shortCode,
      shortRelationshipPath: buildRelationshipUrlPath(shortCode),
      tokenVersion: nextVersion,
      entropyBits: 95,
    };
  },
};
