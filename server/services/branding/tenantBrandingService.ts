/**
 * Multi-Tenant Company Branding, Public Brand Assets, Dynamic PWA Manifest,
 * and Initial HTML Shell Renderer.
 *
 * Single source of truth for tenant branding across:
 * - Customer Relationship Space (`/r/:token` and `/s/:orgSlug`)
 * - Customer Portal (`/portal/:orgSlug`)
 * - Dynamic Web App Manifest (`GET /api/public/tenants/:orgSlug/manifest.webmanifest`)
 * - Server-rendered Initial HTML Shell (`GET /api/public/app-shell/:orgSlug`)
 * - Branded Push Notifications (FCM + VAPID) & Branded Emails
 *
 * Strict invariants:
 * - Zero hardcoded Nova branding; Nova is resolved through the exact same tenant pipeline.
 * - Never exposes customer PII, internal secrets, or private `/uploads/*` paths.
 * - Consistent across PostgreSQL (with FORCE RLS) and SQLite.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import {
  DEFAULT_PUBLIC_NOTIFICATION_BADGE,
  DEFAULT_PUBLIC_NOTIFICATION_ICON,
  sanitizePublicNotificationIconUrl,
  sanitizePublicNotificationImageUrl,
} from '../communications/webPushService.ts';
import {
  deletePublicTenantBrandAsset,
  putPublicTenantBrandAsset,
} from '../storage/objectStorage.ts';
import {
  invalidateAllOrganizationCaches,
  registerOrganizationCacheInvalidator,
  registerTenantCacheStatsProvider,
  TenantScopedLruCache,
} from '../../utils/tenantCache.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { generateTenantIconDerivatives } from './iconGenerator.ts';

export interface TenantPublicBrandAssets {
  logoUrl: string | null;
  logoStorageKey: string | null;
  logoMimeType?: string | null;
  icon192Url: string | null;
  icon192StorageKey: string | null;
  icon512Url: string | null;
  icon512StorageKey: string | null;
  maskable512Url: string | null;
  maskable512StorageKey: string | null;
  badgeUrl: string | null;
  assetVersion: string | null;
  storageProvider: 'supabase-public' | 'local-dev' | null;
  derivedFromSourcePixels?: boolean;
}

export interface TenantRecallDefaults {
  enabled: boolean;
  firstReminderHours: number;
  secondReminderHours: number;
  maxRemindersPerUpdate: number;
  cooldownHours: number;
  maxPer7Days: number;
  stopOn: 'OPENED' | 'VIEWED' | 'ACKNOWLEDGED';
  channels: Array<'WEB_PUSH' | 'EMAIL' | 'WHATSAPP' | 'SMS'>;
}

export interface ResolvedTenantBranding {
  organizationId: string;
  slug: string;
  displayName: string;
  shortName: string;
  tagline: string | null;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textPrimaryColor: string;
  textSecondaryColor: string;
  buttonColor: string;
  buttonTextColor: string;
  themeColor: string;
  supportEmail: string | null;
  supportPhone: string | null;
  websiteUrl: string | null;
  customerAppEnabled: boolean;
  logoUrl: string | null;
  icon192Url: string;
  icon512Url: string;
  maskable512Url: string;
  notificationIconUrl: string;
  badgeUrl: string;
  logoStorageKey: string | null;
  icon192StorageKey: string | null;
  assetVersion: string | null;
  storageProvider: 'supabase-public' | 'local-dev' | null;
  attribution: string;
  locale: string;
  timezone: string;
  recallDefaults: TenantRecallDefaults;
}

export interface PublicTenantBrandingDto {
  slug: string;
  displayName: string;
  shortName: string;
  tagline: string | null;
  primaryColor: string;
  secondaryColor: string;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  textPrimaryColor: string;
  textSecondaryColor: string;
  buttonColor: string;
  buttonTextColor: string;
  themeColor: string;
  supportEmail: string | null;
  supportPhone: string | null;
  websiteUrl: string | null;
  customerAppEnabled: boolean;
  logoUrl: string | null;
  icon192Url: string;
  icon512Url: string;
  maskable512Url: string;
  notificationIconUrl: string;
  badgeUrl: string;
  assetVersion: string | null;
  attribution: string;
  appEntryPath: string;
  manifestPath: string;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_PRIMARY = '#d4af37';
const DEFAULT_SECONDARY = '#1e293b';
const DEFAULT_ACCENT = '#38bdf8';
const DEFAULT_BG = '#070b14';
const DEFAULT_SURFACE = '#0f172a';
const DEFAULT_TEXT_PRIMARY = '#f8fafc';
const DEFAULT_TEXT_SECONDARY = '#94a3b8';
const DEFAULT_BUTTON_TEXT = '#0a0d12';
const DEFAULT_THEME = '#0a0d12';

export const DEFAULT_RECALL_DEFAULTS: TenantRecallDefaults = {
  enabled: true,
  firstReminderHours: 24,
  secondReminderHours: 72,
  maxRemindersPerUpdate: 2,
  cooldownHours: 24,
  maxPer7Days: 4,
  stopOn: 'VIEWED',
  channels: ['WEB_PUSH', 'EMAIL'],
};

function parseJsonSafe<T>(val: unknown, fallback: T): T {
  if (val && typeof val === 'object') return val as T;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

export function normalizeHexColor(val: unknown, fallback: string, strict = false, fieldName = 'color'): string {
  if (val === undefined || val === null || String(val).trim() === '') {
    return fallback;
  }
  const clean = String(val).trim();
  if (!HEX_COLOR_RE.test(clean)) {
    if (strict) {
      throw new TenantDomainError(
        400,
        'INVALID_BRAND_COLOR',
        `Invalid ${fieldName}: expected a 6-digit hexadecimal color such as #d4af37.`
      );
    }
    return fallback;
  }
  return clean.toLowerCase();
}

export function normalizeWebsiteUrl(val: unknown, strict = false): string | null {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const clean = String(val).trim();
  if (clean.length > 300 || /[\r\n\0]/.test(clean)) {
    if (strict) {
      throw new TenantDomainError(400, 'INVALID_WEBSITE_URL', 'Website URL must be a valid HTTPS URL (max 300 chars).');
    }
    return null;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('bad protocol');
    }
    return parsed.href;
  } catch {
    if (strict) {
      throw new TenantDomainError(400, 'INVALID_WEBSITE_URL', 'Website URL must start with https:// or http://.');
    }
    return null;
  }
}

export function normalizeRecallDefaults(raw: unknown): TenantRecallDefaults {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const clampInt = (v: unknown, min: number, max: number, def: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const validChannels = ['WEB_PUSH', 'EMAIL', 'WHATSAPP', 'SMS'] as const;
  const rawChannels = Array.isArray(obj.channels)
    ? obj.channels.map(c => String(c || '').toUpperCase()).filter((c): c is (typeof validChannels)[number] => (validChannels as readonly string[]).includes(c))
    : [];
  const stopOnRaw = String(obj.stopOn || '').toUpperCase();
  const stopOn: TenantRecallDefaults['stopOn'] =
    stopOnRaw === 'OPENED' || stopOnRaw === 'ACKNOWLEDGED' ? stopOnRaw : 'VIEWED';

  return {
    enabled: obj.enabled === undefined ? DEFAULT_RECALL_DEFAULTS.enabled : Boolean(obj.enabled),
    firstReminderHours: clampInt(obj.firstReminderHours, 1, 168, DEFAULT_RECALL_DEFAULTS.firstReminderHours),
    secondReminderHours: clampInt(obj.secondReminderHours, 2, 336, DEFAULT_RECALL_DEFAULTS.secondReminderHours),
    maxRemindersPerUpdate: clampInt(obj.maxRemindersPerUpdate, 1, 3, DEFAULT_RECALL_DEFAULTS.maxRemindersPerUpdate),
    cooldownHours: clampInt(obj.cooldownHours, 1, 168, DEFAULT_RECALL_DEFAULTS.cooldownHours),
    maxPer7Days: clampInt(obj.maxPer7Days, 1, 10, DEFAULT_RECALL_DEFAULTS.maxPer7Days),
    stopOn,
    channels: rawChannels.length > 0 ? Array.from(new Set(rawChannels)) : [...DEFAULT_RECALL_DEFAULTS.channels],
  };
}

/**
 * Validates and merges a staff-submitted branding patch onto existing branding JSON,
 * preserving uploaded `publicBrandAssets` unless explicitly replaced/cleared by logo endpoints.
 */
