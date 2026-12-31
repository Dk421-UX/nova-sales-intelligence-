/**
 * Centralized Notification Destination Validation & Canonical Frontend URL Policy.
 *
 * Enforces strict routing invariants for BOTH Customer and Staff notifications across:
 * - FCM HTTP v1 payloads (`fcmPushService.ts`)
 * - RFC 8291 VAPID Web Push payloads (`webPushService.ts`)
 * - Durable outbox worker dispatch (`universalCommEngine.ts`)
 * - Signed customer push launcher (`GET /api/public/push-open`)
 * - Campaign destination links (`retentionCampaignEngine.ts`)
 *
 * Security & Navigation Invariants:
 * 1. ONLY approved frontend origins (`PUBLIC_APP_URL` via `validatePublicOrigin`) or safe
 *    same-origin relative application paths are permitted.
 * 2. NEVER emit or allow backend/worker service origins (e.g. `*.onrender.com`).
 * 3. NEVER emit or allow health, readiness, liveness, diagnostic, upload, or arbitrary `/api/*`
 *    endpoints (the sole allowed API path is the signed customer launcher `/api/public/push-open?t=...`).
 * 4. Strictly separate CUSTOMER routes (`/api/public/push-open?t=...`, `/s/:orgSlug`, `/portal/:orgSlug`,
 *    `/showcase/:orgSlug`, and internal `/r/:token` only when explicitly permitted) from STAFF routes
 *    (`/workspaces/:orgId/...`). Customer notifications NEVER expose internal CRM routes.
 * 5. Never expose raw `/r/<token>` or signed `?t=<token>` values in diagnostic logs.
 */
import { isBackendServiceOrigin, validatePublicOrigin } from '../relationship/publicUrlPolicy.ts';

export type NotificationDestinationAudience = 'CUSTOMER' | 'STAFF';

export type ValidCustomerSpaceSection =
  | 'updates'
  | 'activity'
  | 'projects'
  | 'bookings'
  | 'documents'
  | 'contact'
  | 'notifications'
  | 'settings';

const ALLOWED_CUSTOMER_SECTIONS = new Set<ValidCustomerSpaceSection>([
  'updates',
  'activity',
  'projects',
  'bookings',
  'documents',
  'contact',
  'notifications',
  'settings',
]);

const SECTION_ALIAS_MAP: Record<string, ValidCustomerSpaceSection> = {
  update: 'updates',
  updates: 'updates',
  overview: 'updates',
  activity: 'activity',
  timeline: 'activity',
  project: 'projects',
  projects: 'projects',
  property: 'projects',
  properties: 'projects',
  booking: 'bookings',
  bookings: 'bookings',
  purchase: 'bookings',
  purchases: 'bookings',
  document: 'documents',
  documents: 'documents',
  contact: 'contact',
  request: 'contact',
  requests: 'contact',
  support: 'contact',
  notification: 'notifications',
  notifications: 'notifications',
  setting: 'settings',
  settings: 'settings',
};

const DANGEROUS_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob|about):/i;
const DIAGNOSTIC_OR_INTERNAL_PATH_RE =
  /^\/(?:api\/)?(?:health|healthz|ready|readyz|readiness|live|livez|liveness|metrics|status|debug|internal|webhooks)(?:\/|$)/i;
const PRIVATE_STORAGE_PATH_RE = /^\/uploads(?:\/|$)/i;
const STAFF_INTERNAL_ROUTE_RE = /^\/(?:workspaces|crm|auth|admin|dashboard)(?:\/|$)/i;
const RAW_RELATIONSHIP_TOKEN_RE = /(?:^|\/)r\/[A-Za-z0-9_-]{12,}/i;

/**
 * Resolves the authoritative HTTPS customer-facing frontend origin (`PUBLIC_APP_URL`),
 * guaranteeing it is HTTPS, non-localhost, and NEVER a Render/backend service origin.
 */
export function resolveCanonicalFrontendOrigin(publicOriginOverride?: string | null): string | null {
  const validation = validatePublicOrigin(publicOriginOverride);
  if (validation.status !== 'VALID_HTTPS' || !validation.origin) {
    return null;
  }
  if (isBackendServiceOrigin(validation.origin)) {
    return null;
  }
  return validation.origin.replace(/\/+$/, '');
}

/**
 * Returns true if a pathname targets a backend health/diagnostic/storage endpoint
 * or any raw `/api/*` endpoint other than the signed customer launcher `/api/public/push-open`.
 */
