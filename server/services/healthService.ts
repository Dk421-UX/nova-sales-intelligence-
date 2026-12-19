import { getDb } from '../db/database.ts';
import { getPostgresHealth, isPostgresEnabled } from '../db/postgres/index.ts';
import { getSupabase, getSupabaseAdmin, isSupabaseConfigured } from '../db/supabaseClient.ts';
import { checkStorageHealth } from './storageService.ts';
import { isMasterEncryptionKeyConfigured } from './communications/providers/credentialVault.ts';
import { config } from '../config.ts';

export interface HealthReport {
  status: 'healthy' | 'degraded' | 'error';
  timestamp: string;
  database: {
    provider: 'POSTGRESQL' | 'SUPABASE' | 'SQLITE';
    connected: boolean;
    error?: string;
    supabaseConfigured: boolean;
    supabaseReachable: boolean;
    supabaseTablesReady: boolean;
    schemaHealthy: boolean;
    sqliteProductionFallback: boolean;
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
  };
  ai: {
    provider: string;
    model: string;
    configured: boolean;
    status: 'online' | 'unconfigured' | 'fallback';
  };
  communications: {
    masterEncryptionKeyConfigured: boolean;
    executionWorkerMode: 'on_demand_tick';
  };
  officialWebsite: {
    url: string;
    configured: boolean;
    brandingReady: boolean;
  };
}

export async function getSystemHealth(): Promise<HealthReport> {
  if (isPostgresEnabled()) {
    const pgHealth = await getPostgresHealth();
    const storageHealth = await checkStorageHealth();
    const aiConfigured = Boolean(config.aiApiKey);
    return {
      status: pgHealth.healthy ? 'healthy' : 'error',
      timestamp: new Date().toISOString(),
      database: {
        provider: 'POSTGRESQL',
        connected: pgHealth.healthy,
        error: pgHealth.error,
        supabaseConfigured: isSupabaseConfigured(),
        supabaseReachable: false,
        supabaseTablesReady: pgHealth.healthy,
        schemaHealthy: pgHealth.healthy,
        sqliteProductionFallback: false,
      },
      storage: storageHealth,
      inventory: {
        projectCount: 0,
        publishedPropertyCount: 0,
        totalPropertiesInDatabase: 0,
      },
      ai: {
        provider: 'Groq',
        model: config.aiModel,
        configured: aiConfigured,
        status: aiConfigured ? 'online' : 'fallback',
      },
      communications: {
        masterEncryptionKeyConfigured: isMasterEncryptionKeyConfigured(),
        executionWorkerMode: 'on_demand_tick',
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
      sqliteProductionFallback: sqliteFallbackInProd
    },
    storage: storageHealth,
    inventory: {
      projectCount,
      publishedPropertyCount,
      totalPropertiesInDatabase
    },
    ai: {
      provider: 'Groq',
      model: config.aiModel,
      configured: aiConfigured,
      status: aiConfigured ? 'online' : 'fallback'
    },
    communications: {
      masterEncryptionKeyConfigured: isMasterEncryptionKeyConfigured(),
      executionWorkerMode: 'on_demand_tick',
    },
    officialWebsite: {
      url: config.officialWebsiteUrl,
      configured: Boolean(config.officialWebsiteUrl),
      brandingReady: true
    }
  };
}

