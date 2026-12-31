import crypto from 'crypto';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { ensurePlatformUser } from './platformUserService.ts';
import { seedDefaultRolesForOrganization } from './roleService.ts';
import { invalidateTenantContextCache } from './tenantContextService.ts';
import { invalidateAllOrganizationCaches } from '../../utils/tenantCache.ts';
import {
  assertValidSlug,
  assertValidUuid,
  Organization,
  OrganizationMembership,
  OrganizationSettings,
  OrganizationStatus,
  PlatformUser,
  TenantDomainError,
} from './types.ts';

interface OrganizationRow {
  id: string;
  slug: string;
  display_name: string;
  status: OrganizationStatus;
  created_at: Date | string;
  updated_at: Date | string;
}

interface OrganizationSettingsRow {
  organization_id: string;
  branding: Record<string, unknown>;
  public_catalog_enabled: boolean;
  locale: string;
  timezone: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const SECRET_KEY_PATTERN = /(secret|password|passwd|api[_-]?key|token|private[_-]?key|service[_-]?role)/i;

function assertSafeBrandingObject(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TenantDomainError(400, 'INVALID_SETTINGS', 'Organization branding must be a JSON object.');
  }
  const inspect = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const item of obj) inspect(item);
      return;
    }
    for (const [key, val] of Object.entries(obj)) {
      if (SECRET_KEY_PATTERN.test(key)) {
        throw new TenantDomainError(400, 'SECRET_IN_SETTINGS', `Settings key '${key}' is not permitted in organization settings.`);
      }
      inspect(val);
    }
  };
  inspect(value);
  return value as Record<string, unknown>;
}

