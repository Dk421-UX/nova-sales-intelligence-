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
  diagnosticCode:
    | 'OK'
    | 'RUNTIME_BLOCKED_NON_PROD'
    | 'MISSING_URL'
    | 'MISSING_KEYS'
    | 'INVALID_URL_FORMAT'
    | 'NON_HTTPS_URL'
    | 'UNEXPECTED_DATABASE_HOST';
  diagnosticMessage: string | null;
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
      diagnosticCode: 'INVALID_URL_FORMAT',
      diagnosticMessage:
        'SUPABASE_URL is not a valid URL. Expected https://<project-ref>.supabase.co (without quotes or trailing paths).',
    };
  }

  const isHttps = parsed.protocol === 'https:';
  const hostname = parsed.hostname.toLowerCase();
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
      diagnosticCode: 'UNEXPECTED_DATABASE_HOST',
      diagnosticMessage:
        `SUPABASE_URL points to a PostgreSQL host (${hostname}) instead of the Supabase REST/Storage URL (https://<project-ref>.supabase.co).`,
    };
  }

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
    diagnosticCode: 'OK',
    diagnosticMessage: hasSurroundingQuotes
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
    supabaseClient = createClient(url, anonKey);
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