export function validateAndMergeBrandingUpdate(
  existingRaw: unknown,
  patchRaw: Record<string, unknown>
): Record<string, unknown> {
  const existing = parseJsonSafe<Record<string, any>>(existingRaw, {});
  const next: Record<string, unknown> = { ...existing };

  if (patchRaw.brandName !== undefined) {
    const bn = String(patchRaw.brandName || '').trim().slice(0, 120);
    if (bn) next.brandName = bn;
    else delete next.brandName;
  }
  if (patchRaw.shortName !== undefined) {
    const sn = String(patchRaw.shortName || '').trim().slice(0, 24);
    if (sn) next.shortName = sn;
    else delete next.shortName;
  }
  if (patchRaw.tagline !== undefined) {
    const tg = String(patchRaw.tagline || '').trim().slice(0, 160);
    next.tagline = tg || null;
  }
  if (patchRaw.primaryColor !== undefined) {
    next.primaryColor = normalizeHexColor(patchRaw.primaryColor, DEFAULT_PRIMARY, true, 'primaryColor');
  }
  if (patchRaw.secondaryColor !== undefined) {
    next.secondaryColor = normalizeHexColor(patchRaw.secondaryColor, DEFAULT_SECONDARY, true, 'secondaryColor');
  }
  if (patchRaw.accentColor !== undefined) {
    next.accentColor = normalizeHexColor(patchRaw.accentColor, DEFAULT_ACCENT, true, 'accentColor');
  }
  if (patchRaw.backgroundColor !== undefined) {
    next.backgroundColor = normalizeHexColor(patchRaw.backgroundColor, DEFAULT_BG, true, 'backgroundColor');
  }
  if (patchRaw.surfaceColor !== undefined) {
    next.surfaceColor = normalizeHexColor(patchRaw.surfaceColor, DEFAULT_SURFACE, true, 'surfaceColor');
  }
  if (patchRaw.textPrimaryColor !== undefined) {
    next.textPrimaryColor = normalizeHexColor(patchRaw.textPrimaryColor, DEFAULT_TEXT_PRIMARY, true, 'textPrimaryColor');
  }
  if (patchRaw.textSecondaryColor !== undefined) {
    next.textSecondaryColor = normalizeHexColor(patchRaw.textSecondaryColor, DEFAULT_TEXT_SECONDARY, true, 'textSecondaryColor');
  }
  if (patchRaw.buttonColor !== undefined) {
    next.buttonColor = normalizeHexColor(patchRaw.buttonColor, String(next.primaryColor || DEFAULT_PRIMARY), true, 'buttonColor');
  }
  if (patchRaw.buttonTextColor !== undefined) {
    next.buttonTextColor = normalizeHexColor(patchRaw.buttonTextColor, DEFAULT_BUTTON_TEXT, true, 'buttonTextColor');
  }
  if (patchRaw.themeColor !== undefined) {
    next.themeColor = normalizeHexColor(patchRaw.themeColor, DEFAULT_THEME, true, 'themeColor');
  }
  if (patchRaw.supportEmail !== undefined) {
    const se = String(patchRaw.supportEmail || '').trim().slice(0, 160);
    if (se && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(se)) {
      throw new TenantDomainError(400, 'INVALID_SUPPORT_EMAIL', 'Support email must be a valid email address.');
    }
    next.supportEmail = se || null;
  }
  if (patchRaw.supportPhone !== undefined) {
    const sp = String(patchRaw.supportPhone || '').trim().slice(0, 40);
    next.supportPhone = sp || null;
  }
  if (patchRaw.websiteUrl !== undefined) {
    next.websiteUrl = normalizeWebsiteUrl(patchRaw.websiteUrl, true);
  }
  if (patchRaw.customerAppEnabled !== undefined) {
    next.customerAppEnabled = Boolean(patchRaw.customerAppEnabled);
  }
  if (patchRaw.logoUrl !== undefined) {
    const rawLogo = String(patchRaw.logoUrl || '').trim();
    if (!rawLogo) {
      next.logoUrl = null;
    } else {
      const safeLogo = sanitizePublicNotificationImageUrl(rawLogo);
      if (!safeLogo) {
        throw new TenantDomainError(
          400,
          'INVALID_BRAND_LOGO_URL',
          'Logo URL must be a valid public HTTPS image URL (never /uploads/*, SVG, or private network URLs).'
        );
      }
      next.logoUrl = safeLogo;
    }
  }
  if (patchRaw.notificationIconUrl !== undefined) {
    const rawIcon = String(patchRaw.notificationIconUrl || '').trim();
    if (!rawIcon) {
      next.notificationIconUrl = null;
    } else {
      const safeImg = sanitizePublicNotificationImageUrl(rawIcon);
      if (!safeImg) {
        throw new TenantDomainError(
          400,
          'INVALID_NOTIFICATION_ICON_URL',
          'Notification icon URL must be a valid public HTTPS PNG/JPEG/WebP image.'
        );
      }
      next.notificationIconUrl = safeImg;
    }
  }
  if (patchRaw.recallDefaults !== undefined) {
    next.recallDefaults = normalizeRecallDefaults(patchRaw.recallDefaults);
  }

  // Always preserve server-managed publicBrandAssets across ordinary settings updates
  if (existing.publicBrandAssets && !patchRaw.publicBrandAssets) {
    next.publicBrandAssets = existing.publicBrandAssets;
  }
  return next;
}

