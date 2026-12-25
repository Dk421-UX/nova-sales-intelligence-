import { getDb } from '../db/database.ts';
import { getPostgresHealth, isPostgresEnabled } from '../db/postgres/index.ts';
import { getSupabase, getSupabaseAdmin, isSupabaseConfigured } from '../db/supabaseClient.ts';
import { checkStorageHealth } from './storageService.ts';
import { isMasterEncryptionKeyConfigured } from './communications/providers/credentialVault.ts';
import { getWorkerHealthMetricsAsync, isInProcessCommWorkerRunning } from '../workers/commWorker.ts';
import { config } from '../config.ts';

export interface HealthReport {
  status: 'healthy' | 'degraded' | 'error';
  timestamp: string;
  database: {
    provider: 'POSTGRESQL' | 'SUPABASE' | 'SQLITE';
    connected: boolean;
    diagnosticCode?: string;
    error?: string;
    supabaseConfigured: boolean;
    supabaseReachable: boolean;
    supabaseTablesReady: boolean;
    schemaHealthy: boolean;
    sqliteProductionFallback: boolean;
    ephemeralSaasSqliteRisk?: boolean;
    persistenceSummary?: string;
  };
  storage: {
    configured: boolean;
    healthy: boolean;
    bucket: string;
    error?: string;
  };
  inventory: {
    projectCount: number;
    publishedPropertyCount: number;
    totalPropertiesInDatabase: number;
    scope?: 'TENANT_ISOLATED_RLS' | 'GLOBAL_LEGACY';
  };
  ai: {
    provider: string;
    model: string;
    configured: boolean;
    status: 'online' | 'unconfigured' | 'fallback';
  };
  communications: {
    masterEncryptionKeyConfigured: boolean;
    executionWorkerMode: 'on_demand_tick' | 'in_process_durable' | 'external_durable_worker';
    activeWorkers: number;
  };
  officialWebsite: {
    url: string;
    configured: boolean;
    brandingReady: boolean;
  };
}

