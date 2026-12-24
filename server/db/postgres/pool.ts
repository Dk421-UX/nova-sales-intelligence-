import fs from 'fs';
import path from 'path';
import tls from 'tls';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { config } from '../../config.ts';

let pool: Pool | null = null;
let migrationPool: Pool | null = null;
let shuttingDown = false;
let shutdownHandlersInstalled = false;

export interface DatabaseRoleStatus {
  roleName: string;
  isSuperuser: boolean;
  bypassRls: boolean;
  isRestricted: boolean;
}

export type PostgresDiagnosticCode =
  | 'POSTGRES_DISABLED'
  | 'MISSING_CONNECTION_URL'
  | 'QUOTED_CONNECTION_URL'
  | 'PREFIXED_CONNECTION_URL'
  | 'UNENCODED_OR_PLACEHOLDER_PASSWORD'
  | 'INVALID_PROTOCOL'
  | 'INVALID_CONNECTION_URL'
  | 'MISSING_HOST'
  | 'INVALID_PORT'
  | 'MISSING_DATABASE'
  | 'MISSING_USERNAME'
  | 'INSECURE_SSL_OVERRIDE'
  | 'PRODUCTION_HOST_BLOCKED_IN_NON_PROD'
  | 'INVALID_TLS_CA_CONFIG'
  | 'TLS_CERTIFICATE_ERROR'
  | 'POOLER_TENANT_OR_USER_NOT_FOUND'
  | 'AUTH_FAILED'
  | 'ROLE_VIOLATION'
  | 'CONNECTION_TIMEOUT'
  | 'NETWORK_UNREACHABLE'
  | 'DATABASE_ERROR';

export interface SafeConnectionMetadata {
  sourceEnvVar: string;
  protocol: string | null;
  host: string | null;
  port: number | null;
  database: string | null;
  username: string | null;
  isSupabasePooler: boolean;
  sslEnabled: boolean;
  sslModeParam: string | null;
  hasCustomCa: boolean;
}

export interface PostgresConnectionValidationResult {
  valid: boolean;
  code?: PostgresDiagnosticCode;
  error?: string;
  hint?: string;
  warnings: string[];
  metadata: SafeConnectionMetadata;
  parsed?: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
  };
}

export interface ClassifiedPostgresError {
  code: PostgresDiagnosticCode;
  message: string;
  hint?: string;
  pgCode?: string;
}

export class PostgresConfigError extends Error {
  readonly code: PostgresDiagnosticCode;
  readonly hint?: string;
  readonly metadata?: SafeConnectionMetadata;

  constructor(code: PostgresDiagnosticCode, message: string, hint?: string, metadata?: SafeConnectionMetadata) {
    super(message);
    this.name = 'PostgresConfigError';
    this.code = code;
    this.hint = hint;
    this.metadata = metadata;
  }
}