function buildResolvedBranding(row: {
  organizationId: string;
  slug: string;
  displayName: string;
  branding: unknown;
  businessEmail?: string | null;
  contactPhone?: string | null;
  locale?: string | null;
  timezone?: string | null;
  legacyLogoUrl?: string | null;
  legacyTagline?: string | null;
  legacyPrimaryColor?: string | null;
  legacySupportEmail?: string | null;
  legacySupportPhone?: string | null;
  legacyWebsiteUrl?: string | null;
}): ResolvedTenantBranding {
  const b = parseJsonSafe<Record<string, any>>(row.branding, {});
  const assets = parseJsonSafe<Partial<TenantPublicBrandAssets>>(b.publicBrandAssets, {});

  const displayName = String(b.brandName || row.displayName || row.slug || 'Customer Space').trim();
  const shortNameRaw = String(b.shortName || displayName).trim();
  const shortName = shortNameRaw.length <= 16 ? shortNameRaw : shortNameRaw.slice(0, 16).trim();

  const primaryColor = normalizeHexColor(b.primaryColor || b.primary_color || row.legacyPrimaryColor, DEFAULT_PRIMARY);
  const secondaryColor = normalizeHexColor(b.secondaryColor || b.secondary_color, DEFAULT_SECONDARY);
  const accentColor = normalizeHexColor(b.accentColor || b.accent_color, DEFAULT_ACCENT);
  const backgroundColor = normalizeHexColor(b.backgroundColor || b.background_color, DEFAULT_BG);
  const surfaceColor = normalizeHexColor(b.surfaceColor || b.surface_color, DEFAULT_SURFACE);
  const textPrimaryColor = normalizeHexColor(b.textPrimaryColor || b.text_primary_color, DEFAULT_TEXT_PRIMARY);
  const textSecondaryColor = normalizeHexColor(b.textSecondaryColor || b.text_secondary_color, DEFAULT_TEXT_SECONDARY);
  const buttonColor = normalizeHexColor(b.buttonColor || b.button_color, primaryColor);
  const buttonTextColor = normalizeHexColor(b.buttonTextColor || b.button_text_color, DEFAULT_BUTTON_TEXT);
  const themeColor = normalizeHexColor(b.themeColor || b.theme_color, primaryColor || DEFAULT_THEME);

  const rawLogo = assets.logoUrl || b.logoUrl || b.logo_url || row.legacyLogoUrl || null;
  const logoUrl = rawLogo ? sanitizePublicNotificationImageUrl(String(rawLogo)) : null;

  const icon192Url = sanitizePublicNotificationIconUrl(assets.icon192Url || logoUrl || DEFAULT_PUBLIC_NOTIFICATION_ICON);
  const icon512Url = sanitizePublicNotificationIconUrl(assets.icon512Url || logoUrl || DEFAULT_PUBLIC_NOTIFICATION_ICON);
  const maskable512Url = sanitizePublicNotificationIconUrl(
    assets.maskable512Url || assets.icon512Url || logoUrl || DEFAULT_PUBLIC_NOTIFICATION_ICON
  );
  const notificationIconUrl = sanitizePublicNotificationIconUrl(
    b.notificationIconUrl || assets.icon192Url || logoUrl || DEFAULT_PUBLIC_NOTIFICATION_ICON
  );
  const badgeUrl = sanitizePublicNotificationIconUrl(assets.badgeUrl || DEFAULT_PUBLIC_NOTIFICATION_BADGE);

  const supportEmail =
    (typeof b.supportEmail === 'string' && b.supportEmail.trim()) ||
    (typeof row.legacySupportEmail === 'string' && row.legacySupportEmail.trim()) ||
    (typeof row.businessEmail === 'string' && row.businessEmail.trim()) ||
    null;
  const supportPhone =
    (typeof b.supportPhone === 'string' && b.supportPhone.trim()) ||
    (typeof row.legacySupportPhone === 'string' && row.legacySupportPhone.trim()) ||
    (typeof row.contactPhone === 'string' && row.contactPhone.trim()) ||
    null;
  const websiteUrl = normalizeWebsiteUrl(b.websiteUrl || b.website_url || row.legacyWebsiteUrl, false);
  const tagline =
    (typeof b.tagline === 'string' && b.tagline.trim()) ||
    (typeof row.legacyTagline === 'string' && row.legacyTagline.trim()) ||
    null;

  return {
    organizationId: row.organizationId,
    slug: row.slug,
    displayName,
    shortName,
    tagline,
    primaryColor,
    secondaryColor,
    accentColor,
    backgroundColor,
    surfaceColor,
    textPrimaryColor,
    textSecondaryColor,
    buttonColor,
    buttonTextColor,
    themeColor,
    supportEmail,
    supportPhone,
    websiteUrl,
    customerAppEnabled: b.customerAppEnabled !== false,
    logoUrl,
    icon192Url,
    icon512Url,
    maskable512Url,
    notificationIconUrl,
    badgeUrl,
    logoStorageKey: typeof assets.logoStorageKey === 'string' && assets.logoStorageKey.trim() ? assets.logoStorageKey.trim() : null,
    icon192StorageKey:
      typeof assets.icon192StorageKey === 'string' && assets.icon192StorageKey.trim()
        ? assets.icon192StorageKey.trim()
        : null,
    assetVersion: typeof assets.assetVersion === 'string' ? assets.assetVersion : null,
    storageProvider:
      assets.storageProvider === 'supabase-public' || assets.storageProvider === 'local-dev'
        ? assets.storageProvider
        : null,
    attribution: 'Powered by VIYAAN AI',
    locale: row.locale || 'en-IN',
    timezone: row.timezone || 'Asia/Kolkata',
    recallDefaults: normalizeRecallDefaults(b.recallDefaults),
  };
}

