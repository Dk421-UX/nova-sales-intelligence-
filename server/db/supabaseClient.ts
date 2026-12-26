import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { config } from '../config.ts';

let supabaseClient: SupabaseClient | null = null;
let supabaseAdminClient: SupabaseClient | null = null;

/**
 * Supabase is a production provider. Local/test processes must not hydrate or
 * write against it merely because a developer's environment contains cloud
 * credentials. Remote non-production use requires an explicit opt-in.
 */
function isSupabaseRuntimeAllowed(): boolean {
  const nodeEnv = String(process.env.NODE_ENV || config.nodeEnv || 'development').toLowerCase();
  return nodeEnv === 'production' || process.env.ALLOW_REMOTE_DEV_SUPABASE === 'true';
}

function cleanEnvValue(raw: string | undefined | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  // Strip accidental surrounding single or double quotes pasted into cloud dashboards (e.g. Render)
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getRawUrl(): string {
  return String(process.env.SUPABASE_URL !== undefined ? process.env.SUPABASE_URL : config.supabaseUrl || '');
}

// Helper to get effective Supabase URL (supports both legacy and new env key names, sanitized)
function getEffectiveUrl(): string {
  return cleanEnvValue(getRawUrl()).replace(/\/+$/, '');
}

// Helper to get effective anon key (supports both SUPABASE_ANON_KEY and SUPABASE_PUBLISHABLE_KEY)
function getEffectiveAnonKey(): string {
  const envVal =
    process.env.SUPABASE_ANON_KEY !== undefined
      ? process.env.SUPABASE_ANON_KEY
      : process.env.SUPABASE_PUBLISHABLE_KEY !== undefined
        ? process.env.SUPABASE_PUBLISHABLE_KEY
        : config.supabaseAnonKey;
  return cleanEnvValue(envVal || '');
}

// Helper to get effective service role key (supports both SUPABASE_SERVICE_ROLE_KEY and SUPABASE_SECRET_KEY)
function getEffectiveServiceKey(): string {
  const envVal =
    process.env.SUPABASE_SERVICE_ROLE_KEY !== undefined
      ? process.env.SUPABASE_SERVICE_ROLE_KEY
      : process.env.SUPABASE_SECRET_KEY !== undefined
        ? process.env.SUPABASE_SECRET_KEY
        : config.supabaseServiceRoleKey;
  return cleanEnvValue(envVal || '');
}

export interface SupabaseConfigDiagnostic {
  runtimeAllowed: boolean;
  configured: boolean;
  hasUrl: boolean;
  hasServiceKey: boolean;
  hasAnonKey: boolean;
  hasSurroundingQuotes: boolean;
  validUrl: boolean;
  isHttps: boolean;
  hostname: string | null;
  storageProjectRef: string | null;
  databaseProjectRef: string | null;
  projectRefMismatch: boolean;
  diagnosticCode:
    | 'OK'
    | 'RUNTIME_BLOCKED_NON_PROD'
    | 'MISSING_URL'
    | 'MISSING_KEYS'
    | 'INVALID_URL_FORMAT'
    | 'NON_HTTPS_URL'
    | 'UNEXPECTED_DATABASE_HOST'
    | 'PROJECT_REF_MISMATCH';
  diagnosticMessage: string | null;
}

/**
 * Extracts ONLY the non-secret Supabase project ref (e.g. `abcdefghijklmno`) from a
 * PostgreSQL connection URL if it points to Supabase (`postgres.<ref>@*.pooler.supabase.com`
 * or `db.<ref>.supabase.co`). Never returns passwords, usernames, or connection strings.
 */
export function extractSupabaseProjectRefFromPostgresUrl(pgUrlRaw: string | undefined | null): string | null {
  const cleaned = cleanEnvValue(pgUrlRaw);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase();
    const dbHostMatch = host.match(/^db\.([a-z0-9]{10,32})\.supabase\.co$/i);
    if (dbHostMatch) return dbHostMatch[1].toLowerCase();
    if (host.endsWith('.pooler.supabase.com')) {
      const user = decodeURIComponent(parsed.username || '');
      const dotIdx = user.indexOf('.');
      if (dotIdx > 0) {
        const ref = user.slice(dotIdx + 1).trim().toLowerCase();
        if (/^[a-z0-9]{10,32}$/.test(ref)) return ref;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function extractSupabaseProjectRefFromApiHost(hostname: string | null | undefined): string | null {
  if (!hostname) return null;
  const m = String(hostname).trim().toLowerCase().match(/^([a-z0-9]{10,32})\.supabase\.co$/);
  return m ? m[1] : null;
}

/**
 * Unwraps nested @supabase/storage-js (`originalError`) and Node.js undici (`cause`)
 * errors into a secret-free diagnostic code and actionable message.
 */
export function classifySupabaseStorageError(
  err: any,
  hostname?: string | null
): { code: string; message: string; causeCode: string | null } {
  const original = err?.originalError || null;
  const cause = original?.cause || err?.cause || original || null;
  const causeCode = String(cause?.code || original?.code || err?.code || '').trim() || null;
  const rawMsg = String(err?.message || 'Supabase Storage request failed');
  const causeMsg = String(cause?.message || original?.message || '');
  const statusCode = Number(err?.statusCode || err?.status || original?.statusCode || original?.status || 0);
  const combined = `${rawMsg} ${causeCode || ''} ${causeMsg} ${statusCode || ''}`.trim();
  const hostSuffix = hostname ? ` (${hostname})` : '';

  if (/ENOTFOUND|EAI_AGAIN/i.test(combined)) {
    return {
      code: 'DNS_LOOKUP_FAILED',
      causeCode: causeCode || 'ENOTFOUND',
      message: `DNS resolution failed for Supabase Storage host${hostSuffix} (${causeCode || 'ENOTFOUND'}). Verify SUPABASE_URL points to your active Supabase project (https://<project-ref>.supabase.co) and matches your active database project.`,
    };
  }
  if (/SELF_SIGNED|CERT_|UNABLE_TO_VERIFY|ERR_TLS/i.test(combined)) {
    return {
      code: 'TLS_CERTIFICATE_ERROR',
      causeCode: causeCode || 'TLS_ERROR',
      message: `TLS certificate verification failed connecting to Supabase Storage${hostSuffix} (${causeCode || 'TLS'}).`,
    };
  }
  if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|TimeoutError|AbortError/i.test(combined)) {
    return {
      code: 'NETWORK_UNREACHABLE',
      causeCode: causeCode || 'TIMEOUT',
      message: `Network connection to Supabase Storage${hostSuffix} timed out or was refused (${causeCode || 'TIMEOUT'}).`,
    };
  }
  if (statusCode === 401 || statusCode === 403 || /\b401\b|\b403\b|invalid jwt|unauthorized|forbidden|signature verification failed/i.test(combined)) {
    return {
      code: 'AUTH_REJECTED',
      causeCode: causeCode || (statusCode ? `HTTP_${statusCode}` : 'AUTH_REJECTED'),
      message: `Supabase Storage rejected credentials${hostSuffix}. Verify SUPABASE_SERVICE_ROLE_KEY belongs to the same Supabase project as SUPABASE_URL.`,
    };
  }
  if (/bucket.*not found|does not exist/i.test(combined)) {
    return {
      code: 'BUCKET_NOT_FOUND',
      causeCode: causeCode || 'BUCKET_NOT_FOUND',
      message: `Supabase Storage bucket not found${hostSuffix}. Ensure required buckets exist and service role has storage admin permissions.`,
    };
  }
  return {
    code: causeCode ? `STORAGE_${causeCode.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}` : 'STORAGE_FETCH_FAILED',
    causeCode,
    message: causeCode ? `${rawMsg} (${causeCode})` : rawMsg,
  };
}

const SUPABASE_FETCH_TIMEOUT_MS = Math.max(5000, Number(process.env.SUPABASE_FETCH_TIMEOUT_MS || 15_000));

function createDiagnosticSupabaseFetch(expectedHostname: string): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Supabase Storage request timed out')), SUPABASE_FETCH_TIMEOUT_MS);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();

    const upstreamSignal = init?.signal;
    const onUpstreamAbort = () => controller.abort(upstreamSignal?.reason);
    if (upstreamSignal) {
      if (upstreamSignal.aborted) controller.abort(upstreamSignal.reason);
      else upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true });
    }

    try {
      return await fetch(input, { ...init, signal: controller.signal });
    } catch (err: any) {
      const classified = classifySupabaseStorageError(err, expectedHostname);
      let safePath = '/';
      try {
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        safePath = new URL(rawUrl).pathname;
      } catch {}
      console.error('[SupabaseStorage] Network failure', {
        diagnosticCode: classified.code,
        causeCode: classified.causeCode,
        hostname: expectedHostname,
        path: safePath,
        method: init?.method || 'GET',
      });
      throw err;
    } finally {
      clearTimeout(timer);
      if (upstreamSignal) upstreamSignal.removeEventListener('abort', onUpstreamAbort);
    }
  };
}