function mapOrganization(row: OrganizationRow): Organization {
  return {
    id: row.id,
    slug: row.slug,
    displayName: row.display_name,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapSettings(row: OrganizationSettingsRow): OrganizationSettings {
  return {
    organizationId: row.organization_id,
    branding: row.branding || {},
    publicCatalogEnabled: Boolean(row.public_catalog_enabled),
    locale: row.locale,
    timezone: row.timezone,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export interface CreateOrganizationResult {
  organization: Organization;
  settings: OrganizationSettings;
  ownerUser: PlatformUser;
  ownerMembership: OrganizationMembership;
}

export async function createOrganization(input: {
  slug: string;
  displayName: string;
  creatorAuthSubject: string;
  creatorEmail?: string | null;
  creatorDisplayName?: string | null;
  branding?: Record<string, unknown>;
  publicCatalogEnabled?: boolean;
  locale?: string;
  timezone?: string;
}): Promise<CreateOrganizationResult> {
  const slug = assertValidSlug(input.slug);
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!displayName || displayName.length > 150) {
    throw new TenantDomainError(400, 'INVALID_DISPLAY_NAME', 'Organization display name must be 1-150 characters.');
  }
  const branding = assertSafeBrandingObject(input.branding);
  const locale = typeof input.locale === 'string' && input.locale.trim() ? input.locale.trim() : 'en-IN';
  const timezone = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : 'Asia/Kolkata';

  return withPostgresTransaction({}, async db => {
    const ownerUser = await ensurePlatformUser(
      {
        authSubject: input.creatorAuthSubject,
        email: input.creatorEmail,
        displayName: input.creatorDisplayName,
      },
      db
    );
    if (!ownerUser.isActive) {
      throw new TenantDomainError(403, 'USER_INACTIVE', 'Inactive users cannot create organizations.');
    }

    let orgRow: OrganizationRow;
    try {
      const orgRes = await db.query<OrganizationRow>(
        `INSERT INTO organizations (id, slug, display_name, status)
         VALUES ($1, $2, $3, 'ACTIVE')
         RETURNING id, slug, display_name, status, created_at, updated_at`,
        [crypto.randomUUID(), slug, displayName]
      );
      orgRow = orgRes.rows[0];
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new TenantDomainError(409, 'DUPLICATE_SLUG', `Organization slug '${slug}' is already in use.`);
      }
      throw error;
    }

    const settingsRes = await db.query<OrganizationSettingsRow>(
      `INSERT INTO organization_settings (organization_id, branding, public_catalog_enabled, locale, timezone)
       VALUES ($1, $2::jsonb, $3, $4, $5)
       RETURNING organization_id, branding, public_catalog_enabled, locale, timezone, created_at, updated_at`,
      [orgRow.id, JSON.stringify(branding), Boolean(input.publicCatalogEnabled), locale, timezone]
    );

    const roleIds = await seedDefaultRolesForOrganization(orgRow.id, db);
    const ownerRoleId = roleIds.get('OWNER');
    if (!ownerRoleId) {
      throw new Error('Failed to seed OWNER role during organization creation.');
    }

    const memRes = await db.query<any>(
      `INSERT INTO organization_memberships (id, organization_id, user_id, status, invited_by, joined_at, version)
       VALUES ($1, $2, $3, 'ACTIVE', $3, now(), 1)
       RETURNING id, organization_id, user_id, status, invited_by, joined_at, revoked_at, version, created_at, updated_at`,
      [crypto.randomUUID(), orgRow.id, ownerUser.id]
    );
    const memRow = memRes.rows[0];

    await db.query(
      `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
       VALUES ($1, $2, $3, $4)`,
      [orgRow.id, memRow.id, ownerRoleId, ownerUser.id]
    );

    return {
      organization: mapOrganization(orgRow),
      settings: mapSettings(settingsRes.rows[0]),
      ownerUser,
      ownerMembership: {
        id: memRow.id,
        organizationId: memRow.organization_id,
        userId: memRow.user_id,
        status: memRow.status,
        invitedBy: memRow.invited_by,
        joinedAt: memRow.joined_at ? new Date(memRow.joined_at).toISOString() : null,
        revokedAt: memRow.revoked_at ? new Date(memRow.revoked_at).toISOString() : null,
        version: memRow.version,
        createdAt: new Date(memRow.created_at).toISOString(),
        updatedAt: new Date(memRow.updated_at).toISOString(),
      },
    };
  });
}

export async function getOrganizationById(organizationId: string, executor?: DbExecutor): Promise<Organization | null> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<OrganizationRow>(
      `SELECT id, slug, display_name, status, created_at, updated_at
       FROM organizations
       WHERE id = $1`,
      [orgId]
    );
    return res.rows[0] ? mapOrganization(res.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function getOrganizationBySlug(slug: string, executor?: DbExecutor): Promise<Organization | null> {
  const validSlug = assertValidSlug(slug);
  const run = async (db: DbExecutor) => {
    const res = await db.query<OrganizationRow>(
      `SELECT id, slug, display_name, status, created_at, updated_at
       FROM organizations
       WHERE slug = $1`,
      [validSlug]
    );
    return res.rows[0] ? mapOrganization(res.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function getOrganizationSettings(organizationId: string, executor?: DbExecutor): Promise<OrganizationSettings | null> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<OrganizationSettingsRow>(
      `SELECT organization_id, branding, public_catalog_enabled, locale, timezone, created_at, updated_at
       FROM organization_settings
       WHERE organization_id = $1`,
      [orgId]
    );
    return res.rows[0] ? mapSettings(res.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function updateOrganizationSettings(
  organizationId: string,
  updates: {
    displayName?: string;
    branding?: Record<string, unknown>;
    publicCatalogEnabled?: boolean;
    locale?: string;
    timezone?: string;
  },
  executor?: DbExecutor
): Promise<{ organization: Organization; settings: OrganizationSettings }> {
  const orgId = assertValidUuid(organizationId, 'organizationId');

  const run = async (db: DbExecutor) => {
    let org: Organization | null = null;
    if (updates.displayName !== undefined) {
      const cleanName = typeof updates.displayName === 'string' ? updates.displayName.trim() : '';
      if (!cleanName || cleanName.length > 150) {
        throw new TenantDomainError(400, 'INVALID_DISPLAY_NAME', 'Organization display name must be 1-150 characters.');
      }
      const orgRes = await db.query<OrganizationRow>(
        `UPDATE organizations SET display_name = $2, updated_at = now()
         WHERE id = $1
         RETURNING id, slug, display_name, status, created_at, updated_at`,
        [orgId, cleanName]
      );
      if (!orgRes.rows[0]) throw new TenantDomainError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found.');
      org = mapOrganization(orgRes.rows[0]);
    } else {
      org = await getOrganizationById(orgId, db);
      if (!org) throw new TenantDomainError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found.');
    }

    const currentSettings = await getOrganizationSettings(orgId, db);
    if (!currentSettings) {
      throw new TenantDomainError(404, 'SETTINGS_NOT_FOUND', 'Organization settings not found.');
    }

    const nextBranding = updates.branding !== undefined ? assertSafeBrandingObject(updates.branding) : currentSettings.branding;
    const nextPublic = updates.publicCatalogEnabled !== undefined ? Boolean(updates.publicCatalogEnabled) : currentSettings.publicCatalogEnabled;
    const nextLocale = updates.locale !== undefined ? updates.locale.trim() : currentSettings.locale;
    const nextTimezone = updates.timezone !== undefined ? updates.timezone.trim() : currentSettings.timezone;
    if (!nextLocale || !nextTimezone) {
      throw new TenantDomainError(400, 'INVALID_SETTINGS', 'Locale and timezone must be non-empty.');
    }

    const settingsRes = await db.query<OrganizationSettingsRow>(
      `UPDATE organization_settings
       SET branding = $2::jsonb,
           public_catalog_enabled = $3,
           locale = $4,
           timezone = $5,
           updated_at = now()
       WHERE organization_id = $1
       RETURNING organization_id, branding, public_catalog_enabled, locale, timezone, created_at, updated_at`,
      [orgId, JSON.stringify(nextBranding), nextPublic, nextLocale, nextTimezone]
    );

    return { organization: org, settings: mapSettings(settingsRes.rows[0]) };
  };

  const updated = await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
  invalidateAllOrganizationCaches(orgId);
  return updated;
}

async function setOrganizationStatus(
  organizationId: string,
  status: OrganizationStatus,
  executor?: DbExecutor
): Promise<Organization> {
  const orgId = assertValidUuid(organizationId, 'organizationId');
  const run = async (db: DbExecutor) => {
    const res = await db.query<OrganizationRow>(
      `UPDATE organizations
       SET status = $2, updated_at = now()
       WHERE id = $1
       RETURNING id, slug, display_name, status, created_at, updated_at`,
      [orgId, status]
    );
    if (!res.rows[0]) {
      throw new TenantDomainError(404, 'ORGANIZATION_NOT_FOUND', 'Organization not found.');
    }
    return mapOrganization(res.rows[0]);
  };
  const updated = await (executor ? run(executor) : withPostgresTransaction({}, run));
  invalidateTenantContextCache(orgId);
  invalidateAllOrganizationCaches(orgId);
  return updated;
}

export function suspendOrganization(organizationId: string, executor?: DbExecutor) {
  return setOrganizationStatus(organizationId, 'SUSPENDED', executor);
}

export function activateOrganization(organizationId: string, executor?: DbExecutor) {
  return setOrganizationStatus(organizationId, 'ACTIVE', executor);
}
