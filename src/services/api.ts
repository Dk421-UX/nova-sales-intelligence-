import { Project, Property, LayoutPlan, Building, User, AuditLog, OrganizationSummary, TenantContextSummary } from '../types/models.ts';
import { isExpiredAccessTokenResponse, refreshStaffAccessToken } from './authRefresh.ts';
import { resolveApiBaseUrl, resolveApiUrl } from '../utils/runtimeUrls.ts';

const API_BASE = resolveApiBaseUrl();
const AUTH_TOKEN_KEY = 'nova_auth_token';
const ACTIVE_ORG_KEY = 'nova_active_org_id';
const PUBLIC_WORKSPACE_KEY = 'nova_public_workspace_slug';

function getAuthHeader(): Record<string, string> {
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  return token ? { 'Authorization': `Bearer ${token}` } : {};
}

function getTenantHeader(): Record<string, string> {
  const orgId = localStorage.getItem(ACTIVE_ORG_KEY);
  return orgId ? { 'X-Organization-Id': orgId } : {};
}

function getCrmHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { ...getAuthHeader(), ...getTenantHeader(), ...extra };
}

function getPublicWorkspaceHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const slug = localStorage.getItem(PUBLIC_WORKSPACE_KEY);
  return slug ? { 'X-Organization-Slug': slug, ...extra } : extra;
}

// Tenant-scoped in-flight GET deduplication map.
// Coalesces identical simultaneous GET requests (e.g. StrictMode double-effects or concurrent sub-panels)
// keyed strictly by active organization + public workspace slug + URL, and evicted immediately on settle.
const inFlightGetRequests = new Map<string, Promise<any>>();
const inFlightLogoRequests = new Map<string, Promise<string | null>>();

// Short-lived read-through cache strictly for non-sensitive workspace bootstrap metadata
// (invalidated immediately on any auth, org switch, logout, or workspace/project/branding mutation).
type CachedMetaEntry<T> = { value: T; expiresAt: number; scopeKey: string };
const WORKSPACE_META_CACHE_TTL_MS = 15_000;
const CRM_PROJECTS_CACHE_TTL_MS = 10_000;
const PUBLIC_BRANDING_CACHE_TTL_MS = 30_000;
const WORKSPACE_ANALYTICS_CACHE_TTL_MS = 10_000;
const CUSTOMER_360_CACHE_TTL_MS = 8_000;
const SPACE_OVERVIEW_CACHE_TTL_MS = 5_000;
const MAX_ENDPOINT_THROTTLE_COOLDOWN_MS = 15_000;
const MAX_CLIENT_TELEMETRY_EVENTS = 120;

export type ClientRequestCategory = 'auth' | 'refresh' | 'public' | 'authenticated';
export type ClientRequestOrigin = 'application' | 'upstream' | 'network';

export interface ClientRequestTelemetryEvent {
  timestamp: string;
  endpoint: string;
  method: string;
  category: ClientRequestCategory;
  status: number;
  retryAttempts: number;
  latencyMs: number;
  origin: ClientRequestOrigin;
  requestId: string | null;
}

let cachedWorkspacesMeta: CachedMetaEntry<OrganizationSummary[]> | null = null;
const cachedWorkspaceConfigs = new Map<string, CachedMetaEntry<any>>();
const cachedCrmProjects = new Map<string, CachedMetaEntry<Project[]>>();
const cachedPublicTenantBrandings = new Map<string, CachedMetaEntry<{ success: boolean; branding: any }>>();
const cachedTenantReads = new Map<string, CachedMetaEntry<any>>();
const endpointThrottleUntilMs = new Map<string, number>();
const clientRequestTelemetry: ClientRequestTelemetryEvent[] = [];

function getCurrentAuthScopeKey(): string {
  try {
    const tok = typeof localStorage !== 'undefined' ? localStorage.getItem(AUTH_TOKEN_KEY) || '' : '';
    const org = typeof localStorage !== 'undefined' ? localStorage.getItem(ACTIVE_ORG_KEY) || '' : '';
    // Use only tail fingerprint of JWT (never stores raw secret in cache keys)
    return `${tok.slice(-12)}|${org}`;
  } catch {
    return '|';
  }
}

export function sanitizeClientEndpoint(endpoint: string): string {
  const pathOnly = String(endpoint || '/').split('?')[0];
  return pathOnly.replace(/(\/api\/r\/|\/r\/)[^/]+/i, '$1:token').slice(0, 160);
}

function classifyClientRequestCategory(endpoint: string, hasAuth: boolean): ClientRequestCategory {
  if (endpoint.includes('/auth/refresh')) return 'refresh';
  if (endpoint.startsWith('/saas/auth/') || endpoint.startsWith('/crm/auth/')) return 'auth';
  if (hasAuth) return 'authenticated';
  return 'public';
}

function recordClientTelemetry(event: ClientRequestTelemetryEvent): void {
  clientRequestTelemetry.push(event);
  if (clientRequestTelemetry.length > MAX_CLIENT_TELEMETRY_EVENTS) {
    clientRequestTelemetry.shift();
  }
}

export function getClientRequestTelemetrySnapshot(): ClientRequestTelemetryEvent[] {
  return clientRequestTelemetry.slice();
}

export function resetClientRequestTelemetryForTests(): void {
  clientRequestTelemetry.length = 0;
  endpointThrottleUntilMs.clear();
}

function getCachedTenantRead<T>(key: string, scopeKey: string): T | null {
  const entry = cachedTenantReads.get(key);
  if (!entry) return null;
  if (entry.scopeKey !== scopeKey || entry.expiresAt <= Date.now()) {
    cachedTenantReads.delete(key);
    return null;
  }
  return entry.value as T;
}

function setCachedTenantRead<T>(key: string, scopeKey: string, value: T, ttlMs: number): void {
  cachedTenantReads.set(key, { value, scopeKey, expiresAt: Date.now() + ttlMs });
  if (cachedTenantReads.size > 200) {
    const now = Date.now();
    for (const [k, v] of cachedTenantReads.entries()) {
      if (v.expiresAt <= now) cachedTenantReads.delete(k);
    }
    if (cachedTenantReads.size > 200) {
      const oldest = cachedTenantReads.keys().next().value;
      if (oldest !== undefined) cachedTenantReads.delete(oldest);
    }
  }
}

export function invalidateTenantReadCache(prefix?: string): void {
  if (!prefix) {
    cachedTenantReads.clear();
    return;
  }
  for (const k of cachedTenantReads.keys()) {
    if (k.startsWith(prefix)) cachedTenantReads.delete(k);
  }
}

export function invalidateWorkspaceBootstrapCache(): void {
  cachedWorkspacesMeta = null;
  cachedWorkspaceConfigs.clear();
  cachedCrmProjects.clear();
  cachedPublicTenantBrandings.clear();
  cachedTenantReads.clear();
  endpointThrottleUntilMs.clear();
}

export function invalidateCrmProjectsCache(): void {
  cachedCrmProjects.clear();
  invalidateTenantReadCache('analytics:');
}

const MAX_SAFE_GET_RETRIES = 2;

export function parseRetryAfterMs(headerValue: string | null | undefined): number | null {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return null;
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(10_000, Math.max(350, Math.round(sec * 1000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) {
      return Math.min(10_000, Math.max(350, delta));
    }
  }
  return null;
}

export function computeRetryBackoffMs(attempt: number, retryAfterMs?: number | null, jitterFn = Math.random): number {
  const jitter = Math.round(Math.max(0, Math.min(1, jitterFn())) * 250);
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(10_000, retryAfterMs + jitter);
  }
  const base = Math.min(8_000, 400 * Math.pow(2, Math.max(0, attempt)));
  return base + jitter;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    const abortErr: any = new Error('Request cancelled.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr: any = new Error('Request cancelled.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function buildInFlightGetKey(url: string, options: RequestInit): string | null {
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET') return null;
  const headersObj =
    options.headers && !(options.headers instanceof Headers) && !Array.isArray(options.headers)
      ? (options.headers as Record<string, string>)
      : {};
  const orgKey = headersObj['X-Organization-Id'] || localStorage.getItem(ACTIVE_ORG_KEY) || '';
  const slugKey = headersObj['X-Organization-Slug'] || localStorage.getItem(PUBLIC_WORKSPACE_KEY) || '';
  const authHeader = headersObj.Authorization || headersObj.authorization || '';
  const authFingerprint = authHeader ? authHeader.slice(-12) : 'anon';
  return `${authFingerprint}|${orgKey}|${slugKey}|${url}`;
}

// Safe central request handler that guarantees proper JSON parsing, transparent single-flight 15m token refresh,
// per-endpoint Retry-After cooldown protection, observability, and graceful error messages
async function request<T = any>(
  endpoint: string, 
  options: RequestInit = {}, 
  fallbackMessage = 'Request failed',
  retryCount = 0,
  didRefreshAuth = false
): Promise<T> {
  const url = resolveApiUrl(endpoint);
  const methodUpper = (options.method || 'GET').toUpperCase();
  const headersForMeta =
    options.headers && !(options.headers instanceof Headers) && !Array.isArray(options.headers)
      ? (options.headers as Record<string, string>)
      : {};
  const hasAuthHeaderMeta = Boolean(headersForMeta.Authorization || headersForMeta.authorization);
  const sanitizedEndpoint = sanitizeClientEndpoint(endpoint);
  const category = classifyClientRequestCategory(endpoint, hasAuthHeaderMeta);
  const throttleKey = `${methodUpper}|${sanitizedEndpoint}`;

  const dedupeKey = retryCount === 0 && !didRefreshAuth ? buildInFlightGetKey(url, options) : null;
  if (dedupeKey) {
    const existing = inFlightGetRequests.get(dedupeKey);
    if (existing) {
      return existing as Promise<T>;
    }
  }

  const execute = async (): Promise<T> => {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    // Respect active per-endpoint 429 cooldown window on safe GET retries to stop retry storms
    const activeCooldownUntil = endpointThrottleUntilMs.get(throttleKey) || 0;
    if (methodUpper === 'GET' && activeCooldownUntil > Date.now()) {
      const waitMs = Math.min(MAX_ENDPOINT_THROTTLE_COOLDOWN_MS, activeCooldownUntil - Date.now());
      if (retryCount > 0) {
        await sleepWithAbort(waitMs, options.signal);
      } else if (waitMs > 500) {
        const retrySec = Math.max(1, Math.ceil(waitMs / 1000));
        const cooldownErr: any = new Error(`Please wait ${retrySec}s before retrying this request.`);
        cooldownErr.status = 429;
        cooldownErr.code = 'RATE_LIMIT_COOLDOWN';
        cooldownErr.retryable = true;
        cooldownErr.retryAfterSeconds = retrySec;
        cooldownErr.rateLimitOrigin = 'application';
        recordClientTelemetry({
          timestamp: new Date().toISOString(),
          endpoint: sanitizedEndpoint,
          method: methodUpper,
          category,
          status: 429,
          retryAttempts: retryCount,
          latencyMs: 0,
          origin: 'application',
          requestId: null,
        });
        throw cooldownErr;
      }
    }

    let res: Response;
    try {
      // Workspace data is private and mutable. In particular, an import cleanup
      // must be reflected by the next directory/analytics request rather than a
      // browser cache entry from before the cleanup transaction committed.
      res = await fetch(url, {
        ...options,
        credentials: options.credentials ?? 'include',
        cache: options.cache ?? 'no-store',
      });
    } catch (netErr: any) {
      if (netErr?.name === 'AbortError' || options.signal?.aborted) {
        throw netErr;
      }
      const elapsedMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt) * 10) / 10;
      recordClientTelemetry({
        timestamp: new Date().toISOString(),
        endpoint: sanitizedEndpoint,
        method: methodUpper,
        category,
        status: 0,
        retryAttempts: retryCount,
        latencyMs: elapsedMs,
        origin: 'network',
        requestId: null,
      });
      // Controlled bounded retry with exponential backoff + jitter ONLY for safe idempotent GET requests
      if (methodUpper === 'GET' && retryCount < MAX_SAFE_GET_RETRIES) {
        const delayMs = computeRetryBackoffMs(retryCount);
        await sleepWithAbort(delayMs, options.signal);
        return request<T>(endpoint, options, fallbackMessage, retryCount + 1, didRefreshAuth);
      }
      console.error(`[API Network Error] ${options.method || 'GET'} ${url}:`, netErr);
      const networkError: any = new Error('Unable to connect to the server. Please check your network connection.');
      networkError.code = 'NETWORK_ERROR';
      networkError.retryable = true;
      throw networkError;
    }

    const elapsedMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt) * 10) / 10;
    const responseReqId = res.headers.get('x-request-id') || null;
    const rlOriginHeader = (res.headers.get('x-rate-limit-origin') || '').toLowerCase();
    const rateLimitOrigin: ClientRequestOrigin =
      rlOriginHeader === 'application' ? 'application' : res.status === 429 ? 'upstream' : 'application';

    if (res.status === 429) {
      const retryMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? 1500;
      endpointThrottleUntilMs.set(throttleKey, Date.now() + Math.min(MAX_ENDPOINT_THROTTLE_COOLDOWN_MS, retryMs));
    }

    recordClientTelemetry({
      timestamp: new Date().toISOString(),
      endpoint: sanitizedEndpoint,
      method: methodUpper,
      category,
      status: res.status,
      retryAttempts: retryCount,
      latencyMs: elapsedMs,
      origin: rateLimitOrigin,
      requestId: responseReqId,
    });

    const contentType = res.headers.get('content-type') || '';

    // Respect HTTP 429 Retry-After / exponential backoff + jitter ONLY for safe idempotent GET requests
    // (never blindly retry auth endpoints or state-mutating POST/PUT/PATCH/DELETE calls).
    const isAuthPath = endpoint.startsWith('/saas/auth/') || endpoint.startsWith('/crm/auth/');
    if (
      methodUpper === 'GET' &&
      !isAuthPath &&
      retryCount < MAX_SAFE_GET_RETRIES &&
      (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504)
    ) {
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get('retry-after')) : null;
      const delayMs = computeRetryBackoffMs(retryCount, retryAfterMs);
      await sleepWithAbort(delayMs, options.signal);
      return request<T>(endpoint, options, fallbackMessage, retryCount + 1, didRefreshAuth);
    }

    if (contentType.includes('application/json')) {
      let data: any;
      try {
        data = await res.json();
      } catch (parseErr) {
        throw new Error(`Failed to parse server response from ${endpoint}.`);
      }

      if (!res.ok) {
        // Transparent single-flight + cross-tab coordinated refresh when an authenticated request hits an expired 15m access JWT
        const headersObj = (options.headers && !(options.headers instanceof Headers) && !Array.isArray(options.headers))
          ? (options.headers as Record<string, string>)
          : null;
        const authVal = headersObj?.Authorization || headersObj?.authorization || '';
        const failedToken = authVal.startsWith('Bearer ') ? authVal.slice(7).trim() : null;
        const hadAuthHeader = Boolean(authVal);
        const isAuthEndpoint = endpoint.startsWith('/saas/auth/') || endpoint.startsWith('/crm/auth/');
        if (hadAuthHeader && !didRefreshAuth && !isAuthEndpoint && isExpiredAccessTokenResponse(res.status, data)) {
          const refreshedToken = await refreshStaffAccessToken(failedToken);
          if (refreshedToken) {
            const nextHeaders = { ...(headersObj || {}), Authorization: `Bearer ${refreshedToken}` };
            return request<T>(endpoint, { ...options, headers: nextHeaders }, fallbackMessage, retryCount, true);
          }
        }

        const baseErrorMsg = typeof data?.error === 'string'
          ? data.error 
          : (data?.error?.message || data?.message || `${fallbackMessage} (HTTP ${res.status})`);
        const validationDetails = Array.isArray(data?.error?.details)
          ? data.error.details
              .slice(0, 3)
              .map((d: any) => {
                const field = typeof d?.path === 'string' && d.path.trim() ? `${d.path.trim()}: ` : '';
                const msg = typeof d?.message === 'string' ? d.message.trim() : '';
                return msg ? `${field}${msg}` : '';
              })
              .filter(Boolean)
              .join('; ')
          : '';
        const errorMsg = validationDetails ? `${baseErrorMsg} (${validationDetails})` : baseErrorMsg;
        const err: any = new Error(errorMsg);
        err.status = res.status;
        err.data = data;
        err.code = data?.code || data?.error?.code;
        err.retryable = typeof data?.retryable === 'boolean' ? data.retryable : res.status >= 500 || res.status === 429;
        if (res.status === 429) {
          err.rateLimitOrigin = data?.origin === 'application' || rlOriginHeader === 'application' ? 'application' : 'upstream';
        }
        const headerRetryAfter = res.headers.get('retry-after');
        const parsedRetrySec =
          typeof data?.retryAfterSeconds === 'number' && Number.isFinite(data.retryAfterSeconds) && data.retryAfterSeconds > 0
            ? Math.ceil(data.retryAfterSeconds)
            : headerRetryAfter && Number.isFinite(Number(headerRetryAfter)) && Number(headerRetryAfter) > 0
              ? Math.ceil(Number(headerRetryAfter))
              : undefined;
        if (parsedRetrySec !== undefined) {
          err.retryAfterSeconds = parsedRetrySec;
        }
        err.correlationId = data?.correlationId || data?.error?.correlationId;
        err.requiresMapping = data?.requiresMapping;
        err.availableHeaders = data?.availableHeaders;
        err.identifierCandidates = data?.identifierCandidates;
        throw err;
      }
      return data as T;
    }

    // Non-JSON response (e.g. 500 HTML error page, 502 Bad Gateway text, 404 HTML)
    const rawText = await res.text().catch(() => '');
    console.error(`[API Error] Non-JSON response from ${url} [Status ${res.status}]:`, rawText.slice(0, 200));

    if (res.status === 429) {
      const headerRetryAfter = res.headers.get('retry-after');
      const retrySec = headerRetryAfter && Number.isFinite(Number(headerRetryAfter)) && Number(headerRetryAfter) > 0
        ? Math.ceil(Number(headerRetryAfter))
        : 15;
      const rateErr: any = new Error(`Too many requests. Please wait ${retrySec}s and try again.`);
      rateErr.status = 429;
      rateErr.code = 'RATE_LIMIT_EXCEEDED';
      rateErr.retryable = true;
      rateErr.retryAfterSeconds = retrySec;
      throw rateErr;
    }
    if (res.status === 404) {
      throw new Error(`API endpoint '${endpoint}' not found (HTTP 404).`);
    }
    if (res.status >= 500) {
      const method = (options.method || 'GET').toUpperCase();
      if (method === 'GET' && retryCount < 1) {
        await new Promise(r => setTimeout(r, 1000));
        return request<T>(endpoint, options, fallbackMessage, retryCount + 1);
      }
      const serverErr: any = new Error(`Server encountered an issue (HTTP ${res.status}). Please try again shortly.`);
      serverErr.status = res.status;
      serverErr.code = 'SERVER_ERROR';
      serverErr.retryable = true;
      throw serverErr;
    }

    throw new Error(`${fallbackMessage} (HTTP ${res.status}).`);
  };

  if (!dedupeKey) {
    return execute();
  }

  const inflight = execute().finally(() => {
    inFlightGetRequests.delete(dedupeKey);
  });
  inFlightGetRequests.set(dedupeKey, inflight);
  return inflight;
}

