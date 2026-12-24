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
  const nodeEnv = String(config.nodeEnv || process.env.NODE_ENV || 'development').toLowerCase();
  return nodeEnv === 'production' || process.env.ALLOW_REMOTE_DEV_SUPABASE === 'true';
}

// Helper to get effective Supabase URL (supports both legacy and new env key names)
function getEffectiveUrl(): string {
  return config.supabaseUrl 
    || process.env.SUPABASE_URL 
    || '';
}

// Helper to get effective anon key (supports both SUPABASE_ANON_KEY and SUPABASE_PUBLISHABLE_KEY)
function getEffectiveAnonKey(): string {
  return config.supabaseAnonKey 
    || process.env.SUPABASE_ANON_KEY
    || process.env.SUPABASE_PUBLISHABLE_KEY 
    || '';
}

// Helper to get effective service role key (supports both SUPABASE_SERVICE_ROLE_KEY and SUPABASE_SECRET_KEY)
function getEffectiveServiceKey(): string {
  return config.supabaseServiceRoleKey 
    || process.env.SUPABASE_SERVICE_ROLE_KEY
    || process.env.SUPABASE_SECRET_KEY 
    || '';
}

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseRuntimeAllowed()) return null;
  const url = getEffectiveUrl();
  const anonKey = getEffectiveAnonKey();
  if (!url || !anonKey) {
    return null;
  }
  if (!supabaseClient) {
    supabaseClient = createClient(url, anonKey);
  }
  return supabaseClient;
}

export function getSupabaseAdmin(): SupabaseClient | null {
  if (!isSupabaseRuntimeAllowed()) return null;
  const url = getEffectiveUrl();
  const serviceKey = getEffectiveServiceKey();
  if (!url || !serviceKey) {
    return null;
  }
  if (!supabaseAdminClient) {
    supabaseAdminClient = createClient(url, serviceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false
      }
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
