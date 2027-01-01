import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { parseConfiguredCorsOrigins } from './utils/corsPolicy.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NOW_REGION);
const defaultDbPath = isServerless 
  ? path.join('/tmp', 'nova_explorer.db') 
  : path.join(rootDir, 'nova_explorer.db');
const defaultUploadsDir = isServerless 
  ? path.join('/tmp', 'uploads') 
  : path.join(rootDir, 'uploads');
const databaseUrl = process.env.DATABASE_URL || '';
const postgresEnabled = process.env.POSTGRES_ENABLED === 'true';
const nodeEnv = process.env.NODE_ENV || 'development';
const configuredPublicUrl = process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || process.env.VIYAAN_DOMAIN || '';
const normalizedPublicAppUrl = configuredPublicUrl
  ? (/^https?:\/\//i.test(configuredPublicUrl) ? configuredPublicUrl : `https://${configuredPublicUrl}`).replace(/\/+$/, '')
  : '';
const parsedCors = parseConfiguredCorsOrigins(
  process.env.CORS_ALLOWED_ORIGINS || '',
  normalizedPublicAppUrl,
  nodeEnv === 'production'
);
const positiveInt = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
export const parseTrustProxyHops = (value: string | undefined, isProduction = false): number => {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) {
    // Behind Render / Vercel reverse proxies in production, defaulting to 1 trusted hop
    // ensures Express req.ip resolves the real client IP instead of collapsing all users
    // onto the reverse proxy's internal IP (which triggers global HTTP 429s).
    return isProduction ? 1 : 0;
  }
  if (raw === 'false' || raw === '0') return 0;
  if (raw === 'true') return 1;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, 5) : 0;
};
const trustProxyHops = parseTrustProxyHops(
  process.env.TRUST_PROXY !== undefined ? process.env.TRUST_PROXY : process.env.TRUST_PROXY_HOPS,
  nodeEnv === 'production'
);

export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  // Test mode has an explicit non-production key so isolated tests do not weaken deploys.
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'test' ? 'test-only-jwt-secret-not-for-production-0123456789' : ''),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  accessTokenExpiresIn: process.env.ACCESS_TOKEN_EXPIRES_IN || '15m',
  refreshTokenTtlDays: positiveInt(process.env.REFRESH_TOKEN_TTL_DAYS, 14),
  dbPath: process.env.DB_PATH || defaultDbPath,
  uploadsDir: defaultUploadsDir,
  nodeEnv,
  isServerless,
  corsOrigins: parsedCors.allowedOrigins,
  corsInvalidOrigins: parsedCors.invalidEntries,
  trustProxy: trustProxyHops > 0,
  trustProxyHops,
  // Customer-facing links must have an explicit public origin in production.
  publicAppUrl: normalizedPublicAppUrl,
  postgres: {
    enabled: postgresEnabled,
    databaseUrl,
    appDatabaseUrl: process.env.DATABASE_APP_URL || '',
    enforceRestrictedRole: process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE === 'true',
    poolMax: positiveInt(process.env.DATABASE_POOL_MAX, 10),
    connectionTimeoutMs: positiveInt(process.env.DATABASE_CONNECTION_TIMEOUT, 10000),
    idleTimeoutMs: positiveInt(process.env.DATABASE_IDLE_TIMEOUT, 10000),
    statementTimeoutMs: positiveInt(process.env.DATABASE_STATEMENT_TIMEOUT, 15000),
    ssl: process.env.DATABASE_SSL === 'true'
  },
  
  // Supabase PostgreSQL & Cloud Configuration
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '',

  // Runtime Customer-Facing AI (Groq Llama 3.3 70B & Grok)
  aiApiKey: process.env.GROQ_API_KEY || process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
  aiApiUrl: process.env.GROQ_API_URL || (process.env.GROK_API_URL ? process.env.GROK_API_URL : 'https://api.groq.com/openai/v1'),
  aiModel: process.env.GROQ_MODEL || process.env.GROK_MODEL || 'llama-3.3-70b-versatile',

  // Tenant Adapter Website Reference (configurable per deployment via PILOT_TENANT_WEBSITE_URL / NOVA_OFFICIAL_WEBSITE_URL)
  officialWebsiteUrl: process.env.PILOT_TENANT_WEBSITE_URL || process.env.NOVA_OFFICIAL_WEBSITE_URL || 'https://novalifespace.in',

  // Data Freshness Engine Thresholds (in Hours)
  freshness: {
    freshHours: 24,
    agingHours: 72,
  }
};