export function toPublicTenantBrandingDto(resolved: ResolvedTenantBranding): PublicTenantBrandingDto {
  const encodedSlug = encodeURIComponent(resolved.slug);
  return {
    slug: resolved.slug,
    displayName: resolved.displayName,
    shortName: resolved.shortName,
    tagline: resolved.tagline,
    primaryColor: resolved.primaryColor,
    secondaryColor: resolved.secondaryColor,
    accentColor: resolved.accentColor,
    backgroundColor: resolved.backgroundColor,
    surfaceColor: resolved.surfaceColor,
    textPrimaryColor: resolved.textPrimaryColor,
    textSecondaryColor: resolved.textSecondaryColor,
    buttonColor: resolved.buttonColor,
    buttonTextColor: resolved.buttonTextColor,
    themeColor: resolved.themeColor,
    supportEmail: resolved.supportEmail,
    supportPhone: resolved.supportPhone,
    websiteUrl: resolved.websiteUrl,
    customerAppEnabled: resolved.customerAppEnabled,
    logoUrl: resolved.logoUrl,
    icon192Url: resolved.icon192Url,
    icon512Url: resolved.icon512Url,
    maskable512Url: resolved.maskable512Url,
    notificationIconUrl: resolved.notificationIconUrl,
    badgeUrl: resolved.badgeUrl,
    assetVersion: resolved.assetVersion,
    attribution: resolved.attribution,
    appEntryPath: `/s/${encodedSlug}`,
    manifestPath: `/api/public/tenants/${encodedSlug}/manifest.webmanifest`,
  };
}