export function isBlockedNotificationPathname(
  pathname: string,
  opts?: { allowSignedCustomerPushLauncher?: boolean; search?: string }
): boolean {
  const clean = String(pathname || '').trim();
  if (!clean || !clean.startsWith('/') || clean.startsWith('//') || clean.includes('..') || clean.includes('\\')) {
    return true;
  }
  if (DIAGNOSTIC_OR_INTERNAL_PATH_RE.test(clean) || PRIVATE_STORAGE_PATH_RE.test(clean)) {
    return true;
  }
  if (/^\/(?:api|public|crm|ai|webhooks)(?:\/|$)/i.test(clean)) {
    if (opts?.allowSignedCustomerPushLauncher && clean === '/api/public/push-open') {
      const searchStr = String(opts.search || '');
      try {
        const sp = new URLSearchParams(searchStr.startsWith('?') ? searchStr.slice(1) : searchStr);
        const tok = String(sp.get('t') || '').trim();
        return tok.length < 12 || tok.length > 512;
      } catch {
        return true;
      }
    }
    return true;
  }
  return false;
}

/**
 * Extracts a safe Relationship Space section from EITHER `?section=<sec>` query parameter
 * OR `#<sec>` hash fragment (plus safe alias mapping), ignoring any raw `/r/<token>` credential.
 */
