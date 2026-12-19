import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { config } from '../../config.ts';
import { ensurePlatformUser } from '../../services/tenant/platformUserService.ts';
import { seedDefaultRolesForOrganization } from '../../services/tenant/roleService.ts';
import { assertValidSlug } from '../../services/tenant/types.ts';
import { isPostgresEnabled } from './pool.ts';
import { verifyMigrations } from './migrationRunner.ts';
import { withPostgresTransaction } from './transaction.ts';
import type { DbExecutor } from './types.ts';

export interface NovaMigrationOptions {
  sqlitePath?: string;
  organizationSlug?: string;
  organizationDisplayName?: string;
  publicCatalogEnabled?: boolean;
  dryRun?: boolean;
  batchSize?: number;
  allowRemoteTarget?: boolean;
}

export interface TableMigrationSummary {
  table: string;
  sourceCount: number;
  eligibleCount: number;
  insertedCount: number;
  skippedExistingCount: number;
  quarantinedCount: number;
  targetOrgCountAfter: number | null;
}

export interface QuarantinedRecord {
  table: string;
  sourceId: string;
  reason: string;
}

export interface NovaMigrationReport {
  mode: 'DRY_RUN' | 'APPLY';
  sqlitePath: string;
  organizationSlug: string;
  organizationId: string | null;
  targetHost: string;
  targetDatabase: string;
  preflightPassed: boolean;
  warnings: string[];
  anomalies: {
    auditLogsWithNullProject: number;
    propertiesMissingArea: number;
    coercedNullableForeignKeys: number;
  };
  tables: TableMigrationSummary[];
  quarantined: QuarantinedRecord[];
  rlsVerification: {
    verified: boolean;
    visibleProjectsViaAppRole: number | null;
    crossTenantProjectsVisibleToOtherOrg: number | null;
  };
}

const DOMAIN_TABLES_IN_ORDER = [
  'projects',
  'project_versions',
  'project_media',
  'project_sources',
  'layouts',
  'buildings',
  'floors',
  'properties',
  'property_geometry',
  'data_conflicts',
  'imports',
  'import_rows',
  'draft_changes',
  'audit_logs',
  'enquiries',
  'official_content_cache',
] as const;

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function parseDatabaseTarget(connectionString: string): { host: string; database: string } {
  if (!connectionString) {
    return { host: '', database: '' };
  }
  const parsed = new URL(connectionString);
  return {
    host: parsed.hostname.toLowerCase(),
    database: parsed.pathname.replace(/^\//, ''),
  };
}

function assertSafeTarget(connectionString: string, dryRun: boolean, allowRemoteTarget: boolean): { host: string; database: string } {
  const target = parseDatabaseTarget(connectionString);
  if (dryRun) {
    return target;
  }
  const isLocalHost = LOCAL_HOSTS.has(target.host);
  if (!isLocalHost && !allowRemoteTarget) {
    throw new Error(
      `Refusing non-dry-run migration against remote PostgreSQL host '${target.host}'. ` +
        'Run --dry-run first and require explicit operator approval and --allow-remote-target before live execution.'
    );
  }
  return target;
}

function getSqliteColumns(sqlite: Database.Database, table: string): Set<string> {
  const exists = sqlite
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!exists) {
    return new Set();
  }
  const cols = sqlite.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return new Set(cols.map(c => c.name));
}

function readAllSqliteRows(sqlite: Database.Database, table: string): Record<string, any>[] {
  const cols = getSqliteColumns(sqlite, table);
  if (cols.size === 0) return [];
  return sqlite.prepare(`SELECT * FROM "${table}"`).all() as Record<string, any>[];
}

function parseJsonOrFallback<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'object') return value as T;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function parseJsonOrNull(value: unknown): unknown | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return null;
}

function toBoolean(value: unknown, defaultValue = false): boolean {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'true' || trimmed === 'yes') return true;
    if (trimmed === '0' || trimmed === 'false' || trimmed === 'no') return false;
  }
  return defaultValue;
}

function toTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallbackIso;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function runBatchedInserts<T>(
  rows: T[],
  batchSize: number,
  insertRow: (row: T) => Promise<boolean>
): Promise<{ inserted: number; skippedExisting: number }> {
  let inserted = 0;
  let skippedExisting = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    for (const row of chunk) {
      const didInsert = await insertRow(row);
      if (didInsert) {
        inserted += 1;
      } else {
        skippedExisting += 1;
      }
    }
  }
  return { inserted, skippedExisting };
}