/**
 * Secret-free configuration diagnostic for SUPABASE_URL and credential presence.
 * Never returns keys, tokens, or raw secrets.
 */
export function diagnoseSupabaseConfiguration(): SupabaseConfigDiagnostic {
  const runtimeAllowed = isSupabaseRuntimeAllowed();
  const rawUrl = getRawUrl();
  const trimmedRaw = rawUrl.trim();
  const hasSurroundingQuotes =
    (trimmedRaw.startsWith('"') && trimmedRaw.endsWith('"')) ||
    (trimmedRaw.startsWith("'") && trimmedRaw.endsWith("'"));
  const url = getEffectiveUrl();
  const hasUrl = Boolean(url);
  const hasServiceKey = Boolean(getEffectiveServiceKey());
  const hasAnonKey = Boolean(getEffectiveAnonKey());
  const databaseProjectRef =
    extractSupabaseProjectRefFromPostgresUrl(process.env.DATABASE_APP_URL) ||
    extractSupabaseProjectRefFromPostgresUrl(process.env.DATABASE_URL) ||
    extractSupabaseProjectRefFromPostgresUrl(config.postgres.appDatabaseUrl) ||
    extractSupabaseProjectRefFromPostgresUrl(config.postgres.databaseUrl) ||
    null;

  if (!runtimeAllowed) {
    return {
      runtimeAllowed: false,
      configured: false,
      hasUrl,
      hasServiceKey,
      hasAnonKey,
      hasSurroundingQuotes,
      validUrl: false,
      isHttps: false,
      hostname: null,
      storageProjectRef: null,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'RUNTIME_BLOCKED_NON_PROD',
      diagnosticMessage: 'Supabase client is disabled in non-production runtime.',
    };
  }
  if (!hasUrl) {
    return {
      runtimeAllowed: true,
      configured: false,
      hasUrl: false,
      hasServiceKey,
      hasAnonKey,
      hasSurroundingQuotes,
      validUrl: false,
      isHttps: false,
      hostname: null,
      storageProjectRef: null,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'MISSING_URL',
      diagnosticMessage: 'SUPABASE_URL is not configured.',
    };
  }
  if (!hasServiceKey && !hasAnonKey) {
    return {
      runtimeAllowed: true,
      configured: false,
      hasUrl: true,
      hasServiceKey: false,
      hasAnonKey: false,
      hasSurroundingQuotes,
      validUrl: false,
      isHttps: false,
      hostname: null,
      storageProjectRef: null,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'MISSING_KEYS',
      diagnosticMessage: 'Neither SUPABASE_SERVICE_ROLE_KEY nor SUPABASE_ANON_KEY is configured.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      runtimeAllowed: true,
      configured: true,
      hasUrl: true,
      hasServiceKey,
      hasAnonKey,
      hasSurroundingQuotes,
      validUrl: false,
      isHttps: false,
      hostname: null,
      storageProjectRef: null,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'INVALID_URL_FORMAT',
      diagnosticMessage:
        'SUPABASE_URL is not a valid URL. Expected https://<project-ref>.supabase.co (without quotes or trailing paths).',
    };
  }

  const isHttps = parsed.protocol === 'https:';
  const hostname = parsed.hostname.toLowerCase();
  const storageProjectRef = extractSupabaseProjectRefFromApiHost(hostname);
  if (!isHttps) {
    return {
      runtimeAllowed: true,
      configured: true,
      hasUrl: true,
      hasServiceKey,
      hasAnonKey,
      hasSurroundingQuotes,
      validUrl: true,
      isHttps: false,
      hostname,
      storageProjectRef,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'NON_HTTPS_URL',
      diagnosticMessage: `SUPABASE_URL must use https:// (got ${parsed.protocol}).`,
    };
  }
  if (hostname.includes('pooler.supabase.com') || hostname.startsWith('db.')) {
    return {
      runtimeAllowed: true,
      configured: true,
      hasUrl: true,
      hasServiceKey,
      hasAnonKey,
      hasSurroundingQuotes,
      validUrl: true,
      isHttps: true,
      hostname,
      storageProjectRef,
      databaseProjectRef,
      projectRefMismatch: false,
      diagnosticCode: 'UNEXPECTED_DATABASE_HOST',
      diagnosticMessage:
        `SUPABASE_URL points to a PostgreSQL host (${hostname}) instead of the Supabase REST/Storage URL (https://<project-ref>.supabase.co).`,
    };
  }

  const projectRefMismatch = Boolean(
    storageProjectRef && databaseProjectRef && storageProjectRef !== databaseProjectRef
  );

  return {
    runtimeAllowed: true,
    configured: true,
    hasUrl: true,
    hasServiceKey,
    hasAnonKey,
    hasSurroundingQuotes,
    validUrl: true,
    isHttps: true,
    hostname,
    storageProjectRef,
    databaseProjectRef,
    projectRefMismatch,
    diagnosticCode: projectRefMismatch ? 'PROJECT_REF_MISMATCH' : 'OK',
    diagnosticMessage: projectRefMismatch
      ? `SUPABASE_URL project ref ('${storageProjectRef}') does not match active PostgreSQL Supabase project ref ('${databaseProjectRef}'). Update SUPABASE_URL to 'https://${databaseProjectRef}.supabase.co' and set its matching SUPABASE_SERVICE_ROLE_KEY in Render.`
      : hasSurroundingQuotes
        ? 'SUPABASE_URL had surrounding quotes that were stripped automatically; remove quotes in Render env vars.'
        : null,
  };
}

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseRuntimeAllowed()) return null;
  const diag = diagnoseSupabaseConfiguration();
  const url = getEffectiveUrl();
  const anonKey = getEffectiveAnonKey();
  if (!url || !anonKey || !diag.validUrl) {
    return null;
  }
  if (!supabaseClient) {
    supabaseClient = createClient(url, anonKey, {
      global: { fetch: createDiagnosticSupabaseFetch(diag.hostname || 'supabase.co') },
    });
  }
  return supabaseClient;
}

export function getSupabaseAdmin(): SupabaseClient | null {
  if (!isSupabaseRuntimeAllowed()) return null;
  const diag = diagnoseSupabaseConfiguration();
  const url = getEffectiveUrl();
  const serviceKey = getEffectiveServiceKey();
  if (!url || !serviceKey || !diag.validUrl) {
    return null;
  }
  if (!supabaseAdminClient) {
    supabaseAdminClient = createClient(url, serviceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
      global: { fetch: createDiagnosticSupabaseFetch(diag.hostname || 'supabase.co') },
    });
  }
  return supabaseAdminClient;
}

export function isSupabaseConfigured(): boolean {
  if (!isSupabaseRuntimeAllowed()) return false;
  const url = getEffectiveUrl();
  const anonKey = getEffectiveAnonKey();
  const serviceKey = getEffectiveServiceKey();
  return Boolean(url && (anonKey || serviceKey));
}