export const api = {
  // -------------------------------------------------------------
  // WORKSPACE / ORGANIZATION SELECTION
  // -------------------------------------------------------------
  getActiveOrganizationId(): string | null {
    return localStorage.getItem(ACTIVE_ORG_KEY);
  },

  setActiveOrganizationId(organizationId: string | null): void {
    const prev = localStorage.getItem(ACTIVE_ORG_KEY);
    if (organizationId) {
      localStorage.setItem(ACTIVE_ORG_KEY, organizationId);
    } else {
      localStorage.removeItem(ACTIVE_ORG_KEY);
    }
    if (prev !== (organizationId || null)) {
      cachedWorkspaceConfigs.clear();
      cachedCrmProjects.clear();
    }
  },

  setPublicWorkspaceSlug(slug: string | null): void {
    if (slug) {
      localStorage.setItem(PUBLIC_WORKSPACE_KEY, slug);
    } else {
      localStorage.removeItem(PUBLIC_WORKSPACE_KEY);
    }
  },

  clearWorkspaceState(): void {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(ACTIVE_ORG_KEY);
    invalidateWorkspaceBootstrapCache();
  },

  async getOrganizations(): Promise<OrganizationSummary[]> {
    const data = await request<{ organizations: OrganizationSummary[] }>(
      '/organizations',
      { headers: getCrmHeaders() },
      'Failed to load organizations'
    );
    return data.organizations || [];
  },

  async createOrganization(payload: { slug: string; displayName: string; publicCatalogEnabled?: boolean }) {
    return request(
      '/organizations',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create organization'
    );
  },

  async getOrganizationContext(organizationId: string): Promise<{ organization: any; settings: any; tenantContext: TenantContextSummary }> {
    return request(
      `/organizations/${organizationId}`,
      { headers: getCrmHeaders() },
      'Failed to load organization workspace'
    );
  },

  // -------------------------------------------------------------
  // PUBLIC CUSTOMER APIS
  // -------------------------------------------------------------
  async getPublicProjects(): Promise<Project[]> {
    const data = await request<{ success: boolean; projects: Project[] }>(
      '/public/projects',
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load projects'
    );
    return data.projects || [];
  },

  async getPublicProject(slug: string): Promise<Project> {
    const data = await request<{ success: boolean; project: Project }>(
      `/public/projects/${slug}`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load project'
    );
    return data.project;
  },

  async getProjectLayout(slug: string): Promise<LayoutPlan | null> {
    const data = await request<{ success: boolean; layout: LayoutPlan | null }>(
      `/public/projects/${slug}/layout`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load layout'
    );
    return data.layout ?? null;
  },

  async getProjectBuildings(slug: string): Promise<Building[]> {
    const data = await request<{ success: boolean; buildings: Building[] }>(
      `/public/projects/${slug}/buildings`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load buildings'
    );
    return data.buildings || [];
  },

  async getPublicProperties(filter: any): Promise<{ properties: Property[]; total: number }> {
    const query = new URLSearchParams();
    Object.entries(filter || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') query.append(k, String(v));
    });
    const data = await request<{ success: boolean; properties: Property[]; total: number }>(
      `/public/properties?${query.toString()}`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to search properties'
    );
    return { properties: data.properties || [], total: data.total || 0 };
  },

  async getPropertyById(id: string): Promise<Property> {
    const data = await request<{ success: boolean; property: Property }>(
      `/public/properties/${id}`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load property'
    );
    return data.property;
  },

  async compareProperties(propertyIds: string[]): Promise<Property[]> {
    const data = await request<{ success: boolean; comparison: Property[] }>(
      '/public/properties/compare',
      {
        method: 'POST',
        headers: getPublicWorkspaceHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ propertyIds })
      },
      'Failed to compare properties'
    );
    return data.comparison || [];
  },

  async getProjectLayoutAnalysis(slug: string) {
    const data = await request<{ success: boolean; analysis: any }>(
      `/public/projects/${slug}/layout-analysis`,
      { headers: getPublicWorkspaceHeaders() },
      'Failed to load layout analysis'
    );
    return data.analysis;
  },

  async submitEnquiry(payload: { projectId: string; propertyId?: string; customerName: string; customerPhone: string; customerEmail?: string; message?: string }) {
    return request(
      '/public/enquiries',
      {
        method: 'POST',
        headers: getPublicWorkspaceHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      },
      'Failed to submit enquiry'
    );
  },

  // -------------------------------------------------------------
  // ASK NOVA AI INTEGRATION
  // -------------------------------------------------------------
  async askNova(messages: { role: string; content: string }[], projectSlug?: string) {
    return request(
      '/ai/ask',
      {
        method: 'POST',
        headers: getPublicWorkspaceHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ messages, projectSlug })
      },
      'AI Assistant unavailable'
    );
  },

  // -------------------------------------------------------------
  // CRM APIS
  // -------------------------------------------------------------
  async login(username: string, password: string): Promise<{ token: string; user: User }> {
    const data = await request<{ token: string; user: User }>(
      '/crm/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      },
      'Login failed'
    );
    if (data.token) {
      localStorage.setItem('nova_auth_token', data.token);
    }
    return data;
  },

  async getMe(): Promise<User> {
    const data = await request<{ user: User; organizations?: OrganizationSummary[] }>(
      '/crm/auth/me',
      { headers: getCrmHeaders() },
      'Unauthorized'
    );
    return { ...data.user, organizations: data.organizations };
  },

  async getCrmProjects(forceRefresh = false): Promise<Project[]> {
    const scopeKey = getCurrentAuthScopeKey();
    const cached = cachedCrmProjects.get(scopeKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const data = await request<{ projects: Project[] }>(
      '/crm/projects',
      { headers: getCrmHeaders() },
      'Failed to load projects'
    );
    const list = data.projects || [];
    cachedCrmProjects.set(scopeKey, {
      value: list,
      expiresAt: Date.now() + CRM_PROJECTS_CACHE_TTL_MS,
      scopeKey,
    });
    return list;
  },

  async createProject(payload: {
    name: string;
    project_type: 'PLOT' | 'APARTMENT' | 'COMMERCIAL';
    location: string;
    city?: string;
    description?: string;
    highlights?: string[];
    amenities?: string[];
    status?: string;
    is_published?: boolean;
    total_area_reference?: string;
    total_units_reference?: number;
    cover_image?: string;
  }): Promise<Project> {
    const data = await request<{ project: Project }>(
      '/crm/projects',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      },
      'Failed to create project'
    );
    cachedCrmProjects.clear();
    return data.project;
  },

  async deleteProject(id: string): Promise<{ success: boolean; message: string }> {
    const res = await request<{ success: boolean; message: string }>(
      `/crm/projects/${id}`,
      {
        method: 'DELETE',
        headers: getCrmHeaders()
      },
      'Failed to delete project'
    );
    cachedCrmProjects.clear();
    return res;
  },

  async updateProject(id: string, updates: Partial<Project>): Promise<Project> {
    const data = await request<{ project: Project }>(
      `/crm/projects/${id}`,
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updates)
      },
      'Failed to update project'
    );
    cachedCrmProjects.clear();
    return data.project;
  },

  async getProjectHealth(id: string) {
    const data = await request<{ health: any }>(
      `/crm/projects/${id}/health`,
      { headers: getCrmHeaders() },
      'Failed to load project health'
    );
    return data.health;
  },

  async approveLayoutAnalysis(id: string, updates: any) {
    const data = await request<{ analysis: any }>(
      `/crm/projects/${id}/layout-analysis/approve`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(updates)
      },
      'Failed to approve layout analysis'
    );
    return data.analysis;
  },

  async reconfigureProjectType(id: string, newType: 'PLOT' | 'APARTMENT' | 'COMMERCIAL', reason: string) {
    const res = await request(
      `/crm/projects/${id}/reconfigure`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ newType, reason })
      },
      'Failed to reconfigure project'
    );
    cachedCrmProjects.clear();
    return res;
  },

  async getCrmProperties(filter: any): Promise<{ properties: Property[]; total: number }> {
    const query = new URLSearchParams();
    Object.entries(filter || {}).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') query.append(k, String(v));
    });
    const data = await request<{ properties: Property[]; total: number }>(
      `/crm/properties?${query.toString()}`,
      { headers: getCrmHeaders() },
      'Failed to load inventory'
    );
    return { properties: data.properties || [], total: data.total || 0 };
  },

  async createProperty(propertyData: any): Promise<Property> {
    const data = await request<{ property: Property }>(
      '/crm/properties',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(propertyData)
      },
      'Failed to create property'
    );
    return data.property;
  },

  async updateProperty(id: string, propertyData: any, isDraft = false): Promise<Property> {
    const data = await request<{ property: Property }>(
      `/crm/properties/${id}?draft=${isDraft}`,
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(propertyData)
      },
      'Failed to update property'
    );
    return data.property;
  },

  async stageStatusUpdate(id: string, status: string): Promise<Property> {
    const data = await request<{ property: Property }>(
      `/crm/properties/${id}/stage-status`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status })
      },
      'Failed to stage status'
    );
    return data.property;
  },

  async archiveProperty(id: string, reason: string) {
    return request(
      `/crm/properties/${id}/archive`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reason })
      },
      'Failed to archive property'
    );
  },

  async savePropertyGeometry(propertyId: string, layoutId: string, geometryData: any) {
    return request(
      `/crm/properties/${propertyId}/geometry`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ layoutId, geometryData })
      },
      'Failed to save geometry'
    );
  },

  async getPendingDrafts(projectId?: string) {
    const url = projectId ? `/crm/drafts?projectId=${projectId}` : '/crm/drafts';
    return request(url, { headers: getCrmHeaders() }, 'Failed to load drafts');
  },

  async publishDrafts(projectId: string) {
    return request(
      '/crm/publish',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectId })
      },
      'Failed to publish'
    );
  },

  async discardDrafts(projectId: string) {
    return request(
      '/crm/discard-drafts',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ projectId })
      },
      'Failed to discard drafts'
    );
  },

  async uploadExcelForSheets(file: File) {
    const formData = new FormData();
    formData.append('file', file);
    return request(
      '/crm/excel/sheets',
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: formData
      },
      'Failed to parse Excel workbook'
    );
  },

  async getAuditLogs(projectId?: string): Promise<AuditLog[]> {
    const url = projectId ? `/crm/audit-logs?projectId=${projectId}` : '/crm/audit-logs';
    const data = await request<{ logs: AuditLog[] }>(
      url,
      { headers: getCrmHeaders() },
      'Failed to load audit logs'
    );
    return data.logs || [];
  },

  async getProjectLayouts(projectId: string) {
    const data = await request<{ layouts: any[] }>(
      `/crm/projects/${projectId}/layouts`,
      { headers: getCrmHeaders() },
      'Failed to fetch project layouts'
    );
    return data.layouts || [];
  },

  async uploadProjectLayout(projectId: string, file: File, name?: string, layoutType?: string, isDraft?: boolean) {
    const formData = new FormData();
    formData.append('file', file);
    if (name) formData.append('name', name);
    if (layoutType) formData.append('layoutType', layoutType);
    if (isDraft) formData.append('isDraft', 'true');
    return request(
      `/crm/projects/${projectId}/layout`,
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: formData
      },
      'Failed to upload layout'
    );
  },

  async publishProjectLayout(projectId: string, layoutId: string) {
    return request(
      `/crm/projects/${projectId}/layouts/${layoutId}/publish`,
      {
        method: 'POST',
        headers: getCrmHeaders()
      },
      'Failed to publish layout'
    );
  },

  async deleteProjectLayout(projectId: string, layoutId: string) {
    return request(
      `/crm/projects/${projectId}/layouts/${layoutId}`,
      {
        method: 'DELETE',
        headers: getCrmHeaders()
      },
      'Failed to delete layout'
    );
  },

  async deactivateProjectLayout(projectId: string) {
    return request(
      `/crm/projects/${projectId}/layout`,
      {
        method: 'DELETE',
        headers: getCrmHeaders()
      },
      'Failed to deactivate layout'
    );
  },

  async generateExcelPreview(file: File, projectId: string, sheetName: string, customMapping?: any) {
    const formData = new FormData();
    formData.append('file', file);
    formData.append('projectId', projectId);
    formData.append('sheetName', sheetName);
    if (customMapping) {
      formData.append('customMapping', JSON.stringify(customMapping));
    }
    const data = await request<{ preview: any }>(
      '/crm/excel/preview',
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: formData
      },
      'Failed to generate preview'
    );
    return data.preview;
  },

  async applyExcelImport(
    importId: string,
    options?: {
      skipInvalid?: boolean;
      rowActions?: Record<number, any>;
      duplicatePolicy?: 'SKIP' | 'UPDATE' | 'IMPORT_NEW_ONLY';
    }
  ) {
    return request(
      '/crm/excel/apply',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          importId,
          skipInvalid: options?.skipInvalid,
          rowActions: options?.rowActions,
          duplicatePolicy: options?.duplicatePolicy,
        })
      },
      'Failed to apply import'
    );
  },

  async downloadPropertyImportTemplate(): Promise<Blob> {
    const res = await fetch(`${API_BASE}/crm/excel/template`, {
      headers: getCrmHeaders(),
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Failed to download Excel template (HTTP ${res.status}).`);
    }
    return res.blob();
  },

  async getPropertyImportHistory(projectId?: string, limit = 25): Promise<any[]> {
    const params = new URLSearchParams();
    if (projectId) params.set('projectId', projectId);
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    const data = await request<{ imports: any[] }>(
      `/crm/excel/history${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load property import history'
    );
    return data.imports || [];
  },

  async downloadPropertyImportErrorsCsv(importId: string): Promise<string> {
    const res = await fetch(`${API_BASE}/crm/excel/imports/${encodeURIComponent(importId)}/errors.csv`, {
      headers: getCrmHeaders(),
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Failed to download import error report (HTTP ${res.status}).`);
    }
    return res.text();
  },

  async clearProjectInventory(projectId: string, confirmation: string) {
    const res = await request(
      `/crm/projects/${projectId}/clear-inventory`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ confirmation })
      },
      'Failed to clear project inventory'
    );
    cachedCrmProjects.clear();
    return res;
  },

  // -------------------------------------------------------------
  // STAGE 4.1 UNIVERSAL REAL ESTATE DATA INGESTION ENGINE
  // -------------------------------------------------------------
  async getIngestionSchema() {
    return request<{ success: boolean; categories: any[]; canonicalFields: any[] }>(
      '/crm/ingestion/schema',
      { headers: getCrmHeaders() },
      'Failed to load ingestion schema'
    );
  },

  async listIngestionTemplates(category?: string) {
    const query = category ? `?category=${encodeURIComponent(category)}` : '';
    return request<{ success: boolean; templates: any[] }>(
      `/crm/ingestion/templates${query}`,
      { headers: getCrmHeaders() },
      'Failed to load mapping templates'
    );
  },

  async saveIngestionTemplate(input: {
    name: string;
    datasetCategory: string;
    columnMappings: Record<string, string>;
  }) {
    return request<{ success: boolean; template: any }>(
      '/crm/ingestion/templates',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(input),
      },
      'Failed to save mapping template'
    );
  },

  async uploadAndAnalyzeIngestion(
    file: File,
    options?: {
      projectId?: string | null;
      sheetName?: string;
      datasetCategory?: string;
      templateId?: string | null;
      manualMappings?: Record<string, string>;
    }
  ) {
    const formData = new FormData();
    formData.append('file', file);
    if (options?.projectId) formData.append('projectId', options.projectId);
    if (options?.sheetName) formData.append('sheetName', options.sheetName);
    if (options?.datasetCategory) formData.append('datasetCategory', options.datasetCategory);
    if (options?.templateId) formData.append('templateId', options.templateId);
    if (options?.manualMappings) formData.append('manualMappings', JSON.stringify(options.manualMappings));

    return request<{ success: boolean; analysis: any }>(
      '/crm/ingestion/upload-analyze',
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: formData,
      },
      'Failed to analyze uploaded dataset'
    );
  },

  async reanalyzeIngestion(
    importId: string,
    options: {
      projectId?: string | null;
      sheetName?: string;
      explicitCategory?: string;
      manualMappings?: Record<string, string>;
      templateId?: string | null;
    }
  ) {
    return request<{ success: boolean; analysis: any }>(
      `/crm/ingestion/${encodeURIComponent(importId)}/reanalyze`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(options),
      },
      'Failed to reanalyze stored import'
    );
  },

  async approveIngestion(importId: string, options?: { skipInvalid?: boolean; allowWarnings?: boolean }) {
    return request<any>(
      `/crm/ingestion/${encodeURIComponent(importId)}/approve`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(options || { skipInvalid: true, allowWarnings: true }),
      },
      'Failed to execute approved import'
    );
  },

  async retryIngestion(importId: string) {
    return request<any>(
      `/crm/ingestion/${encodeURIComponent(importId)}/retry`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
      },
      'Failed to retry import'
    );
  },

  async cancelIngestion(importId: string) {
    return request<any>(
      `/crm/ingestion/${encodeURIComponent(importId)}/cancel`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
      },
      'Failed to cancel import'
    );
  },

  async listIngestionHistory(limit = 30, offset = 0) {
    return request<{ success: boolean; imports: any[] }>(
      `/crm/ingestion/history?limit=${limit}&offset=${offset}`,
      { headers: getCrmHeaders() },
      'Failed to load import history'
    );
  },

  async getIngestionDetail(
    importId: string,
    filters?: { validationTier?: string; duplicateStatus?: string; limit?: number; offset?: number }
  ) {
    const params = new URLSearchParams();
    if (filters?.validationTier) params.set('validationTier', filters.validationTier);
    if (filters?.duplicateStatus) params.set('duplicateStatus', filters.duplicateStatus);
    if (filters?.limit) params.set('limit', String(filters.limit));
    if (filters?.offset) params.set('offset', String(filters.offset));
    const qs = params.toString();
    return request<{ success: boolean; importRecord: any; rows: any[]; duplicateCandidates: any[] }>(
      `/crm/ingestion/${encodeURIComponent(importId)}${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to fetch import details'
    );
  },

  async downloadIngestionReportCsv(importId: string): Promise<string> {
    const res = await fetch(`${API_BASE}/crm/ingestion/${encodeURIComponent(importId)}/report?format=csv`, {
      headers: getCrmHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Failed to download validation report (HTTP ${res.status}).`);
    }
    return res.text();
  },

  // -------------------------------------------------------------
  // STAGE 4.2 UNIVERSAL SAAS AUTH, ONBOARDING, INVITATIONS,
  // CROSS-DATASET RELATIONSHIPS & CUSTOMER 360 APIS
  // -------------------------------------------------------------
  async getPlatformMeta() {
    return request<{
      success: boolean;
      productName: string;
      productTagline: string;
      publicShowcases: Array<{ slug: string; displayName: string; businessCategory: string; tagline?: string }>;
    }>('/saas/platform-meta', {}, 'Failed to load platform metadata');
  },

  async registerSaasUser(payload: { email: string; password: string; displayName: string; username?: string }) {
    const data = await request<any>(
      '/saas/auth/register',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'Registration failed'
    );
    if (data.token) localStorage.setItem(AUTH_TOKEN_KEY, data.token);
    return data;
  },

  async loginSaasUser(identifier: string, password: string) {
    const data = await request<any>(
      '/saas/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password }),
      },
      'Sign in failed'
    );
    invalidateWorkspaceBootstrapCache();
    if (data.token) localStorage.setItem(AUTH_TOKEN_KEY, data.token);
    if (Array.isArray(data.organizations)) {
      cachedWorkspacesMeta = {
        value: data.organizations,
        expiresAt: Date.now() + WORKSPACE_META_CACHE_TTL_MS,
        scopeKey: getCurrentAuthScopeKey(),
      };
    }
    return data;
  },

  async getSaasSession() {
    return request<{ success: boolean; user: any; organizations: OrganizationSummary[] }>(
      '/saas/auth/me',
      { headers: getCrmHeaders() },
      'Failed to load session'
    );
  },

  async forgotPassword(email: string) {
    return request<{ success: boolean; requested: boolean; resetToken?: string }>(
      '/saas/auth/forgot-password',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      },
      'Failed to initiate password reset'
    );
  },

  async resetPassword(token: string, newPassword: string) {
    return request<{ success: boolean; reset: boolean }>(
      '/saas/auth/reset-password',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, newPassword }),
      },
      'Failed to reset password'
    );
  },

  async changePassword(currentPassword: string, newPassword: string) {
    const data = await request<{ success: boolean; changed: boolean; token: string }>(
      '/saas/auth/change-password',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ currentPassword, newPassword }),
      },
      'Failed to update password'
    );
    if (data.token) localStorage.setItem(AUTH_TOKEN_KEY, data.token);
    invalidateWorkspaceBootstrapCache();
    return data;
  },

  async onboardCompany(payload: {
    companyName: string;
    organizationSlug?: string;
    businessCategory?: string;
    businessEmail?: string;
    contactPhone?: string;
    country?: string;
    publicCatalogEnabled?: boolean;
    account?: { email: string; password: string; displayName: string; username?: string };
  }) {
    const data = await request<any>(
      '/saas/onboarding',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Company registration failed'
    );
    invalidateWorkspaceBootstrapCache();
    if (data.token) localStorage.setItem(AUTH_TOKEN_KEY, data.token);
    if (data.organization?.id) localStorage.setItem(ACTIVE_ORG_KEY, data.organization.id);
    if (Array.isArray(data.organizations)) {
      cachedWorkspacesMeta = {
        value: data.organizations,
        expiresAt: Date.now() + WORKSPACE_META_CACHE_TTL_MS,
        scopeKey: getCurrentAuthScopeKey(),
      };
    }
    return data;
  },

  async uploadWorkspaceLogo(organizationId: string, file: File) {
    const fd = new FormData();
    fd.append('logo', file);
    const res = await request<{ success: boolean; hasLogo: boolean; mimeType: string; sizeBytes: number }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/logo`,
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: fd,
      },
      'Failed to upload company logo'
    );
    cachedWorkspaceConfigs.delete(organizationId);
    cachedPublicTenantBrandings.clear();
    return res;
  },

  async deleteWorkspaceLogo(organizationId: string) {
    const res = await request<{ success: boolean; hasLogo: boolean }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/logo`,
      {
        method: 'DELETE',
        headers: getCrmHeaders(),
      },
      'Failed to remove company logo'
    );
    cachedWorkspaceConfigs.delete(organizationId);
    cachedPublicTenantBrandings.clear();
    return res;
  },

  async fetchWorkspaceLogoBlobUrl(organizationId: string): Promise<string | null> {
    const dedupeKey = `${getCurrentAuthScopeKey()}|logo|${organizationId}`;
    const existing = inFlightLogoRequests.get(dedupeKey);
    if (existing) return existing;

    const promise = (async () => {
      try {
        const res = await fetch(`${API_BASE}/saas/workspaces/${encodeURIComponent(organizationId)}/logo`, {
          headers: getCrmHeaders(),
          credentials: 'include',
          cache: 'no-store',
        });
        if (!res.ok) return null;
        const blob = await res.blob();
        return URL.createObjectURL(blob);
      } catch {
        return null;
      }
    })().finally(() => {
      inFlightLogoRequests.delete(dedupeKey);
    });
    inFlightLogoRequests.set(dedupeKey, promise);
    return promise;
  },

  async getSaasWorkspaces(forceRefresh = false): Promise<OrganizationSummary[]> {
    const scopeKey = getCurrentAuthScopeKey();
    if (
      !forceRefresh &&
      cachedWorkspacesMeta &&
      cachedWorkspacesMeta.scopeKey.split('|')[0] === scopeKey.split('|')[0] &&
      cachedWorkspacesMeta.expiresAt > Date.now()
    ) {
      return cachedWorkspacesMeta.value;
    }
    const data = await request<{ success: boolean; organizations: OrganizationSummary[] }>(
      '/saas/workspaces',
      { headers: getCrmHeaders() },
      'Failed to load workspaces'
    );
    const list = data.organizations || [];
    cachedWorkspacesMeta = {
      value: list,
      expiresAt: Date.now() + WORKSPACE_META_CACHE_TTL_MS,
      scopeKey,
    };
    return list;
  },

  async getWorkspaceConfig(organizationId: string, forceRefresh = false) {
    const scopeKey = getCurrentAuthScopeKey();
    const cached = cachedWorkspaceConfigs.get(organizationId);
    if (!forceRefresh && cached && cached.scopeKey === scopeKey && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const data = await request<{ success: boolean; organization: any; settings: any; applicationProfile?: any; tenantContext: any }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/config`,
      { headers: getCrmHeaders() },
      'Failed to load workspace settings'
    );
    cachedWorkspaceConfigs.set(organizationId, {
      value: data,
      expiresAt: Date.now() + WORKSPACE_META_CACHE_TTL_MS,
      scopeKey,
    });
    return data;
  },

  async updateWorkspaceConfig(organizationId: string, payload: Record<string, unknown>) {
    const res = await request<{ success: boolean }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/config`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update workspace settings'
    );
    cachedWorkspaceConfigs.delete(organizationId);
    cachedWorkspacesMeta = null;
    cachedPublicTenantBrandings.clear();
    return res;
  },

  async submitPublicContact(payload: {
    fullName: string;
    workEmail: string;
    companyName: string;
    industry?: string;
    message: string;
    website?: string;
  }) {
    return request<{ success: boolean; referenceId: string; message: string }>(
      '/saas/contact',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      'Failed to submit contact request'
    );
  },

  async inspectInvitation(token: string) {
    return request<{ success: boolean; invitation: any }>(
      `/saas/invitations/inspect?token=${encodeURIComponent(token)}`,
      {},
      'Failed to inspect invitation'
    );
  },

  async acceptInvitation(token: string) {
    const res = await request<{ success: boolean; organizationId: string; roleKeys: string[]; organizations: OrganizationSummary[] }>(
      '/saas/invitations/accept',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ token }),
      },
      'Failed to accept invitation'
    );
    invalidateWorkspaceBootstrapCache();
    return res;
  },

  async listWorkspaceInvitations(organizationId: string) {
    return request<{ success: boolean; invitations: any[] }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/invitations`,
      { headers: getCrmHeaders() },
      'Failed to load invitations'
    );
  },

  async createWorkspaceInvitation(organizationId: string, payload: { email: string; roleKeys: string[]; expiresInHours?: number }) {
    return request<{ success: boolean; invitation: any; inviteToken: string }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/invitations`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create invitation'
    );
  },

  async revokeWorkspaceInvitation(organizationId: string, invitationId: string) {
    return request<{ success: boolean }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/invitations/${encodeURIComponent(invitationId)}/revoke`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to revoke invitation'
    );
  },

  async listWorkspaceMembers(organizationId: string) {
    return request<{ success: boolean; members: any[] }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/members`,
      { headers: getCrmHeaders() },
      'Failed to load workspace members'
    );
  },

  async updateWorkspaceMemberStatus(organizationId: string, membershipId: string, status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED') {
    return request<{ success: boolean }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(membershipId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status }),
      },
      'Failed to update membership status'
    );
  },

  async updateWorkspaceMemberRole(organizationId: string, membershipId: string, roleKeys: string[]) {
    return request<{ success: boolean; roleKeys?: string[] }>(
      `/saas/workspaces/${encodeURIComponent(organizationId)}/members/${encodeURIComponent(membershipId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ roleKeys }),
      },
      'Failed to update member role'
    );
  },

  async listDatasetRelationships() {
    return request<{ success: boolean; relationships: any[] }>(
      '/crm/ingestion/relationships',
      { headers: getCrmHeaders() },
      'Failed to load dataset relationships'
    );
  },

  async discoverDatasetRelationships(importId?: string) {
    return request<{ success: boolean; newlyDiscovered: number; relationships: any[] }>(
      '/crm/ingestion/relationships/discover',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(importId ? { importId } : {}),
      },
      'Failed to discover cross-dataset relationships'
    );
  },

  async updateDatasetRelationshipStatus(relationshipId: string, status: 'CONFIRMED' | 'DISMISSED') {
    return request<{ success: boolean }>(
      `/crm/ingestion/relationships/${encodeURIComponent(relationshipId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status }),
      },
      'Failed to update relationship status'
    );
  },

  async listCustomers(filters?: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string; sortBy?: string; limit?: number; offset?: number }) {
    const params = new URLSearchParams();
    if (filters?.q) params.set('q', filters.q);
    if (filters?.city) params.set('city', filters.city);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.verificationStatus) params.set('verificationStatus', filters.verificationStatus);
    if (filters?.segmentId) params.set('segmentId', filters.segmentId);
    if (filters?.sortBy) params.set('sortBy', filters.sortBy);
    if (typeof filters?.limit === 'number') params.set('limit', String(filters.limit));
    if (typeof filters?.offset === 'number') params.set('offset', String(filters.offset));
    const qs = params.toString();
    return request<{ success: boolean; customers: any[]; totalCount?: number; limit?: number; offset?: number }>(
      `/crm/customers${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load customers'
    );
  },

  async listCustomerIds(filters?: { q?: string; city?: string; status?: string; verificationStatus?: string; segmentId?: string; limit?: number }) {
    const params = new URLSearchParams();
    if (filters?.q) params.set('q', filters.q);
    if (filters?.city) params.set('city', filters.city);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.verificationStatus) params.set('verificationStatus', filters.verificationStatus);
    if (filters?.segmentId) params.set('segmentId', filters.segmentId);
    if (typeof filters?.limit === 'number') params.set('limit', String(filters.limit));
    const qs = params.toString();
    return request<{ success: boolean; ids: string[]; totalCount: number; truncated: boolean }>(
      `/crm/customers/ids${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load matching customer IDs'
    );
  },

  async getCustomerDeletionImpact(customerId: string) {
    return request<{ success: boolean; impact: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/deletion-impact`,
      { headers: getCrmHeaders() },
      'Failed to check customer deletion impact'
    );
  },

  async deleteCustomer(customerId: string, payload: { confirmName: string; reason?: string | null; permanent?: boolean }) {
    const res = await request<{ success: boolean; deleted: boolean; mode: 'SOFT_DELETE' | 'PERMANENT_DELETE'; customerId: string; customerName: string; deletedAt: string }>(
      `/crm/customers/${encodeURIComponent(customerId)}`,
      { method: 'DELETE', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to delete customer'
    );
    invalidateTenantReadCache('c360:');
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async restoreCustomer(customerId: string) {
    const res = await request<{ success: boolean; customer: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/restore`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Failed to restore customer'
    );
    invalidateTenantReadCache('c360:');
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async updateCustomerContact(
    customerId: string,
    contactId: string,
    payload: { value?: string; isPrimary?: boolean; verificationStatus?: 'UNVERIFIED' | 'PENDING_REVIEW' | 'VERIFIED' | 'DISPUTED' }
  ) {
    const res = await request<{ success: boolean; contact: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/contacts/${encodeURIComponent(contactId)}`,
      { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to update customer contact'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    return res;
  },

  async getCustomer360(customerId: string, opts?: { forceRefresh?: boolean }) {
    const scopeKey = getCurrentAuthScopeKey();
    const cacheKey = `c360:${customerId}`;
    if (!opts?.forceRefresh) {
      const hit = getCachedTenantRead<any>(cacheKey, scopeKey);
      if (hit) return hit;
    }
    const res = await request<{
      success: boolean;
      customer: any;
      contacts: any[];
      purchases: any[];
      provenance: any[];
      aliases?: any[];
      mergeHistory?: any[];
      qualityIssues?: any[];
      lifecycleEvents?: any[];
      activities?: any[];
      followups?: any[];
      recommendations?: any[];
      preferences?: any;
      consents?: any[];
      communications?: any[];
      enquiries?: any[];
      dataReliability?: any;
      relationshipTimeline?: any;
      inactivityState?: any;
      relationshipInsights?: any[];
    }>(
      `/crm/customers/${encodeURIComponent(customerId)}`,
      { headers: getCrmHeaders() },
      'Failed to load customer profile'
    );
    setCachedTenantRead(cacheKey, scopeKey, res, CUSTOMER_360_CACHE_TTL_MS);
    return res;
  },

  async createCustomer(payload: any) {
    const res = await request<{ success: boolean; customer: any }>(
      '/crm/customers',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create customer'
    );
    invalidateTenantReadCache('c360:');
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async addCustomerContact(customerId: string, payload: { contactType: string; value: string; isPrimary?: boolean }) {
    return request<{ success: boolean; contact: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/contacts`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to add customer contact'
    );
  },

  async listPurchases(filters?: { customerId?: string; projectId?: string; search?: string; includeArchived?: boolean; limit?: number; offset?: number }) {
    const params = new URLSearchParams();
    if (filters?.customerId) params.set('customerId', filters.customerId);
    if (filters?.projectId) params.set('projectId', filters.projectId);
    if (filters?.search) params.set('search', filters.search);
    if (filters?.includeArchived) params.set('includeArchived', 'true');
    if (typeof filters?.limit === 'number') params.set('limit', String(filters.limit));
    if (typeof filters?.offset === 'number') params.set('offset', String(filters.offset));
    const qs = params.toString();
    return request<{
      success: boolean;
      purchases: any[];
      summary?: { totalCount: number; totalAmount: number; verifiedCount: number; archivedCount: number };
    }>(
      `/crm/customers/purchases/ledger${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load purchase ledger'
    );
  },

  async updatePurchase(purchaseId: string, payload: Record<string, unknown>) {
    const res = await request<{ success: boolean; purchase: any }>(
      `/crm/customers/purchases/${encodeURIComponent(purchaseId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update purchase record'
    );
    invalidateTenantReadCache('c360:');
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async deletePurchase(purchaseId: string, payload: { permanent?: boolean; reason?: string | null } = {}) {
    return request<{
      success: boolean;
      purchaseId: string;
      customerId: string;
      mode: 'ARCHIVED_SOFT_DELETE' | 'PERMANENT_DELETE';
      restorable: boolean;
      recoveryWindowDays: number;
      auditLogId: string;
    }>(
      `/crm/customers/purchases/${encodeURIComponent(purchaseId)}`,
      {
        method: 'DELETE',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to delete purchase record'
    );
  },

  async previewClearOrganizationPurchases(permanent = false) {
    return request<{ success: boolean; preview: any }>(
      '/crm/customers/purchases/clear-preview',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ permanent }),
      },
      'Failed to preview organization purchase history clearing'
    );
  },

  async clearOrganizationPurchases(payload: {
    permanent?: boolean;
    confirmPermanent?: boolean;
    confirmationPhrase?: string;
    reason?: string;
    idempotencyKey?: string;
  }) {
    return request<{
      success: boolean;
      clearedCount: number;
      archivedForComplianceCount: number;
      restorable: boolean;
      recoveryWindowDays: number;
      jobId: string;
      auditLogId: string;
    }>(
      '/crm/customers/purchases/clear',
      {
        method: 'POST',
        headers: getCrmHeaders({
          'Content-Type': 'application/json',
          ...(payload.idempotencyKey ? { 'X-Idempotency-Key': payload.idempotencyKey } : {}),
        }),
        body: JSON.stringify(payload),
      },
      'Failed to clear organization purchase history'
    );
  },

  async previewClearCustomerPurchases(customerId: string, permanent = false) {
    return request<{ success: boolean; preview: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/purchases/clear-preview`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ permanent }),
      },
      'Failed to preview customer purchase history clearing'
    );
  },

  async clearCustomerPurchases(
    customerId: string,
    payload: { permanent?: boolean; confirmPermanent?: boolean; reason?: string; idempotencyKey?: string } = {}
  ) {
    const res = await request<{
      success: boolean;
      clearedCount: number;
      archivedForComplianceCount: number;
      restorable: boolean;
      recoveryWindowDays: number;
      jobId: string;
      auditLogId: string;
    }>(
      `/crm/customers/${encodeURIComponent(customerId)}/purchases/clear`,
      {
        method: 'POST',
        headers: getCrmHeaders({
          'Content-Type': 'application/json',
          ...(payload.idempotencyKey ? { 'X-Idempotency-Key': payload.idempotencyKey } : {}),
        }),
        body: JSON.stringify(payload),
      },
      'Failed to clear customer purchase history'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async createPurchase(payload: any) {
    const res = await request<{ success: boolean; purchase: any }>(
      '/crm/customers/purchases',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to record purchase'
    );
    invalidateTenantReadCache('c360:');
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async getWorkspaceAnalytics(opts?: { forceRefresh?: boolean }) {
    const scopeKey = getCurrentAuthScopeKey();
    const cacheKey = 'analytics:summary';
    if (!opts?.forceRefresh) {
      const hit = getCachedTenantRead<{ success: boolean; analytics: any }>(cacheKey, scopeKey);
      if (hit) return hit;
    }
    const res = await request<{ success: boolean; analytics: any }>(
      '/crm/customers/analytics/summary',
      { headers: getCrmHeaders() },
      'Failed to load workspace analytics'
    );
    setCachedTenantRead(cacheKey, scopeKey, res, WORKSPACE_ANALYTICS_CACHE_TTL_MS);
    return res;
  },

  async logoutSaasSession() {
    try {
      await request<{ success: boolean }>(
        '/saas/auth/logout',
        { method: 'POST', headers: getCrmHeaders() },
        'Failed to sign out'
      );
    } catch {
      // Always clear local state even if token already expired
    } finally {
      this.clearWorkspaceState();
    }
  },

  // --- Stage 4.3: Record Quality, Duplicate Review, Conflicts & Merge Management ---
  async getQualityOverview() {
    return request<{ success: boolean; overview: any }>(
      '/crm/quality/overview',
      { headers: getCrmHeaders() },
      'Failed to load record quality overview'
    );
  },

  async updateQualityRules(payload: Record<string, unknown>) {
    return request<{ success: boolean; rules: any }>(
      '/crm/quality/rules',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update standardization rules'
    );
  },

  async runQualityAssessment() {
    return request<{ success: boolean; summary: any }>(
      '/crm/quality/assess',
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to run record quality scan'
    );
  },

  async listQualityIssues(filters?: { status?: string; severity?: string }) {
    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.severity) params.set('severity', filters.severity);
    const qs = params.toString();
    return request<{ success: boolean; issues: any[] }>(
      `/crm/quality/issues${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load record quality issues'
    );
  },

  async updateQualityIssueStatus(issueId: string, status: 'OPEN' | 'RESOLVED' | 'DISMISSED') {
    return request<{ success: boolean; issue: any }>(
      `/crm/quality/issues/${encodeURIComponent(issueId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status }),
      },
      'Failed to update issue status'
    );
  },

  async listDuplicateCandidates(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ success: boolean; candidates: any[] }>(
      `/crm/quality/candidates${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load duplicate customer candidates'
    );
  },

  async updateCandidateDecision(
    candidateId: string,
    decision: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'DEFERRED' | 'CLOSED',
    reviewNotes?: string
  ) {
    return request<{ success: boolean; candidate: any }>(
      `/crm/quality/candidates/${encodeURIComponent(candidateId)}/decision`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ decision, reviewNotes }),
      },
      'Failed to record review decision'
    );
  },

  async listFieldConflicts(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ success: boolean; conflicts: any[] }>(
      `/crm/quality/conflicts${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load information conflicts'
    );
  },

  async resolveFieldConflict(
    conflictId: string,
    payload: { resolution: 'RESOLVED_LEFT' | 'RESOLVED_RIGHT' | 'RESOLVED_CUSTOM' | 'DISMISSED'; customValue?: string; resolutionNotes?: string }
  ) {
    return request<{ success: boolean; conflict: any }>(
      `/crm/quality/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to resolve information conflict'
    );
  },

  async listMergeHistory() {
    return request<{ success: boolean; merges: any[] }>(
      '/crm/quality/merges',
      { headers: getCrmHeaders() },
      'Failed to load merge history'
    );
  },

  async executeCustomerMerge(payload: {
    survivingCustomerId: string;
    mergedCustomerId: string;
    candidateId?: string | null;
    idempotencyKey?: string;
    preferredFields?: { customerName?: string; city?: string; address?: string };
    notes?: string;
  }) {
    return request<{ success: boolean; merge: any; idempotentReplay: boolean }>(
      '/crm/quality/merges',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to merge customer profiles'
    );
  },

  async remediateCustomerMerge(mergeId: string, notes?: string) {
    return request<{ success: boolean; merge: any }>(
      `/crm/quality/merges/${encodeURIComponent(mergeId)}/remediate`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ notes }),
      },
      'Failed to restore merged customer profile'
    );
  },

  // --- Stage 4.4: Customer Relationship & Retention Intelligence ---
  async getRetentionDashboard() {
    return request<{ success: boolean; dashboard: any }>(
      '/crm/retention/dashboard',
      { headers: getCrmHeaders() },
      'Failed to load customer retention overview'
    );
  },

  async getPhase2RetentionSummary() {
    return request<{ success: boolean; summary: any }>(
      '/crm/retention/phase2/summary',
      { headers: getCrmHeaders() },
      'Failed to load Phase 2 retention summary'
    );
  },

  async getPhase2AttentionQueue(params: { limit?: number; offset?: number; lifecycle?: string; cohort?: string; onlyNeedsAttention?: boolean } = {}) {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.lifecycle && params.lifecycle !== 'ALL') qs.set('lifecycle', params.lifecycle);
    if (params.cohort && params.cohort !== 'ALL') qs.set('cohort', params.cohort);
    if (params.onlyNeedsAttention) qs.set('onlyNeedsAttention', 'true');
    const q = qs.toString();
    return request<{ success: boolean; items: any[]; total: number; limit: number; offset: number }>(
      `/crm/retention/phase2/attention-queue${q ? `?${q}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load customer attention queue'
    );
  },

  async updateRetentionConfig(payload: Record<string, unknown>) {
    return request<{ success: boolean; config: any }>(
      '/crm/retention/config',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update lifecycle preferences'
    );
  },

  async refreshRetentionInsights() {
    return request<{ success: boolean; summary: any }>(
      '/crm/retention/refresh',
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to refresh customer insights'
    );
  },

  async listRetentionRecommendations(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ success: boolean; recommendations: any[] }>(
      `/crm/retention/recommendations${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load retention opportunities'
    );
  },

  async updateRetentionRecommendation(recId: string, status: 'OPEN' | 'ACTIONED' | 'DISMISSED') {
    return request<{ success: boolean; recommendation: any }>(
      `/crm/retention/recommendations/${encodeURIComponent(recId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ status }),
      },
      'Failed to update recommendation'
    );
  },

  async listCustomerSegments() {
    return request<{ success: boolean; segments: any[] }>(
      '/crm/retention/segments',
      { headers: getCrmHeaders() },
      'Failed to load customer segments'
    );
  },

  async previewCustomerSegment(payload: { logicOperator: 'AND' | 'OR'; conditions: any[] }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/retention/segments/preview',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to preview customer segment'
    );
  },

  async createCustomerSegment(payload: { name: string; description?: string; logicOperator: 'AND' | 'OR'; conditions: any[] }) {
    return request<{ success: boolean; segment: any }>(
      '/crm/retention/segments',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save customer segment'
    );
  },

  async deleteCustomerSegment(segmentId: string) {
    return request<{ success: boolean }>(
      `/crm/retention/segments/${encodeURIComponent(segmentId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Failed to delete customer segment'
    );
  },

  async getSegmentMembers(segmentId: string) {
    return request<{ success: boolean; segment: any; memberCount: number; members: any[] }>(
      `/crm/retention/segments/${encodeURIComponent(segmentId)}/members`,
      { headers: getCrmHeaders() },
      'Failed to load segment members'
    );
  },

  async listCustomerFollowups(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ success: boolean; followups: any[] }>(
      `/crm/retention/followups${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load follow-ups'
    );
  },

  async createCustomerFollowup(payload: {
    customerId: string;
    assignedToUserId?: string | null;
    category?: string;
    title: string;
    notes?: string;
    dueAt: string;
  }) {
    return request<{ success: boolean; followup: any }>(
      '/crm/retention/followups',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create follow-up'
    );
  },

  async updateCustomerFollowup(
    followupId: string,
    payload: { status?: 'PENDING' | 'COMPLETED' | 'CANCELLED'; dueAt?: string; notes?: string; title?: string }
  ) {
    return request<{ success: boolean; followup: any }>(
      `/crm/retention/followups/${encodeURIComponent(followupId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update follow-up'
    );
  },

  async listCustomerActivities(customerId?: string) {
    const qs = customerId ? `?customerId=${encodeURIComponent(customerId)}` : '';
    return request<{ success: boolean; activities: any[] }>(
      `/crm/retention/activities${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load activity history'
    );
  },

  async logCustomerActivity(payload: { customerId: string; activityType: string; title: string; details?: Record<string, unknown> }) {
    return request<{ success: boolean; activity: any }>(
      '/crm/retention/activities',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to log activity'
    );
  },

  // --- Stages 4.5 + 4.6: Universal Inventory Intelligence & Business Opportunity Engine ---
  async getIntelligenceOverview() {
    return request<{ success: boolean; overview: any }>(
      '/crm/intelligence/overview',
      { headers: getCrmHeaders() },
      'Failed to load business intelligence overview'
    );
  },

  async updateIntelligenceLabels(payload: { industryType?: string; projectLabel?: string; inventoryLabel?: string; unitLabel?: string }) {
    return request<{ success: boolean; labels: any }>(
      '/crm/intelligence/labels',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update terminology labels'
    );
  },

  async searchIntelligenceInventory(filters?: { projectId?: string; status?: string; completeness?: string; q?: string; limit?: number; offset?: number }) {
    const params = new URLSearchParams();
    if (filters?.projectId) params.set('projectId', filters.projectId);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.completeness) params.set('completeness', filters.completeness);
    if (filters?.q) params.set('q', filters.q);
    if (filters?.limit) params.set('limit', String(filters.limit));
    if (filters?.offset) params.set('offset', String(filters.offset));
    const qs = params.toString();
    return request<{ success: boolean; total: number; items: any[] }>(
      `/crm/intelligence/inventory${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to search inventory'
    );
  },

  async getIntelligenceInventoryDetail(propertyId: string) {
    return request<{ success: boolean; item: any; history: any[]; linkedCustomers: any[] }>(
      `/crm/intelligence/inventory/${encodeURIComponent(propertyId)}`,
      { headers: getCrmHeaders() },
      'Failed to load inventory details'
    );
  },

  async updateIntelligenceInventoryStatus(
    propertyId: string,
    payload: { newStatus: string; newPrice?: number | null; reason?: string }
  ) {
    return request<{ success: boolean; historyEntry: any }>(
      `/crm/intelligence/inventory/${encodeURIComponent(propertyId)}/status`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update inventory status'
    );
  },

  async discoverBusinessOpportunities() {
    return request<{ success: boolean; summary: any }>(
      '/crm/intelligence/opportunities/discover',
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to discover business opportunities'
    );
  },

  async listBusinessOpportunities(filters?: { status?: string; priority?: string }) {
    const params = new URLSearchParams();
    if (filters?.status) params.set('status', filters.status);
    if (filters?.priority) params.set('priority', filters.priority);
    const qs = params.toString();
    return request<{ success: boolean; opportunities: any[] }>(
      `/crm/intelligence/opportunities${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load business opportunities'
    );
  },

  async reviewBusinessOpportunity(
    opportunityId: string,
    payload: { status: 'NEW' | 'REVIEWED' | 'ACTIONED' | 'DISMISSED'; reviewNotes?: string }
  ) {
    return request<{ success: boolean; opportunity: any }>(
      `/crm/intelligence/opportunities/${encodeURIComponent(opportunityId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save opportunity review'
    );
  },

  // --- Stage 4.7: Evidence-Grounded Universal AI Business Intelligence Engine ---
  async getAiBiConfig() {
    return request<{ success: boolean; config: any }>(
      '/crm/ai-bi/config',
      { headers: getCrmHeaders() },
      'Failed to load AI assistant settings'
    );
  },

  async updateAiBiConfig(payload: {
    providerType?: 'deterministic_only' | 'openai_compatible' | 'ollama' | 'lm_studio' | 'groq';
    modelName?: string | null;
    endpointUrl?: string | null;
    externalAiEnabled?: boolean;
    maxContextChars?: number;
    timeoutMs?: number;
    piiPolicy?: 'MASK_BEFORE_EXTERNAL_AI' | 'BLOCK_EXTERNAL_IF_PII' | 'ALLOW_STANDARD_REDACTION';
    enabledModules?: Record<string, boolean>;
    aiDataPolicy?: Record<string, boolean>;
    aiFeaturePermissions?: Record<string, string>;
    recommendationPolicy?: Record<string, any>;
    defaultDashboardConfig?: Record<string, any>;
  }) {
    return request<{ success: boolean; config: any }>(
      '/crm/ai-bi/config',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update AI assistant settings'
    );
  },

  async askAiBi(payload: {
    question: string;
    conversationId?: string;
    context?: { customerId?: string | null; projectId?: string | null; propertyIds?: string[] };
  }) {
    return request<{
      success: boolean;
      conversationId: string;
      answer: string;
      answerType: string;
      evidenceReferences: any[];
      calculationExplanation: string;
      evidenceStrength: string;
      limitations: string[];
      suggestedNextAction: string | null;
      executedOperations: string[];
      providerUsed: string;
    }>(
      '/crm/ai-bi/ask',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to answer business question'
    );
  },

  async getAiBiInsights() {
    return request<{ success: boolean; insights: any[]; labels?: any }>(
      '/crm/ai-bi/insights',
      { headers: getCrmHeaders() },
      'Failed to load business insights'
    );
  },

  async getUnifiedBusinessAnalytics() {
    return request<{ success: boolean; analytics: any }>(
      '/crm/ai-bi/analytics',
      { headers: getCrmHeaders() },
      'Failed to load unified business analytics'
    );
  },

  async getNextBestActions() {
    return request<{
      success: boolean;
      generatedAt: string;
      policyEnabled: boolean;
      totalRecommendations: number;
      recommendations: any[];
      humanApprovalNotice: string;
    }>(
      '/crm/ai-bi/recommendations',
      { headers: getCrmHeaders() },
      'Failed to load next best action recommendations'
    );
  },

  async listAiBiConversations() {
    return request<{ success: boolean; conversations: any[] }>(
      '/crm/ai-bi/conversations',
      { headers: getCrmHeaders() },
      'Failed to load conversation history'
    );
  },

  async getAiBiConversation(conversationId: string) {
    return request<{ success: boolean; conversation: any; messages: any[] }>(
      `/crm/ai-bi/conversations/${encodeURIComponent(conversationId)}`,
      { headers: getCrmHeaders() },
      'Failed to load conversation'
    );
  },

  async deleteAiBiConversation(conversationId: string) {
    return request<{ success: boolean }>(
      `/crm/ai-bi/conversations/${encodeURIComponent(conversationId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Failed to delete conversation'
    );
  },

  async listAiBiDocuments() {
    return request<{ success: boolean; documents: any[] }>(
      '/crm/ai-bi/documents',
      { headers: getCrmHeaders() },
      'Failed to load company knowledge documents'
    );
  },

  async createAiBiDocument(payload: { title: string; sourceType?: 'COMPANY_DOC' | 'PROJECT_NOTE' | 'POLICY' | 'FAQ'; contentText: string }) {
    return request<{ success: boolean; document: any }>(
      '/crm/ai-bi/documents',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save knowledge document'
    );
  },

  async deleteAiBiDocument(docId: string) {
    return request<{ success: boolean }>(
      `/crm/ai-bi/documents/${encodeURIComponent(docId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Failed to delete knowledge document'
    );
  },

  // --- Stage 5: Customer Edit/Archive + Personalized Communications & Consent ---
  async updateCustomer(customerId: string, payload: Record<string, unknown>) {
    const res = await request<{ success: boolean; customer: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update customer'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    invalidateTenantReadCache('analytics:');
    return res;
  },

  async getCommunicationsOverview() {
    return request<{ success: boolean; overview: any }>(
      '/crm/communications/overview',
      { headers: getCrmHeaders() },
      'Failed to load communications overview'
    );
  },

  async updateCommunicationChannel(payload: {
    channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP';
    displayLabel?: string;
    senderIdentifier?: string | null;
    businessAccountId?: string | null;
    isEnabled?: boolean;
  }) {
    return request<{ success: boolean; channel: any }>(
      '/crm/communications/channels',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save channel settings'
    );
  },

  async listCommunicationConsents(channelType?: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP') {
    const qs = channelType ? `?channelType=${encodeURIComponent(channelType)}` : '';
    return request<{ success: boolean; consents: any[] }>(
      `/crm/communications/consents${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load customer consents'
    );
  },

  async setCustomerConsent(
    customerId: string,
    payload: { channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'; consentStatus: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED'; consentNotes?: string }
  ) {
    return request<{ success: boolean; consent: any }>(
      `/crm/communications/consents/${encodeURIComponent(customerId)}`,
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update customer consent'
    );
  },

  async getCommunicationTemplateVariables() {
    return request<{ success: boolean; variables: Array<{ key: string; label: string; description: string; sampleValue: string; category: string }> }>(
      '/crm/communications/templates/variables',
      { headers: getCrmHeaders() },
      'Failed to load supported template variables'
    );
  },

  async listCommunicationTemplates(opts?: { includeArchived?: boolean; channelType?: string; templateScope?: string }) {
    const params = new URLSearchParams();
    if (opts?.includeArchived) params.set('includeArchived', 'true');
    if (opts?.channelType) params.set('channelType', opts.channelType);
    if (opts?.templateScope) params.set('templateScope', opts.templateScope);
    const qs = params.toString();
    return request<{ success: boolean; templates: any[] }>(
      `/crm/communications/templates${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load message templates'
    );
  },

  async previewCommunicationTemplate(payload: { subjectTemplate?: string | null; bodyTemplate: string; sampleValues?: Record<string, string | null> }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/communications/templates/preview',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to preview template'
    );
  },

  async createCommunicationTemplate(payload: any) {
    return request<{ success: boolean; template: any }>(
      '/crm/communications/templates',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create template'
    );
  },

  async updateCommunicationTemplate(templateId: string, payload: any) {
    return request<{ success: boolean; template: any }>(
      `/crm/communications/templates/${encodeURIComponent(templateId)}`,
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update template'
    );
  },

  async duplicateCommunicationTemplate(templateId: string, name?: string) {
    return request<{ success: boolean; template: any }>(
      `/crm/communications/templates/${encodeURIComponent(templateId)}/duplicate`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(name ? { name } : {}),
      },
      'Failed to duplicate template'
    );
  },

  async archiveCommunicationTemplate(templateId: string, archived = true) {
    return request<{ success: boolean; template: any }>(
      `/crm/communications/templates/${encodeURIComponent(templateId)}/archive`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ archived }),
      },
      'Failed to update template archive status'
    );
  },

  async updateCommunicationTemplateStatus(templateId: string, approvalStatus: 'DRAFT' | 'APPROVED' | 'REJECTED') {
    return request<{ success: boolean; template: any }>(
      `/crm/communications/templates/${encodeURIComponent(templateId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ approvalStatus }),
      },
      'Failed to update template status'
    );
  },

  async listCommunicationCampaigns() {
    return request<{ success: boolean; campaigns: any[] }>(
      '/crm/communications/campaigns',
      { headers: getCrmHeaders() },
      'Failed to load campaigns'
    );
  },

  async createCommunicationCampaign(payload: any) {
    return request<{ success: boolean; campaign: any; messages: any[] }>(
      '/crm/communications/campaigns',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create campaign'
    );
  },

  async getCommunicationCampaignDetail(campaignId: string) {
    return request<{ success: boolean; campaign: any; messages: any[] }>(
      `/crm/communications/campaigns/${encodeURIComponent(campaignId)}`,
      { headers: getCrmHeaders() },
      'Failed to load campaign details'
    );
  },

  async updateCommunicationMessageDraft(messageId: string, payload: { subjectText?: string; personalizedBody: string }) {
    return request<{ success: boolean; message: any }>(
      `/crm/communications/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update message draft'
    );
  },

  async approveCommunicationCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/communications/campaigns/${encodeURIComponent(campaignId)}/approve`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to approve campaign'
    );
  },

  async executeCommunicationCampaign(campaignId: string, confirmed: boolean) {
    return request<{ success: boolean; campaign: any; sentCount: number; failedCount: number; blockedCount: number }>(
      `/crm/communications/campaigns/${encodeURIComponent(campaignId)}/execute`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ confirmed }),
      },
      'Failed to execute campaign'
    );
  },

  async cancelCommunicationCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/communications/campaigns/${encodeURIComponent(campaignId)}/cancel`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to cancel campaign'
    );
  },

  // ==========================================
  // STAGE 5.2 UNIVERSAL DATA INTELLIGENCE HUB
  // ==========================================

  async getDataObservability() {
    return request<{ success: boolean; summary: any }>(
      '/crm/data-intelligence/observability',
      { headers: getCrmHeaders() },
      'Failed to load data observability summary'
    );
  },

  async listDataSources() {
    return request<{ success: boolean; sources: any[] }>(
      '/crm/data-intelligence/sources',
      { headers: getCrmHeaders() },
      'Failed to load data sources'
    );
  },

  async createDataSource(payload: { name: string; sourceType?: string; description?: string | null; retentionDays?: number; dataClassification?: string }) {
    return request<{ success: boolean; source: any }>(
      '/crm/data-intelligence/sources',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to register data source'
    );
  },

  async listSemanticSchemas() {
    return request<{ success: boolean; builtInProfiles: any[]; canonicalFields: any[]; categorySchemas: any[]; customSchemas: any[] }>(
      '/crm/data-intelligence/schemas',
      { headers: getCrmHeaders() },
      'Failed to load semantic schemas'
    );
  },

  async createCustomSchemaVersion(payload: { entityKey: string; displayName: string; industryProfile?: string; fields: Array<{ key: string; label: string; dataType: string; required?: boolean }> }) {
    return request<{ success: boolean; schema: any }>(
      '/crm/data-intelligence/schemas',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save custom schema version'
    );
  },

  async listDataCatalog(params?: { q?: string; assetType?: string }) {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.assetType) qs.set('assetType', params.assetType);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; assets: any[] }>(
      `/crm/data-intelligence/catalog${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load data catalog'
    );
  },

  async listSchemaDriftEvents(reviewStatus?: string) {
    const qs = reviewStatus ? `?reviewStatus=${encodeURIComponent(reviewStatus)}` : '';
    return request<{ success: boolean; events: any[] }>(
      `/crm/data-intelligence/drift-events${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load schema drift events'
    );
  },

  async reviewSchemaDriftEvent(eventId: string, reviewStatus: 'ACKNOWLEDGED' | 'ACCEPTED' | 'REJECTED') {
    return request<{ success: boolean; event: any }>(
      `/crm/data-intelligence/drift-events/${encodeURIComponent(eventId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ reviewStatus }),
      },
      'Failed to review schema drift event'
    );
  },

  async analyzeWorkbookIntelligence(file: File, options?: { sourceId?: string | null; dataClassification?: string }) {
    const formData = new FormData();
    formData.append('file', file);
    if (options?.sourceId) formData.append('sourceId', options.sourceId);
    if (options?.dataClassification) formData.append('dataClassification', options.dataClassification);
    return request<{ success: boolean; assetId: string; driftEventId: string | null; duplicateSourceStatus: string; report: any; quality: any; drift: any; reconciliation: any }>(
      '/crm/data-intelligence/analyze-workbook',
      {
        method: 'POST',
        headers: getCrmHeaders(),
        body: formData,
      },
      'Workbook intelligence analysis failed'
    );
  },

  // ==========================================
  // STAGE 5.3 CUSTOMER 360 IDENTIFIERS & PREFERENCES
  // ==========================================

  async addCustomerSourceIdentifier(
    customerId: string,
    payload: { aliasType: 'EXTERNAL_CODE' | 'ALTERNATE_NAME'; rawValue: string; sourceSystem?: string | null; verificationStatus?: 'UNVERIFIED' | 'SOURCE_BACKED' | 'VERIFIED' | 'CONFLICTING' }
  ) {
    return request<{ success: boolean; identifier: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/identifiers`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to add source identifier'
    );
  },

  async upsertCustomerPreferences(
    customerId: string,
    payload: {
      preferredCities?: string[];
      preferredCategories?: string[];
      budgetMin?: number | null;
      budgetMax?: number | null;
      preferredAreaMinSqft?: number | null;
      preferredAreaMaxSqft?: number | null;
      preferredFacing?: string | null;
      preferredChannel?: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'PHONE' | 'IN_PERSON' | null;
      preferenceSource?: string;
      notes?: string | null;
    }
  ) {
    return request<{ success: boolean; preferences: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/preferences`,
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save customer preferences'
    );
  },

  // ==========================================
  // STAGE 5.4 REAL-ESTATE MATCHING & COMPARISON
  // ==========================================

  async getMatchingConfig() {
    return request<{ success: boolean; config: any }>(
      '/crm/intelligence/matching/config',
      { headers: getCrmHeaders() },
      'Failed to load property matching configuration'
    );
  },

  async updateMatchingConfig(payload: {
    weights?: {
      budget?: number;
      area?: number;
      location?: number;
      facing?: number;
      propertyType?: number;
      otherPreferences?: number;
    };
    freshHours?: number;
    agingHours?: number;
    excludeStaleInventory?: boolean;
  }) {
    return request<{ success: boolean; config: any }>(
      '/crm/intelligence/matching/config',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update matching configuration'
    );
  },

  async runPropertyMatching(payload: {
    customerId: string;
    projectScopeId?: string | null;
    saveHistory?: boolean;
    overrides?: {
      maxBudgetHard?: number | null;
      minAreaSqftHard?: number | null;
      requiredProjectId?: string | null;
      mandatoryPropertyType?: string | null;
      preferredFacing?: string | null;
      preferredCities?: string[];
      excludeStaleInventory?: boolean;
    };
  }) {
    return request<{ success: boolean; runId: string | null; savedAt: string; customerName: string; result: any }>(
      '/crm/intelligence/matching/run',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to run customer-to-property matching'
    );
  },

  async listMatchingHistory(params?: { customerId?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.customerId) qs.set('customerId', params.customerId);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; runs: any[] }>(
      `/crm/intelligence/matching/history${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load matching history'
    );
  },

  async compareIntelligenceProperties(payload: { propertyIds: string[]; customerId?: string | null }) {
    return request<{ success: boolean; comparison: any }>(
      '/crm/intelligence/properties/compare',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to compare selected properties'
    );
  },

  // ==========================================
  // PHASE 3 UNIVERSAL MATCHING & FEEDBACK
  // ==========================================

  async listMatchingAdapters() {
    return request<{ success: boolean; adapters: Array<{ industry: string; adapterId: string; adapterVersion: string; displayName: string }> }>(
      '/crm/intelligence/matching/adapters',
      { headers: getCrmHeaders() },
      'Failed to load matching adapters'
    );
  },

  async runUniversalMatching(payload: {
    customerId: string;
    industry?: string;
    parentGroupId?: string | null;
    overrides?: {
      maxBudgetHard?: number | null;
      minUnitSizeHard?: number | null;
      requiredParentGroupId?: string | null;
      requiredCategory?: string | null;
      preferredLocations?: string[];
      preferredAttributes?: Record<string, unknown>;
      excludeStaleInventory?: boolean;
      limit?: number;
    };
  }) {
    return request<{ success: boolean; result: any }>(
      '/crm/intelligence/matching/universal/run',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to run universal catalog matching'
    );
  },

  async getCustomerRecommendations(customerId: string, params?: { industry?: string; projectId?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.industry) qs.set('industry', params.industry);
    if (params?.projectId) qs.set('projectId', params.projectId);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; result: any }>(
      `/crm/intelligence/matching/recommendations/${encodeURIComponent(customerId)}${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load customer recommendations'
    );
  },

  async recordMatchingFeedback(payload: {
    customerId: string;
    catalogItemId: string;
    industry?: string;
    runId?: string | null;
    feedbackStatus:
      | 'PENDING'
      | 'INTERESTED'
      | 'SHORTLISTED'
      | 'SITE_VISIT_SCHEDULED'
      | 'NOT_INTERESTED'
      | 'REJECTED_PRICE'
      | 'REJECTED_LOCATION'
      | 'REJECTED_SIZE'
      | 'CONVERTED';
    outcomeStatus?: 'OPEN' | 'FOLLOW_UP_NEEDED' | 'WON' | 'LOST' | 'DEFERRED';
    notes?: string | null;
    mismatchReason?: string | null;
    matchScoreSnapshot?: number | null;
    confidenceSnapshot?: number | null;
  }) {
    return request<{ success: boolean; feedback: any }>(
      '/crm/intelligence/matching/feedback',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to record recommendation feedback'
    );
  },

  async listMatchingFeedback(params?: { customerId?: string; catalogItemId?: string; outcomeStatus?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.customerId) qs.set('customerId', params.customerId);
    if (params?.catalogItemId) qs.set('catalogItemId', params.catalogItemId);
    if (params?.outcomeStatus) qs.set('outcomeStatus', params.outcomeStatus);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; feedback: any[] }>(
      `/crm/intelligence/matching/feedback${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load recommendation feedback'
    );
  },

  // ==========================================
  // PHASE 4 PERMANENT CUSTOMER RELATIONSHIP URLs
  // ==========================================

  async getPublicRelationshipSpace(token: string, opts?: { forceRefresh?: boolean }) {
    const scopeKey = `space:tok:${token.slice(-12)}`;
    const cacheKey = `space_ov:${scopeKey}`;
    if (!opts?.forceRefresh) {
      const hit = getCachedTenantRead<{ success: boolean; overview: any }>(cacheKey, scopeKey);
      if (hit) return hit;
    }
    const res = await request<{ success: boolean; overview: any }>(
      `/r/${encodeURIComponent(token)}`,
      {},
      'Unable to load relationship space'
    );
    setCachedTenantRead(cacheKey, scopeKey, res, SPACE_OVERVIEW_CACHE_TTL_MS);
    return res;
  },

  async getVerifiedRelationshipSpace(token: string, portalAccessToken: string) {
    return request<{ success: boolean; workspace: any }>(
      `/r/${encodeURIComponent(token)}/workspace`,
      {
        headers: { Authorization: `Bearer ${portalAccessToken}` },
      },
      'Unable to load verified relationship space'
    );
  },

  async getCustomerRelationshipSpace(customerId: string) {
    return request<{
      success: boolean;
      relationshipSpace: any;
      canonicalSharePath?: string | null;
      shareUrl?: string | null;
      localPreviewUrl?: string | null;
      effectiveUrl?: string | null;
      urlMode?: 'PUBLIC_HTTPS' | 'LOCAL_DEVELOPMENT' | 'UNCONFIGURED';
      publicOriginStatus?: string;
      externalShareSafe?: boolean;
      diagnosticCode?: string | null;
      shareWarning?: string | null;
    }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}`,
      { headers: getCrmHeaders() },
      'Failed to load customer relationship space'
    );
  },

  async provisionCustomerRelationshipSpace(customerId: string) {
    return request<{ success: boolean; space: any; created: boolean; opaqueToken: string | null; relationshipPath: string | null }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/provision`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to provision customer relationship space'
    );
  },

  async rotateCustomerRelationshipToken(customerId: string, reason?: string) {
    return request<{ success: boolean; space: any; opaqueToken: string; relationshipPath: string }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/rotate`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(reason ? { reason } : {}),
      },
      'Failed to rotate relationship URL token'
    );
  },

  async revokeCustomerRelationshipToken(customerId: string, reason?: string) {
    return request<{ success: boolean; space: any }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/revoke`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(reason ? { reason } : {}),
      },
      'Failed to revoke relationship URL token'
    );
  },

  async onboardHistoricalCustomerRelationship(customerId: string) {
    return request<{ success: boolean; space: any; spaceCreated: boolean; opaqueToken: string | null; relationshipPath: string | null; notification: any }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/onboard`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to onboard historical customer into relationship space'
    );
  },

  // ==========================================
  // PHASE 5 UNIVERSAL COMMUNICATION API (/api/v1/communications)
  // ==========================================

  async v1SendCommunication(payload: {
    customerId?: string | null;
    channel: 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'EMAIL' | 'WEB_PUSH';
    recipientAddress: string;
    subject?: string | null;
    bodyText: string;
    messageCategory?: string;
    templateId?: string | null;
    idempotencyKey?: string;
  }) {
    return request<{ success: boolean; message: any; deduplicated: boolean; suppressed: boolean }>(
      '/v1/communications/send',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to enqueue communication message'
    );
  },

  async v1ListCommMessages(params?: { customerId?: string; channel?: string; status?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.customerId) qs.set('customerId', params.customerId);
    if (params?.channel) qs.set('channel', params.channel);
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; messages: any[] }>(
      `/v1/communications/messages${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load communication messages'
    );
  },

  async v1CancelCommMessage(messageId: string) {
    return request<{ success: boolean; message: any }>(
      `/v1/communications/messages/${encodeURIComponent(messageId)}/cancel`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to cancel message'
    );
  },

  async v1ListCommProviders() {
    return request<{ success: boolean; providers: any[]; webPush: any; emailDnsGuidance: any }>(
      '/v1/communications/providers',
      { headers: getCrmHeaders() },
      'Failed to load communication providers'
    );
  },

  async v1TestCommProvider(providerId: string) {
    return request<{ success: boolean; testResult: { ok: boolean; detail: string } }>(
      `/v1/communications/providers/${encodeURIComponent(providerId)}/test`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to test provider connection'
    );
  },

  async v1GetCommAnalytics() {
    return request<{ success: boolean; analytics: any }>(
      '/v1/communications/analytics',
      { headers: getCrmHeaders() },
      'Failed to load communication analytics'
    );
  },

  async v1GetWorkerHealth() {
    return request<{ success: boolean; workerHealth: any }>(
      '/v1/communications/worker/health',
      { headers: getCrmHeaders() },
      'Failed to load worker health'
    );
  },

  async v1ListCommApiKeys() {
    return request<{ success: boolean; apiKeys: any[] }>(
      '/v1/communications/api-keys',
      { headers: getCrmHeaders() },
      'Failed to load communication API keys'
    );
  },

  async v1CreateCommApiKey(payload: { name: string; scopes?: string[]; rateLimitPerMin?: number }) {
    return request<{ success: boolean; metadata: any; plaintextKey: string }>(
      '/v1/communications/api-keys',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create API key'
    );
  },

  async v1RevokeCommApiKey(keyId: string) {
    return request<{ success: boolean }>(
      `/v1/communications/api-keys/${encodeURIComponent(keyId)}/revoke`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to revoke API key'
    );
  },

  // ==========================================
  // PHASE 6 UNIVERSAL INTELLIGENCE & NOTIFICATIONS
  // ==========================================

  async getAiUsageSummary() {
    return request<{ success: boolean; usage: any }>(
      '/crm/ai-bi/usage',
      { headers: getCrmHeaders() },
      'Failed to load AI usage summary'
    );
  },

  async v1ListStaffNotifications(params?: { unreadOnly?: boolean; priority?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.unreadOnly) qs.set('unreadOnly', 'true');
    if (params?.priority) qs.set('priority', params.priority);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; notifications: any[]; unreadCount: number }>(
      `/v1/notifications${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load staff notifications'
    );
  },

  async v1MarkStaffNotificationRead(id: string) {
    return request<{ success: boolean; notification: any }>(
      `/v1/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to mark notification read'
    );
  },

  async v1MarkAllStaffNotificationsRead() {
    return request<{ success: boolean; updatedCount: number }>(
      '/v1/notifications/read-all',
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to mark all notifications read'
    );
  },

  async getCustomerCompanionHistory(token: string, portalJwt: string) {
    return request<{ success: boolean; conversationId: string | null; messages: any[] }>(
      `/r/${encodeURIComponent(token)}/assistant/history`,
      { headers: { Authorization: `Bearer ${portalJwt}` } },
      'Failed to load assistant history'
    );
  },

  async askCustomerCompanion(token: string, portalJwt: string, payload: { question: string; conversationId?: string | null }) {
    return request<{ success: boolean; conversationId: string; messageId: string; reply: string; evidence: any[] }>(
      `/r/${encodeURIComponent(token)}/assistant/ask`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${portalJwt}` },
        body: JSON.stringify(payload),
      },
      'Failed to ask assistant'
    );
  },

  async requestCustomerHumanHandoff(token: string, portalJwt: string, note?: string) {
    return request<{ success: boolean; message: string }>(
      `/r/${encodeURIComponent(token)}/assistant/handoff`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${portalJwt}` },
        body: JSON.stringify({ note }),
      },
      'Failed to request human representative'
    );
  },

  async getCustomerRelationshipNotifications(token: string, portalJwt: string) {
    return request<{ success: boolean; notifications: any[]; unreadCount: number; preferences: any; vapidPublicKey: string }>(
      `/r/${encodeURIComponent(token)}/notifications`,
      { headers: { Authorization: `Bearer ${portalJwt}` } },
      'Failed to load customer notifications'
    );
  },

  async markCustomerNotificationRead(token: string, portalJwt: string, id: string) {
    return request<{ success: boolean }>(
      `/r/${encodeURIComponent(token)}/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST', headers: { Authorization: `Bearer ${portalJwt}` } },
      'Failed to mark notification read'
    );
  },

  async markAllCustomerNotificationsRead(token: string, portalJwt: string) {
    return request<{ success: boolean }>(
      `/r/${encodeURIComponent(token)}/notifications/read-all`,
      { method: 'POST', headers: { Authorization: `Bearer ${portalJwt}` } },
      'Failed to mark all notifications read'
    );
  },

  async updateCustomerRelationshipPrefs(token: string, portalJwt: string, prefs: Record<string, unknown>) {
    return request<{ success: boolean; preferences: any }>(
      `/r/${encodeURIComponent(token)}/notifications/preferences`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${portalJwt}` },
        body: JSON.stringify(prefs),
      },
      'Failed to save notification preferences'
    );
  },

  // ==========================================
  // PHASE 7 BUSINESS PULSE & CAMPAIGN LIFECYCLE
  // ==========================================

  async getBusinessPulse(params?: { from?: string; to?: string; industry?: string }) {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.industry) qs.set('industry', params.industry);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; pulse: any }>(
      `/crm/intelligence/business-pulse${suffix}`,
      { headers: getCrmHeaders() },
      'Unable to load your business overview right now'
    );
  },

  async listManagedCampaigns(params?: {
    search?: string;
    status?: string;
    fromDate?: string;
    toDate?: string;
    includeArchived?: boolean;
    includeDeleted?: boolean;
    limit?: number;
  }) {
    const qs = new URLSearchParams();
    if (params?.search) qs.set('search', params.search);
    if (params?.status) qs.set('status', params.status);
    if (params?.fromDate) qs.set('fromDate', params.fromDate);
    if (params?.toDate) qs.set('toDate', params.toDate);
    if (params?.includeArchived) qs.set('includeArchived', 'true');
    if (params?.includeDeleted) qs.set('includeDeleted', 'true');
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; campaigns: any[] }>(
      `/crm/campaign-studio/managed${suffix}`,
      { headers: getCrmHeaders() },
      'Unable to load your campaigns right now'
    );
  },

  async getManagedCampaignPerformance(campaignId: string) {
    return request<{ success: boolean; performance: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/performance`,
      { headers: getCrmHeaders() },
      'Unable to load campaign performance'
    );
  },

  async duplicateManagedCampaign(campaignId: string, name?: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/duplicate`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(name ? { name } : {}),
      },
      'Unable to duplicate this campaign'
    );
  },

  async pauseManagedCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any; cancelledScheduledMessages: number }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/pause`,
      { method: 'POST', headers: getCrmHeaders() },
      'Unable to pause this campaign'
    );
  },

  async resumeManagedCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/resume`,
      { method: 'POST', headers: getCrmHeaders() },
      'Unable to resume this campaign'
    );
  },

  async archiveManagedCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/archive`,
      { method: 'POST', headers: getCrmHeaders() },
      'Unable to archive this campaign'
    );
  },

  async restoreManagedCampaign(campaignId: string) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/restore`,
      { method: 'POST', headers: getCrmHeaders() },
      'Unable to restore this campaign'
    );
  },

  async deleteManagedCampaign(campaignId: string, reason?: string) {
    return request<{ success: boolean; deleted: boolean; cancelledScheduledMessages: number; preservedHistory: boolean }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}`,
      {
        method: 'DELETE',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(reason ? { reason } : {}),
      },
      'Unable to delete this campaign'
    );
  },

  // ==========================================
  // STAGE 5.5 INTELLIGENT CAMPAIGN STUDIO
  // ==========================================

  async getCampaignStudioOverview() {
    return request<{ success: boolean; planningMetrics: any; policy: any; catalogs: any }>(
      '/crm/campaign-studio/overview',
      { headers: getCrmHeaders() },
      'Failed to load Campaign Studio overview'
    );
  },

  async updateCampaignStudioPolicy(payload: {
    customCampaignTypes?: string[];
    customTonePresets?: string[];
    allowSelfApproval?: boolean;
    requireOptOutNotice?: boolean;
    maxAudienceSize?: number;
    allowedChannels?: Array<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>;
  }) {
    return request<{ success: boolean; policy: any }>(
      '/crm/campaign-studio/policy',
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update campaign policy'
    );
  },

  async listStudioCampaigns(params?: { status?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; campaigns: any[] }>(
      `/crm/campaign-studio/campaigns${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load studio campaigns'
    );
  },

  async createStudioCampaign(payload: any) {
    return request<{ success: boolean; campaign: any }>(
      '/crm/campaign-studio/campaigns',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create campaign'
    );
  },

  async getStudioCampaignDetail(campaignId: string) {
    return request<{ success: boolean; campaign: any; latestSnapshot: any | null; snapshots: any[]; approvalHistory: any[] }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}`,
      { headers: getCrmHeaders() },
      'Failed to load campaign detail'
    );
  },

  async updateStudioCampaign(campaignId: string, payload: any) {
    return request<{ success: boolean; campaign: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update campaign'
    );
  },

  async previewStudioAudience(payload: { channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'; criteria?: any }) {
    return request<{ success: boolean; matchingConfigVersion: number; evaluation: any }>(
      '/crm/campaign-studio/audience/preview',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to preview campaign audience'
    );
  },

  async saveStudioAudienceSnapshot(campaignId: string, criteria?: any) {
    return request<{ success: boolean; snapshot: any; campaign: any; evaluation: any }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/audience-snapshot`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ criteria }),
      },
      'Failed to save audience snapshot'
    );
  },

  async previewStudioPersonalization(payload: {
    campaignId?: string | null;
    customerIds?: string[];
    subjectTemplate?: string | null;
    bodyTemplate?: string;
    targetProjectId?: string | null;
    primaryChannel?: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP';
  }) {
    return request<{ success: boolean; organizationName: string; variableCatalog: any[]; previews: any[] }>(
      '/crm/campaign-studio/personalization/preview',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to preview personalized messages'
    );
  },

  async generateStudioContentWithGroq(payload: any) {
    return request<{
      success: boolean;
      generated: boolean;
      preserveExistingDraft: boolean;
      providerUsed: string;
      subjectSuggestion: string | null;
      bodySuggestion: string | null;
      personalizationExplanation: string | null;
      requiresHumanReview: boolean;
      languageReviewNotice: string | null;
      validationWarnings: string[];
      errorCode?: string;
      errorMessage?: string;
    }>(
      '/crm/campaign-studio/content/generate',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to invoke Groq content studio'
    );
  },

  async listStudioTemplates(includeArchived = false) {
    return request<{ success: boolean; templates: any[] }>(
      `/crm/campaign-studio/templates${includeArchived ? '?includeArchived=true' : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load template library'
    );
  },

  async createStudioTemplate(payload: any) {
    return request<{ success: boolean; template: any }>(
      '/crm/campaign-studio/templates',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create template'
    );
  },

  async updateStudioTemplate(templateId: string, payload: any) {
    return request<{ success: boolean; template: any }>(
      `/crm/campaign-studio/templates/${encodeURIComponent(templateId)}`,
      {
        method: 'PATCH',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to update template version'
    );
  },

  async duplicateStudioTemplate(templateId: string, name?: string) {
    return request<{ success: boolean; template: any }>(
      `/crm/campaign-studio/templates/${encodeURIComponent(templateId)}/duplicate`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name }),
      },
      'Failed to duplicate template'
    );
  },

  async validateStudioCampaign(campaignId: string) {
    return request<{ success: boolean; report: any; status: string }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/validate`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to validate campaign'
    );
  },

  async executeStudioApprovalAction(
    campaignId: string,
    payload: { action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES' | 'WITHDRAW' | 'MARK_READY' | 'ARCHIVE'; reason?: string | null }
  ) {
    return request<{ success: boolean; campaign: any; latestSnapshot: any; snapshots: any[]; approvalHistory: any[] }>(
      `/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/approval`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to execute approval action'
    );
  },

  // ==========================================
  // STAGE 5.6 MULTI-CHANNEL EXECUTION ENGINE
  // ==========================================

  async listExecutionProviders() {
    return request<{ success: boolean; masterKeyConfigured: boolean; supportedCatalog: any[]; configs: any[] }>(
      '/crm/execution/providers',
      { headers: getCrmHeaders() },
      'Failed to load provider configurations'
    );
  },

  async upsertExecutionProvider(payload: any) {
    return request<{ success: boolean; config: any; validation: any }>(
      '/crm/execution/providers',
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to save provider configuration'
    );
  },

  async validateExecutionProvider(channelType: string) {
    return request<{ success: boolean; configured: boolean; validation: any }>(
      `/crm/execution/providers/${encodeURIComponent(channelType)}/validate`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to validate provider configuration'
    );
  },

  async preflightCampaignExecution(payload: { campaignId: string; providerTemplateName?: string | null; dltTemplateId?: string | null }) {
    return request<{ success: boolean; preflight: any }>(
      '/crm/execution/preflight',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to run execution preflight check'
    );
  },

  async listExecutions(params?: { status?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; executions: any[] }>(
      `/crm/execution/executions${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to list communication executions'
    );
  },

  async createCampaignExecution(payload: any) {
    return request<{ success: boolean; deduplicated: boolean; execution: any; stateCounts: any; items: any[]; deliveryEvents: any[] }>(
      '/crm/execution/executions',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to create campaign execution'
    );
  },

  async getExecutionDetail(executionId: string) {
    return request<{ success: boolean; execution: any; stateCounts: any; items: any[]; deliveryEvents: any[] }>(
      `/crm/execution/executions/${encodeURIComponent(executionId)}`,
      { headers: getCrmHeaders() },
      'Failed to load execution detail'
    );
  },

  async controlCampaignExecution(executionId: string, payload: { action: 'START' | 'PAUSE' | 'RESUME' | 'CANCEL'; reason?: string | null }) {
    return request<{ success: boolean; execution: any; stateCounts: any; items: any[]; deliveryEvents: any[] }>(
      `/crm/execution/executions/${encodeURIComponent(executionId)}/control`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to control campaign execution'
    );
  },

  async triggerExecutionWorkerTick(payload: { executionId?: string; batchSize?: number } = {}) {
    return request<{ success: boolean; summary: any }>(
      '/crm/execution/worker/tick',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to process worker batch'
    );
  },

  async retryExecutionItem(itemId: string) {
    return request<{ success: boolean; retried: boolean; itemId: string }>(
      `/crm/execution/items/${encodeURIComponent(itemId)}/retry`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to retry item'
    );
  },

  async reconcileUnknownExecutionItem(itemId: string, payload: { resolution: 'MARK_DELIVERED' | 'MARK_FAILED' | 'ALLOW_RESEND' | 'CANCEL'; providerMessageId?: string | null; reason: string }) {
    return request<{ success: boolean; reconciled: boolean; itemId: string; newState: string }>(
      `/crm/execution/items/${encodeURIComponent(itemId)}/reconcile`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Failed to reconcile unknown item'
    );
  },

  async listInboundCommunications(params?: { resolutionStatus?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.resolutionStatus) qs.set('resolutionStatus', params.resolutionStatus);
    if (params?.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; messages: any[] }>(
      `/crm/execution/inbound${suffix}`,
      { headers: getCrmHeaders() },
      'Failed to load inbound messages'
    );
  },

  async linkInboundCommunication(inboundId: string, customerId: string) {
    return request<{ success: boolean; linked: boolean }>(
      `/crm/execution/inbound/${encodeURIComponent(inboundId)}/link`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ customerId }),
      },
      'Failed to link inbound message'
    );
  },

  async listCommunicationSuppressions(channelType?: string) {
    const qs = channelType ? `?channelType=${encodeURIComponent(channelType)}` : '';
    return request<{ success: boolean; suppressions: any[] }>(
      `/crm/comm-center/suppressions${qs}`,
      { headers: getCrmHeaders() },
      'Failed to load suppression list'
    );
  },

  async getExecutionAnalytics() {
    return request<{ success: boolean; metrics: any; operationalHealth: any }>(
      '/crm/execution/analytics',
      { headers: getCrmHeaders() },
      'Failed to load execution analytics'
    );
  },

  // --- Stage 6.7: Customer Cohorts, Campaign Intelligence, Plot Management & Bulk Admin ---
  async getCustomerIntelligenceSummary(params?: {
    cohortKey?: string;
    priorityLevel?: string;
    onlyRepeat?: boolean;
    onlyIncompletePurchases?: boolean;
    onlyNoInteraction?: boolean;
  }) {
    const q = new URLSearchParams();
    if (params?.cohortKey) q.set('cohortKey', params.cohortKey);
    if (params?.priorityLevel) q.set('priorityLevel', params.priorityLevel);
    if (params?.onlyRepeat) q.set('onlyRepeat', 'true');
    if (params?.onlyIncompletePurchases) q.set('onlyIncompletePurchases', 'true');
    if (params?.onlyNoInteraction) q.set('onlyNoInteraction', 'true');
    const qs = q.toString() ? `?${q.toString()}` : '';
    return request<{ success: boolean; config: any; metrics: any; customers: any[] }>(`/crm/customers/intelligence/summary${qs}`, { headers: getCrmHeaders() }, 'Failed to load customer summary');
  },
  async getCustomerIntelligenceConfig() {
    return request<{ success: boolean; config: any }>('/crm/customers/intelligence/config', { headers: getCrmHeaders() }, 'Failed to load config');
  },
  async updateCustomerIntelligenceConfig(payload: Record<string, unknown>) {
    return request<{ success: boolean; config: any }>('/crm/customers/intelligence/config', { method: 'PUT', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) }, 'Failed to save config');
  },
  async generateCampaignStrategy(campaignId: string) {
    return request<{ success: boolean; strategy: any }>(`/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/strategy`, { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' }, 'Failed to generate strategy');
  },
  async generateCampaignCustomerStrategies(campaignId: string, limit = 50) {
    return request<{ success: boolean; campaignId: string; generatedCount: number; strategies: any[] }>(`/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/personalize-customers`, { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ limit }) }, 'Failed to personalize');
  },
  async listCampaignCustomerStrategies(campaignId: string) {
    return request<{ success: boolean; strategies: any[] }>(`/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/customer-strategies`, { headers: getCrmHeaders() }, 'Failed to list strategies');
  },
  async updateCampaignCustomerDraft(campaignId: string, customerId: string, humanEditedBody: string) {
    return request<{ success: boolean; strategy: any }>(`/crm/campaign-studio/campaigns/${encodeURIComponent(campaignId)}/customer-strategies/${encodeURIComponent(customerId)}`, { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ humanEditedBody }) }, 'Failed to save draft');
  },
  async listCampaignJourneys() {
    return request<{ success: boolean; journeys: any[] }>('/crm/campaign-studio/journeys', { headers: getCrmHeaders() }, 'Failed to load journeys');
  },
  async createCampaignJourney(payload: Record<string, unknown>) {
    return request<{ success: boolean; journey: any }>('/crm/campaign-studio/journeys', { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) }, 'Failed to create journey');
  },
  async restoreProperty(propertyId: string, reason?: string) {
    return request<{ success: boolean; property: any }>(`/crm/properties/${encodeURIComponent(propertyId)}/restore`, { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reason }) }, 'Failed to restore');
  },
  async safeDeleteProperty(propertyId: string, confirmation: string, reason: string) {
    return request<{ success: boolean; deleted: boolean; propertyId: string }>(`/crm/properties/${encodeURIComponent(propertyId)}`, { method: 'DELETE', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ confirmation, reason }) }, 'Failed to delete');
  },
  async saveLayoutCalibration(layoutId: string, calibration: Record<string, unknown>) {
    return request<{ success: boolean; layoutId: string; calibration: any }>(`/crm/layouts/${encodeURIComponent(layoutId)}/calibration`, { method: 'PUT', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(calibration) }, 'Failed to calibrate');
  },
  async rollbackLayoutVersion(projectId: string, layoutId: string, reason: string) {
    return request<{ success: boolean; restoredLayoutId: string; version: number }>(`/crm/projects/${encodeURIComponent(projectId)}/layouts/${encodeURIComponent(layoutId)}/rollback`, { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reason }) }, 'Failed to rollback');
  },
  async previewAdminBulk(payload: { entityType: 'PROPERTIES' | 'CUSTOMERS'; operation: 'ARCHIVE' | 'RESTORE' | 'STATUS_UPDATE'; recordIds: string[]; targetStatus?: string | null }) {
    return request<{ success: boolean; preview: any }>('/crm/admin/bulk/preview', { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) }, 'Failed to preview');
  },
  async executeAdminBulk(payload: { entityType: 'PROPERTIES' | 'CUSTOMERS'; operation: 'ARCHIVE' | 'RESTORE' | 'STATUS_UPDATE'; recordIds: string[]; targetStatus?: string | null; reason: string; confirmed: boolean }) {
    return request<{ success: boolean; checkpointId: string; appliedCount: number }>('/crm/admin/bulk/execute', { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) }, 'Failed to execute');
  },

  // --- Phase 8: Persistent 10-Step Onboarding, Outbound Webhooks & Operational Health ---
  async getCompanyOnboardingStatus() {
    return request<{ apiVersion: string; onboarding: any }>('/v1/onboarding/status', { headers: getCrmHeaders() }, 'Unable to load setup progress.');
  },
  async updateOnboardingStep(stepKey: string, status: 'PENDING' | 'COMPLETED' | 'SKIPPED') {
    return request<{ apiVersion: string; onboarding: any }>(
      `/v1/onboarding/steps/${encodeURIComponent(stepKey)}`,
      { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ status }) },
      'Unable to update setup progress.'
    );
  },
  async listWebhooks() {
    return request<{ apiVersion: string; endpoints: any[]; supportedEvents: string[] }>('/v1/webhooks', { headers: getCrmHeaders() }, 'Unable to load webhook endpoints.');
  },
  async createWebhook(payload: { name: string; targetUrl: string; eventTypes?: string[]; maxRetries?: number }) {
    return request<{ apiVersion: string; endpoint: any; signingSecret: string }>(
      '/v1/webhooks',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to create webhook endpoint.'
    );
  },
  async updateWebhookStatus(endpointId: string, status: 'ACTIVE' | 'PAUSED' | 'DISABLED') {
    return request<{ apiVersion: string; endpoint: any }>(
      `/v1/webhooks/${encodeURIComponent(endpointId)}`,
      { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ status }) },
      'Unable to update webhook status.'
    );
  },
  async rotateWebhookSecret(endpointId: string) {
    return request<{ apiVersion: string; endpoint: any; signingSecret: string }>(
      `/v1/webhooks/${encodeURIComponent(endpointId)}/rotate-secret`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to rotate signing secret.'
    );
  },
  async deleteWebhook(endpointId: string) {
    return request<{ apiVersion: string; deleted: boolean }>(
      `/v1/webhooks/${encodeURIComponent(endpointId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Unable to delete webhook endpoint.'
    );
  },
  async listWebhookDeliveries(endpointId: string) {
    return request<{ apiVersion: string; deliveries: any[] }>(
      `/v1/webhooks/${encodeURIComponent(endpointId)}/deliveries`,
      { headers: getCrmHeaders() },
      'Unable to load webhook delivery history.'
    );
  },
  async testWebhook(endpointId: string) {
    return request<{ apiVersion: string; deliveries: any[] }>(
      `/v1/webhooks/${encodeURIComponent(endpointId)}/test`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to send test event.'
    );
  },
  async getOperationalStatus() {
    return request<{ apiVersion: string; operations: any }>('/v1/operations/status', { headers: getCrmHeaders() }, 'Unable to load workspace health.');
  },
  async importMultiSheetWorkbook(file: File, opts?: { skipInvalid?: boolean; allowWarnings?: boolean }) {
    const form = new FormData();
    form.append('file', file);
    if (opts?.skipInvalid !== undefined) form.append('skipInvalid', String(opts.skipInvalid));
    if (opts?.allowWarnings !== undefined) form.append('allowWarnings', String(opts.allowWarnings));
    return request<{ success: boolean; sheetsProcessed: number; totalApplied: number; totalSkipped: number; totalFailed: number; sheetResults: any[] }>(
      '/crm/ingestion/import-workbook',
      { method: 'POST', headers: getCrmHeaders(), body: form },
      'Unable to import all sheets from this workbook.'
    );
  },
  async previewDataTransform(payload: { importId?: string; sheetName?: string; steps: any[]; table?: any }) {
    return request<{ success: boolean; tableName: string; columns: string[]; totalRows: number; previewRows: any[]; profile: any; stepResults: any[]; availableAuxiliaryTables: string[] }>(
      '/crm/ingestion/transform/preview',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to preview transformations.'
    );
  },
  async discoverWorkbookRelationships(importId: string) {
    return request<{ success: boolean; sheetCount: number; profiles: any[]; relationships: any[] }>(
      '/crm/ingestion/transform/relationships',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ importId }) },
      'Unable to analyze workbook relationships.'
    );
  },
  async issueShortRelationshipLink(customerId: string, rotateIfExists = false) {
    return request<{
      success: boolean;
      space: any;
      shortCode: string;
      shortRelationshipPath: string;
      shareUrl: string | null;
      localPreviewUrl?: string | null;
      effectiveUrl?: string | null;
      urlMode?: 'PUBLIC_HTTPS' | 'LOCAL_DEVELOPMENT' | 'UNCONFIGURED';
      publicOriginStatus?: string;
      externalShareSafe?: boolean;
      diagnosticCode?: string | null;
      shareWarning?: string | null;
      tokenVersion: number;
      entropyBits: number;
    }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/short-link`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ rotateIfExists }) },
      'Unable to create short customer link.'
    );
  },
  async revokeCustomerRelationshipSpace(customerId: string, reason = 'Staff revoked personal space access') {
    return request<{ success: boolean; space: any }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/revoke`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ reason }) },
      'Unable to revoke personal space access.'
    );
  },
  async logWhatsAppReviewOpened(customerId: string, includedPersonalLink: boolean) {
    return request<{ success: boolean }>(
      `/crm/relationships/customer/${encodeURIComponent(customerId)}/whatsapp-review`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ includedPersonalLink }) },
      'Unable to record WhatsApp action.'
    );
  },
  // Passwordless Customer Personal Space Interactive APIs (/api/r/:token/* OR cookie-backed /api/public/space-session/:orgSlug/*)
  async getPublicTenantBranding(orgSlug: string, forceRefresh = false) {
    const slugKey = String(orgSlug || '').trim().toLowerCase();
    const cached = cachedPublicTenantBrandings.get(slugKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const res = await request<{ success: boolean; branding: any }>(
      `/public/tenants/${encodeURIComponent(orgSlug)}/branding`,
      {},
      'Unable to load company branding.'
    );
    cachedPublicTenantBrandings.set(slugKey, {
      value: res,
      expiresAt: Date.now() + PUBLIC_BRANDING_CACHE_TTL_MS,
      scopeKey: slugKey,
    });
    return res;
  },
  async exchangeRelationshipTokenForSession(token: string, deviceLabel?: string | null) {
    return request<{
      success: boolean;
      orgSlug: string;
      appPath: string;
      expiresAt: string;
      overview: any;
    }>(
      '/public/space-session/exchange',
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'viyaan-space' },
        body: JSON.stringify({ token, ...(deviceLabel ? { deviceLabel } : {}) }),
      },
      'Unable to initialize secure device session.'
    );
  },
  async getSpaceSessionOverview(orgSlug: string, opts?: { forceRefresh?: boolean }) {
    const scopeKey = `space:org:${orgSlug.toLowerCase()}`;
    const cacheKey = `space_ov:${scopeKey}`;
    if (!opts?.forceRefresh) {
      const hit = getCachedTenantRead<{ success: boolean; overview: any; session?: { expiresAt: string; orgSlug: string } }>(cacheKey, scopeKey);
      if (hit) return hit;
    }
    const res = await request<{ success: boolean; overview: any; session?: { expiresAt: string; orgSlug: string } }>(
      `/public/space-session/${encodeURIComponent(orgSlug)}`,
      { credentials: 'include' },
      'Unable to load customer space session.'
    );
    setCachedTenantRead(cacheKey, scopeKey, res, SPACE_OVERVIEW_CACHE_TTL_MS);
    return res;
  },
  async logoutSpaceSession(orgSlug: string, payload?: { fcmToken?: string; pushEndpoint?: string }) {
    invalidateTenantReadCache(`space_ov:space:org:${orgSlug.toLowerCase()}`);
    return request<{ success: boolean; signedOut: boolean }>(
      `/public/space-session/${encodeURIComponent(orgSlug)}/logout`,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'viyaan-space' },
        body: JSON.stringify(payload || {}),
      },
      'Unable to sign out of this device.'
    );
  },
  async getPublicSpaceNotifications(
    target: string | { sessionOrgSlug: string },
    opts?: { limit?: number; offset?: number; unreadOnly?: boolean }
  ) {
    const q = new URLSearchParams();
    if (opts?.limit) q.set('limit', String(opts.limit));
    if (opts?.offset) q.set('offset', String(opts.offset));
    if (opts?.unreadOnly) q.set('unreadOnly', 'true');
    const qs = q.toString();
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications${qs ? `?${qs}` : ''}`
      : `/r/${encodeURIComponent(target)}/notifications${qs ? `?${qs}` : ''}`;
    return request<{
      success: boolean;
      notifications: any[];
      unreadCount: number;
      total?: number;
      limit?: number;
      offset?: number;
      hasMore?: boolean;
      preferences: any;
      activeDeviceCount: number;
      activeVapidDeviceCount?: number;
      activeFcmDeviceCount?: number;
      fcmReady?: boolean;
      fcmDevices?: any[];
      vapidPublicKey: string;
      vapidReady?: boolean;
      pushDiagnostics?: any;
    }>(
      path,
      isSess ? { credentials: 'include' } : {},
      'Unable to load notifications.'
    );
  },
  async markPublicSpaceNotificationRead(target: string | { sessionOrgSlug: string }, notificationId: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/${encodeURIComponent(notificationId)}/read`
      : `/r/${encodeURIComponent(target)}/notifications/${encodeURIComponent(notificationId)}/read`;
    return request<{ success: boolean; notification: any }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to mark notification as read.'
    );
  },
  async markAllPublicSpaceNotificationsRead(target: string | { sessionOrgSlug: string }) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/read-all`
      : `/r/${encodeURIComponent(target)}/notifications/read-all`;
    return request<{ success: boolean; updatedCount: number }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to mark all notifications as read.'
    );
  },
  async getPublicSpaceWsTicket(target: string | { sessionOrgSlug: string }) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/ws-ticket`
      : `/r/${encodeURIComponent(target)}/ws-ticket`;
    return request<{ success: boolean; ticket: string; expiresInSeconds: number }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to establish live notification connection.'
    );
  },
  async subscribePublicSpacePush(
    target: string | { sessionOrgSlug: string },
    payload: { endpoint: string; p256dh: string; authSecret: string; deviceLabel?: string | null }
  ) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/push-subscribe`
      : `/r/${encodeURIComponent(target)}/notifications/push-subscribe`;
    return request<{ success: boolean; subscription: any }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(payload),
      },
      'Unable to activate browser notifications.'
    );
  },
  async unsubscribePublicSpacePush(target: string | { sessionOrgSlug: string }, endpoint?: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/push-subscribe`
      : `/r/${encodeURIComponent(target)}/notifications/push-subscribe`;
    return request<{ success: boolean; remainingActiveDevices: number }>(
      path,
      {
        method: 'DELETE',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(endpoint ? { endpoint } : {}),
      },
      'Unable to disable browser notifications.'
    );
  },
  async registerPublicSpaceFcmToken(
    target: string | { sessionOrgSlug: string },
    payload: {
      token: string;
      deviceLabel?: string | null;
      platform?: 'ANDROID_CHROME' | 'WINDOWS_CHROME' | 'EDGE' | 'IOS_PWA' | 'WEB';
      previousToken?: string | null;
      replacedVapidEndpoint?: string | null;
    }
  ) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/fcm-token`
      : `/r/${encodeURIComponent(target)}/notifications/fcm-token`;
    return request<{ success: boolean; device: any; replacedPrevious: boolean }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(payload),
      },
      'Unable to register device for push notifications.'
    );
  },
  async verifyPublicSpaceFcmTokenStatus(target: string | { sessionOrgSlug: string }, fcmToken: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/fcm-token/status`
      : `/r/${encodeURIComponent(target)}/notifications/fcm-token/status`;
    return request<{ success: boolean; registered: boolean; status: string; device: any | null }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify({ token: fcmToken }),
      },
      'Unable to verify device notification status.'
    );
  },
  async revokePublicSpaceFcmToken(target: string | { sessionOrgSlug: string }, fcmToken?: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/fcm-token`
      : `/r/${encodeURIComponent(target)}/notifications/fcm-token`;
    return request<{ success: boolean; revokedCount: number; remainingActiveDevices: number }>(
      path,
      {
        method: 'DELETE',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(fcmToken ? { token: fcmToken } : {}),
      },
      'Unable to disable device push notifications.'
    );
  },
  async updatePublicSpaceNotificationPrefs(target: string | { sessionOrgSlug: string }, payload: any) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/notifications/preferences`
      : `/r/${encodeURIComponent(target)}/notifications/preferences`;
    return request<{ success: boolean; preferences: any }>(
      path,
      {
        method: 'PUT',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(payload),
      },
      'Unable to save notification preferences.'
    );
  },
  async submitPublicSpaceRequest(target: string | { sessionOrgSlug: string }, payload: { subject?: string; message: string }) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/requests`
      : `/r/${encodeURIComponent(target)}/requests`;
    const res = await request<{ success: boolean; requestId: string; message: string }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: JSON.stringify(payload),
      },
      'Unable to send your request right now.'
    );
    invalidateTenantReadCache('space_ov:');
    return res;
  },
  async markPublicSpaceUpdateOpened(target: string | { sessionOrgSlug: string }, updateId: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/updates/${encodeURIComponent(updateId)}/opened`
      : `/r/${encodeURIComponent(target)}/updates/${encodeURIComponent(updateId)}/opened`;
    const res = await request<{ success: boolean; recorded: boolean; openedAt?: string | null; viewedAt?: string | null; acknowledgedAt?: string | null; cancelledRecallJobs?: number }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to record update open.'
    );
    invalidateTenantReadCache('space_ov:');
    return res;
  },
  async markPublicSpaceUpdateViewed(target: string | { sessionOrgSlug: string }, updateId: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/updates/${encodeURIComponent(updateId)}/viewed`
      : `/r/${encodeURIComponent(target)}/updates/${encodeURIComponent(updateId)}/viewed`;
    const res = await request<{ success: boolean; recorded: boolean; openedAt?: string | null; viewedAt?: string | null; acknowledgedAt?: string | null; cancelledRecallJobs?: number }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to mark update viewed.'
    );
    invalidateTenantReadCache('space_ov:');
    return res;
  },
  async markPublicSpaceUpdateAcknowledge(target: string | { sessionOrgSlug: string }, updateId: string) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/updates/${encodeURIComponent(updateId)}/acknowledge`
      : `/r/${encodeURIComponent(target)}/updates/${encodeURIComponent(updateId)}/acknowledge`;
    const res = await request<{ success: boolean; recorded: boolean; openedAt?: string | null; viewedAt?: string | null; acknowledgedAt?: string | null; cancelledRecallJobs?: number }>(
      path,
      {
        method: 'POST',
        ...(isSess ? { credentials: 'include' as const } : {}),
        headers: { 'Content-Type': 'application/json', ...(isSess ? { 'X-Requested-With': 'viyaan-space' } : {}) },
        body: '{}',
      },
      'Unable to acknowledge update.'
    );
    invalidateTenantReadCache('space_ov:');
    return res;
  },
  async getBusinessUpdateEngagementFunnel(updateId: string) {
    return request<{ success: boolean; funnel: any }>(
      `/crm/updates/${encodeURIComponent(updateId)}/engagement-funnel`,
      { headers: getCrmHeaders() },
      'Unable to load update engagement funnel.'
    );
  },
  async getBusinessUpdateChannelReadiness() {
    return request<{
      success: boolean;
      readiness: {
        webPush: { ready: boolean; detail: string };
        email: { ready: boolean; detail: string };
        whatsapp: { ready: boolean; detail: string };
        sms: { ready: boolean; detail: string };
      };
    }>(
      '/crm/updates/channel-readiness',
      { headers: getCrmHeaders() },
      'Unable to check communication channel readiness.'
    );
  },
  // Universal Business Update Publishing APIs (/api/crm/updates/*)
  async listBusinessUpdates(status?: string) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ success: boolean; updates: any[] }>(
      `/crm/updates${qs}`,
      { headers: getCrmHeaders() },
      'Unable to load business updates.'
    );
  },
  async previewBusinessUpdate(payload: any) {
    return request<{ success: boolean; preview: any }>(
      '/crm/updates/preview',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to preview update audience.'
    );
  },
  async uploadBusinessUpdateNotificationImage(file: File) {
    const formData = new FormData();
    formData.append('file', file);
    return request<{
      success: boolean;
      imageUrl: string;
      mimeType: string;
      sizeBytes: number;
      provider: string;
    }>(
      '/crm/updates/notification-image',
      { method: 'POST', headers: getCrmHeaders(), body: formData },
      'Unable to upload notification banner image.'
    );
  },
  async createBusinessUpdate(payload: any) {
    const extraHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (typeof payload?.idempotencyKey === 'string' && payload.idempotencyKey.trim()) {
      extraHeaders['X-Idempotency-Key'] = payload.idempotencyKey.trim();
    }
    return request<{ success: boolean; update: any; correlationId?: string }>(
      '/crm/updates',
      { method: 'POST', headers: getCrmHeaders(extraHeaders), body: JSON.stringify(payload) },
      'Unable to create business update.'
    );
  },
  async publishBusinessUpdate(updateId: string) {
    return request<{
      success: boolean;
      accepted?: boolean;
      correlationId?: string;
      update: any;
      updateId?: string;
      notificationId?: string | null;
      outboxMessageId?: string | null;
      deliveryState?: string;
      retryable?: boolean;
      fallbackReason?: string | null;
      materializationStatus?: string;
      materializationCursor?: number;
      materializationTotal?: number;
      totalRecipients: number;
      personalSpaceDelivered: number;
      webPushQueued: number;
      whatsappQueued: number;
      emailQueued?: number;
      smsQueued?: number;
      telegramQueued?: number;
      suppressedCount: number;
    }>(
      `/crm/updates/${encodeURIComponent(updateId)}/publish`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to publish business update.'
    );
  },
  async testSendBusinessUpdate(payload: {
    channel: 'WEB_PUSH' | 'WHATSAPP' | 'EMAIL' | 'SMS' | 'TELEGRAM';
    recipients: string[];
    title: string;
    message: string;
    templateId?: string | null;
    destinationUrl?: string | null;
  }) {
    return request<{ success: boolean; testMode: true; channel: string; results: any[] }>(
      '/crm/updates/test-send',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to send test campaign.'
    );
  },
  async pauseBusinessUpdate(updateId: string) {
    return request<{ success: boolean; update: any; pausedOutboxCount: number }>(
      `/crm/updates/${encodeURIComponent(updateId)}/pause`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to pause campaign.'
    );
  },
  async resumeBusinessUpdate(updateId: string) {
    return request<{ success: boolean; update: any; resumedOutboxCount: number }>(
      `/crm/updates/${encodeURIComponent(updateId)}/resume`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to resume campaign.'
    );
  },
  async getBusinessUpdateCapabilities() {
    return request<{ success: boolean; noExternalApiReady: boolean; supportedVariables: any[]; capabilities: Record<string, any> }>(
      '/crm/updates/capabilities',
      { headers: getCrmHeaders() },
      'Unable to load bulk update capabilities.'
    );
  },
  async retryFailedBusinessUpdate(updateId: string) {
    return request<{ success: boolean; updateId: string; requeuedCount: number }>(
      `/crm/updates/${encodeURIComponent(updateId)}/retry-failed`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to retry failed deliveries.'
    );
  },
  async getBusinessUpdateAnalytics(updateId: string) {
    return request<{ success: boolean; analytics: any }>(
      `/crm/updates/${encodeURIComponent(updateId)}/analytics`,
      { headers: getCrmHeaders() },
      'Unable to load campaign analytics.'
    );
  },
  async cancelPendingBusinessUpdate(updateId: string) {
    return request<{ success: boolean; cancelledOutboxCount: number }>(
      `/crm/updates/${encodeURIComponent(updateId)}/cancel-pending`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to cancel pending deliveries.'
    );
  },
  async archiveBusinessUpdate(updateId: string) {
    return request<{ success: boolean; update: any }>(
      `/crm/updates/${encodeURIComponent(updateId)}/archive`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to archive update.'
    );
  },
  async listTransformRecipes() {
    return request<{ success: boolean; recipes: any[] }>(
      '/crm/ingestion/transform/recipes',
      { headers: getCrmHeaders() },
      'Unable to load saved transformation recipes.'
    );
  },
  async saveTransformRecipe(payload: { name: string; description?: string; targetEntity?: string; steps: any[]; dateLocalePreference?: 'DMY' | 'MDY' | 'AUTO' }) {
    return request<{ success: boolean; recipe: any }>(
      '/crm/ingestion/transform/recipes',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to save transformation recipe.'
    );
  },
  async deleteTransformRecipe(recipeId: string) {
    return request<{ success: boolean; deleted: boolean }>(
      `/crm/ingestion/transform/recipes/${encodeURIComponent(recipeId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Unable to delete transformation recipe.'
    );
  },
  // Universal Communication Center & Bulk Relationship URL Distribution (/api/crm/comm-center/*)
  async getWhatsAppProviderStatus(opts?: { verify?: boolean }) {
    const qs = opts?.verify === false ? '?verify=false' : opts?.verify === true ? '?verify=true' : '';
    return request<{ success: boolean; providerStatus: any }>(
      `/crm/comm-center/whatsapp/provider-status${qs}`,
      { headers: getCrmHeaders() },
      'Unable to load WhatsApp connection status.'
    );
  },
  async setPreferredWhatsAppProvider(preferredProviderId: 'meta_whatsapp_cloud' | 'openwa_gateway' | 'manual_delivery') {
    return request<{ success: boolean; preferredProviderId: string; providerStatus: any }>(
      '/crm/comm-center/whatsapp/preferred-provider',
      {
        method: 'PUT',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ preferredProviderId }),
      },
      'Unable to save preferred WhatsApp connection.'
    );
  },
  async previewCommunicationDistribution(payload: {
    channel: 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA' | 'SMS' | 'EMAIL';
    deliveryMode?: 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';
    purpose?: 'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN';
    campaignType?: 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'CUSTOMER_NOTIFICATION' | 'TRANSACTIONAL' | 'APPROVED_MARKETING' | null;
    scheduledFor?: string | null;
    subjectTemplate?: string | null;
    bodyTemplate: string;
    templateId?: string | null;
    customerIds?: string[];
    excludeCustomerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetBookingId?: string | null;
    targetLocation?: string | null;
    requirePublicUrl?: boolean;
    previewLimit?: number;
  }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/comm-center/preview',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to validate recipients and preview messages.'
    );
  },
  async listCommunicationBatches(limit = 30) {
    return request<{ success: boolean; batches: any[] }>(
      `/crm/comm-center/batches?limit=${limit}`,
      { headers: getCrmHeaders() },
      'Unable to load communication batches.'
    );
  },
  async getUnifiedCommunicationDashboard(filters?: {
    provider?: 'ALL' | 'OPENWA' | 'META' | 'MANUAL';
    status?: string;
    projectId?: string;
    dateFrom?: string;
    dateTo?: string;
    batchId?: string;
  }) {
    const scopeKey = getCurrentAuthScopeKey();
    const params = new URLSearchParams();
    if (filters?.provider && filters.provider !== 'ALL') params.set('provider', filters.provider);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.projectId) params.set('projectId', filters.projectId);
    if (filters?.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters?.dateTo) params.set('dateTo', filters.dateTo);
    if (filters?.batchId) params.set('batchId', filters.batchId);
    const qs = params.toString();
    const cacheKey = `comm_dash:summary:${qs || 'all'}`;
    const hit = getCachedTenantRead<{ success: boolean; dashboard: any }>(cacheKey, scopeKey);
    if (hit) return hit;
    const res = await request<{ success: boolean; dashboard: any }>(
      `/crm/comm-center/dashboard-summary${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load unified communication dashboard.'
    );
    setCachedTenantRead(cacheKey, scopeKey, res, 8_000);
    return res;
  },
  async launchWhatsAppCampaignOneClick(payload: {
    name: string;
    channel: 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA';
    purpose?: 'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN';
    campaignType?: 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'CUSTOMER_NOTIFICATION' | 'TRANSACTIONAL' | 'APPROVED_MARKETING';
    scheduledFor?: string | null;
    bodyTemplate: string;
    templateId?: string | null;
    customerIds?: string[];
    excludeCustomerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetBookingId?: string | null;
    targetLocation?: string | null;
    requirePublicUrl?: boolean;
    batchSize?: number;
    concurrency?: number;
    confirmed: boolean;
  }) {
    const res = await request<{
      success: boolean;
      batch: any;
      queuedCount: number;
      suppressedCount: number;
      skippedAlreadyProcessed: number;
      publicUrlWarning?: string | null;
    }>(
      '/crm/comm-center/campaigns/launch',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to launch WhatsApp campaign.'
    );
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async getOpenWAGatewayStatus() {
    return request<{ success: boolean; openwa: any }>(
      '/crm/comm-center/openwa/status',
      { headers: getCrmHeaders() },
      'Unable to load OpenWA Gateway status.'
    );
  },
  async saveOpenWAGatewayConfig(payload: {
    endpointUrl: string;
    sessionId: string;
    apiKey?: string;
    webhookSecret?: string;
    rateLimitPerMinute?: number;
    isEnabled?: boolean;
    displayLabel?: string;
  }) {
    const res = await request<{ success: boolean; config: any; disclaimer: string }>(
      '/crm/comm-center/openwa/config',
      { method: 'PUT', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to save OpenWA Gateway configuration.'
    );
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async connectOpenWASession() {
    return request<{ success: boolean; sessionId: string | null; state: string; detail: string }>(
      '/crm/comm-center/openwa/session/connect',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to start OpenWA session.'
    );
  },
  async getOpenWASessionQr() {
    return request<{ success: boolean; state: string; qr: string | null; instructions: string }>(
      '/crm/comm-center/openwa/session/qr',
      { headers: getCrmHeaders() },
      'Unable to retrieve OpenWA QR code.'
    );
  },
  async disconnectOpenWASession(mode: 'stop' | 'logout' = 'stop') {
    return request<{ success: boolean; state: string; detail: string }>(
      '/crm/comm-center/openwa/session/disconnect',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ mode }) },
      'Unable to disconnect OpenWA session.'
    );
  },
  async reconnectOpenWASession() {
    return request<{ success: boolean; sessionId: string | null; state: string; detail: string }>(
      '/crm/comm-center/openwa/session/reconnect',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to reconnect OpenWA session.'
    );
  },
  async sendOpenWATestMessage(payload: { phone: string; message: string }) {
    return request<{
      success: boolean;
      gatewayConnected?: boolean;
      accountConnected?: boolean;
      outcome?: string;
      statusLabel?: string;
      providerMessageId?: string | null;
      errorMessage?: string | null;
      latencyMs?: number;
    }>(
      '/crm/comm-center/openwa/test-message',
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Unable to send OpenWA test message.'
    );
  },
  async createCommunicationBatch(payload: {
    name: string;
    channel: 'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'WHATSAPP_OPENWA' | 'SMS' | 'EMAIL';
    deliveryMode?: 'MANUAL_ASSISTED' | 'AUTOMATED_PROVIDER';
    purpose?: 'RELATIONSHIP_URL_SHARE' | 'PROJECT_UPDATE' | 'FOLLOWUP' | 'GENERAL' | 'CAMPAIGN';
    campaignType?: 'PROJECT_UPDATE' | 'BOOKING_UPDATE' | 'CUSTOMER_NOTIFICATION' | 'TRANSACTIONAL' | 'APPROVED_MARKETING' | null;
    scheduledFor?: string | null;
    subjectTemplate?: string | null;
    bodyTemplate: string;
    templateId?: string | null;
    customerIds?: string[];
    excludeCustomerIds?: string[];
    segmentId?: string | null;
    audienceRule?: string | null;
    targetProjectId?: string | null;
    targetBookingId?: string | null;
    targetLocation?: string | null;
    requirePublicUrl?: boolean;
    batchSize?: number;
    concurrency?: number;
  }) {
    const res = await request<{ success: boolean; batch: any; items: any[]; totalItemsCount?: number; hasMoreItems?: boolean; publicUrlWarning?: string | null }>(
      '/crm/comm-center/batches',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to create communication batch.'
    );
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async getCommunicationBatchDetail(batchId: string, opts?: { limit?: number; offset?: number; status?: string }) {
    const params = new URLSearchParams();
    if (opts?.limit) params.set('limit', String(opts.limit));
    if (opts?.offset) params.set('offset', String(opts.offset));
    if (opts?.status) params.set('status', opts.status);
    const qs = params.toString();
    return request<{ success: boolean; batch: any; items: any[]; totalItemsCount?: number; hasMoreItems?: boolean }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Unable to load communication batch details.'
    );
  },
  async retryFailedCommunicationBatch(batchId: string) {
    return request<{ success: boolean; batch: any; requeuedCount: number }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}/retry-failed`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to retry failed recipients.'
    );
  },
  async exportCommunicationBatchCsv(batchId: string): Promise<{ csv: string; filename: string }> {
    const res = await fetch(resolveApiUrl(`/crm/comm-center/batches/${encodeURIComponent(batchId)}/export.csv`), {
      method: 'GET',
      headers: getCrmHeaders(),
      credentials: 'include',
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Unable to export batch CSV (HTTP ${res.status}).`);
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    const filename = match ? match[1] : `viyaan-whatsapp-batch-${batchId}.csv`;
    return { csv: await res.text(), filename };
  },
  async addCommunicationSuppression(payload: {
    channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT';
    contact: string;
    customerId?: string | null;
    reason: string;
    notes?: string | null;
  }) {
    return request<{ success: boolean; suppression: any }>(
      '/crm/comm-center/suppressions',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to add suppression entry.'
    );
  },
  async removeCommunicationSuppression(suppressionId: string) {
    return request<{ success: boolean; deleted: boolean }>(
      `/crm/comm-center/suppressions/${encodeURIComponent(suppressionId)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Unable to remove suppression entry.'
    );
  },
  async dispatchCommunicationBatch(batchId: string, confirmed: boolean, resumeOnly = false) {
    const res = await request<{ success: boolean; batch: any; queuedCount: number; suppressedCount: number; skippedAlreadyProcessed: number }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}/dispatch`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ confirmed, resumeOnly }) },
      'Unable to start communication batch.'
    );
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async pauseCommunicationBatch(batchId: string) {
    return request<{ success: boolean; batch: any }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}/pause`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to pause communication batch.'
    );
  },
  async resumeCommunicationBatch(batchId: string) {
    return request<{ success: boolean; batch: any }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}/resume`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to resume communication batch.'
    );
  },
  async cancelCommunicationBatch(batchId: string) {
    return request<{ success: boolean; cancelledCount: number }>(
      `/crm/comm-center/batches/${encodeURIComponent(batchId)}/cancel`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to cancel communication batch.'
    );
  },
  async recordManualDistributionAction(itemId: string, action: 'OPEN_COMPOSER' | 'CONFIRM_SENT' | 'SKIP' | 'CANCEL') {
    const res = await request<{ success: boolean; item: any }>(
      `/crm/comm-center/items/${encodeURIComponent(itemId)}/manual-action`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ action }) },
      'Unable to record manual communication state.'
    );
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async getCustomerCommunicationHistory(customerId: string) {
    return request<{ success: boolean; history: any[] }>(
      `/crm/comm-center/customers/${encodeURIComponent(customerId)}/history`,
      { headers: getCrmHeaders() },
      'Unable to load customer communication history.'
    );
  },
  async logRelationshipUrlCopied(customerId: string) {
    return request<{ success: boolean; logged: boolean; timestamp: string }>(
      `/crm/comm-center/customers/${encodeURIComponent(customerId)}/url-copied`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Unable to record link copy.'
    );
  },

  // -------------------------------------------------------------
  // REAL PROVIDER INTEGRATION OPERATIONS & ADVANCED ANALYTICS
  // -------------------------------------------------------------
  async testExecutionProviderConnection(channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT') {
    return request<{ success: boolean; testResult: any }>(
      `/crm/execution/providers/${encodeURIComponent(channelType)}/test-connection`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Provider connection test failed.'
    );
  },
  async sendExecutionProviderTestMessage(
    channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT',
    payload: {
      recipientAddress: string;
      subject?: string | null;
      bodyText: string;
      htmlBody?: string | null;
      providerTemplateName?: string | null;
      dltTemplateId?: string | null;
    }
  ) {
    return request<{ success: boolean; result: any }>(
      `/crm/execution/providers/${encodeURIComponent(channelType)}/test-message`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to send test message.'
    );
  },
  async disconnectExecutionProvider(channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT') {
    return request<{ success: boolean; disconnected: boolean }>(
      `/crm/execution/providers/${encodeURIComponent(channelType)}`,
      { method: 'DELETE', headers: getCrmHeaders() },
      'Failed to disconnect provider.'
    );
  },
  async syncWhatsAppTemplates() {
    return request<{ success: boolean; ok: boolean; templates: any[]; detail: string }>(
      '/crm/execution/providers/WHATSAPP_OFFICIAL/templates',
      { headers: getCrmHeaders() },
      'Failed to synchronize WhatsApp templates.'
    );
  },
  async getAdvancedAnalyticsSeries(params?: { days?: number; from?: string; to?: string }) {
    const q = new URLSearchParams();
    if (params?.days) q.set('days', String(params.days));
    if (params?.from) q.set('from', params.from);
    if (params?.to) q.set('to', params.to);
    const qs = q.toString();
    return request<{ success: boolean; series: any }>(
      `/crm/intelligence/analytics/series${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load analytics charts and segments.'
    );
  },

  // -------------------------------------------------------------
  // STAFF NOTIFICATIONS & RFC 8291 WEB PUSH SUBSCRIPTIONS
  // -------------------------------------------------------------
  async listStaffNotifications(opts?: { unreadOnly?: boolean; priority?: string; limit?: number }) {
    const q = new URLSearchParams();
    if (opts?.unreadOnly) q.set('unreadOnly', 'true');
    if (opts?.priority) q.set('priority', opts.priority);
    if (opts?.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<{ success: boolean; notifications: any[]; unreadCount: number }>(
      `/v1/notifications${qs ? `?${qs}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load notifications.'
    );
  },
  async getStaffUnreadNotificationCount() {
    return request<{ success: boolean; unreadCount: number }>(
      '/v1/notifications/unread-count',
      { headers: getCrmHeaders() },
      'Failed to load unread notification count.'
    );
  },
  async markStaffNotificationRead(id: string) {
    return request<{ success: boolean; notification: any }>(
      `/v1/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Failed to mark notification read.'
    );
  },
  async markAllStaffNotificationsRead() {
    return request<{ success: boolean; updatedCount: number }>(
      '/v1/notifications/read-all',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Failed to mark all notifications read.'
    );
  },
  async clearStaffNotifications() {
    return request<{ success: boolean; clearedCount: number }>(
      '/v1/notifications/clear',
      { method: 'DELETE', headers: getCrmHeaders() },
      'Failed to clear notifications.'
    );
  },
  async getStaffPushStatus() {
    return request<{
      success: boolean;
      vapidPublicKey: string | null;
      vapidConfiguredViaEnv: boolean;
      vapidProductionReady: boolean;
      vapidDiagnostic: string | null;
      serviceWorkerPath: string;
      activeDeviceCount: number;
      devices: any[];
      preferences: any;
    }>('/v1/notifications/push/status', { headers: getCrmHeaders() }, 'Failed to load Web Push status.');
  },
  async subscribeStaffPush(payload: { endpoint: string; p256dh: string; authSecret: string; deviceLabel?: string; userAgent?: string }) {
    return request<{ success: boolean; subscription: any }>(
      '/v1/notifications/push/subscribe',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to register browser push subscription.'
    );
  },
  async unsubscribeStaffPush(endpoint?: string) {
    return request<{ success: boolean; removed: number }>(
      '/v1/notifications/push/unsubscribe',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(endpoint ? { endpoint } : {}) },
      'Failed to unsubscribe browser push.'
    );
  },
  async sendStaffTestPush() {
    return request<{
      success: boolean;
      notification: any;
      totalDevices: number;
      deliveredDevices: number;
      expiredDevices: number;
      failedDevices: number;
      results: any[];
    }>(
      '/v1/notifications/push/test',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: '{}' },
      'Failed to run encrypted Web Push test.'
    );
  },
  async updateStaffNotificationPreferences(patch: any) {
    return request<{ success: boolean; preferences: any }>(
      '/v1/notifications/preferences',
      { method: 'PUT', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(patch) },
      'Failed to save notification preferences.'
    );
  },
  async executeHighVolumeCampaign(
    campaignId: string,
    payload: {
      channel: 'WHATSAPP' | 'EMAIL' | 'SMS' | 'TELEGRAM' | 'WEB_PUSH';
      providerName?: string;
      subject?: string | null;
      bodyTemplate: string;
      chunkSize?: number;
      requireVerified?: boolean;
      cityFilter?: string | null;
      lifecycleFilter?: string | null;
    }
  ) {
    return request<{ success: boolean; execution: any }>(
      `/crm/execution/campaigns/${encodeURIComponent(campaignId)}/execute-chunked`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload),
      },
      'Unable to launch chunked campaign execution.'
    );
  },

  // --- Stage 3C + 3D + 3E: Customer Engagement Intelligence, Explainable Retention & Campaign Automations ---
  async recordInboundCustomerReply(payload: {
    customerId: string;
    channel: 'EMAIL' | 'WHATSAPP' | 'SMS' | 'TELEGRAM' | 'WEB_PUSH' | 'PORTAL' | 'PHONE';
    messageText: string;
    providerMessageId?: string | null;
    assignedToUserId?: string | null;
  }) {
    return request<{ success: boolean; id: string; classification: any; activityId: string; followupId: string | null; autoOptedOut: boolean }>(
      '/crm/retention/engagement/replies',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to record customer reply.'
    );
  },
  async reviewReplyClassification(classificationId: string, payload: { status: 'CONFIRMED' | 'OVERRIDDEN'; reviewedIntent?: string }) {
    return request<{ success: boolean; record: any }>(
      `/crm/retention/engagement/replies/${encodeURIComponent(classificationId)}/review`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to review reply classification.'
    );
  },
  async getEngagementSummary(params?: { customerId?: string; limit?: number }) {
    const qs = new URLSearchParams();
    if (params?.customerId) qs.set('customerId', params.customerId);
    if (params?.limit) qs.set('limit', String(params.limit));
    return request<{ success: boolean; summary: any }>(
      `/crm/retention/engagement/summary${qs.toString() ? `?${qs.toString()}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load engagement summary.'
    );
  },
  async getExplainableRetentionIntelligence(limit = 100) {
    return request<{ success: boolean; intelligence: any }>(
      `/crm/retention/explain?limit=${encodeURIComponent(String(limit))}`,
      { headers: getCrmHeaders() },
      'Failed to load explainable retention intelligence.'
    );
  },
  async getExplainableCustomerRetention(customerId: string) {
    return request<{ success: boolean; assessment: any }>(
      `/crm/retention/explain/${encodeURIComponent(customerId)}`,
      { headers: getCrmHeaders() },
      'Failed to load customer retention explanation.'
    );
  },
  async listRetentionAutomations() {
    return request<{ success: boolean; automations: any[] }>(
      '/crm/retention/automations',
      { headers: getCrmHeaders() },
      'Failed to load campaign automations.'
    );
  },
  async createRetentionAutomation(payload: {
    name: string;
    description?: string;
    triggerType: string;
    triggerConfig?: Record<string, unknown>;
    channels?: string[];
    routingMode?: 'EXPLICIT' | 'AUTO_LOWEST_COST';
    approvalMode?: 'REVIEW_BEFORE_SEND' | 'AUTO_SEND_ELIGIBLE';
    messageTitle: string;
    messageTemplate: string;
    destinationUrl?: string | null;
    activateImmediately?: boolean;
  }) {
    return request<{ success: boolean; automation: any }>(
      '/crm/retention/automations',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to create campaign automation.'
    );
  },
  async pauseRetentionAutomation(ruleId: string) {
    return request<{ success: boolean; automation: any }>(
      `/crm/retention/automations/${encodeURIComponent(ruleId)}/pause`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to pause automation.'
    );
  },
  async resumeRetentionAutomation(ruleId: string) {
    return request<{ success: boolean; automation: any }>(
      `/crm/retention/automations/${encodeURIComponent(ruleId)}/resume`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to resume automation.'
    );
  },
  async cancelRetentionAutomation(ruleId: string) {
    return request<{ success: boolean; automation: any }>(
      `/crm/retention/automations/${encodeURIComponent(ruleId)}/cancel`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to cancel automation.'
    );
  },
  async evaluateRetentionAutomation(ruleId: string) {
    return request<{ success: boolean; evaluation: any }>(
      `/crm/retention/automations/${encodeURIComponent(ruleId)}/evaluate`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to evaluate automation.'
    );
  },
  async getRetentionAutomationHistory(ruleId: string) {
    return request<{ success: boolean; history: any[] }>(
      `/crm/retention/automations/${encodeURIComponent(ruleId)}/history`,
      { headers: getCrmHeaders() },
      'Failed to load automation execution history.'
    );
  },
  async approveRetentionAutomationRun(runId: string) {
    return request<{ success: boolean; run: any }>(
      `/crm/retention/automations/runs/${encodeURIComponent(runId)}/approve`,
      { method: 'POST', headers: getCrmHeaders() },
      'Failed to approve automation run.'
    );
  },

  // --- Milestones 5 & 6: Metric Registry, Sales & Employee Intelligence, Async Excel Jobs & XLSX Reports ---
  async getMetricRegistry() {
    return request<{ success: boolean; metrics: any[] }>(
      '/crm/intelligence/metrics/registry',
      { headers: getCrmHeaders() },
      'Failed to load metric registry.'
    );
  },
  async getSalesIntelligence(params?: { from?: string; to?: string; compare?: 'previous_period' | 'yoy' }) {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    if (params?.compare) qs.set('compare', params.compare);
    return request<{ success: boolean; report: any }>(
      `/crm/intelligence/sales${qs.toString() ? `?${qs.toString()}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load sales intelligence.'
    );
  },
  async getEmployeePerformance(params?: { from?: string; to?: string }) {
    const qs = new URLSearchParams();
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    return request<{ success: boolean; report: any }>(
      `/crm/intelligence/employees${qs.toString() ? `?${qs.toString()}` : ''}`,
      { headers: getCrmHeaders() },
      'Failed to load employee performance intelligence.'
    );
  },
  async approveIngestionAsync(
    importId: string,
    payload: { skipInvalid?: boolean; allowWarnings?: boolean; batchSize?: number } = {}
  ) {
    return request<{ success: boolean; accepted: boolean; importId: string; status: string; pollUrl: string }>(
      `/crm/ingestion/${encodeURIComponent(importId)}/approve-async`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to queue background import execution.'
    );
  },
  async downloadIntelligenceExcelReport(
    reportType:
      | 'SALES_PERFORMANCE'
      | 'CUSTOMER_ANALYSIS'
      | 'RETENTION_OPPORTUNITIES'
      | 'EMPLOYEE_PERFORMANCE'
      | 'PROJECT_PERFORMANCE'
      | 'DATA_QUALITY'
      | 'IMPORT_SUMMARY',
    params?: { from?: string; to?: string }
  ): Promise<{ blob: Blob; filename: string }> {
    const qs = new URLSearchParams({ type: reportType });
    if (params?.from) qs.set('from', params.from);
    if (params?.to) qs.set('to', params.to);
    const url = `${API_BASE}/crm/intelligence/reports/export?${qs.toString()}`;
    const res = await fetch(url, { headers: getCrmHeaders(), credentials: 'include' });
    if (!res.ok) {
      let msg = 'Failed to export Excel report.';
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    const filename = match?.[1] || `viyaan-${reportType.toLowerCase()}.xlsx`;
    const blob = await res.blob();
    return { blob, filename };
  },

  // --- Customer Relationship Space 2.0: Staff Documents, Projects, Bookings, QR ---
  async listCustomerDocuments(customerId: string) {
    return request<{ success: boolean; documents: any[] }>(
      `/crm/customers/${encodeURIComponent(customerId)}/documents`,
      { headers: getCrmHeaders() },
      'Failed to load customer documents.'
    );
  },
  async uploadCustomerDocument(
    customerId: string,
    payload: {
      file: File;
      title: string;
      description?: string;
      category?: string;
      expiresAt?: string;
      projectId?: string;
      bookingId?: string;
      notifyCustomer?: boolean;
    }
  ) {
    const fd = new FormData();
    fd.append('file', payload.file);
    fd.append('title', payload.title);
    if (payload.description) fd.append('description', payload.description);
    if (payload.category) fd.append('category', payload.category);
    if (payload.expiresAt) fd.append('expiresAt', payload.expiresAt);
    if (payload.projectId) fd.append('projectId', payload.projectId);
    if (payload.bookingId) fd.append('bookingId', payload.bookingId);
    fd.append('notifyCustomer', String(payload.notifyCustomer !== false));
    return request<{ success: boolean; document: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/documents`,
      { method: 'POST', headers: getCrmHeaders(), body: fd },
      'Failed to upload customer document.'
    );
  },
  async replaceCustomerDocument(
    customerId: string,
    documentId: string,
    payload: {
      file: File;
      title?: string;
      description?: string;
      category?: string;
      expiresAt?: string | null;
      notifyCustomer?: boolean;
    }
  ) {
    const fd = new FormData();
    fd.append('file', payload.file);
    if (payload.title) fd.append('title', payload.title);
    if (payload.description !== undefined) fd.append('description', payload.description);
    if (payload.category) fd.append('category', payload.category);
    if (payload.expiresAt !== undefined) fd.append('expiresAt', payload.expiresAt || '');
    fd.append('notifyCustomer', String(payload.notifyCustomer !== false));
    return request<{ success: boolean; document: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/documents/${encodeURIComponent(documentId)}/replace`,
      { method: 'POST', headers: getCrmHeaders(), body: fd },
      'Failed to replace customer document.'
    );
  },
  async revokeCustomerDocument(customerId: string, documentId: string, reason?: string) {
    return request<{ success: boolean; document: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/documents/${encodeURIComponent(documentId)}/revoke`,
      {
        method: 'POST',
        headers: getCrmHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(reason ? { reason } : {}),
      },
      'Failed to revoke document access.'
    );
  },
  async listCustomerDocumentEvents(customerId: string, documentId: string) {
    return request<{ success: boolean; events: any[] }>(
      `/crm/customers/${encodeURIComponent(customerId)}/documents/${encodeURIComponent(documentId)}/events`,
      { headers: getCrmHeaders() },
      'Failed to load document access history.'
    );
  },
  async downloadStaffCustomerDocument(customerId: string, documentId: string): Promise<{ blob?: Blob; signedUrl?: string; filename: string }> {
    const res = await fetch(
      `${API_BASE}/crm/customers/${encodeURIComponent(customerId)}/documents/${encodeURIComponent(documentId)}/download?format=json`,
      { headers: getCrmHeaders(), credentials: 'include' }
    );
    if (!res.ok) {
      let msg = 'Failed to download customer document.';
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = await res.json();
      if (j?.signedUrl) return { signedUrl: j.signedUrl, filename: j.filename || 'document' };
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    const blob = await res.blob();
    return { blob, filename: match?.[1] || 'document' };
  },

  async listCustomerProjects(customerId: string) {
    return request<{ success: boolean; projects: any[] }>(
      `/crm/customers/${encodeURIComponent(customerId)}/projects`,
      { headers: getCrmHeaders() },
      'Failed to load customer projects.'
    );
  },
  async createCustomerProject(customerId: string, payload: any) {
    const res = await request<{ success: boolean; project: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/projects`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to create customer project.'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    return res;
  },
  async updateCustomerProject(customerId: string, projectId: string, payload: any) {
    const res = await request<{ success: boolean; project: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/projects/${encodeURIComponent(projectId)}`,
      { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to update customer project.'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    return res;
  },

  async listCustomerBookings(customerId: string) {
    return request<{ success: boolean; bookings: any[] }>(
      `/crm/customers/${encodeURIComponent(customerId)}/bookings`,
      { headers: getCrmHeaders() },
      'Failed to load customer bookings.'
    );
  },
  async createCustomerBooking(customerId: string, payload: any) {
    const res = await request<{ success: boolean; booking: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/bookings`,
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to create booking record.'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    return res;
  },
  async updateCustomerBooking(customerId: string, bookingId: string, payload: any) {
    const res = await request<{ success: boolean; booking: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/bookings/${encodeURIComponent(bookingId)}`,
      { method: 'PATCH', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Failed to update booking record.'
    );
    invalidateTenantReadCache(`c360:${customerId}`);
    return res;
  },

  async getStaffCustomerQrMeta(customerId: string) {
    return request<{ success: boolean; qr: any }>(
      `/crm/customers/${encodeURIComponent(customerId)}/qr/meta`,
      { headers: getCrmHeaders() },
      'Failed to load customer QR metadata.'
    );
  },
  async fetchStaffCustomerQrBlob(customerId: string, variant: 'qr' | 'card', download = false): Promise<{ blob: Blob; filename: string }> {
    const endpoint = variant === 'card' ? 'card.png' : 'image.png';
    const res = await fetch(
      `${API_BASE}/crm/customers/${encodeURIComponent(customerId)}/qr/${endpoint}${download ? '?download=1' : ''}`,
      { headers: getCrmHeaders(), credentials: 'include' }
    );
    if (!res.ok) {
      let msg = 'Failed to generate customer QR image.';
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    return { blob: await res.blob(), filename: match?.[1] || `customer-${variant}.png` };
  },

  // --- Customer Relationship Space 2.0: Customer-Facing Private Documents & Personal QR ---
  async listPublicSpaceDocuments(target: string | { sessionOrgSlug: string }) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/documents`
      : `/r/${encodeURIComponent(target)}/documents`;
    return request<{ success: boolean; documents: any[] }>(
      path,
      isSess ? { credentials: 'include' as const } : {},
      'Unable to load your documents.'
    );
  },
  async downloadPublicSpaceDocument(
    target: string | { sessionOrgSlug: string },
    documentId: string,
    mode: 'view' | 'download' = 'download'
  ): Promise<{ signedUrl?: string; blob?: Blob; filename: string; mimeType?: string }> {
    const isSess = typeof target === 'object';
    const basePath = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/documents/${encodeURIComponent(documentId)}/download`
      : `/r/${encodeURIComponent(target)}/documents/${encodeURIComponent(documentId)}/download`;
    const res = await fetch(`${API_BASE}${basePath}?mode=${mode}&format=json`, {
      credentials: isSess ? 'include' : 'same-origin',
    });
    if (!res.ok) {
      let msg = 'Unable to open this document right now.';
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      const j = await res.json();
      if (j?.signedUrl) {
        return { signedUrl: j.signedUrl, filename: j.filename || 'document', mimeType: j.mimeType };
      }
      // Local-private mode: fetch binary stream directly
      const streamRes = await fetch(`${API_BASE}${basePath}?mode=${mode}`, {
        credentials: isSess ? 'include' : 'same-origin',
      });
      if (!streamRes.ok) throw new Error('Unable to download document.');
      return { blob: await streamRes.blob(), filename: j.filename || 'document', mimeType: j.mimeType };
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    return { blob: await res.blob(), filename: match?.[1] || 'document', mimeType: ct };
  },
  async getPublicSpaceQrMeta(target: string | { sessionOrgSlug: string }) {
    const isSess = typeof target === 'object';
    const path = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/qr/meta`
      : `/r/${encodeURIComponent(target)}/qr/meta`;
    return request<{ success: boolean; qr: any }>(
      path,
      isSess ? { credentials: 'include' as const } : {},
      'Unable to load your personal QR code.'
    );
  },
  async fetchPublicSpaceQrBlob(
    target: string | { sessionOrgSlug: string },
    variant: 'qr' | 'card',
    download = false
  ): Promise<{ blob: Blob; filename: string }> {
    const isSess = typeof target === 'object';
    const endpoint = variant === 'card' ? 'card.png' : 'image.png';
    const basePath = isSess
      ? `/public/space-session/${encodeURIComponent(target.sessionOrgSlug)}/qr/${endpoint}`
      : `/r/${encodeURIComponent(target)}/qr/${endpoint}`;
    const res = await fetch(`${API_BASE}${basePath}${download ? '?download=1' : ''}`, {
      credentials: isSess ? 'include' : 'same-origin',
    });
    if (!res.ok) {
      let msg = 'Unable to load your personal QR code image.';
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const cd = res.headers.get('content-disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    return { blob: await res.blob(), filename: match?.[1] || `personal-${variant}.png` };
  },
  async getCustomerNotificationDiagnostics(customerId: string) {
    return request<{ success: boolean; diagnostics: any }>(
      `/v1/notifications/customers/${encodeURIComponent(customerId)}/diagnostics`,
      { headers: getCrmHeaders() },
      'Unable to load customer notification delivery diagnostics.'
    );
  },

  // --- Phase 7: Bulk Web Push CSV Audience & Realistic Per-Recipient Preview ---
  async resolveCsvPushAudience(identifiers: string[]) {
    return request<{
      success: boolean;
      submittedCount: number;
      matchedCustomerIds: string[];
      matchedCustomers: any[];
      unmatchedCount: number;
      duplicateInputCount: number;
      pushSubscribedCount: number;
      pushNotSubscribedCount: number;
    }>(
      '/crm/updates/resolve-csv-audience',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ identifiers }) },
      'Unable to validate CSV customer list.'
    );
  },
  async previewRecipientPushNotification(payload: {
    customerId: string;
    title: string;
    message: string;
    category?: string;
    priority?: 'NORMAL' | 'HIGH' | 'URGENT';
    actionLabel?: string | null;
    iconUrl?: string | null;
    imageUrl?: string | null;
    destinationUrl?: string | null;
    targetProjectId?: string | null;
  }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/updates/preview-recipient',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to preview recipient notification.'
    );
  },

  // --- Phase 7: Unified Enterprise Data Management, Trash/Restore & Storage Consistency ---
  async getDataManagementOverview() {
    return request<{
      success: boolean;
      organizationId: string;
      isAdmin: boolean;
      retentionPolicy: any;
      categories: any[];
      totals: any;
    }>(
      '/crm/data-management/overview',
      { headers: getCrmHeaders() },
      'Unable to load Data Management overview.'
    );
  },
  async getDataRetentionPolicy() {
    return request<{ success: boolean; policy: any }>(
      '/crm/data-management/retention-policy',
      { headers: getCrmHeaders() },
      'Unable to load retention policy.'
    );
  },
  async updateDataRetentionPolicy(payload: {
    recoveryWindowDays?: number;
    notificationHistoryDays?: number;
    communicationHistoryDays?: number;
    temporaryRecordsDays?: number;
    protectFinancialRecords?: boolean;
  }) {
    return request<{ success: boolean; policy: any }>(
      '/crm/data-management/retention-policy',
      { method: 'PUT', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to update data retention policy.'
    );
  },
  async listDataCategoryRecords(
    category: string,
    params: { search?: string; status?: string; includeDeleted?: boolean; limit?: number; offset?: number } = {}
  ) {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.status) qs.set('status', params.status);
    if (params.includeDeleted) qs.set('includeDeleted', 'true');
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; category: string; total: number; items: any[] }>(
      `/crm/data-management/categories/${encodeURIComponent(category)}/records${suffix}`,
      { headers: getCrmHeaders() },
      'Unable to load category records.'
    );
  },
  async downloadDataCategoryCsv(
    category: string,
    params: { ids?: string[]; search?: string; includeDeleted?: boolean } = {}
  ): Promise<void> {
    const qs = new URLSearchParams();
    if (params.ids && params.ids.length > 0) qs.set('ids', params.ids.join(','));
    if (params.search) qs.set('search', params.search);
    if (params.includeDeleted !== undefined) qs.set('includeDeleted', String(params.includeDeleted));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    const res = await fetch(
      `${API_BASE}/crm/data-management/categories/${encodeURIComponent(category)}/export.csv${suffix}`,
      { headers: getCrmHeaders(), credentials: 'include' }
    );
    if (!res.ok) {
      let msg = 'Unable to export backup CSV.';
      try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = cd.match(/filename="([^"]+)"/i);
    const filename = m?.[1] || `viyaan-backup-${category}.csv`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  async listDataTrash(params: { search?: string; limit?: number } = {}) {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ success: boolean; recoveryWindowDays: number; items: any[]; expiredCount: number }>(
      `/crm/data-management/trash${suffix}`,
      { headers: getCrmHeaders() },
      'Unable to load Trash items.'
    );
  },
  async previewDataOperation(payload: {
    category: string;
    operationType: string;
    ids?: string[];
    search?: string;
    statusFilter?: string;
  }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/data-management/preview',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to preview deletion impact.'
    );
  },
  async executeDataOperation(payload: {
    category: string;
    operationType: string;
    ids?: string[];
    search?: string;
    statusFilter?: string;
    reason?: string;
    confirmPermanent?: boolean;
    confirmationPhrase?: string;
    idempotencyKey?: string;
    asyncIfLarge?: boolean;
  }) {
    return request<{
      success: boolean;
      job: any;
      auditLogId: string;
      affectedCount: number;
      skippedProtectedCount: number;
      failedCount: number;
      filesRemovedCount: number;
      restorable: boolean;
      recoveryExpiresAt: string | null;
      idempotentReplay: boolean;
    }>(
      '/crm/data-management/execute',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to execute data management action.'
    );
  },
  async getDataManagementJob(jobId: string) {
    return request<{ success: boolean; job: any }>(
      `/crm/data-management/jobs/${encodeURIComponent(jobId)}`,
      { headers: getCrmHeaders() },
      'Unable to load data management job progress.'
    );
  },
  async previewInstantCustomerUpdate(payload: {
    title: string;
    message: string;
    category?: string;
    imageUrl?: string | null;
    audienceRule: string;
    targetCustomerId?: string | null;
    targetCustomerIds?: string[];
    targetSegmentId?: string | null;
    targetProjectId?: string | null;
    destinationUrl?: string | null;
    channels?: string[];
  }) {
    return request<{ success: boolean; preview: any }>(
      '/crm/updates/instant-preview',
      { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload) },
      'Unable to preview recipients.'
    );
  },
  async sendInstantCustomerUpdate(payload: {
    title: string;
    message: string;
    category?: string;
    priority?: 'NORMAL' | 'HIGH' | 'URGENT';
    imageUrl?: string | null;
    destinationUrl?: string | null;
    audienceRule: string;
    targetCustomerId?: string | null;
    targetCustomerIds?: string[];
    targetSegmentId?: string | null;
    targetProjectId?: string | null;
    channels?: string[];
    idempotencyKey?: string;
  }) {
    const res = await request<{
      success: boolean;
      deliveryId: string;
      updateId: string;
      status: string;
      materializationStatus: string;
      recipientsSelected: number;
      webPushQueued?: number;
      queuedForBackgroundProcessing: boolean;
    }>(
      '/crm/updates/instant-send',
      {
        method: 'POST',
        headers: getCrmHeaders({
          'Content-Type': 'application/json',
          ...(payload.idempotencyKey ? { 'X-Idempotency-Key': payload.idempotencyKey } : {}),
        }),
        body: JSON.stringify(payload),
      },
      'Unable to send customer update.'
    );
    invalidateTenantReadCache('space_ov:');
    invalidateTenantReadCache('comm_dash:');
    return res;
  },
  async listInstantCustomerUpdates(limit = 20) {
    return request<{ success: boolean; updates: any[] }>(
      `/crm/updates/instant-history?limit=${limit}`,
      { headers: getCrmHeaders() },
      'Unable to load recent sent updates.'
    );
  },
  async getInstantUpdateDeliveryStatus(updateId: string) {
    return request<{
      success: boolean;
      deliveryStatus: {
        updateId: string;
        title: string;
        publishedAt: string | null;
        simpleStatus:
          | 'PUBLISHING'
          | 'SENDING'
          | 'DELIVERED_TO_PROVIDER'
          | 'PARTIALLY_DELIVERED'
          | 'COMPLETED'
          | 'COULD_NOT_SEND';
        simpleStatusLabel:
          | 'Publishing'
          | 'Sending'
          | 'Delivered to push provider'
          | 'Partially delivered'
          | 'Completed'
          | 'Could not send';
        simpleStatusDescription: string;
        counts: {
          totalCustomersSelected: number;
          customersEligibleForPush: number;
          successfullyAccepted: number;
          stillSending: number;
          failed: number;
          customersWithoutNotificationsEnabled: number;
        };
        plainLanguageFailures: Array<{ reason: string; hint: string; count: number }>;
        recipientDetails: Array<{
          customerId: string;
          customerName: string;
          statusLabel: string;
          plainReason: string | null;
          updatedAt: string;
        }>;
        canRetryFailed: boolean;
        adminDiagnostics?: {
          updateStatus: string;
          materializationStatus: string;
          materializationCursor: number;
          materializationTotal: number;
          providerAccepted: number;
          displayConfirmed: number;
          clicked: number;
          expired: number;
          retrying: number;
          suppressed: number;
          rawFailureCodes: Array<{ code: string; count: number }>;
          workerStatus: string;
          activeWorkers: number;
          workerDiagnostic: string | null;
        };
      };
    }>(
      `/crm/updates/${encodeURIComponent(updateId)}/delivery-status`,
      { headers: getCrmHeaders() },
      'Unable to check update delivery status.'
    );
  },
  async listDataManagementJobs(limit = 30) {
    return request<{ success: boolean; jobs: any[] }>(
      `/crm/data-management/jobs?limit=${limit}`,
      { headers: getCrmHeaders() },
      'Unable to load cleanup jobs.'
    );
  },
  async listDeletionAuditLogs(limit = 50) {
    return request<{ success: boolean; logs: any[] }>(
      `/crm/data-management/audit-logs?limit=${limit}`,
      { headers: getCrmHeaders() },
      'Unable to load deletion audit history.'
    );
  },
  async reconcileDataStorage(removeVerifiedOrphans = false) {
    if (removeVerifiedOrphans) {
      return request<{ success: boolean; report: any }>(
        '/crm/data-management/storage/reconcile',
        { method: 'POST', headers: getCrmHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ removeVerifiedOrphans: true }) },
        'Unable to reconcile stored files.'
      );
    }
    return request<{ success: boolean; report: any }>(
      '/crm/data-management/storage/reconcile',
      { headers: getCrmHeaders() },
      'Unable to scan stored files.'
    );
  },
  async retryStorageCleanupQueue() {
    return request<{ success: boolean; attempted: number; succeeded: number; failed: number }>(
      '/crm/data-management/storage/retry-cleanup',
      { method: 'POST', headers: getCrmHeaders() },
      'Unable to retry storage cleanup queue.'
    );
  },
};