export async function getSystemHealth(): Promise<HealthReport> {
  if (isPostgresEnabled()) {
    const pgHealth = await getPostgresHealth({ bypassCache: true });
    const storageHealth = await checkStorageHealth();
    const workerMetrics = pgHealth.healthy ? await getWorkerHealthMetricsAsync().catch(() => null) : null;
    const activeWorkers = (workerMetrics?.workers || []).filter(w => w.status === 'RUNNING').length;
    const aiConfigured = Boolean(config.aiApiKey);
    const inProcessWorker = isInProcessCommWorkerRunning() || process.env.ENABLE_IN_PROCESS_COMM_WORKER === 'true';
    return {
      // PostgreSQL is mandatory for the service; storage is an optional
      // readiness dependency but is required for uploads/reports. Keep the
      // service distinguishable from an outage while making degraded storage
      // visible to monitoring instead of reporting an unconditional healthy.
      status: !pgHealth.healthy ? 'error' : storageHealth.healthy ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      database: {
        provider: 'POSTGRESQL',
        connected: pgHealth.healthy,
        diagnosticCode: pgHealth.diagnosticCode,
        error: pgHealth.healthy ? undefined : (config.nodeEnv === 'production' ? pgHealth.diagnosticCode || 'DATABASE_ERROR' : pgHealth.error),
        supabaseConfigured: isSupabaseConfigured(),
        supabaseReachable: false,
        supabaseTablesReady: pgHealth.healthy,
        schemaHealthy: pgHealth.healthy,
        sqliteProductionFallback: false,
        ephemeralSaasSqliteRisk: false,
        persistenceSummary: 'Direct PostgreSQL with FORCE ROW LEVEL SECURITY across all tenant domains.',
      },
      storage: storageHealth,
      inventory: {
        projectCount: 0,
        publishedPropertyCount: 0,
        totalPropertiesInDatabase: 0,
        scope: 'TENANT_ISOLATED_RLS',
      },
      ai: {
        provider: 'Groq',
        model: config.aiModel,
        configured: aiConfigured,
        status: aiConfigured ? 'online' : 'fallback',
      },
      communications: {
        masterEncryptionKeyConfigured: isMasterEncryptionKeyConfigured(),
        executionWorkerMode: inProcessWorker ? 'in_process_durable' : activeWorkers > 0 ? 'external_durable_worker' : 'on_demand_tick',
        activeWorkers,
      },
      officialWebsite: {
        url: config.officialWebsiteUrl,
        configured: Boolean(config.officialWebsiteUrl),
        brandingReady: true,
      },
    };
  }

  const db = getDb();
  let dbConnected = true;
  let dbError: string | undefined;

  let projectCount = 0;
  let publishedPropertyCount = 0;
  let totalPropertiesInDatabase = 0;

  try {
    const projRow = db.prepare('SELECT COUNT(*) as count FROM projects').get() as any;
    projectCount = projRow?.count || 0;

    const pubRow = db.prepare('SELECT COUNT(*) as count FROM properties WHERE is_published = 1 AND is_archived = 0 AND is_superseded = 0').get() as any;
    publishedPropertyCount = pubRow?.count || 0;

    const allPropRow = db.prepare('SELECT COUNT(*) as count FROM properties').get() as any;
    totalPropertiesInDatabase = allPropRow?.count || 0;
  } catch (err: any) {
    dbConnected = false;
    dbError = err.message;
  }

  // Check Supabase reachability & schema
  let supabaseReachable = false;
  let supabaseTablesReady = false;
  const supaClient = getSupabaseAdmin() || getSupabase();

  if (supaClient) {
    try {
      const { data, error } = await supaClient.from('projects').select('id').limit(1);
      if (!error) {
        supabaseReachable = true;
        supabaseTablesReady = true;
      } else if (error.code === 'PGRST205' || error.message.includes('Could not find the table')) {
        supabaseReachable = true;
        supabaseTablesReady = false;
      }
    } catch (e) {
      supabaseReachable = false;
    }
  }

  const storageHealth = await checkStorageHealth();
  const isProd = config.nodeEnv === 'production';
  const isSupabaseActive = isSupabaseConfigured() && supabaseTablesReady;

  // In production, if Supabase is not connected or tables not ready, state is error
  const sqliteFallbackInProd = isProd && !isSupabaseActive;
  const isHealthy = dbConnected && (isProd ? (isSupabaseActive && storageHealth.healthy) : true);

  const aiConfigured = Boolean(config.aiApiKey);

  const workerMetrics = await getWorkerHealthMetricsAsync().catch(() => null);
  const activeWorkers = (workerMetrics?.workers || []).filter(w => w.status === 'RUNNING').length;
  const inProcessWorker = isInProcessCommWorkerRunning() || process.env.ENABLE_IN_PROCESS_COMM_WORKER === 'true';

  return {
    status: isHealthy ? (publishedPropertyCount > 0 ? 'healthy' : 'degraded') : 'error',
    timestamp: new Date().toISOString(),
    database: {
      provider: isSupabaseActive ? 'SUPABASE' : 'SQLITE',
      connected: dbConnected && (isProd ? supabaseReachable : true),
      error: dbError,
      supabaseConfigured: isSupabaseConfigured(),
      supabaseReachable,
      supabaseTablesReady,
      schemaHealthy: supabaseTablesReady,
      sqliteProductionFallback: sqliteFallbackInProd,
      ephemeralSaasSqliteRisk: isProd,
      persistenceSummary: isProd
        ? 'Legacy Nova tables hydrate/sync via Supabase; multi-tenant SaaS tables require approved POSTGRES_ENABLED=true cutover for durable cloud persistence.'
        : 'Local SQLite development mode.',
    },
    storage: storageHealth,
    inventory: {
      projectCount,
      publishedPropertyCount,
      totalPropertiesInDatabase,
      scope: 'GLOBAL_LEGACY',
    },
    ai: {
      provider: 'Groq',
      model: config.aiModel,
      configured: aiConfigured,
      status: aiConfigured ? 'online' : 'fallback'
    },
    communications: {
      masterEncryptionKeyConfigured: isMasterEncryptionKeyConfigured(),
      executionWorkerMode: inProcessWorker ? 'in_process_durable' : activeWorkers > 0 ? 'external_durable_worker' : 'on_demand_tick',
      activeWorkers,
    },
    officialWebsite: {
      url: config.officialWebsiteUrl,
      configured: Boolean(config.officialWebsiteUrl),
      brandingReady: true
    }
  };
}