async function ensureOrganizationAndRoles(
  db: DbExecutor,
  slug: string,
  displayName: string,
  publicCatalogEnabled: boolean
): Promise<{ organizationId: string; roleIds: Map<string, string> }> {
  const existingOrg = await db.query<{ id: string }>(
    `SELECT id FROM organizations WHERE slug = $1 LIMIT 1`,
    [slug]
  );

  if (existingOrg.rows.length > 0) {
    const organizationId = existingOrg.rows[0].id;
    const roleIds = await seedDefaultRolesForOrganization(organizationId, db);
    return { organizationId, roleIds };
  }

  const organizationId = crypto.randomUUID();
  await db.query(
    `INSERT INTO organizations (id, slug, display_name, status)
     VALUES ($1, $2, $3, 'ACTIVE')`,
    [organizationId, slug, displayName]
  );

  await db.query(
    `INSERT INTO organization_settings (organization_id, branding, public_catalog_enabled, locale, timezone)
     VALUES ($1, '{}'::jsonb, $2, 'en-IN', 'Asia/Kolkata')
     ON CONFLICT (organization_id) DO NOTHING`,
    [organizationId, publicCatalogEnabled]
  );

  const roleIds = await seedDefaultRolesForOrganization(organizationId, db);
  return { organizationId, roleIds };
}