const TENANT_BRANDING_CACHE_TTL_MS = Math.max(
  5_000,
  Number(process.env.TENANT_BRANDING_CACHE_TTL_MS || 60_000)
);

const tenantBrandingCache = new TenantScopedLruCache<ResolvedTenantBranding>({
  namespace: 'tenant_branding',
  maxEntries: 500,
  ttlMs: TENANT_BRANDING_CACHE_TTL_MS,
  cloneOnRead: val => ({
    ...val,
    recallDefaults: {
      ...val.recallDefaults,
      channels: [...val.recallDefaults.channels],
    },
  }),
});

registerOrganizationCacheInvalidator(orgId => {
  tenantBrandingCache.invalidateOrganization(orgId);
});
registerTenantCacheStatsProvider('tenant_branding', () => tenantBrandingCache.getStats());

export function invalidateTenantBrandingCache(organizationId?: string): void {
  if (!organizationId) {
    tenantBrandingCache.clear();
    return;
  }
  tenantBrandingCache.invalidateOrganization(organizationId);
}

export function getTenantBrandingCacheStats() {
  return tenantBrandingCache.getStats();
}

function cacheResolvedBranding(resolved: ResolvedTenantBranding): void {
  const orgKey = `org:${resolved.organizationId.toLowerCase()}`;
  const slugKey = `slug:${resolved.slug.toLowerCase()}`;
  tenantBrandingCache.set(orgKey, resolved.organizationId, resolved);
  tenantBrandingCache.set(slugKey, resolved.organizationId, resolved);
}

