import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from './config.ts';
import { closeDb, getDb } from './db/database.ts';
import {
  assertRestrictedApplicationRole,
  classifyPostgresError,
  closePostgresPool,
  getPostgresHealth,
  isPostgresEnabled,
  isRestrictedRoleEnforced,
  validateConfiguredAppConnection,
} from './db/postgres/index.ts';
import { runMigrations } from './db/migrations.ts';
import { seedDatabase } from './db/seed.ts';
import { validateEnvironment, printStartupStatus } from './utils/envValidator.ts';
import { validatePublicOrigin } from './services/relationship/publicUrlPolicy.ts';
import { getSystemHealth } from './services/healthService.ts';
import { isSupabaseConfigured } from './db/supabaseClient.ts';
import { initAndSyncFromSupabase, waitForHydration, isDatabaseReady, getHydrationStats } from './db/supabaseSync.ts';
import { publicRouter } from './routes/publicApi.ts';
import { crmRouter } from './routes/crmApi.ts';
import { ingestionRouter } from './routes/ingestionApi.ts';
import { customerRouter } from './routes/customerApi.ts';
import { qualityRouter } from './routes/qualityApi.ts';
import { retentionRouter } from './routes/retentionApi.ts';
import { intelligenceRouter } from './routes/intelligenceApi.ts';
import { aiBiRouter } from './routes/aiBiApi.ts';
import { communicationRouter } from './routes/communicationApi.ts';
import { campaignStudioRouter } from './routes/campaignStudioApi.ts';
import { executionRouter } from './routes/executionApi.ts';
import { webhookRouter } from './routes/webhookApi.ts';
import { connectRouter } from './routes/connectApi.ts';
import { portalRouter } from './routes/portalApi.ts';
import { crmRelationshipRouter, publicRelationshipRouter } from './routes/relationshipApi.ts';
import { businessUpdateRouter } from './routes/businessUpdateApi.ts';
import { communicationCenterRouter } from './routes/communicationCenterApi.ts';
import { v1CommunicationRouter } from './routes/v1CommunicationApi.ts';
import { v1PlatformRouter } from './routes/v1PlatformApi.ts';
import { notificationRouter } from './routes/notificationApi.ts';
import { humanizeBusinessText } from './services/intelligence/humanLanguageFormatter.ts';
import { attachConnectWebSocketServer, closeConnectWebSocketServer, getConnectRealtimeStats } from './services/connect/realtimeGateway.ts';
import { dataIntelligenceRouter } from './routes/dataIntelligenceApi.ts';
import { dataManagementRouter } from './routes/dataManagementApi.ts';
import { aiRouter } from './routes/aiApi.ts';
import { organizationRouter } from './routes/organizationApi.ts';
import { saasRouter } from './routes/saasApi.ts';
import { applySecurityHeaders, rateLimit } from './middleware/security.ts';
import { createCompressionMiddleware } from './middleware/compression.ts';
import { resolveSafeFilePath } from './services/storage/fileSecurity.ts';
import { createCorsMiddleware } from './utils/corsPolicy.ts';
import {
  classifyOperationalError,
  getAuthObservabilitySnapshot,
  getHttpObservabilitySnapshot,
  logOperationalEvent,
  recordHttpRequestMetric,
  redactSensitiveString,
} from './utils/observability.ts';
import { DurableCommunicationWorker, registerInProcessCommWorker } from './workers/commWorker.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const app = express();
app.disable('x-powered-by');
app.use(applySecurityHeaders(config.nodeEnv === 'production'));