export function extractSafeCustomerSection(rawDeepLink?: string | null): ValidCustomerSpaceSection | null {
  const raw = String(rawDeepLink || '').trim();
  if (!raw || raw.length > 1000 || /[\r\n\0]/.test(raw) || DANGEROUS_SCHEME_RE.test(raw)) {
    return null;
  }

  const normalizeToken = (candidate: string | null | undefined): ValidCustomerSpaceSection | null => {
    const cleaned = String(candidate || '')
      .trim()
      .toLowerCase()
      .replace(/^#/, '')
      .replace(/[^a-z0-9_-]/g, '');
    if (!cleaned) return null;
    if (ALLOWED_CUSTOMER_SECTIONS.has(cleaned as ValidCustomerSpaceSection)) {
      return cleaned as ValidCustomerSpaceSection;
    }
    return SECTION_ALIAS_MAP[cleaned] || null;
  };

  try {
    const parsed = new URL(raw, 'https://placeholder.viyaan.local');
    const querySection = normalizeToken(parsed.searchParams.get('section'));
    if (querySection) return querySection;
    const hashSection = normalizeToken(parsed.hash);
    if (hashSection) return hashSection;
  } catch {
    const hashIdx = raw.indexOf('#');
    if (hashIdx !== -1) {
      const hashSection = normalizeToken(raw.slice(hashIdx + 1));
      if (hashSection) return hashSection;
    }
  }
  return null;
}

/**
 * Extracts a safe `updateId` query parameter (if present) without leaking tokens.
 */
export function extractSafeUpdateId(rawDeepLink?: string | null): string | null {
  const raw = String(rawDeepLink || '').trim();
  if (!raw || raw.length > 1000 || /[\r\n\0]/.test(raw)) return null;
  try {
    const parsed = new URL(raw, 'https://placeholder.viyaan.local');
    const upd = String(parsed.searchParams.get('update') || '').trim();
    if (upd && /^[A-Za-z0-9_-]{3,80}$/.test(upd)) {
      return upd;
    }
  } catch {}
  return null;
}

export interface DestinationValidationResult {
  valid: boolean;
  safePath: string;
  rejectionReason: string | null;
}

/**
 * Strict notification destination validator enforcing:
 * - Approved frontend origin only (blocks external domains & open redirects)
 * - Zero backend / Render origins
 * - Zero health / readiness / liveness / uploads / raw `/api/*` endpoints
 * - Strict customer vs staff route separation
 * - Zero raw customer `/r/<token>` leakage into external push payloads unless explicitly allowed
 */
export function validateNotificationDestination(input: {
  rawUrl?: string | null;
  audience: NotificationDestinationAudience;
  organizationId?: string | null;
  allowRawRelationshipToken?: boolean;
  publicOriginOverride?: string | null;
}): DestinationValidationResult {
  const staffFallback =
    input.organizationId && String(input.organizationId).trim()
      ? `/workspaces/${encodeURIComponent(String(input.organizationId).trim())}/notifications`
      : '/workspaces';
  const fallback = input.audience === 'STAFF' ? staffFallback : '/';

  const raw = String(input.rawUrl || '').trim();
  if (!raw) {
    return { valid: false, safePath: fallback, rejectionReason: 'EMPTY_DESTINATION' };
  }
  if (raw.length > 800 || /[\r\n\0]/.test(raw)) {
    return { valid: false, safePath: fallback, rejectionReason: 'MALFORMED_CONTROL_CHARS_OR_LENGTH' };
  }
  if (DANGEROUS_SCHEME_RE.test(raw) || raw.startsWith('//') || raw.includes('\\')) {
    return { valid: false, safePath: fallback, rejectionReason: 'UNSAFE_SCHEME_OR_PROTOCOL_RELATIVE' };
  }

  let pathname = '';
  let search = '';
  let hash = '';

  if (raw.startsWith('/')) {
    try {
      const parsed = new URL(raw, 'https://placeholder.viyaan.local');
      if (parsed.origin !== 'https://placeholder.viyaan.local') {
        return { valid: false, safePath: fallback, rejectionReason: 'OPEN_REDIRECT_RELATIVE' };
      }
      pathname = parsed.pathname;
      search = parsed.search;
      hash = parsed.hash;
    } catch {
      return { valid: false, safePath: fallback, rejectionReason: 'MALFORMED_RELATIVE_URL' };
    }
  } else if (raw.startsWith('#')) {
    // Fragment-only deep links are handled as section hints, not standalone navigation URLs
    return { valid: false, safePath: fallback, rejectionReason: 'FRAGMENT_ONLY_NOT_STANDALONE' };
  } else {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return { valid: false, safePath: fallback, rejectionReason: 'MALFORMED_ABSOLUTE_URL' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { valid: false, safePath: fallback, rejectionReason: 'UNSUPPORTED_PROTOCOL' };
    }
    if (isBackendServiceOrigin(parsed.origin)) {
      return { valid: false, safePath: fallback, rejectionReason: 'BACKEND_SERVICE_ORIGIN_BLOCKED' };
    }
    const allowedOrigin = resolveCanonicalFrontendOrigin(input.publicOriginOverride);
    if (!allowedOrigin || parsed.origin.toLowerCase() !== allowedOrigin.toLowerCase()) {
      return { valid: false, safePath: fallback, rejectionReason: 'UNAPPROVED_EXTERNAL_ORIGIN' };
    }
    pathname = parsed.pathname;
    search = parsed.search;
    hash = parsed.hash;
  }

  // Block health, readiness, liveness, diagnostic, private uploads, and raw /api/* endpoints
  if (
    isBlockedNotificationPathname(pathname, {
      allowSignedCustomerPushLauncher: input.audience === 'CUSTOMER',
      search,
    })
  ) {
    return { valid: false, safePath: fallback, rejectionReason: 'BLOCKED_DIAGNOSTIC_OR_API_PATH' };
  }

  if (input.audience === 'CUSTOMER') {
    // Customer notifications must NEVER navigate to internal staff CRM routes
    if (STAFF_INTERNAL_ROUTE_RE.test(pathname)) {
      return { valid: false, safePath: fallback, rejectionReason: 'INTERNAL_STAFF_ROUTE_BLOCKED_FOR_CUSTOMER' };
    }
    if (!input.allowRawRelationshipToken && RAW_RELATIONSHIP_TOKEN_RE.test(pathname)) {
      return { valid: false, safePath: fallback, rejectionReason: 'RAW_CUSTOMER_TOKEN_BLOCKED_IN_PUSH' };
    }
    const isAllowedCustomerPath =
      pathname === '/' ||
      pathname === '/api/public/push-open' ||
      pathname.startsWith('/s/') ||
      pathname.startsWith('/portal/') ||
      pathname.startsWith('/showcase/') ||
      (Boolean(input.allowRawRelationshipToken) && pathname.startsWith('/r/'));
    if (!isAllowedCustomerPath) {
      return { valid: false, safePath: fallback, rejectionReason: 'UNAPPROVED_CUSTOMER_ROUTE' };
    }
    const combined = `${pathname}${search}${hash}`.slice(0, 600);
    return { valid: true, safePath: combined || '/', rejectionReason: null };
  }

  // STAFF audience: block customer relationship/portal routes and normalize short legacy staff paths
  if (pathname === '/api/public/push-open' || pathname.startsWith('/r/') || pathname.startsWith('/s/')) {
    return { valid: false, safePath: staffFallback, rejectionReason: 'CUSTOMER_ROUTE_BLOCKED_FOR_STAFF' };
  }
  if (input.organizationId) {
    const encodedOrg = encodeURIComponent(String(input.organizationId).trim());
    if (pathname === '/notifications') {
      return { valid: true, safePath: `/workspaces/${encodedOrg}/notifications`, rejectionReason: null };
    }
    if (pathname === '/integrations') {
      return { valid: true, safePath: `/workspaces/${encodedOrg}/integrations`, rejectionReason: null };
    }
  }
  const isAllowedStaffPath =
    pathname === '/workspaces' ||
    pathname.startsWith('/workspaces/');
  if (!isAllowedStaffPath) {
    return { valid: false, safePath: staffFallback, rejectionReason: 'UNAPPROVED_STAFF_ROUTE' };
  }
  const combined = `${pathname}${search}${hash}`.slice(0, 600);
  return { valid: true, safePath: combined || staffFallback, rejectionReason: null };
}

/**
 * Redacts raw `/r/<token>` and signed `?t=<token>` secrets before writing any log message.
 */
export function redactNotificationUrlForLog(rawUrl: string | null | undefined): string {
  const raw = String(rawUrl || '').trim();
  if (!raw) return '';
  return raw
    .replace(/(\/r\/)[A-Za-z0-9_-]{6,}/gi, '$1[REDACTED]')
    .replace(/([?&]t=)[^&#\s]+/gi, '$1[REDACTED]')
    .slice(0, 200);
}