export async function runNovaMigration(options: NovaMigrationOptions = {}): Promise<NovaMigrationReport> {
  if (!isPostgresEnabled()) {
    throw new Error('PostgreSQL must be enabled (POSTGRES_ENABLED=true and DATABASE_URL configured).');
  }

  const sqlitePath = path.resolve(options.sqlitePath || config.dbPath);
  if (!fs.existsSync(sqlitePath)) {
    throw new Error(`Source SQLite database not found at '${sqlitePath}'.`);
  }

  const organizationSlug = assertValidSlug(
    options.organizationSlug || process.env.PUBLIC_DEFAULT_ORGANIZATION_SLUG || 'nova'
  );
  const organizationDisplayName = (options.organizationDisplayName || 'NOVA Properties').trim();
  const publicCatalogEnabled = options.publicCatalogEnabled ?? true;
  const dryRun = options.dryRun !== false;
  const batchSize = Math.max(1, Math.min(options.batchSize || 100, 500));

  const target = assertSafeTarget(config.postgres.databaseUrl, dryRun, Boolean(options.allowRemoteTarget));
  const migrations = await verifyMigrations();
  const missingVersions = migrations.filter(m => !m.applied).map(m => m.version);
  const driftedVersions = migrations.filter(m => m.applied && !m.checksumMatches).map(m => m.version);
  if (missingVersions.length > 0 || driftedVersions.length > 0) {
    throw new Error(
      `Migration preflight failed: missing=[${missingVersions.join(',')}] drifted=[${driftedVersions.join(',')}]`
    );
  }

  const sqlite = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  const quarantined: QuarantinedRecord[] = [];
  const warnings: string[] = [];
  let coercedNullableForeignKeys = 0;

  try {
    const nowIso = new Date().toISOString();

    const srcUsers = readAllSqliteRows(sqlite, 'users');
    const srcProjects = readAllSqliteRows(sqlite, 'projects');
    const srcProjectVersions = readAllSqliteRows(sqlite, 'project_versions');
    const srcProjectMedia = readAllSqliteRows(sqlite, 'project_media');
    const srcProjectSources = readAllSqliteRows(sqlite, 'project_sources');
    const srcLayouts = readAllSqliteRows(sqlite, 'layouts');
    const srcBuildings = readAllSqliteRows(sqlite, 'buildings');
    const srcFloors = readAllSqliteRows(sqlite, 'floors');
    const srcProperties = readAllSqliteRows(sqlite, 'properties');
    const srcGeometry = readAllSqliteRows(sqlite, 'property_geometry');
    const srcConflicts = readAllSqliteRows(sqlite, 'data_conflicts');
    const srcImports = readAllSqliteRows(sqlite, 'imports');
    const srcImportRows = readAllSqliteRows(sqlite, 'import_rows');
    const srcDraftChanges = readAllSqliteRows(sqlite, 'draft_changes');
    const srcAuditLogs = readAllSqliteRows(sqlite, 'audit_logs');
    const srcEnquiries = readAllSqliteRows(sqlite, 'enquiries');
    const srcOfficialCache = readAllSqliteRows(sqlite, 'official_content_cache');

    // Referential & anomaly pre-validation (pure in-memory, zero PG writes)
    const validProjectIds = new Set<string>();
    const validProjectSlugs = new Set<string>();
    const eligibleProjects: Record<string, any>[] = [];
    for (const row of srcProjects) {
      const id = String(row.id || '').trim();
      const slug = String(row.slug || '').trim();
      if (!id || !slug || validProjectIds.has(id) || validProjectSlugs.has(slug)) {
        quarantined.push({ table: 'projects', sourceId: id || '(blank)', reason: 'Missing or duplicate project id/slug' });
        continue;
      }
      validProjectIds.add(id);
      validProjectSlugs.add(slug);
      eligibleProjects.push(row);
    }

    const filterByProject = (rows: Record<string, any>[], table: string, field = 'project_id') => {
      const kept: Record<string, any>[] = [];
      for (const row of rows) {
        const pid = String(row[field] || '').trim();
        if (!validProjectIds.has(pid)) {
          quarantined.push({ table, sourceId: String(row.id || ''), reason: `Missing referenced project '${pid}'` });
          continue;
        }
        kept.push(row);
      }
      return kept;
    };

    const eligibleProjectVersions = filterByProject(srcProjectVersions, 'project_versions');
    const eligibleProjectMedia = filterByProject(srcProjectMedia, 'project_media');
    const eligibleProjectSources = filterByProject(srcProjectSources, 'project_sources');
    const eligibleLayouts = filterByProject(srcLayouts, 'layouts');
    const validLayoutIds = new Set(eligibleLayouts.map(r => String(r.id)));

    const eligibleBuildings = filterByProject(srcBuildings, 'buildings');
    const validBuildingIds = new Set(eligibleBuildings.map(r => String(r.id)));

    const eligibleFloors: Record<string, any>[] = [];
    const validFloorIds = new Set<string>();
    for (const row of srcFloors) {
      const bid = String(row.building_id || '').trim();
      if (!validBuildingIds.has(bid)) {
        quarantined.push({ table: 'floors', sourceId: String(row.id || ''), reason: `Missing referenced building '${bid}'` });
        continue;
      }
      validFloorIds.add(String(row.id));
      eligibleFloors.push(row);
    }

    let propertiesMissingArea = 0;
    const activePropertyKeys = new Set<string>();
    const eligibleProperties: Record<string, any>[] = [];
    const validPropertyIds = new Set<string>();

    for (const row of srcProperties) {
      const id = String(row.id || '').trim();
      const pid = String(row.project_id || '').trim();
      const propNum = String(row.property_number || '').trim();
      if (!id || !propNum || !validProjectIds.has(pid)) {
        quarantined.push({ table: 'properties', sourceId: id || '(blank)', reason: `Invalid property_number or missing project '${pid}'` });
        continue;
      }

      const isArchived = toBoolean(row.is_archived, false);
      const isSuperseded = toBoolean(row.is_superseded, false);
      if (!isArchived && !isSuperseded) {
        const activeKey = `${pid}::${propNum}::${String(row.section_or_phase || '')}`;
        if (activePropertyKeys.has(activeKey)) {
          quarantined.push({
            table: 'properties',
            sourceId: id,
            reason: `Duplicate active property key (${propNum}, phase='${String(row.section_or_phase || '')}')`,
          });
          continue;
        }
        activePropertyKeys.add(activeKey);
      }

      const area = toNullableNumber(row.area_sqft);
      if (area === null || area <= 0) {
        propertiesMissingArea += 1;
      }

      const sanitized = { ...row };
      if (sanitized.building_id && !validBuildingIds.has(String(sanitized.building_id))) {
        sanitized.building_id = null;
        coercedNullableForeignKeys += 1;
      }
      if (sanitized.floor_id && !validFloorIds.has(String(sanitized.floor_id))) {
        sanitized.floor_id = null;
        coercedNullableForeignKeys += 1;
      }

      validPropertyIds.add(id);
      eligibleProperties.push(sanitized);
    }

    if (propertiesMissingArea > 0) {
      warnings.push(
        `${propertiesMissingArea} properties have NULL or <= 0 area_sqft; preserved in PostgreSQL for CRM remediation.`
      );
    }

    const eligibleGeometry: Record<string, any>[] = [];
    for (const row of srcGeometry) {
      const propId = String(row.property_id || '').trim();
      const layoutId = String(row.layout_id || '').trim();
      if (!validPropertyIds.has(propId) || !validLayoutIds.has(layoutId)) {
        quarantined.push({
          table: 'property_geometry',
          sourceId: String(row.id || ''),
          reason: `Missing property '${propId}' or layout '${layoutId}'`,
        });
        continue;
      }
      eligibleGeometry.push(row);
    }

    const eligibleConflicts = filterByProject(srcConflicts, 'data_conflicts').map(row => {
      const sanitized = { ...row };
      if (sanitized.property_id && !validPropertyIds.has(String(sanitized.property_id))) {
        sanitized.property_id = null;
        coercedNullableForeignKeys += 1;
      }
      return sanitized;
    });

    const eligibleImports = srcImports.map(row => {
      const sanitized = { ...row };
      if (sanitized.detected_project_id && !validProjectIds.has(String(sanitized.detected_project_id))) {
        sanitized.detected_project_id = null;
        coercedNullableForeignKeys += 1;
      }
      return sanitized;
    });
    const validImportIds = new Set(eligibleImports.map(r => String(r.id)));

    const eligibleImportRows: Record<string, any>[] = [];
    for (const row of srcImportRows) {
      const importId = String(row.import_id || '').trim();
      if (!validImportIds.has(importId)) {
        quarantined.push({ table: 'import_rows', sourceId: String(row.id || ''), reason: `Missing import '${importId}'` });
        continue;
      }
      eligibleImportRows.push(row);
    }

    const eligibleDraftChanges = filterByProject(srcDraftChanges, 'draft_changes').map(row => {
      const sanitized = { ...row };
      if (sanitized.property_id && !validPropertyIds.has(String(sanitized.property_id))) {
        sanitized.property_id = null;
        coercedNullableForeignKeys += 1;
      }
      return sanitized;
    });

    let auditLogsWithNullProject = 0;
    const eligibleAuditLogs = srcAuditLogs.map(row => {
      const sanitized = { ...row };
      if (!sanitized.project_id) {
        auditLogsWithNullProject += 1;
      } else if (!validProjectIds.has(String(sanitized.project_id))) {
        sanitized.project_id = null;
        coercedNullableForeignKeys += 1;
        auditLogsWithNullProject += 1;
      }
      return sanitized;
    });

    if (auditLogsWithNullProject > 0) {
      warnings.push(
        `${auditLogsWithNullProject} audit_logs have NULL project_id and will be scoped directly by organization_id.`
      );
    }

    const eligibleEnquiries = filterByProject(srcEnquiries, 'enquiries').map(row => {
      const sanitized = { ...row };
      if (sanitized.property_id && !validPropertyIds.has(String(sanitized.property_id))) {
        sanitized.property_id = null;
        coercedNullableForeignKeys += 1;
      }
      return sanitized;
    });

    const eligibleOfficialCache = srcOfficialCache.map(row => {
      const sanitized = { ...row };
      if (sanitized.project_id && !validProjectIds.has(String(sanitized.project_id))) {
        sanitized.project_id = null;
        coercedNullableForeignKeys += 1;
      }
      return sanitized;
    });

    const sourceMap: Record<string, { total: number; eligible: Record<string, any>[] }> = {
      users: { total: srcUsers.length, eligible: srcUsers },
      projects: { total: srcProjects.length, eligible: eligibleProjects },
      project_versions: { total: srcProjectVersions.length, eligible: eligibleProjectVersions },
      project_media: { total: srcProjectMedia.length, eligible: eligibleProjectMedia },
      project_sources: { total: srcProjectSources.length, eligible: eligibleProjectSources },
      layouts: { total: srcLayouts.length, eligible: eligibleLayouts },
      buildings: { total: srcBuildings.length, eligible: eligibleBuildings },
      floors: { total: srcFloors.length, eligible: eligibleFloors },
      properties: { total: srcProperties.length, eligible: eligibleProperties },
      property_geometry: { total: srcGeometry.length, eligible: eligibleGeometry },
      data_conflicts: { total: srcConflicts.length, eligible: eligibleConflicts },
      imports: { total: srcImports.length, eligible: eligibleImports },
      import_rows: { total: srcImportRows.length, eligible: eligibleImportRows },
      draft_changes: { total: srcDraftChanges.length, eligible: eligibleDraftChanges },
      audit_logs: { total: srcAuditLogs.length, eligible: eligibleAuditLogs },
      enquiries: { total: srcEnquiries.length, eligible: eligibleEnquiries },
      official_content_cache: { total: srcOfficialCache.length, eligible: eligibleOfficialCache },
    };

    if (dryRun) {
      const tableSummaries: TableMigrationSummary[] = Object.entries(sourceMap).map(([table, info]) => ({
        table,
        sourceCount: info.total,
        eligibleCount: info.eligible.length,
        insertedCount: 0,
        skippedExistingCount: 0,
        quarantinedCount: info.total - info.eligible.length,
        targetOrgCountAfter: null,
      }));

      return {
        mode: 'DRY_RUN',
        sqlitePath,
        organizationSlug,
        organizationId: null,
        targetHost: target.host,
        targetDatabase: target.database,
        preflightPassed: true,
        warnings,
        anomalies: {
          auditLogsWithNullProject,
          propertiesMissingArea,
          coercedNullableForeignKeys,
        },
        tables: tableSummaries,
        quarantined,
        rlsVerification: {
          verified: false,
          visibleProjectsViaAppRole: null,
          crossTenantProjectsVisibleToOtherOrg: null,
        },
      };
    }

    const migrationTxResult = await withPostgresTransaction({}, async db => {
      const { organizationId, roleIds } = await ensureOrganizationAndRoles(
        db,
        organizationSlug,
        organizationDisplayName,
        publicCatalogEnabled
      );

      // Establish transaction-local tenant RLS scope so FORCE ROW LEVEL SECURITY permits inserts for this organizationId
      await db.query(`SELECT set_config('app.organization_id', $1, true)`, [organizationId]);
      await db.query(`SELECT set_config('app.current_organization_id', $1, true)`, [organizationId]);
      await db.query(`SELECT set_config('app.tenant_mode', 'system', true)`);
      await db.query(`SELECT set_config('app.request_id', $1, true)`, [crypto.randomUUID()]);

      const insertedCounts: Record<string, { inserted: number; skippedExisting: number }> = {};

      // 1. Users -> platform_users + organization_memberships + membership_roles
      let usersInserted = 0;
      let usersSkipped = 0;
      const adminRoleId = roleIds.get('ADMIN');
      const ownerRoleId = roleIds.get('OWNER');
      const editorRoleId = roleIds.get('INVENTORY_EDITOR');
      let assignedOwner = false;

      const ownerCheck = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM membership_roles mr
         JOIN organization_roles r ON r.id = mr.role_id
         WHERE mr.organization_id = $1 AND r.key = 'OWNER'`,
        [organizationId]
      );
      if (Number(ownerCheck.rows[0]?.count || '0') > 0) {
        assignedOwner = true;
      }

      for (const user of srcUsers) {
        const legacyId = String(user.id || '').trim();
        if (!legacyId) continue;
        const platformUser = await ensurePlatformUser(
          {
            authSubject: legacyId,
            email: user.email ? String(user.email) : null,
            displayName: user.full_name ? String(user.full_name) : String(user.username || legacyId),
          },
          db
        );

        const membershipStatus = toBoolean(user.is_active, true) ? 'ACTIVE' : 'SUSPENDED';
        const existingMem = await db.query<{ id: string }>(
          `SELECT id FROM organization_memberships WHERE organization_id = $1 AND user_id = $2 LIMIT 1`,
          [organizationId, platformUser.id]
        );
        let membershipId: string;
        if (existingMem.rows.length > 0) {
          membershipId = existingMem.rows[0].id;
          usersSkipped += 1;
        } else {
          membershipId = crypto.randomUUID();
          await db.query(
            `INSERT INTO organization_memberships (id, organization_id, user_id, status, joined_at)
             VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'ACTIVE' THEN now() ELSE NULL END)`,
            [membershipId, organizationId, platformUser.id, membershipStatus]
          );
          usersInserted += 1;
        }

        const legacyRole = String(user.role || '').toUpperCase();
        const roleIdToAssign = legacyRole === 'ADMIN' ? adminRoleId : editorRoleId;
        if (roleIdToAssign) {
          await db.query(
            `INSERT INTO membership_roles (organization_id, membership_id, role_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (membership_id, role_id) DO NOTHING`,
            [organizationId, membershipId, roleIdToAssign]
          );
        }
        if (legacyRole === 'ADMIN' && !assignedOwner && ownerRoleId && membershipStatus === 'ACTIVE') {
          await db.query(
            `INSERT INTO membership_roles (organization_id, membership_id, role_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (membership_id, role_id) DO NOTHING`,
            [organizationId, membershipId, ownerRoleId]
          );
          assignedOwner = true;
        }
      }
      insertedCounts.users = { inserted: usersInserted, skippedExisting: usersSkipped };

      // 2. Domain tables in foreign-key dependency order
      insertedCounts.projects = await runBatchedInserts(eligibleProjects, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO projects (
             id, organization_id, slug, name, project_type, location, city, description,
             highlights, amenities, total_area_reference, total_units_reference, brochure_reference,
             cover_image, status, source, official_url, current_version, is_published,
             last_verified_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9::jsonb, $10::jsonb, $11, $12, $13,
             $14, $15, $16, $17, $18, $19,
             $20::timestamptz, $21::timestamptz, $22::timestamptz
           )
           ON CONFLICT DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.slug),
            String(r.name),
            String(r.project_type),
            String(r.location || ''),
            String(r.city || ''),
            r.description ?? null,
            JSON.stringify(parseJsonOrFallback(r.highlights, [])),
            JSON.stringify(parseJsonOrFallback(r.amenities, [])),
            r.total_area_reference ?? null,
            toNullableNumber(r.total_units_reference),
            r.brochure_reference ?? null,
            r.cover_image ?? null,
            String(r.status || 'ACTIVE'),
            r.source ?? 'OFFICIAL_WEBSITE',
            r.official_url ?? null,
            Number(r.current_version || 1),
            toBoolean(r.is_published, true),
            toTimestamp(r.last_verified_at, nowIso),
            toTimestamp(r.created_at, nowIso),
            toTimestamp(r.updated_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.project_versions = await runBatchedInserts(eligibleProjectVersions, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO project_versions (
             id, organization_id, project_id, version_number, project_type, change_summary, performed_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            Number(r.version_number || 1),
            String(r.project_type),
            String(r.change_summary || ''),
            String(r.performed_by || 'migration'),
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.project_media = await runBatchedInserts(eligibleProjectMedia, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO project_media (
             id, organization_id, project_id, media_type, title, file_path, mime_type, file_size_bytes,
             source_type, source_url, is_featured, is_verified, is_published, uploaded_by, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13, $14, $15::timestamptz
           )
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            String(r.media_type),
            String(r.title || ''),
            String(r.file_path || ''),
            r.mime_type ?? null,
            toNullableNumber(r.file_size_bytes),
            r.source_type ?? 'CRM_UPLOAD',
            r.source_url ?? null,
            toBoolean(r.is_featured, false),
            toBoolean(r.is_verified, true),
            toBoolean(r.is_published, true),
            r.uploaded_by ?? null,
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.project_sources = await runBatchedInserts(eligibleProjectSources, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO project_sources (
             id, organization_id, project_id, source_url, source_type, content_version, retrieved_at, last_verified_at, metadata
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9::jsonb)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            String(r.source_url || ''),
            String(r.source_type),
            String(r.content_version || '1.0'),
            toTimestamp(r.retrieved_at, nowIso),
            toTimestamp(r.last_verified_at, nowIso),
            JSON.stringify(parseJsonOrFallback(r.metadata, {})),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.layouts = await runBatchedInserts(eligibleLayouts, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO layouts (
             id, organization_id, project_id, name, layout_type, version, svg_content, image_url,
             width, height, viewbox, reference_stats, status, is_active, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12::jsonb, $13, $14, $15::timestamptz, $16::timestamptz
           )
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            String(r.name),
            String(r.layout_type),
            String(r.version || '1.0'),
            r.svg_content ?? null,
            r.image_url ?? null,
            Number(r.width || 1000),
            Number(r.height || 800),
            String(r.viewbox || '0 0 1000 800'),
            JSON.stringify(parseJsonOrFallback(r.reference_stats, {})),
            String(r.status || 'PUBLISHED'),
            toBoolean(r.is_active, true),
            toTimestamp(r.created_at, nowIso),
            toTimestamp(r.updated_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.buildings = await runBatchedInserts(eligibleBuildings, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO buildings (id, organization_id, project_id, name, total_floors, description, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            String(r.name),
            Number(r.total_floors || 1),
            r.description ?? null,
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.floors = await runBatchedInserts(eligibleFloors, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO floors (id, organization_id, building_id, floor_number, floor_name, floor_plan_svg, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.building_id),
            Number(r.floor_number ?? 0),
            String(r.floor_name || ''),
            r.floor_plan_svg ?? null,
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.properties = await runBatchedInserts(eligibleProperties, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO properties (
             id, organization_id, project_id, property_type, property_number, status, draft_status,
             section_or_phase, facing, area_sqft, price, price_display, building_id, floor_id,
             unit_type, plinth_area_sqft, common_area_sqft, saleable_area_sqft, carpet_area_sqft,
             uds_sqft, share_type, is_published, is_archived, is_superseded, superseded_reason,
             has_pending_changes, source_document, source_sheet, source_row,
             last_verified_at, created_at, updated_at, published_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, $12, $13, $14,
             $15, $16, $17, $18, $19,
             $20, $21, $22, $23, $24, $25,
             $26, $27, $28, $29,
             $30::timestamptz, $31::timestamptz, $32::timestamptz, $33::timestamptz
           )
           ON CONFLICT DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            String(r.property_type),
            String(r.property_number),
            String(r.status || 'AVAILABLE'),
            r.draft_status ?? null,
            r.section_or_phase ?? null,
            r.facing ?? null,
            toNullableNumber(r.area_sqft),
            toNullableNumber(r.price),
            r.price_display ?? null,
            r.building_id ?? null,
            r.floor_id ?? null,
            r.unit_type ?? null,
            toNullableNumber(r.plinth_area_sqft),
            toNullableNumber(r.common_area_sqft),
            toNullableNumber(r.saleable_area_sqft),
            toNullableNumber(r.carpet_area_sqft),
            toNullableNumber(r.uds_sqft),
            r.share_type ?? null,
            toBoolean(r.is_published, true),
            toBoolean(r.is_archived, false),
            toBoolean(r.is_superseded, false),
            r.superseded_reason ?? null,
            toBoolean(r.has_pending_changes, false),
            r.source_document ?? null,
            r.source_sheet ?? null,
            toNullableNumber(r.source_row),
            toTimestamp(r.last_verified_at, nowIso),
            toTimestamp(r.created_at, nowIso),
            toTimestamp(r.updated_at, nowIso),
            toTimestamp(r.published_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.property_geometry = await runBatchedInserts(eligibleGeometry, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO property_geometry (
             id, organization_id, property_id, layout_id, geometry_type, svg_path, polygon_points,
             center_x, center_y, label_x, label_y, custom_styling, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7::jsonb,
             $8, $9, $10, $11, $12::jsonb, $13::timestamptz, $14::timestamptz
           )
           ON CONFLICT DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.property_id),
            String(r.layout_id),
            String(r.geometry_type || 'POLYGON'),
            r.svg_path ?? null,
            JSON.stringify(parseJsonOrNull(r.polygon_points)),
            Number(r.center_x ?? 0),
            Number(r.center_y ?? 0),
            toNullableNumber(r.label_x),
            toNullableNumber(r.label_y),
            JSON.stringify(parseJsonOrNull(r.custom_styling)),
            toTimestamp(r.created_at, nowIso),
            toTimestamp(r.updated_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.data_conflicts = await runBatchedInserts(eligibleConflicts, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO data_conflicts (
             id, organization_id, project_id, property_id, field_name, source_a, value_a,
             source_b, value_b, status, resolution_note, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            r.property_id ?? null,
            String(r.field_name),
            String(r.source_a),
            String(r.value_a),
            String(r.source_b),
            String(r.value_b),
            String(r.status || 'OPEN'),
            r.resolution_note ?? null,
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.imports = await runBatchedInserts(eligibleImports, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO imports (
             id, organization_id, filename, uploaded_by, detected_project_id, detected_sheet_name,
             total_rows, valid_rows, conflict_rows, missing_rows, status, change_summary, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.filename),
            String(r.uploaded_by || 'migration'),
            r.detected_project_id ?? null,
            r.detected_sheet_name ?? null,
            Number(r.total_rows || 0),
            Number(r.valid_rows || 0),
            Number(r.conflict_rows || 0),
            Number(r.missing_rows || 0),
            String(r.status || 'PREVIEW'),
            JSON.stringify(parseJsonOrNull(r.change_summary)),
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.import_rows = await runBatchedInserts(eligibleImportRows, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO import_rows (
             id, organization_id, import_id, row_index, raw_data, normalized_data, validation_status, validation_message
           ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.import_id),
            Number(r.row_index ?? 0),
            JSON.stringify(parseJsonOrFallback(r.raw_data, {})),
            JSON.stringify(parseJsonOrFallback(r.normalized_data, {})),
            String(r.validation_status),
            r.validation_message ?? null,
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.draft_changes = await runBatchedInserts(eligibleDraftChanges, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO draft_changes (
             id, organization_id, project_id, property_id, change_type, old_data, new_data, staged_by, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            r.property_id ?? null,
            String(r.change_type),
            JSON.stringify(parseJsonOrNull(r.old_data)),
            JSON.stringify(parseJsonOrFallback(r.new_data, {})),
            String(r.staged_by || 'migration'),
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.audit_logs = await runBatchedInserts(eligibleAuditLogs, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO audit_logs (
             id, organization_id, project_id, entity_type, entity_id, action,
             old_values, new_values, performed_by, user_role, ip_address, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            r.project_id ?? null,
            String(r.entity_type),
            String(r.entity_id),
            String(r.action),
            JSON.stringify(parseJsonOrNull(r.old_values)),
            JSON.stringify(parseJsonOrNull(r.new_values)),
            String(r.performed_by || 'system'),
            String(r.user_role || 'ADMIN'),
            r.ip_address ?? null,
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.enquiries = await runBatchedInserts(eligibleEnquiries, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO enquiries (
             id, organization_id, project_id, property_id, customer_name, customer_phone, customer_email, message, status, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            String(r.project_id),
            r.property_id ?? null,
            String(r.customer_name),
            String(r.customer_phone),
            r.customer_email ?? null,
            r.message ?? null,
            String(r.status || 'NEW'),
            toTimestamp(r.created_at, nowIso),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      insertedCounts.official_content_cache = await runBatchedInserts(eligibleOfficialCache, batchSize, async r => {
        const res = await db.query(
          `INSERT INTO official_content_cache (
             id, organization_id, project_id, source_url, title, description,
             amenities, media_urls, retrieved_at, last_verified_at, status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::timestamptz, $10::timestamptz, $11)
           ON CONFLICT (id) DO NOTHING`,
          [
            String(r.id),
            organizationId,
            r.project_id ?? null,
            String(r.source_url),
            r.title ?? null,
            r.description ?? null,
            JSON.stringify(parseJsonOrFallback(r.amenities, [])),
            JSON.stringify(parseJsonOrFallback(r.media_urls, [])),
            toTimestamp(r.retrieved_at, nowIso),
            toTimestamp(r.last_verified_at, nowIso),
            String(r.status || 'ACTIVE'),
          ]
        );
        return (res.rowCount || 0) > 0;
      });

      // Reconcile target counts in PostgreSQL
      const targetCounts: Record<string, number> = {};
      const memCountRes = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM organization_memberships WHERE organization_id = $1`,
        [organizationId]
      );
      targetCounts.users = Number(memCountRes.rows[0]?.count || '0');

      for (const table of DOMAIN_TABLES_IN_ORDER) {
        const countRes = await db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM "${table}" WHERE organization_id = $1`,
          [organizationId]
        );
        targetCounts[table] = Number(countRes.rows[0]?.count || '0');
      }

      return { organizationId, insertedCounts, targetCounts };
    });

    // Post-migration RLS check via tenant-scoped transaction
    let rlsVerified = false;
    let visibleProjectsViaAppRole: number | null = null;
    let crossTenantProjectsVisibleToOtherOrg: number | null = null;
    try {
      visibleProjectsViaAppRole = await withPostgresTransaction(
        {
          readOnly: true,
          tenantContext: {
            organizationId: migrationTxResult.organizationId,
            source: 'system',
            requestId: crypto.randomUUID(),
          },
        },
        async db => {
          await db.query('SAVEPOINT rls_probe_role');
          try {
            await db.query(`SET LOCAL ROLE nova_app`);
            await db.query('RELEASE SAVEPOINT rls_probe_role');
          } catch {
            await db.query('ROLLBACK TO SAVEPOINT rls_probe_role');
          }
          const res = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM projects`);
          return Number(res.rows[0]?.count || '0');
        }
      );

      const randomOtherOrgId = crypto.randomUUID();
      crossTenantProjectsVisibleToOtherOrg = await withPostgresTransaction(
        {
          readOnly: true,
          tenantContext: {
            organizationId: randomOtherOrgId,
            source: 'system',
            requestId: crypto.randomUUID(),
          },
        },
        async db => {
          await db.query('SAVEPOINT rls_probe_role');
          try {
            await db.query(`SET LOCAL ROLE nova_app`);
            await db.query('RELEASE SAVEPOINT rls_probe_role');
          } catch {
            await db.query('ROLLBACK TO SAVEPOINT rls_probe_role');
          }
          const res = await db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM projects`);
          return Number(res.rows[0]?.count || '0');
        }
      );

      rlsVerified =
        visibleProjectsViaAppRole === migrationTxResult.targetCounts.projects &&
        crossTenantProjectsVisibleToOtherOrg === 0;
    } catch (error: any) {
      warnings.push(`Post-migration RLS verification skipped or failed: ${error?.message || String(error)}`);
    }

    const tableSummaries: TableMigrationSummary[] = Object.entries(sourceMap).map(([table, info]) => ({
      table,
      sourceCount: info.total,
      eligibleCount: info.eligible.length,
      insertedCount: migrationTxResult.insertedCounts[table]?.inserted ?? 0,
      skippedExistingCount: migrationTxResult.insertedCounts[table]?.skippedExisting ?? 0,
      quarantinedCount: info.total - info.eligible.length,
      targetOrgCountAfter: migrationTxResult.targetCounts[table] ?? null,
    }));

    return {
      mode: 'APPLY',
      sqlitePath,
      organizationSlug,
      organizationId: migrationTxResult.organizationId,
      targetHost: target.host,
      targetDatabase: target.database,
      preflightPassed: true,
      warnings,
      anomalies: {
        auditLogsWithNullProject,
        propertiesMissingArea,
        coercedNullableForeignKeys,
      },
      tables: tableSummaries,
      quarantined,
      rlsVerification: {
        verified: rlsVerified,
        visibleProjectsViaAppRole,
        crossTenantProjectsVisibleToOtherOrg,
      },
    };
  } finally {
    sqlite.close();
  }
}