// Structured request correlation ID & bounded latency/error telemetry middleware
// (never logs tokens, passwords, cookies, Authorization headers, or message bodies)
app.use((req, res, next) => {
  const incoming = typeof req.headers['x-request-id'] === 'string' && /^[a-zA-Z0-9._-]{8,64}$/.test(req.headers['x-request-id'])
    ? req.headers['x-request-id']
    : `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  res.setHeader('X-Request-Id', incoming);
  (req as any).requestId = incoming;
  const startedAtNs = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - startedAtNs) / 1_000_000;
    recordHttpRequestMetric(res.statusCode, durationMs);
    if (res.statusCode >= 500 || durationMs >= 1000) {
      logOperationalEvent(
        res.statusCode >= 500 ? 'error' : 'warn',
        res.statusCode >= 500 ? 'http.request.server_error' : 'http.request.slow',
        {
          requestId: incoming,
          method: req.method,
          path: redactSensitiveString(req.originalUrl || req.path, 200),
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 10) / 10,
          organizationId: (req as any).tenantContext?.organizationId || null,
        }
      );
    }
  });
  next();
});

// Validate Environment on Startup
const envValidation = validateEnvironment();
printStartupStatus(envValidation);
if (!envValidation.isValid) throw new Error('Invalid runtime security configuration. Review startup errors.');

// Middleware
app.set('trust proxy', config.trustProxyHops > 0 ? config.trustProxyHops : false);
app.use(
  createCorsMiddleware(() => ({
    allowedOrigins: config.corsOrigins,
    publicAppUrl: config.publicAppUrl,
    isProduction: config.nodeEnv === 'production',
  }))
);
// Mount provider webhooks BEFORE express.json() so HMAC signatures verify exact raw request bytes
app.use('/api/webhooks/communications', webhookRouter);
app.use('/webhooks/communications', webhookRouter);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(createCompressionMiddleware());

// Static uploads & layouts directory
const persistentUploadsDir = config.uploadsDir;
const persistentLayoutsDir = path.join(persistentUploadsDir, 'layouts');
const publicLayoutsDir = path.join(rootDir, 'public', 'layouts');

try {
  if (!fs.existsSync(persistentUploadsDir)) {
    fs.mkdirSync(persistentUploadsDir, { recursive: true });
  }
  if (!fs.existsSync(persistentLayoutsDir)) {
    fs.mkdirSync(persistentLayoutsDir, { recursive: true });
  }
  if (!fs.existsSync(publicLayoutsDir)) {
    fs.mkdirSync(publicLayoutsDir, { recursive: true });
  }
} catch (e) {}

// Private storage protection (Stage 5.1A):
// Never expose /uploads via unauthenticated express.static.
// Private tenant files (spreadsheets, logos, draft layouts) must be accessed only via authenticated, tenant-authorized APIs.
app.use('/uploads', (_req, res) => {
  return res.status(403).json({
    error: 'Direct access to private storage is prohibited. Use an authorized workspace endpoint.',
    code: 'PRIVATE_STORAGE_ACCESS_DENIED',
  });
});

// Explicitly public storefront layouts only (published project + public catalog enabled + canonical path boundary check).
app.get('/layouts/:filename', (req, res) => {
  const requested = String(req.params.filename || '');
  const resolved = resolveSafeFilePath(publicLayoutsDir, requested);
  if (!resolved) {
    return res.status(404).json({ error: 'Public layout asset not found.', code: 'LAYOUT_NOT_FOUND' });
  }

  // Verify the asset belongs to a PUBLISHED layout of a published project whose organization enables public catalog
  if (!isPostgresEnabled()) {
    try {
      const db = getDb();
      const expectedUrl = `/layouts/${resolved.filename}`;
      const match = db
        .prepare(
          `SELECT l.id, l.status, p.is_published, COALESCE(s.public_catalog_enabled, 1) AS public_catalog_enabled
           FROM layouts l
           JOIN projects p ON p.id = l.project_id
           LEFT JOIN saas_organization_settings s ON s.organization_id = p.organization_id
           WHERE l.image_url = ?
           ORDER BY CASE WHEN l.status = 'PUBLISHED' THEN 0 ELSE 1 END
           LIMIT 1`
        )
        .get(expectedUrl) as any;

      if (match && (match.status !== 'PUBLISHED' || !match.is_published || match.public_catalog_enabled === 0)) {
        return res.status(403).json({
          error: 'This layout is private and requires authorized workspace access.',
          code: 'PRIVATE_LAYOUT_ACCESS_DENIED',
        });
      }
    } catch {
      // If saas tables are not present in minimal legacy test DB, allow only verified publicLayoutsDir file
    }
  }

  res.setHeader('Content-Type', resolved.mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=300');
  if (resolved.mimeType === 'image/svg+xml') {
    // Defense-in-depth: never render uploaded SVGs inline with script capabilities
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `attachment; filename="${resolved.filename.replace(/"/g, '')}"`);
  } else {
    // Allow legitimate same-origin embedding for published PDF/image master plans inside Nova Plot Viewer
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'self'");
  }
  return res.sendFile(resolved.safePath);
});