export async function resolvePublicTenantBrandingBySlug(orgSlug: string): Promise<ResolvedTenantBranding | null> {
  const cleanSlug = String(orgSlug || '').trim().toLowerCase();
  if (!cleanSlug || cleanSlug.length > 80) return null;

  const cached = tenantBrandingCache.get(`slug:${cleanSlug}`);
  if (cached) return cached;

  let resolved: ResolvedTenantBranding | null = null;
  if (isPostgresEnabled()) {
    resolved = await withPostgresTransaction({ readOnly: true }, async db => {
      try {
        await db.query(`SAVEPOINT sp_resolve_tenant_branding`);
        const res = await db.query<any>(`SELECT * FROM public.resolve_public_tenant_branding($1)`, [cleanSlug]);
        await db.query(`RELEASE SAVEPOINT sp_resolve_tenant_branding`);
        const r = res.rows[0];
        if (!r) return null;
        return buildResolvedBranding({
          organizationId: String(r.organization_id),
          slug: String(r.slug),
          displayName: String(r.display_name),
          branding: r.branding,
          businessEmail: r.business_email ?? null,
          contactPhone: r.contact_phone ?? null,
          locale: r.locale ?? 'en-IN',
          timezone: r.timezone ?? 'Asia/Kolkata',
        });
      } catch {
        try { await db.query(`ROLLBACK TO SAVEPOINT sp_resolve_tenant_branding`); } catch {}
        // Fallback when running pre-0045 schema in isolated compatibility tests
        const res = await db.query<any>(
          `SELECT o.id AS organization_id, o.slug, o.display_name, s.branding, s.business_email, s.contact_phone, s.locale, s.timezone
           FROM organizations o
           LEFT JOIN organization_settings s ON s.organization_id = o.id
           WHERE LOWER(o.slug) = $1 AND o.status = 'ACTIVE'
           LIMIT 1`,
          [cleanSlug]
        );
        const r = res.rows[0];
        if (!r) return null;
        return buildResolvedBranding({
          organizationId: String(r.organization_id),
          slug: String(r.slug),
          displayName: String(r.display_name),
          branding: r.branding,
          businessEmail: r.business_email ?? null,
          contactPhone: r.contact_phone ?? null,
          locale: r.locale ?? 'en-IN',
          timezone: r.timezone ?? 'Asia/Kolkata',
        });
      }
    });
  } else {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT o.id AS organization_id, o.slug, o.display_name,
                s.branding, s.business_email, s.contact_phone, s.locale, s.timezone
         FROM saas_organizations o
         LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
         WHERE LOWER(o.slug) = LOWER(?) AND o.status = 'ACTIVE'
         LIMIT 1`
      )
      .get(cleanSlug) as any;
    if (row) {
      resolved = buildResolvedBranding({
        organizationId: String(row.organization_id),
        slug: String(row.slug),
        displayName: String(row.display_name),
        branding: row.branding,
        businessEmail: row.business_email ?? null,
        contactPhone: row.contact_phone ?? null,
        locale: row.locale ?? 'en-IN',
        timezone: row.timezone ?? 'Asia/Kolkata',
      });
    }
  }

  if (resolved) {
    cacheResolvedBranding(resolved);
  }
  return resolved;
}

export async function resolveTenantBrandingByOrgId(organizationId: string): Promise<ResolvedTenantBranding | null> {
  const orgId = String(organizationId || '').trim();
  if (!orgId) return null;

  const cached = tenantBrandingCache.get(`org:${orgId.toLowerCase()}`);
  if (cached) return cached;

  let resolved: ResolvedTenantBranding | null = null;
  if (isPostgresEnabled()) {
    resolved = await withPostgresTransaction(
      { readOnly: true, tenantContext: { organizationId: orgId, source: 'system' } },
      async db => {
        const res = await db.query<any>(
          `SELECT o.id AS organization_id, o.slug, o.display_name,
                  s.branding, s.business_email, s.contact_phone, s.locale, s.timezone
           FROM organizations o
           LEFT JOIN organization_settings s ON s.organization_id = o.id
           WHERE o.id = $1::uuid
           LIMIT 1`,
          [orgId]
        );
        const r = res.rows[0];
        if (!r) return null;
        return buildResolvedBranding({
          organizationId: String(r.organization_id),
          slug: String(r.slug),
          displayName: String(r.display_name),
          branding: r.branding,
          businessEmail: r.business_email ?? null,
          contactPhone: r.contact_phone ?? null,
          locale: r.locale ?? 'en-IN',
          timezone: r.timezone ?? 'Asia/Kolkata',
        });
      }
    );
  } else {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT o.id AS organization_id, o.slug, o.display_name,
                s.branding, s.business_email, s.contact_phone, s.locale, s.timezone
         FROM saas_organizations o
         LEFT JOIN saas_organization_settings s ON s.organization_id = o.id
         WHERE o.id = ?
         LIMIT 1`
      )
      .get(orgId) as any;
    if (row) {
      resolved = buildResolvedBranding({
        organizationId: String(row.organization_id),
        slug: String(row.slug),
        displayName: String(row.display_name),
        branding: row.branding,
        businessEmail: row.business_email ?? null,
        contactPhone: row.contact_phone ?? null,
        locale: row.locale ?? 'en-IN',
        timezone: row.timezone ?? 'Asia/Kolkata',
      });
    }
  }

  if (resolved) {
    cacheResolvedBranding(resolved);
  }
  return resolved;
}

