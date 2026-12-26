import { config } from '../config.ts';
import { resolvePostgresTlsCaConfig, validatePostgresConnectionString } from '../db/postgres/pool.ts';
import { isMasterEncryptionKeyConfigured } from '../services/communications/providers/credentialVault.ts';
import { getRuntimeVapidKeys } from '../services/communications/webPushService.ts';
import { getFcmRuntimeStatus } from '../services/communications/fcmPushService.ts';
import { validatePublicOrigin } from '../services/relationship/publicUrlPolicy.ts';

export interface EnvValidationResult {
  isValid: boolean;
  databaseProvider: 'postgresql' | 'supabase' | 'local-relational';
  configuredItems: {
    postgresEnabled: boolean;
    postgresAppConnection: boolean;
    postgresConnectionUrlValid: boolean;
    postgresTargetSummary: string | null;
    postgresRestrictedRoleEnforced: boolean;
    supabaseUrl: boolean;
    supabaseAnonKey: boolean;
    supabaseServiceRoleKey: boolean;
    groqApiKey: boolean;
    commMasterEncryptionKey: boolean;
    relationshipLinkSecret: boolean;
    officialWebsiteUrl: boolean;
    publicAppUrlValid: boolean;
    publicAppUrlStatus: string;
    vapidConfigured: boolean;
    vapidProductionReady: boolean;
    fcmConfigured: boolean;
    fcmProductionReady: boolean;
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
  const hasCommMasterKey = isMasterEncryptionKeyConfigured();
  const hasRelationshipLinkSecret = Boolean(process.env.RELATIONSHIP_LINK_SECRET && process.env.RELATIONSHIP_LINK_SECRET.trim().length >= 32);
  const hasOfficialUrl = Boolean(config.officialWebsiteUrl);
  const publicOriginCheck = validatePublicOrigin(config.publicAppUrl || undefined);
  const vapidStatus = getRuntimeVapidKeys();
  const fcmStatus = getFcmRuntimeStatus();

  const isProduction = config.nodeEnv === 'production';
  const remoteSupabaseExplicitlyAllowed = isProduction || process.env.ALLOW_REMOTE_DEV_SUPABASE === 'true';
  const isSupabaseFullyConfigured = remoteSupabaseExplicitlyAllowed && hasSupabaseUrl && (hasSupabaseAnon || hasSupabaseService);
  const postgresEnabled = Boolean(config.postgres.enabled);
  const postgresSslEnabled = Boolean(config.postgres.ssl);
  const resolvedAppUrl = config.postgres.appDatabaseUrl || config.postgres.databaseUrl || '';
  const resolvedSourceVar = config.postgres.appDatabaseUrl ? 'DATABASE_APP_URL' : 'DATABASE_URL';
  const hasPostgresAppConnection = Boolean(resolvedAppUrl);
  const restrictedRoleEnforced = Boolean(config.postgres.enforceRestrictedRole || config.postgres.appDatabaseUrl);
  let postgresConnectionUrlValid = false;
  let postgresTargetSummary: string | null = null;

  if (!hasGroqKey) {
    warnings.push('GROQ_API_KEY is not configured. AI assistant will operate using verified deterministic rule-based tool execution.');
  }

  if (!hasCommMasterKey) {
    if (isProduction) {
      warnings.push('COMM_CREDENTIAL_MASTER_KEY (minimum 16 characters) is not configured. Saving or decrypting external communication channel credentials will be blocked in production until set.');
    } else {
      warnings.push('COMM_CREDENTIAL_MASTER_KEY is not set. Local development uses an ephemeral process key (saved channel secrets will not persist across restarts).');
    }
  }

  if (!hasRelationshipLinkSecret) {
    if (isProduction) {
      warnings.push('RELATIONSHIP_LINK_SECRET (minimum 32 characters) is not explicitly configured. Set a permanent random secret and NEVER rotate it silently or issued customer short links will stop resolving.');
    } else {
      warnings.push('RELATIONSHIP_LINK_SECRET is not set to a 32+ character value. Configure a permanent secret before moving to production.');
    }
  }

  if (!hasOfficialUrl) {
    warnings.push('NOVA_OFFICIAL_WEBSITE_URL is not set. Defaulting to https://novalifespace.in');
  }

  if (postgresEnabled) {
    if (!hasPostgresAppConnection) {
      errors.push('DATABASE_APP_URL or DATABASE_URL is required when POSTGRES_ENABLED=true.');
    } else {
      const connValidation = validatePostgresConnectionString(resolvedAppUrl, resolvedSourceVar, {
        requireSsl: postgresSslEnabled,
        nodeEnv: config.nodeEnv,
        enforceEnvSeparation: true,
      });
      postgresConnectionUrlValid = connValidation.valid;
      if (connValidation.metadata.host) {
        postgresTargetSummary = `${connValidation.metadata.username || '?'}@${connValidation.metadata.host}:${connValidation.metadata.port || 5432}/${connValidation.metadata.database || '?'} (SSL ${postgresSslEnabled ? 'ON' : 'OFF'}, via ${connValidation.metadata.sourceEnvVar})`;
      }
      if (!connValidation.valid) {
        errors.push(
          `${connValidation.error || 'PostgreSQL connection string is invalid.'}${connValidation.hint ? ` ${connValidation.hint}` : ''}`
        );
      }
      for (const w of connValidation.warnings) {
        warnings.push(w);
      }
      if (postgresSslEnabled) {
        const isSupa = connValidation.metadata.isSupabasePooler || /\.supabase\.co$/i.test(connValidation.metadata.host || '');
        const caInfo = resolvePostgresTlsCaConfig({ isSupabaseHost: isSupa });
        if (caInfo.error) {
          errors.push(caInfo.error);
        } else if (caInfo.warning) {
          warnings.push(caInfo.warning);
        } else if (isSupa && caInfo.certificates.length === 0) {
          warnings.push(
            'Supabase PostgreSQL TLS is enabled without a loaded Supabase Root CA (prod-ca-2021.crt). If you encounter SELF_SIGNED_CERT_IN_CHAIN, provide prod-ca-2021.crt via DATABASE_CA_CERT_PATH, DATABASE_CA_CERT, or DATABASE_CA_CERT_BASE64 (do NOT disable TLS).'
          );
        }
      }
    }
    if (isProduction && !postgresSslEnabled) {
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

  const invalidCorsEntries = Array.isArray((config as any).corsInvalidOrigins)
    ? (config as any).corsInvalidOrigins
    : [];
  for (const invalid of invalidCorsEntries) {
    const msg = `Invalid CORS_ALLOWED_ORIGINS entry "${invalid.raw}": ${invalid.reason}`;
    if (isProduction) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  if (isProduction && config.corsOrigins.length === 0) {
    errors.push('CORS_ALLOWED_ORIGINS must list one or more explicit HTTPS application origins in production.');
  }

  if (isProduction && !config.trustProxy) {
    warnings.push('TRUST_PROXY is disabled in production. Behind Render/Cloudflare proxies, set TRUST_PROXY=true (or hop count, e.g. 2) for accurate client IP rate limiting and HTTPS detection.');
  }

  // Validate PUBLIC_APP_URL cleanly for production vs local development
  if (isProduction) {
    if (publicOriginCheck.status === 'INVALID_LOCALHOST' || publicOriginCheck.status === 'INVALID_PROTOCOL' || publicOriginCheck.status === 'INVALID_FORMAT') {
      errors.push(publicOriginCheck.warning || 'PUBLIC_APP_URL must be a valid HTTPS public domain in production.');
    } else if (publicOriginCheck.status === 'INVALID_BACKEND_ORIGIN') {
      warnings.push(
        publicOriginCheck.warning ||
          'PUBLIC_APP_URL points to a backend API origin. Customer-facing Relationship Space links will be blocked until PUBLIC_APP_URL is set to the deployed frontend HTTPS domain.'
      );
    } else if (publicOriginCheck.status === 'MISSING') {
      warnings.push('PUBLIC_APP_URL is not configured in production. Customer-facing Relationship Space links will be blocked until an HTTPS domain is set.');
    }
  } else if (publicOriginCheck.status !== 'VALID_HTTPS') {
    warnings.push(
      publicOriginCheck.status === 'INVALID_LOCALHOST'
        ? 'PUBLIC_APP_URL points to localhost (local development testing mode). Configure an HTTPS domain for production.'
        : publicOriginCheck.status === 'INVALID_BACKEND_ORIGIN'
          ? (publicOriginCheck.warning || 'PUBLIC_APP_URL points to a backend API origin. Set it to your frontend origin.')
          : 'PUBLIC_APP_URL is not set to an HTTPS public domain. Local development links will use the local frontend origin for testing.'
    );
  }

  if (isProduction && !vapidStatus.productionReady) {
    warnings.push(
      vapidStatus.diagnosticMessage ||
        'Web Push VAPID keys are not configured for production (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY_PEM, VAPID_SUBJECT). Customer browser push delivery will remain inactive until persistent keys are configured.'
    );
  }

  if (fcmStatus.configured && !fcmStatus.productionReady) {
    warnings.push(
      fcmStatus.diagnosticMessage ||
        'Firebase Admin SDK credentials are partially configured or malformed. Customer FCM push delivery will fail until corrected.'
    );
  } else if (isProduction && !fcmStatus.configured) {
    warnings.push(
      'Firebase Admin SDK credentials (FIREBASE_SERVICE_ACCOUNT_JSON / BASE64 / PATH or discrete FIREBASE_* vars) are not configured. Customer FCM notifications will remain inactive until set (existing VAPID Web Push remains operational).'
    );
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
      postgresConnectionUrlValid,
      postgresTargetSummary,
      postgresRestrictedRoleEnforced: restrictedRoleEnforced,
      supabaseUrl: hasSupabaseUrl,
      supabaseAnonKey: hasSupabaseAnon,
      supabaseServiceRoleKey: hasSupabaseService,
      groqApiKey: hasGroqKey,
      commMasterEncryptionKey: hasCommMasterKey,
      relationshipLinkSecret: hasRelationshipLinkSecret,
      officialWebsiteUrl: hasOfficialUrl,
      publicAppUrlValid: publicOriginCheck.externalShareSafe,
      publicAppUrlStatus: publicOriginCheck.status,
      vapidConfigured: vapidStatus.configuredViaEnv,
      vapidProductionReady: vapidStatus.productionReady,
      fcmConfigured: fcmStatus.configured,
      fcmProductionReady: fcmStatus.productionReady
    },
    warnings,
    errors
  };
}

export function printStartupStatus(validation: EnvValidationResult) {
  console.log(`====================================================`);
  console.log(` VIYAAN AI — RUNTIME CONFIGURATION AUDIT`);
  console.log(`====================================================`);
  console.log(` Port:                     ${config.port}`);
  console.log(` Environment:              ${config.nodeEnv}`);
  console.log(` Primary Database Target:  ${validation.databaseProvider.toUpperCase()}`);
  console.log(` Direct PostgreSQL Mode:   ${validation.configuredItems.postgresEnabled ? '✓ Enabled' : '✗ Disabled (Legacy SQLite/Supabase)'}`);
  if (validation.configuredItems.postgresEnabled) {
    console.log(` PostgreSQL Target:        ${validation.configuredItems.postgresTargetSummary || (validation.configuredItems.postgresConnectionUrlValid ? '✓ Valid URL' : '✗ Invalid / Missing URL')}`);
  }
  console.log(` Restricted App Role:      ${validation.configuredItems.postgresRestrictedRoleEnforced ? '✓ Enforced' : '⚠ Not enforced'}`);
  console.log(` Supabase URL:             ${validation.configuredItems.supabaseUrl ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Supabase Anon/Public Key: ${validation.configuredItems.supabaseAnonKey ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Supabase Service Key:     ${validation.configuredItems.supabaseServiceRoleKey ? '✓ Configured' : '✗ Missing'}`);
  console.log(` Groq AI Runtime Engine:   ${validation.configuredItems.groqApiKey ? '✓ Configured (' + config.aiModel + ')' : '⚠ Fallback Deterministic'}`);
  console.log(` Credential Vault Key:     ${validation.configuredItems.commMasterEncryptionKey ? '✓ Configured (AES-256-GCM)' : '⚠ Ephemeral Dev Key'}`);
  console.log(` Relationship Link Secret: ${validation.configuredItems.relationshipLinkSecret ? '✓ Configured (32+ chars)' : '⚠ Not set / <32 chars'}`);
  console.log(` Public App Origin:        ${validation.configuredItems.publicAppUrlValid ? `✓ Configured (${config.publicAppUrl})` : config.nodeEnv === 'production' ? `⚠ ${validation.configuredItems.publicAppUrlStatus} (External Relationship Space links disabled)` : `⚠ ${validation.configuredItems.publicAppUrlStatus} (Local testing only)`}`);
  console.log(` Allowed CORS Origins:     ${config.corsOrigins.length > 0 ? `✓ ${config.corsOrigins.length} normalized origin(s)` : '⚠ None explicitly configured'}`);
  console.log(` Trust Proxy Hops:         ${config.trustProxyHops > 0 ? `✓ ${config.trustProxyHops}` : '⚠ Disabled'}`);
  console.log(` Web Push VAPID Keys:      ${validation.configuredItems.vapidProductionReady ? '✓ Configured & Validated' : validation.configuredItems.vapidConfigured ? '⚠ Configured (Key/Subject Invalid)' : '⚠ Not Configured via Env'}`);
  console.log(` Firebase Customer FCM:    ${validation.configuredItems.fcmProductionReady ? '✓ Configured & Validated' : validation.configuredItems.fcmConfigured ? '⚠ Configured (Credentials Invalid)' : '⚠ Not Configured via Env (Web Push fallback active)'}`);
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