app.use('/layouts', (_req, res) => {
  return res.status(403).json({ error: 'Invalid layout path.', code: 'INVALID_LAYOUT_PATH' });
});

// Initialize Database & Startup Safety Check. HTTP must not bind until this
// completes; a failed dependency is a failed process, never a misleading API.
async function runWithBoundedRetry<T>(label: string, operation: () => Promise<T>, attempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const delayMs = 250 * attempt;
        console.warn(`[Startup] ${label} failed (attempt ${attempt}/${attempts}); retrying in ${delayMs}ms.`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${label} failed.`);
}

async function initializeRuntime(): Promise<void> {
  if (isPostgresEnabled()) {
    console.log('[Startup] Direct PostgreSQL tenant persistence is enabled.');
    const connCheck = validateConfiguredAppConnection();
    if (!connCheck.valid) {
      throw new Error(
        `[${connCheck.code || 'INVALID_CONNECTION_URL'}] ${connCheck.error || 'Invalid PostgreSQL connection string.'}${connCheck.hint ? ` Hint: ${connCheck.hint}` : ''}`
      );
    }
    console.log('[Startup] PostgreSQL target validated:', {
      sourceEnvVar: connCheck.metadata.sourceEnvVar,
      host: connCheck.metadata.host,
      port: connCheck.metadata.port,
      database: connCheck.metadata.database,
      username: connCheck.metadata.username,
      sslEnabled: connCheck.metadata.sslEnabled,
      isSupabasePooler: connCheck.metadata.isSupabasePooler,
    });
    if (isRestrictedRoleEnforced()) {
      const roleStatus = await runWithBoundedRetry('restricted PostgreSQL role validation', () => assertRestrictedApplicationRole());
      console.log(`[Startup] Verified restricted PostgreSQL role '${roleStatus.roleName}' (NOBYPASSRLS).`);
    }
  } else if (config.nodeEnv === 'production' || isSupabaseConfigured()) {
    if (config.nodeEnv === 'production' && !isSupabaseConfigured()) {
      const errMsg = '[Startup FATAL] Production mode requires PostgreSQL (POSTGRES_ENABLED=true) or Supabase PostgreSQL. Refusing silent SQLite fallback.';
      console.error(errMsg);
      throw new Error(errMsg);
    }
    // Always run SQLite migrations synchronously when SQLite serves request-time queries
    runMigrations(getDb());
    console.log('[Startup] Production Database: Supabase PostgreSQL is the permanent authoritative source of truth.');
    await runWithBoundedRetry('Supabase hydration', () => initAndSyncFromSupabase());
  } else {
    // Local Development Mode
    const db = getDb();
    runMigrations(db);

    // Initialize baseline project catalog ONLY in local development if projects table is completely uninitialized
    const projectCountRow = db.prepare('SELECT COUNT(*) as count FROM projects').get() as any;
    if (!projectCountRow || projectCountRow.count === 0) {
      console.log('[Startup] Local projects catalog is empty. Initializing baseline project catalog in local dev...');
      seedDatabase();
    }
  }
}

try {
  await initializeRuntime();
} catch (e: any) {
  const classified = isPostgresEnabled() ? classifyPostgresError(e) : null;
  console.error('[Startup] Database initialization exception:', classified ? `${classified.code}: ${classified.message}` : e?.message || 'Unknown error');
  if (classified?.hint) {
    console.error('[Startup] Diagnostic hint:', classified.hint);
  }
  console.error('[Startup] Database initialization failed; HTTP server will not start.');
  await closePostgresPool().catch(() => undefined);
  throw e;
}

// Fast Liveness Probe (instant 200 — confirms Express event loop is alive without blocking on DB/external dependencies)
app.get(['/api/liveness', '/liveness'], (req, res) => {
  res.json({
    status: 'alive',
    service: 'viyaan-ai-api',
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
    requestId: (req as any).requestId || null,
  });
});

// Comprehensive Dependency Health Endpoint (secret-free status of DB, Storage, Worker, Notifications, Realtime, Caches & HTTP metrics)
app.get(['/api/health', '/health'], async (req, res) => {
  try {
    const health = await getSystemHealth();
    const pubOrigin = validatePublicOrigin();
    res.json({
      ...health,
      publicOrigin: {
        status: pubOrigin.status,
        externalShareSafe: pubOrigin.externalShareSafe,
        mode: pubOrigin.externalShareSafe ? 'PUBLIC_HTTPS' : config.nodeEnv === 'production' ? 'UNCONFIGURED' : 'LOCAL_DEVELOPMENT',
      },
      connectRealtime: getConnectRealtimeStats(),
      httpMetrics: getHttpObservabilitySnapshot(),
      authMetrics: getAuthObservabilitySnapshot(),
      requestId: (req as any).requestId || null,
    });
  } catch (err: any) {
    const classified = classifyOperationalError(err, 500);
    logOperationalEvent('error', 'health.check.failed', {
      requestId: (req as any).requestId || null,
      category: classified.category,
      message: err?.message || 'Health check failed.',
    });
    res.status(500).json({
      status: 'error',
      code: classified.category,
      timestamp: new Date().toISOString(),
      requestId: (req as any).requestId || null,
      error: config.nodeEnv === 'production' ? 'Health check failed.' : redactSensitiveString(err?.message || 'Health check failed.'),
    });
  }
});

// Explicit Database Readiness Probe (Readiness)
app.get(['/api/ready', '/ready', '/api/readiness', '/readiness'], async (req, res) => {
  const requestId = (req as any).requestId || null;
  if (isPostgresEnabled()) {
    const pgHealth = await getPostgresHealth({ bypassCache: true });
    if (pgHealth.healthy) {
      return res.json({
        status: 'ready',
        databaseProvider: 'postgresql',
        latencyMs: pgHealth.latencyMs,
        roleRestricted: pgHealth.role?.isRestricted ?? true,
        timestamp: new Date().toISOString(),
        requestId,
      });
    }
    return res.status(503).json({
      status: 'not_ready',
      databaseProvider: 'postgresql',
      diagnosticCode: pgHealth.diagnosticCode || 'DATABASE_ERROR',
      timestamp: new Date().toISOString(),
      requestId,
    });
  }
  const stats = getHydrationStats();
  if (stats.isReady) {
    return res.json({
      status: 'ready',
      hydration: stats,
      timestamp: new Date().toISOString(),
      requestId,
    });
  } else {
    return res.status(503).json({
      status: 'not_ready',
      hydration: stats,
      timestamp: new Date().toISOString(),
      requestId,
    });
  }
});

// Startup Readiness Gate: Guarantees full data hydration before serving customer API requests
const sendNotReadyResponse = (
  req: express.Request,
  res: express.Response,
  payload: { code: string; diagnosticCode?: string; message: string }
) => {
  const urlPath = String(req.originalUrl || req.path || '');
  const accept = String(req.headers.accept || '').toLowerCase();
  const isPushOpenHtmlNav =
    (urlPath.startsWith('/api/public/push-open') || urlPath.startsWith('/public/push-open')) &&
    (accept.includes('text/html') || String(req.headers['sec-fetch-mode'] || '').toLowerCase() === 'navigate');
  if (isPushOpenHtmlNav) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Retry-After', '3');
    return res.status(503).send(
      '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><meta http-equiv="refresh" content="3" /><title>Opening Your Space…</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#070b14;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:20px}.card{max-width:420px;background:#0f172a;border:1px solid rgba(148,163,184,0.22);border-radius:14px;padding:26px;text-align:center}h1{margin:0 0 8px;font-size:1.15rem}p{margin:0;color:#cbd5e1;font-size:0.9rem;line-height:1.5}</style></head><body><main class="card"><h1>Opening your Customer Space…</h1><p>Reconnecting to your workspace. This page will automatically refresh in a moment.</p></main></body></html>'
    );
  }
  return res.status(503).json({
    success: false,
    error: payload,
  });
};

const readinessMiddleware = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (isPostgresEnabled()) {
    const pgHealth = await getPostgresHealth({ bypassCache: false });
    if (!pgHealth.healthy) {
      return sendNotReadyResponse(req, res, {
        code: 'DATABASE_NOT_READY',
        diagnosticCode: pgHealth.diagnosticCode || 'DATABASE_ERROR',
        message: 'PostgreSQL database is unavailable. Please retry shortly.',
      });
    }
    return next();
  }
  try {
    await waitForHydration();
    if (!isDatabaseReady()) {
      return sendNotReadyResponse(req, res, {
        code: 'DATABASE_NOT_READY',
        message: 'Workspace data is temporarily synchronizing or unavailable. Please retry shortly.',
      });
    }
    next();
  } catch (err: any) {
    console.error('[Readiness Middleware Error]:', err.message);
    return sendNotReadyResponse(req, res, {
      code: 'DATABASE_NOT_READY',
      message: 'Workspace data is temporarily synchronizing or unavailable. Please retry shortly.',
    });
  }
};

app.use(
  [
    '/api/public',
    '/public',
    '/api/crm',
    '/crm',
    '/api/customers',
    '/api/ai',
    '/ai',
    '/api/connect',
    '/connect',
    '/api/portal',
    '/portal',
    '/api/saas',
    '/saas',
    '/api/organizations',
    '/organizations',
    '/api/r',
    '/api/v1',
  ],
  readinessMiddleware
);


// API Routers (mounted with and without /api prefix to support all proxy/Vercel rewrites).
// Public route-specific rate limiters live inside `publicRouter` / `tenantPwaPublicRouter`
// to avoid overlapping double rate-limiting across brand assets, PWA shells, and customer sessions.
app.use('/api/public', publicRouter);
app.use('/public', publicRouter);

app.use('/api/crm/ingestion', ingestionRouter);
app.use('/crm/ingestion', ingestionRouter);

app.use('/api/crm/customers', customerRouter);
app.use('/crm/customers', customerRouter);
app.use('/api/customers', customerRouter);

app.use('/api/crm/quality', qualityRouter);
app.use('/crm/quality', qualityRouter);

app.use('/api/crm/retention', retentionRouter);
app.use('/crm/retention', retentionRouter);

app.use('/api/crm/intelligence', intelligenceRouter);
app.use('/crm/intelligence', intelligenceRouter);

app.use('/api/crm/ai-bi', aiBiRouter);
app.use('/crm/ai-bi', aiBiRouter);

app.use('/api/crm/communications', communicationRouter);
app.use('/crm/communications', communicationRouter);

app.use('/api/crm/campaign-studio', campaignStudioRouter);
app.use('/crm/campaign-studio', campaignStudioRouter);

app.use('/api/crm/execution', executionRouter);
app.use('/crm/execution', executionRouter);

app.use('/api/connect', connectRouter);
app.use('/connect', connectRouter);

app.use('/api/portal', portalRouter);
app.use('/portal', portalRouter);

// Phase 4: Permanent Customer Relationship Spaces (opaque URL + staff lifecycle)
app.use('/api/r', publicRelationshipRouter);
app.use('/api/crm/relationships', crmRelationshipRouter);
app.use('/crm/relationships', crmRelationshipRouter);

// VIYAAN CONNECT: Universal Business Update Publishing & Personalized Bulk Delivery
app.use('/api/crm/updates', businessUpdateRouter);
app.use('/crm/updates', businessUpdateRouter);

// VIYAAN CONNECT: Unified Communication Center & Bulk Relationship URL Distribution
app.use('/api/crm/comm-center', communicationCenterRouter);
app.use('/crm/comm-center', communicationCenterRouter);

// Phase 5: Versioned Universal Communication & Notification API
app.use('/api/v1/communications', v1CommunicationRouter);

// Phase 6: Unified Notification Intelligence Center API
app.use('/api/v1/notifications', notificationRouter);

// Phase 8: Complete Universal Platform Public API, Webhooks, Onboarding & Operations
app.use('/api/v1', v1PlatformRouter);

app.use('/api/crm/data-intelligence', dataIntelligenceRouter);
app.use('/crm/data-intelligence', dataIntelligenceRouter);

// Phase 7: Unified Enterprise Data Management, Recovery/Trash & Storage Reconciliation
app.use('/api/crm/data-management', dataManagementRouter);
app.use('/crm/data-management', dataManagementRouter);

app.use('/api/crm', crmRouter);
app.use('/crm', crmRouter);

app.use('/api/ai', aiRouter);
app.use('/ai', aiRouter);

app.use('/api/organizations', organizationRouter);
app.use('/organizations', organizationRouter);

// Universal SaaS identity, onboarding, invitations and workspace administration.
// These routes retain their own authentication and tenant guards; mounting them
// separately keeps the legacy CRM path backward-compatible during migration.
app.use('/api/saas', saasRouter);
app.use('/saas', saasRouter);

// Strict 404 for unhandled API routes (prevents accidental HTML fallback for missing API endpoints)
app.use(['/api', '/public', '/crm/api', '/ai'], (req, res) => {
  res.status(404).json({ error: `API endpoint '${req.originalUrl || req.url}' not found` });
});

// Production Client serving (Serve dist static assets & SPA index.html fallback in standalone server mode)
if (!process.env.VERCEL) {
  const distPath = path.join(rootDir, 'dist');
  const indexHtmlPath = path.join(distPath, 'index.html');

  if (fs.existsSync(indexHtmlPath)) {
    // Content-hashed Vite JS/CSS bundles are immutable for 1 year; sw.js and index.html always revalidate
    app.use(
      '/assets',
      express.static(path.join(distPath, 'assets'), {
        maxAge: '365d',
        immutable: true,
        etag: true,
      })
    );
    app.use(
      express.static(distPath, {
        maxAge: '1h',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );
    // Universal SPA fallback for GET requests that didn't match static files or API
    app.use(async (req, res, next) => {
      if (req.method === 'GET' && !req.path.startsWith('/api') && !req.path.startsWith('/uploads') && !req.path.startsWith('/layouts')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        const tenantShellMatch = req.path.match(/^\/s\/([^/]+)(?:\/.*)?$/);
        if (tenantShellMatch) {
          try {
            const { renderTenantAppShellHtml, resolvePublicTenantBrandingBySlug } = await import('./services/branding/tenantBrandingService.ts');
            const { loadSpaIndexHtmlTemplate } = await import('./routes/spaceSessionApi.ts');
            const branding = await resolvePublicTenantBrandingBySlug(decodeURIComponent(tenantShellMatch[1]));
            if (branding) {
              res.setHeader('Content-Type', 'text/html; charset=utf-8');
              res.setHeader('Vary', 'Origin');
              return res.status(200).send(renderTenantAppShellHtml(loadSpaIndexHtmlTemplate(), branding));
            }
          } catch {}
        }
        return res.sendFile(indexHtmlPath);
      }
      next();
    });
  }
}

// Global Error Handler (guarantees clean, non-technical JSON output on all errors — never leaks stack traces or raw DB errors)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const status = err?.code === 'LIMIT_FILE_SIZE' || err?.code === 'LIMIT_FILE_COUNT' ? 400 : (err?.status || err?.statusCode || 500);
  const classified = classifyOperationalError(err, status);
  const requestId = (req as any).requestId || null;
  logOperationalEvent(classified.statusCode >= 500 ? 'error' : 'warn', 'http.unhandled_error', {
    requestId,
    method: req.method,
    path: redactSensitiveString(req.originalUrl || req.path, 200),
    statusCode: classified.statusCode,
    category: classified.category,
    errorCode: err?.code || null,
    message: err?.message || 'Unhandled error',
    organizationId: (req as any).tenantContext?.organizationId || null,
  });
  const rawMessage = typeof err?.message === 'string' ? err.message : '';
  const looksInternal = /sqlite|postgres|syntax error|column|relation|constraint|stack|ECONNREFUSED|ENOTFOUND/i.test(rawMessage);
  const safeMessage =
    classified.statusCode >= 500 || looksInternal
      ? classified.safeMessage
      : humanizeBusinessText(redactSensitiveString(rawMessage || classified.safeMessage, 240));
  res.status(classified.statusCode).json({
    error: safeMessage,
    code: classified.category,
    requestId,
  });
});

// Start Server (Binds to 0.0.0.0 for cloud/Render compatibility, skipped in Vercel Serverless)
if (process.env.NODE_ENV !== 'test' && !process.env.VERCEL) {
  const httpServer = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[Server] Live on http://0.0.0.0:${config.port}`);
  });
  attachConnectWebSocketServer(httpServer);

  let inProcessCommWorker: DurableCommunicationWorker | null = null;
  const rawWorkerFlag = String(process.env.ENABLE_IN_PROCESS_COMM_WORKER || '').trim().toLowerCase();
  const disableInProcessWorker = rawWorkerFlag === 'false' || rawWorkerFlag === '0' || rawWorkerFlag === 'no';
  if (!disableInProcessWorker) {
    inProcessCommWorker = new DurableCommunicationWorker();
    registerInProcessCommWorker(inProcessCommWorker);
    inProcessCommWorker.start();
    console.log(
      `[Server] In-process durable communication worker started (${inProcessCommWorker.workerId}, ENABLE_IN_PROCESS_COMM_WORKER=${rawWorkerFlag || 'default:true'}).`
    );
  } else {
    console.warn(
      `[Server] In-process durable communication worker DISABLED (ENABLE_IN_PROCESS_COMM_WORKER=${rawWorkerFlag}). Ensure a dedicated external worker (npm run worker:comm) is running; bounded on-demand push drain remains active unless COMM_DISABLE_ONDEMAND_FALLBACK=true.`
    );
  }

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}. Draining active connections and closing database handles...`);
    const forceTimer = setTimeout(() => {
      console.error('[Server] Forced shutdown after 8s grace window.');
      process.exit(1);
    }, 8000);
    forceTimer.unref();

    httpServer.close(async () => {
      try {
        if (inProcessCommWorker) {
          registerInProcessCommWorker(null);
          await inProcessCommWorker.stopGracefully(5000);
        }
        await closeConnectWebSocketServer();
        if (isPostgresEnabled()) {
          await closePostgresPool();
        } else {
          closeDb();
        }
        clearTimeout(forceTimer);
        console.log('[Server] Graceful shutdown complete.');
        process.exit(0);
      } catch (err: any) {
        console.error('[Server] Error during shutdown cleanup:', err?.message || err);
        clearTimeout(forceTimer);
        process.exit(1);
      }
    });
  };

  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
}

export default app;