async function readRawOrgBranding(organizationId: string): Promise<Record<string, any>> {
  if (isPostgresEnabled()) {
    return withPostgresTransaction(
      { readOnly: true, tenantContext: { organizationId, source: 'system' } },
      async db => {
        const res = await db.query<{ branding: any }>(
          `SELECT branding FROM organization_settings WHERE organization_id = $1::uuid LIMIT 1`,
          [organizationId]
        );
        return parseJsonSafe<Record<string, any>>(res.rows[0]?.branding, {});
      }
    );
  }
  const row = getDb()
    .prepare(`SELECT branding FROM saas_organization_settings WHERE organization_id = ? LIMIT 1`)
    .get(organizationId) as { branding?: string } | undefined;
  return parseJsonSafe<Record<string, any>>(row?.branding, {});
}

async function writeRawOrgBranding(organizationId: string, branding: Record<string, any>): Promise<void> {
  if (isPostgresEnabled()) {
    await withPostgresTransaction(
      { tenantContext: { organizationId, source: 'system' } },
      async db => {
        await db.query(
          `UPDATE organization_settings SET branding = $2::jsonb, updated_at = now() WHERE organization_id = $1::uuid`,
          [organizationId, JSON.stringify(branding)]
        );
      }
    );
    invalidateAllOrganizationCaches(organizationId);
    return;
  }
  getDb()
    .prepare(`UPDATE saas_organization_settings SET branding = ?, updated_at = ? WHERE organization_id = ?`)
    .run(JSON.stringify(branding), new Date().toISOString(), organizationId);
  invalidateAllOrganizationCaches(organizationId);
}

/**
 * Validates an uploaded company logo, generates 192x192, 512x512, and maskable 512x512 PNG
 * application/notification icons, stores all assets durably, persists content-addressed URLs
 * in `organization_settings.branding`, and cleans up replaced assets best-effort.
 */
export async function uploadAndPersistTenantBrandLogo(input: {
  organizationId: string;
  buffer: Buffer;
}): Promise<TenantPublicBrandAssets> {
  const existingBranding = await readRawOrgBranding(input.organizationId);
  const prevAssets = parseJsonSafe<Partial<TenantPublicBrandAssets>>(existingBranding.publicBrandAssets, {});

  const bgColor = normalizeHexColor(existingBranding.backgroundColor, DEFAULT_BG);
  const primaryColor = normalizeHexColor(existingBranding.primaryColor, DEFAULT_PRIMARY);
  const icons = generateTenantIconDerivatives({
    buffer: input.buffer,
    backgroundColor: bgColor,
    primaryColor,
  });

  const [logoStored, icon192Stored, icon512Stored, maskable512Stored] = await Promise.all([
    putPublicTenantBrandAsset({ organizationId: input.organizationId, kind: 'logo', buffer: input.buffer }),
    putPublicTenantBrandAsset({ organizationId: input.organizationId, kind: 'icon192', buffer: icons.icon192 }),
    putPublicTenantBrandAsset({ organizationId: input.organizationId, kind: 'icon512', buffer: icons.icon512 }),
    putPublicTenantBrandAsset({ organizationId: input.organizationId, kind: 'maskable512', buffer: icons.maskable512 }),
  ]);

  const assetVersion = `v_${crypto.createHash('sha256').update(logoStored.sha256 + icon192Stored.sha256).digest('hex').slice(0, 12)}`;
  const nextAssets: TenantPublicBrandAssets = {
    logoUrl: logoStored.publicUrl,
    logoStorageKey: logoStored.storageKey,
    logoMimeType: logoStored.mimeType,
    icon192Url: icon192Stored.publicUrl,
    icon192StorageKey: icon192Stored.storageKey,
    icon512Url: icon512Stored.publicUrl,
    icon512StorageKey: icon512Stored.storageKey,
    maskable512Url: maskable512Stored.publicUrl,
    maskable512StorageKey: maskable512Stored.storageKey,
    badgeUrl: prevAssets.badgeUrl || null,
    assetVersion,
    storageProvider: logoStored.provider,
    derivedFromSourcePixels: icons.derivedFromSourcePixels,
  };

  const mergedBranding = {
    ...existingBranding,
    logoUrl: logoStored.publicUrl,
    notificationIconUrl: icon192Stored.publicUrl,
    publicBrandAssets: nextAssets,
  };
  await writeRawOrgBranding(input.organizationId, mergedBranding);

  // Best-effort cleanup of replaced content-addressed assets
  const oldKeys = [
    prevAssets.logoStorageKey,
    prevAssets.icon192StorageKey,
    prevAssets.icon512StorageKey,
    prevAssets.maskable512StorageKey,
  ].filter((k): k is string => Boolean(k));
  const newKeys = new Set([
    logoStored.storageKey,
    icon192Stored.storageKey,
    icon512Stored.storageKey,
    maskable512Stored.storageKey,
  ]);
  for (const oldKey of oldKeys) {
    if (!newKeys.has(oldKey)) {
      await deletePublicTenantBrandAsset(input.organizationId, oldKey).catch(() => {});
    }
  }

  return nextAssets;
}