export function redactPostgresCredentials(input: string): string {
  if (!input) return '';
  return input
    .replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)([^@\s]+)(@)/gi, '$1***REDACTED***$3')
    .replace(/(password\s*=\s*)([^\s;'"]+)/gi, '$1***REDACTED***');
}

function safeError(label: string, error: unknown) {
  const classified = classifyPostgresError(error);
  console.error(`[Postgres] ${label}`, {
    code: classified.code,
    pgCode: classified.pgCode,
    message: classified.message,
    hint: classified.hint,
  });
}

export function isPostgresEnabled(): boolean {
  return process.env.POSTGRES_ENABLED === 'true' || Boolean(config.postgres.enabled);
}

export function isPostgresSslEnabled(): boolean {
  if (config.nodeEnv === 'test') {
    return Boolean(config.postgres.ssl || process.env.DATABASE_SSL === 'true');
  }
  if (process.env.DATABASE_SSL !== undefined) {
    return process.env.DATABASE_SSL === 'true';
  }
  return Boolean(config.postgres.ssl);
}

export function isRestrictedRoleEnforced(): boolean {
  if (process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE !== undefined) {
    if (process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE === 'true') return true;
  }
  return Boolean(
    config.postgres.enforceRestrictedRole ||
      config.nodeEnv === 'production' ||
      process.env.DATABASE_APP_URL ||
      config.postgres.appDatabaseUrl
  );
}

export function resolveAppConnectionSource(preferWorker = false): { value: string; sourceEnvVar: string } {
  if (preferWorker && process.env.DATABASE_WORKER_URL) {
    return { value: process.env.DATABASE_WORKER_URL, sourceEnvVar: 'DATABASE_WORKER_URL' };
  }
  if (process.env.DATABASE_APP_URL) {
    return { value: process.env.DATABASE_APP_URL, sourceEnvVar: 'DATABASE_APP_URL' };
  }
  if (config.postgres.appDatabaseUrl) {
    return { value: config.postgres.appDatabaseUrl, sourceEnvVar: 'DATABASE_APP_URL' };
  }
  if (process.env.DATABASE_URL) {
    return { value: process.env.DATABASE_URL, sourceEnvVar: 'DATABASE_URL' };
  }
  if (config.postgres.databaseUrl) {
    return { value: config.postgres.databaseUrl, sourceEnvVar: 'DATABASE_URL' };
  }
  return { value: '', sourceEnvVar: 'DATABASE_APP_URL' };
}

function resolveMigrationConnectionSource(): { value: string; sourceEnvVar: string } {
  if (process.env.DATABASE_MIGRATION_URL) {
    return { value: process.env.DATABASE_MIGRATION_URL, sourceEnvVar: 'DATABASE_MIGRATION_URL' };
  }
  if (process.env.DATABASE_URL) {
    return { value: process.env.DATABASE_URL, sourceEnvVar: 'DATABASE_URL' };
  }
  if (config.postgres.databaseUrl) {
    return { value: config.postgres.databaseUrl, sourceEnvVar: 'DATABASE_URL' };
  }
  return { value: '', sourceEnvVar: 'DATABASE_URL' };
}

export interface ResolvedPostgresTlsCa {
  certificates: string[];
  source: string | null;
  warning?: string;
  error?: string;
}

function extractPemCertificates(rawText: string): string[] {
  const unquoted = rawText.trim().replace(/^["']([\s\S]*)["']$/, '$1');
  const normalized = unquoted.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  const matches = normalized.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
  return matches ? matches.map(m => m.trim()) : [];
}

function resolveCertificatePath(rawPath: string): string {
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);
}

/**
 * Resolves PostgreSQL TLS Root CA certificates cleanly WITHOUT ever weakening TLS verification.
 * - Supports DATABASE_CA_CERT / DATABASE_SSL_CA (inline or \n-escaped PEM),
 *   DATABASE_CA_CERT_BASE64 (base64-encoded PEM), DATABASE_CA_CERT_PATH / PGSSLROOTCERT,
 *   and NODE_EXTRA_CA_CERTS (which Node itself ignores when injected late via dotenv).
 * - Preserves Node's built-in root CA bundle alongside any custom Root CA (e.g. Supabase prod-ca-2021.crt).
 */
export function resolvePostgresTlsCaConfig(options?: { isSupabaseHost?: boolean }): ResolvedPostgresTlsCa {
  // 1. Explicit inline PEM
  const inlinePem = process.env.DATABASE_CA_CERT || process.env.DATABASE_SSL_CA || '';
  if (inlinePem.trim()) {
    const certs = extractPemCertificates(inlinePem);
    if (certs.length === 0) {
      return {
        certificates: [],
        source: 'DATABASE_CA_CERT',
        error: 'DATABASE_CA_CERT does not contain a valid PEM certificate block (-----BEGIN CERTIFICATE-----).',
      };
    }
    return { certificates: certs, source: process.env.DATABASE_CA_CERT ? 'DATABASE_CA_CERT' : 'DATABASE_SSL_CA' };
  }

  // 2. Explicit Base64-encoded PEM (prevents newline mangling in cloud dashboards)
  const b64Pem = process.env.DATABASE_CA_CERT_BASE64 || '';
  if (b64Pem.trim()) {
    try {
      const decoded = Buffer.from(b64Pem.trim(), 'base64').toString('utf8');
      const certs = extractPemCertificates(decoded);
      if (certs.length === 0) {
        return {
          certificates: [],
          source: 'DATABASE_CA_CERT_BASE64',
          error: 'DATABASE_CA_CERT_BASE64 did not decode to a valid PEM certificate block.',
        };
      }
      return { certificates: certs, source: 'DATABASE_CA_CERT_BASE64' };
    } catch {
      return {
        certificates: [],
        source: 'DATABASE_CA_CERT_BASE64',
        error: 'DATABASE_CA_CERT_BASE64 is not valid base64.',
      };
    }
  }

  // 3. Explicit PostgreSQL CA file path (fail closed if explicitly set and unreadable)
  const explicitCaPath = (process.env.DATABASE_CA_CERT_PATH || process.env.PGSSLROOTCERT || '').trim();
  if (explicitCaPath) {
    const resolvedCaPath = resolveCertificatePath(explicitCaPath);
    try {
      const content = fs.readFileSync(resolvedCaPath, 'utf8');
      const certs = extractPemCertificates(content);
      if (certs.length === 0) {
        return {
          certificates: [],
          source: resolvedCaPath,
          error: 'Configured PostgreSQL CA certificate file does not contain a valid PEM certificate.',
        };
      }
      return { certificates: certs, source: resolvedCaPath };
    } catch {
      return {
        certificates: [],
        source: resolvedCaPath,
        error: `Configured PostgreSQL CA certificate path could not be read (${resolvedCaPath}).`,
      };
    }
  }

  // 4. NODE_EXTRA_CA_CERTS + 5. Standard Supabase prod-ca-2021.crt fallback locations.
  // Merge BOTH sources (never early-return on NODE_EXTRA_CA_CERTS) so a proxy/sandbox/tool
  // setting NODE_EXTRA_CA_CERTS cannot mask ./prod-ca-2021.crt or /etc/secrets/prod-ca-2021.crt.
  const mergedCerts: string[] = [];
  const mergedSources: string[] = [];
  const extraCaPath = (process.env.NODE_EXTRA_CA_CERTS || '').trim();
  const resolvedExtraCaPath = extraCaPath ? resolveCertificatePath(extraCaPath) : '';
  let missingExtraCaWarning: string | undefined;
  if (extraCaPath) {
    if (fs.existsSync(resolvedExtraCaPath)) {
      try {
        const content = fs.readFileSync(resolvedExtraCaPath, 'utf8');
        const certs = extractPemCertificates(content);
        if (certs.length > 0) {
          mergedCerts.push(...certs);
          mergedSources.push(`NODE_EXTRA_CA_CERTS (${resolvedExtraCaPath})`);
        } else {
          return {
            certificates: [],
            source: resolvedExtraCaPath,
            error: `NODE_EXTRA_CA_CERTS file (${resolvedExtraCaPath}) does not contain a valid PEM certificate.`,
          };
        }
      } catch {
        return {
          certificates: [],
          source: resolvedExtraCaPath,
          error: `NODE_EXTRA_CA_CERTS file could not be read (${resolvedExtraCaPath}).`,
        };
      }
    } else {
      missingExtraCaWarning =
        `NODE_EXTRA_CA_CERTS points to '${resolvedExtraCaPath}', which does not exist on this machine. ` +
        `Download Supabase's prod-ca-2021.crt and place it at ./prod-ca-2021.crt (or set DATABASE_CA_CERT_PATH / DATABASE_CA_CERT / DATABASE_CA_CERT_BASE64).`;
    }
  }

  // 5. Standard secret-file / local fallback locations for Supabase prod-ca-2021.crt
  if (options?.isSupabaseHost || extraCaPath) {
    const candidatePaths = [
      '/etc/secrets/prod-ca-2021.crt',
      path.resolve(process.cwd(), 'prod-ca-2021.crt'),
      path.resolve(process.cwd(), 'certs', 'prod-ca-2021.crt'),
    ];
    for (const cand of candidatePaths) {
      if (cand !== resolvedExtraCaPath && fs.existsSync(cand)) {
        try {
          const certs = extractPemCertificates(fs.readFileSync(cand, 'utf8'));
          if (certs.length > 0) {
            mergedCerts.push(...certs);
            mergedSources.push(cand);
            break;
          }
        } catch {
          // Continue scanning candidates
        }
      }
    }
  }

  if (mergedCerts.length > 0) {
    return {
      certificates: Array.from(new Set(mergedCerts)),
      source: mergedSources.join(' + '),
    };
  }

  return {
    certificates: [],
    source: null,
    warning: missingExtraCaWarning,
  };
}

export function isProductionSupabaseHost(hostname: string | null | undefined): boolean {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host) return false;
  return /\.pooler\.supabase\.com$/i.test(host) || /\.supabase\.co$/i.test(host);
}

export function validatePostgresConnectionString(
  rawValue: string | undefined | null,
  sourceEnvVar = 'DATABASE_APP_URL',
  options?: { requireSsl?: boolean; nodeEnv?: string; allowRemoteDev?: boolean; enforceEnvSeparation?: boolean }
): PostgresConnectionValidationResult {
  const sslEnabled = options?.requireSsl ?? isPostgresSslEnabled();
  const effectiveEnv = (options?.nodeEnv ?? process.env.NODE_ENV ?? config.nodeEnv ?? 'development').trim().toLowerCase();
  const hasCustomCa = Boolean(
    process.env.DATABASE_CA_CERT ||
      process.env.DATABASE_SSL_CA ||
      process.env.DATABASE_CA_CERT_BASE64 ||
      process.env.DATABASE_CA_CERT_PATH ||
      process.env.PGSSLROOTCERT ||
      (process.env.NODE_EXTRA_CA_CERTS && fs.existsSync(process.env.NODE_EXTRA_CA_CERTS.trim()))
  );

  const emptyMeta: SafeConnectionMetadata = {
    sourceEnvVar,
    protocol: null,
    host: null,
    port: null,
    database: null,
    username: null,
    isSupabasePooler: false,
    sslEnabled,
    sslModeParam: null,
    hasCustomCa,
  };

  const warnings: string[] = [];

  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    return {
      valid: false,
      code: 'MISSING_CONNECTION_URL',
      error: `${sourceEnvVar} is empty or not configured.`,
      hint: `Set ${sourceEnvVar} to a valid postgresql:// URI for the restricted application role.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  const trimmed = rawValue.trim();

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return {
      valid: false,
      code: 'QUOTED_CONNECTION_URL',
      error: `${sourceEnvVar} is wrapped in quote characters.`,
      hint: `Remove surrounding single or double quotes from ${sourceEnvVar} in your hosting environment settings.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  if (/^[A-Z0-9_]+\s*=\s*postgres/i.test(trimmed)) {
    return {
      valid: false,
      code: 'PREFIXED_CONNECTION_URL',
      error: `${sourceEnvVar} includes a leading KEY= prefix instead of only the connection URI.`,
      hint: `Paste only the postgresql://... URI into the value field for ${sourceEnvVar}.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    return {
      valid: false,
      code: 'INVALID_PROTOCOL',
      error: `${sourceEnvVar} must begin with postgresql:// or postgres://.`,
      hint: `Verify ${sourceEnvVar} starts with postgresql:// and does not contain extra prefix text.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  const authorityPart = trimmed.replace(/^postgres(?:ql)?:\/\//i, '').split(/[/?#]/)[0] || '';
  const atCountInAuthority = (authorityPart.match(/@/g) || []).length;
  if (/\[[^\]]*\]/.test(authorityPart.split('@')[0] || '')) {
    return {
      valid: false,
      code: 'UNENCODED_OR_PLACEHOLDER_PASSWORD',
      error: `${sourceEnvVar} contains unencoded square brackets in credentials (possibly an unreplaced [YOUR-PASSWORD] placeholder).`,
      hint: `Remove placeholder brackets and URL-encode special characters in the database password (@, #, ?, /, :, %, [, ]).`,
      warnings,
      metadata: emptyMeta,
    };
  }

  if (/[\r\n]/.test(trimmed)) {
    return {
      valid: false,
      code: 'INVALID_CONNECTION_URL',
      error: `${sourceEnvVar} contains newline characters.`,
      hint: `Ensure ${sourceEnvVar} is a single-line postgresql:// URI with no line breaks.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return {
      valid: false,
      code: atCountInAuthority > 1 ? 'UNENCODED_OR_PLACEHOLDER_PASSWORD' : 'INVALID_CONNECTION_URL',
      error:
        atCountInAuthority > 1
          ? `${sourceEnvVar} contains unencoded '@' or special characters in credentials that broke URL parsing.`
          : `${sourceEnvVar} is not a valid PostgreSQL URL (Invalid URL).`,
      hint: `Check for unencoded special characters in the password (such as @, #, ?, /, :, %, or spaces) and percent-encode them before assembling the URI.`,
      warnings,
      metadata: emptyMeta,
    };
  }

  if (atCountInAuthority > 1) {
    warnings.push(
      `${sourceEnvVar} contains an unencoded '@' in credentials. Node parsed the URI cleanly, but percent-encoding '@' as '%40' is recommended for full compatibility across PostgreSQL tools.`
    );
  }

  if (parsedUrl.protocol !== 'postgresql:' && parsedUrl.protocol !== 'postgres:') {
    return {
      valid: false,
      code: 'INVALID_PROTOCOL',
      error: `${sourceEnvVar} has unsupported protocol '${parsedUrl.protocol}'.`,
      hint: `Use postgresql:// or postgres://.`,
      warnings,
      metadata: { ...emptyMeta, protocol: parsedUrl.protocol },
    };
  }

  let username = '';
  let password = '';
  try {
    username = decodeURIComponent(parsedUrl.username || '');
    password = decodeURIComponent(parsedUrl.password || '');
  } catch {
    return {
      valid: false,
      code: 'UNENCODED_OR_PLACEHOLDER_PASSWORD',
      error: `${sourceEnvVar} contains malformed percent-encoding in credentials.`,
      hint: `Encode literal '%' characters in the password as '%25' and re-encode special characters cleanly.`,
      warnings,
      metadata: { ...emptyMeta, protocol: parsedUrl.protocol },
    };
  }

  const host = (parsedUrl.hostname || '').trim();
  const portNum = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : 5432;
  const database = parsedUrl.pathname.replace(/^\/+/, '').trim();
  const sslModeParam = parsedUrl.searchParams.get('sslmode')?.trim().toLowerCase() || null;
  const sslParam = parsedUrl.searchParams.get('ssl')?.trim().toLowerCase() || null;
  const isSupabasePooler = /\.pooler\.supabase\.com$/i.test(host);

  const metadata: SafeConnectionMetadata = {
    sourceEnvVar,
    protocol: parsedUrl.protocol,
    host: host || null,
    port: Number.isInteger(portNum) ? portNum : null,
    database: database || null,
    username: username || null,
    isSupabasePooler,
    sslEnabled,
    sslModeParam,
    hasCustomCa,
  };

  if (!host) {
    return {
      valid: false,
      code: 'MISSING_HOST',
      error: `${sourceEnvVar} is missing a database hostname.`,
      hint: `Check that '@' separates credentials from the host (if your password contains '@', encode it as '%40').`,
      warnings,
      metadata,
    };
  }

  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return {
      valid: false,
      code: 'INVALID_PORT',
      error: `${sourceEnvVar} has an invalid port.`,
      hint: `Specify a valid TCP port (e.g. 5432 for Session Pooler).`,
      warnings,
      metadata,
    };
  }

  if (!username) {
    return {
      valid: false,
      code: 'MISSING_USERNAME',
      error: `${sourceEnvVar} is missing a PostgreSQL username.`,
      hint: isSupabasePooler
        ? `Supabase Session Pooler requires '<role>.<project_ref>' (e.g. 'nova_app.<project_ref>').`
        : `Specify a restricted NOBYPASSRLS database role in ${sourceEnvVar}.`,
      warnings,
      metadata,
    };
  }

  if (!database) {
    return {
      valid: false,
      code: 'MISSING_DATABASE',
      error: `${sourceEnvVar} is missing a target database name in the URL path.`,
      hint: `Append '/postgres' (or your target database name) to the connection URI.`,
      warnings,
      metadata,
    };
  }

  if (
    sslEnabled &&
    (sslModeParam === 'disable' || sslModeParam === 'no-verify' || sslParam === 'false' || sslParam === '0')
  ) {
    return {
      valid: false,
      code: 'INSECURE_SSL_OVERRIDE',
      error: `${sourceEnvVar} attempts to weaken or disable TLS (${sslModeParam ? `sslmode=${sslModeParam}` : `ssl=${sslParam}`}) while DATABASE_SSL=true.`,
      hint: `Remove sslmode=disable/no-verify from ${sourceEnvVar} or use sslmode=verify-full / sslmode=require with strict certificate validation.`,
      warnings,
      metadata,
    };
  }

  // Strict environment separation: block accidental local/test connections to production Supabase hosts
  if (options?.enforceEnvSeparation && isProductionSupabaseHost(host) && effectiveEnv !== 'production') {
    const allowedInTest = effectiveEnv === 'test' && process.env.POSTGRES_TEST_ALLOW_REMOTE === 'true';
    const allowedInDev =
      effectiveEnv !== 'test' &&
      (options?.allowRemoteDev === true || process.env.ALLOW_REMOTE_DEV_POSTGRES === 'true');
    if (!allowedInTest && !allowedInDev) {
      return {
        valid: false,
        code: 'PRODUCTION_HOST_BLOCKED_IN_NON_PROD',
        error: `Refusing to connect to remote Supabase host '${host}' while NODE_ENV='${effectiveEnv}'. Local and test environments must use an isolated PostgreSQL instance.`,
        hint: `Use isolated local PostgreSQL (see docker-compose.pg-verify.yml and .env.local.example), or explicitly opt in with ALLOW_REMOTE_DEV_POSTGRES=true only if intentionally connecting to an isolated non-production remote database.`,
        warnings,
        metadata,
      };
    }
  }

  if (isSupabasePooler && !username.includes('.')) {
    warnings.push(
      `${sourceEnvVar} targets Supabase Pooler (${host}) with username '${username}' missing the '.<project_ref>' suffix (expected e.g. 'nova_app.<project_ref>').`
    );
  }

  if (isSupabasePooler && portNum === 6543) {
    warnings.push(
      `${sourceEnvVar} uses port 6543 (Transaction Pooler) instead of 5432 (Session Pooler); verify session-level settings compatibility.`
    );
  }

  return {
    valid: true,
    warnings,
    metadata,
    parsed: {
      host,
      port: portNum,
      database,
      user: username,
      password,
    },
  };
}

export function classifyPostgresError(error: unknown): ClassifiedPostgresError {
  if (error instanceof PostgresConfigError) {
    return { code: error.code, message: error.message, hint: error.hint };
  }

  const rawMsg = error instanceof Error ? error.message : String(error || 'Unknown PostgreSQL error');
  const safeMsg = redactPostgresCredentials(rawMsg);
  const pgCode = typeof (error as any)?.code === 'string' ? String((error as any).code) : undefined;

  if (/invalid url/i.test(safeMsg)) {
    return {
      code: 'INVALID_CONNECTION_URL',
      pgCode,
      message: 'PostgreSQL connection string failed URL parsing (Invalid URL).',
      hint: 'Verify DATABASE_APP_URL is a valid postgresql:// URI with percent-encoded password characters and no surrounding quotes.',
    };
  }

  if (
    /SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS|certificate|SSL/i.test(
      `${pgCode || ''} ${safeMsg}`
    )
  ) {
    const isSelfSignedChain = /SELF_SIGNED_CERT_IN_CHAIN/i.test(`${pgCode || ''} ${safeMsg}`);
    return {
      code: 'TLS_CERTIFICATE_ERROR',
      pgCode,
      message: `PostgreSQL TLS certificate validation failed: ${safeMsg}`,
      hint: isSelfSignedChain
        ? 'Supabase Session Pooler uses the Supabase Root CA (prod-ca-2021.crt). Keep DATABASE_SSL=true and mount/provide prod-ca-2021.crt via DATABASE_CA_CERT_PATH (e.g. /etc/secrets/prod-ca-2021.crt on Render or ./prod-ca-2021.crt locally), DATABASE_CA_CERT, or DATABASE_CA_CERT_BASE64. Note: NODE_EXTRA_CA_CERTS in .env is ignored by Node.js unless the file exists locally.'
        : 'Keep DATABASE_SSL=true and verify the PostgreSQL host certificate chain (provide the root CA PEM via DATABASE_CA_CERT, DATABASE_CA_CERT_BASE64, DATABASE_CA_CERT_PATH, or PGSSLROOTCERT).',
    };
  }

  if (/tenant or user not found/i.test(safeMsg)) {
    return {
      code: 'POOLER_TENANT_OR_USER_NOT_FOUND',
      pgCode,
      message: 'Supabase Pooler rejected the tenant or username (Tenant or user not found).',
      hint: 'Verify the pooler hostname region and ensure the username includes the project reference (<role>.<project_ref>).',
    };
  }

  if (pgCode === '28P01' || pgCode === '28000' || /password authentication failed/i.test(safeMsg)) {
    return {
      code: 'AUTH_FAILED',
      pgCode,
      message: 'PostgreSQL role authentication failed.',
      hint: 'Verify the role name and percent-encoded password in DATABASE_APP_URL.',
    };
  }

  if (/Refusing privileged PostgreSQL application role|violates restricted NOBYPASSRLS/i.test(safeMsg)) {
    return {
      code: 'ROLE_VIOLATION',
      pgCode,
      message: safeMsg,
      hint: 'Connect using a restricted NOBYPASSRLS role (nova_app for web server, nova_worker for background worker).',
    };
  }

  if (/timeout|ETIMEDOUT/i.test(`${pgCode || ''} ${safeMsg}`)) {
    return {
      code: 'CONNECTION_TIMEOUT',
      pgCode,
      message: `PostgreSQL connection timed out: ${safeMsg}`,
      hint: 'Check database pooler reachability, port 5432 access, and pool sizing (DATABASE_POOL_MAX).',
    };
  }

  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/i.test(`${pgCode || ''} ${safeMsg}`)) {
    return {
      code: 'NETWORK_UNREACHABLE',
      pgCode,
      message: `PostgreSQL host unreachable: ${safeMsg}`,
      hint: 'Verify the Session Pooler hostname and port in DATABASE_APP_URL.',
    };
  }

  return {
    code: 'DATABASE_ERROR',
    pgCode,
    message: safeMsg || 'PostgreSQL connection failed.',
  };
}

export function validateConfiguredAppConnection(preferWorker = false): PostgresConnectionValidationResult {
  const source = resolveAppConnectionSource(preferWorker);
  return validatePostgresConnectionString(source.value, source.sourceEnvVar, {
    requireSsl: isPostgresSslEnabled(),
    nodeEnv: config.nodeEnv,
    enforceEnvSeparation: true,
  });
}

function buildPoolConfig(
  rawConnectionString: string,
  sourceEnvVar: string,
  applicationName: string
): { poolConfig: PoolConfig; metadata: SafeConnectionMetadata } {
  const sslEnabled = isPostgresSslEnabled();
  const validation = validatePostgresConnectionString(rawConnectionString, sourceEnvVar, {
    requireSsl: sslEnabled,
    nodeEnv: config.nodeEnv,
    enforceEnvSeparation: true,
  });

  if (!validation.valid || !validation.parsed) {
    throw new PostgresConfigError(
      validation.code || 'INVALID_CONNECTION_URL',
      validation.error || `${sourceEnvVar} is invalid.`,
      validation.hint,
      validation.metadata
    );
  }

  let sslConfig: PoolConfig['ssl'] = undefined;
  if (sslEnabled) {
    const isSupabaseHost = validation.metadata.isSupabasePooler || /\.supabase\.co$/i.test(validation.parsed.host);
    const customCa = resolvePostgresTlsCaConfig({ isSupabaseHost });
    if (customCa.error) {
      throw new PostgresConfigError(
        'INVALID_TLS_CA_CONFIG',
        customCa.error,
        'Provide a valid PEM certificate in DATABASE_CA_CERT, DATABASE_CA_CERT_BASE64, DATABASE_CA_CERT_PATH, or PGSSLROOTCERT.',
        validation.metadata
      );
    }
    if (customCa.warning) {
      console.warn(`[Postgres TLS] ${customCa.warning}`);
    }
    // Preserve Node's full default root CA bundle (including --use-system-ca on Node 24+ when enabled)
    // alongside any custom CA (e.g. Supabase prod-ca-2021.crt) while strictly enforcing rejectUnauthorized: true.
    const baseRoots =
      typeof (tls as any).getCACertificates === 'function'
        ? ((tls as any).getCACertificates('default') as string[])
        : [...tls.rootCertificates];
    sslConfig =
      customCa.certificates.length > 0
        ? { rejectUnauthorized: true, ca: Array.from(new Set([...baseRoots, ...customCa.certificates])) }
        : { rejectUnauthorized: true };
  }

  for (const warning of validation.warnings) {
    console.warn(`[Postgres] Configuration warning: ${warning}`);
  }

  // Pass validated discrete connection parameters directly to pg.Pool so
  // pg-connection-string query parameters can never silently weaken or overwrite
  // strict TLS settings (rejectUnauthorized: true).
  const poolConfig: PoolConfig = {
    host: validation.parsed.host,
    port: validation.parsed.port,
    database: validation.parsed.database,
    user: validation.parsed.user,
    password: validation.parsed.password,
    max: config.postgres.poolMax,
    connectionTimeoutMillis: config.postgres.connectionTimeoutMs,
    idleTimeoutMillis: config.postgres.idleTimeoutMs,
    statement_timeout: config.postgres.statementTimeoutMs,
    application_name: applicationName,
    ssl: sslConfig,
  };

  return { poolConfig, metadata: validation.metadata };
}

function buildPool(rawConnectionString: string, sourceEnvVar: string, applicationName: string): Pool {
  const { poolConfig } = buildPoolConfig(rawConnectionString, sourceEnvVar, applicationName);
  const created = new Pool(poolConfig);
  created.on('error', error => safeError('idle client error', error));
  return created;
}

export function getPostgresPool(preferWorker = false): Pool {
  if (!isPostgresEnabled()) {
    throw new PostgresConfigError(
      'POSTGRES_DISABLED',
      'PostgreSQL is disabled. Set POSTGRES_ENABLED=true explicitly.'
    );
  }
  const source = resolveAppConnectionSource(preferWorker);
  if (!source.value) {
    throw new PostgresConfigError(
      'MISSING_CONNECTION_URL',
      'DATABASE_APP_URL or DATABASE_URL is required when PostgreSQL is enabled.',
      'Configure DATABASE_APP_URL with the restricted application role connection URI.'
    );
  }
  if (!pool) {
    pool = buildPool(source.value, source.sourceEnvVar, preferWorker ? 'viyaan-worker' : 'viyaan-app');
  }
  return pool;
}

export function getMigrationPool(): Pool {
  if (!isPostgresEnabled()) {
    throw new PostgresConfigError(
      'POSTGRES_DISABLED',
      'PostgreSQL is disabled. Set POSTGRES_ENABLED=true explicitly.'
    );
  }
  const source = resolveMigrationConnectionSource();
  if (!source.value) {
    throw new PostgresConfigError(
      'MISSING_CONNECTION_URL',
      'DATABASE_URL is required for PostgreSQL migrations.'
    );
  }
  if (!migrationPool) {
    migrationPool = buildPool(source.value, source.sourceEnvVar, 'viyaan-migrator');
  }
  return migrationPool;
}

export async function acquirePostgresClient(preferWorker = false): Promise<PoolClient> {
  if (shuttingDown) throw new Error('PostgreSQL pool is shutting down.');
  return getPostgresPool(preferWorker).connect();
}

export async function acquireMigrationClient(): Promise<PoolClient> {
  if (shuttingDown) throw new Error('PostgreSQL pool is shutting down.');
  return getMigrationPool().connect();
}

export async function verifyApplicationDatabaseRole(existingClient?: PoolClient): Promise<DatabaseRoleStatus> {
  const client = existingClient || (await acquirePostgresClient());
  try {
    const res = await client.query<{ role_name: string; is_superuser: boolean; bypass_rls: boolean }>(
      `SELECT current_user AS role_name, r.rolsuper AS is_superuser, r.rolbypassrls AS bypass_rls
       FROM pg_roles r
       WHERE r.rolname = current_user`
    );
    const row = res.rows[0];
    if (!row) throw new Error('Failed to inspect current PostgreSQL database role.');
    return {
      roleName: row.role_name,
      isSuperuser: Boolean(row.is_superuser),
      bypassRls: Boolean(row.bypass_rls),
      isRestricted: !row.is_superuser && !row.bypass_rls,
    };
  } finally {
    if (!existingClient) {
      client.release();
    }
  }
}

export async function assertRestrictedApplicationRole(existingClient?: PoolClient): Promise<DatabaseRoleStatus> {
  const status = await verifyApplicationDatabaseRole(existingClient);
  if (!status.isRestricted) {
    throw new PostgresConfigError(
      'ROLE_VIOLATION',
      `Refusing privileged PostgreSQL application role '${status.roleName}' (superuser=${status.isSuperuser}, bypassrls=${status.bypassRls}). Connect using a restricted NOBYPASSRLS role.`
    );
  }
  return status;
}

export async function closePostgresPool(): Promise<void> {
  shuttingDown = true;
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
  if (migrationPool) {
    const currentMigration = migrationPool;
    migrationPool = null;
    await currentMigration.end();
  }
}

export function installPostgresShutdownHandlers() {
  if (shutdownHandlersInstalled) return;
  shutdownHandlersInstalled = true;
  const close = () => {
    closePostgresPool().catch(error => safeError('shutdown failure', error));
  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}

export function postgresPoolStats() {
  return pool ? { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount } : { total: 0, idle: 0, waiting: 0 };
}

export async function resetPostgresPoolForTests() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
  if (migrationPool) {
    const currentMigration = migrationPool;
    migrationPool = null;
    await currentMigration.end();
  }
  shuttingDown = false;
  shutdownHandlersInstalled = false;
}
