import { config } from '../config.ts';

export interface EnvValidationResult {
  isValid: boolean;
  databaseProvider: 'postgresql' | 'supabase' | 'local-relational';
  configuredItems: {
    postgresEnabled: boolean;
    postgresAppConnection: boolean;
    postgresRestrictedRoleEnforced: boolean;
    supabaseUrl: boolean;
    supabaseAnonKey: boolean;
    supabaseServiceRoleKey: boolean;
    groqApiKey: boolean;
    officialWebsiteUrl: boolean;
  };
  warnings: string[];
  errors: string[];
}

export function validateEnvironment(): EnvValidationResult {
  const warnings: string[] = [];
  const errors: string[] = [];

  const hasSupabaseUrl = Boolean(config.supabaseUrl && config.supabaseUrl.startsWith('http'));
  const hasSupabaseAnon = Boolean(config.supabaseAnonKey);
  const hasSupabaseService = Boolean(config.supabaseServiceRoleKey);
  const hasGroqKey = Boolean(config.aiApiKey);
  const hasOfficialUrl = Boolean(config.officialWebsiteUrl);

  const isSupabaseFullyConfigured = hasSupabaseUrl && (hasSupabaseAnon || hasSupabaseService);
  const isProduction = config.nodeEnv === 'production';
  const postgresEnabled = config.postgres.enabled;
  const hasPostgresAppConnection = Boolean(config.postgres.appDatabaseUrl || config.postgres.databaseUrl);
  const restrictedRoleEnforced = Boolean(config.postgres.enforceRestrictedRole || config.postgres.appDatabaseUrl);

  if (!hasGroqKey) {
    warnings.push('GROQ_API_KEY is not configured. AI assistant will operate using verified deterministic rule-based tool execution.');
  }

  if (!hasOfficialUrl) {
    warnings.push('NOVA_OFFICIAL_WEBSITE_URL is not set. Defaulting to https://novalifespace.in');
  }

  if (postgresEnabled) {
    if (!hasPostgresAppConnection) {
      errors.push('DATABASE_APP_URL or DATABASE_URL is required when POSTGRES_ENABLED=true.');
    }
    if (isProduction && !config.postgres.ssl) {
      errors.push('DATABASE_SSL=true is required in production when POSTGRES_ENABLED=true.');
    }
    if (isProduction && !restrictedRoleEnforced) {
      errors.push('DATABASE_APP_URL or POSTGRES_ENFORCE_RESTRICTED_ROLE=true is required in production when POSTGRES_ENABLED=true.');
    }
  } else if (isProduction && !isSupabaseFullyConfigured) {
    errors.push('SUPABASE_URL and service/anon keys are required in production mode when POSTGRES_ENABLED=false.');
  }

  if (isProduction && (!config.jwtSecret || config.jwtSecret.length < 32)) {
    errors.push('JWT_SECRET must be set to a cryptographically random value of at least 32 characters in production.');
  }
  if (isProduction && config.corsOrigins.length === 0) {
    errors.push('CORS_ALLOWED_ORIGINS must list one or more explicit HTTPS application origins in production.');
  }

  const databaseProvider: 'postgresql' | 'supabase' | 'local-relational' = postgresEnabled
    ? 'postgresql'
    : isSupabaseFullyConfigured
      ? 'supabase'
      : 'local-relational';

  return {
    isValid: errors.length === 0,
    databaseProvider,
    configuredItems: {
      postgresEnabled,
      postgresAppConnection: hasPostgresAppConnection,
      postgresRestrictedRoleEnforced: restrictedRoleEnforced,
      supabaseUrl: hasSupabaseUrl,
      supabaseAnonKey: hasSupabaseAnon,
      supabaseServiceRoleKey: hasSupabaseService,
      groqApiKey: hasGroqKey,
      officialWebsiteUrl: hasOfficialUrl
    },
    warnings,
    errors
  };
}

export function printStartupStatus(validation: EnvValidationResult) {
  console.log(`====================================================`);
  console.log(` NOVA PROPERTY EXPLORER — RUNTIME CONFIGURATION AUDIT`);
  console.log(`====================================================`);
  console.log(` Port:                     ${config.port}`);
  console.log(` Environment:              ${config.nodeEnv}`);
  console.log(` Primary Database Target:  ${validation.databaseProvider.toUpperCase()}`);
  console.log(` Direct PostgreSQL Mode:   ${validation.configuredItems.postgresEnabled ? '✓ Enabled' : '✗ Disabled (Legacy SQLite/Supabase)'}`);
  console.log(` Restricted App Role:      ${validation.configuredItems.postgresRestrictedRoleEnforced ? '✓ Enforced' : '⚠ Not enforced'}`);
  console.log(` Supabase URL:             ${validation.configuredItems.supabaseUrl ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Supabase Anon/Public Key: ${validation.configuredItems.supabaseAnonKey ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Supabase Service Key:     ${validation.configuredItems.supabaseServiceRoleKey ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Groq AI Runtime Engine:   ${validation.configuredItems.groqApiKey ? '✓ Configured (' + config.aiModel + ')' : '⚠ Fallback Deterministic'}`);
  console.log(` Official Nova Website:    ✓ ${config.officialWebsiteUrl}`);
  console.log(` Local Storage Fallback:   ${config.dbPath}`);

  if (validation.warnings.length > 0) {
    console.log(`----------------------------------------------------`);
    validation.warnings.forEach(w => console.log(` ⚠ WARNING: ${w}`));
  }
  if (validation.errors.length > 0) {
    console.log(`----------------------------------------------------`);
    validation.errors.forEach(e => console.error(` ✗ CONFIGURATION ERROR: ${e}`));
  }
  console.log(`====================================================`);
}