export async function clearTenantBrandLogo(organizationId: string): Promise<void> {
  const existingBranding = await readRawOrgBranding(organizationId);
  const prevAssets = parseJsonSafe<Partial<TenantPublicBrandAssets>>(existingBranding.publicBrandAssets, {});
  const oldKeys = [
    prevAssets.logoStorageKey,
    prevAssets.icon192StorageKey,
    prevAssets.icon512StorageKey,
    prevAssets.maskable512StorageKey,
  ].filter((k): k is string => Boolean(k));
  for (const key of oldKeys) {
    await deletePublicTenantBrandAsset(organizationId, key).catch(() => {});
  }
  const nextBranding = { ...existingBranding };
  delete nextBranding.logoUrl;
  delete nextBranding.notificationIconUrl;
  delete nextBranding.publicBrandAssets;
  await writeRawOrgBranding(organizationId, nextBranding);
}

/**
 * Generates a W3C Web App Manifest strictly scoped to `/s/<orgSlug>/`.
 * SECURITY INVARIANT: Contains ZERO customer tokens, customer names, customer IDs, or private data.
 */
export function buildTenantWebAppManifest(branding: ResolvedTenantBranding) {
  const encodedSlug = encodeURIComponent(branding.slug);
  const startUrl = `/s/${encodedSlug}`;
  const scope = `/s/${encodedSlug}/`;

  return {
    id: startUrl,
    name: branding.displayName,
    short_name: branding.shortName,
    description: branding.tagline || `Private customer workspace powered by ${branding.displayName}.`,
    start_url: startUrl,
    scope,
    display: 'standalone',
    orientation: 'portrait-primary',
    theme_color: branding.themeColor,
    background_color: branding.backgroundColor,
    icons: [
      {
        src: branding.icon192Url,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: branding.icon512Url,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: branding.maskable512Url,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}

function escapeHtmlAttr(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Injects tenant-branded initial HTML `<head>` metadata (title, theme-color, favicon,
 * apple-touch-icon, apple-mobile-web-app-title, and tenant manifest URL) so Chrome WebAPK
 * and iOS Safari read the exact company identity BEFORE client JS executes.
 */
export function renderTenantAppShellHtml(indexHtmlTemplate: string, branding: ResolvedTenantBranding): string {
  const encodedSlug = encodeURIComponent(branding.slug);
  const titleEsc = escapeHtmlAttr(`${branding.displayName} — Customer Space`);
  const shortEsc = escapeHtmlAttr(branding.shortName);
  const descEsc = escapeHtmlAttr(branding.tagline || `Your personal customer space with ${branding.displayName}.`);
  const themeEsc = escapeHtmlAttr(branding.themeColor);
  const icon192Esc = escapeHtmlAttr(branding.icon192Url);
  const manifestUrlEsc = escapeHtmlAttr(`/api/public/tenants/${encodedSlug}/manifest.webmanifest`);

  let html = String(indexHtmlTemplate || '');
  html = html.replace(/<title>[^<]*<\/title>/i, `<title>${titleEsc}</title>`);
  html = html.replace(
    /<meta\s+name="theme-color"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="theme-color" content="${themeEsc}" />`
  );
  html = html.replace(
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${descEsc}" />`
  );
  html = html.replace(
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:title" content="${titleEsc}" />`
  );
  html = html.replace(
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:description" content="${descEsc}" />`
  );
  html = html.replace(
    /<link\s+rel="icon"[^>]*\/?>/i,
    `<link rel="icon" type="image/png" href="${icon192Esc}" />`
  );
  html = html.replace(
    /<link\s+rel="manifest"[^>]*\/?>/i,
    `<link rel="manifest" href="${manifestUrlEsc}" />`
  );
  html = html.replace(
    /<link\s+rel="apple-touch-icon"[^>]*\/?>/i,
    `<link rel="apple-touch-icon" href="${icon192Esc}" />`
  );
  html = html.replace(
    /<meta\s+name="apple-mobile-web-app-title"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="apple-mobile-web-app-title" content="${shortEsc}" />`
  );
  return html;
}
