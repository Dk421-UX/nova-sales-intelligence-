/**
 * Canonical Public Origin & Relationship Space URL Policy
 *
 * Single source of truth for validating `PUBLIC_APP_URL` and constructing
 * external customer-facing Relationship Space URLs vs local development preview URLs.
 *
 * Separation of concerns:
 * - Token generation (`relationshipSpaceService.ts`) is 100% origin-independent.
 * - URL construction (this module) resolves the canonical origin cleanly for
 *   local development (`http://localhost:5173` / explicit local/LAN origin) and
 *   production (`https://portal.yourcompany.com`).
 *
 * Security invariants:
 * - Never classify a localhost / loopback URL as externally shareable (`externalShareSafe: false`).
 * - Require HTTPS for external customer-facing public origins.
 * - Reject localhost/HTTP/malformed `PUBLIC_APP_URL` in production.
 * - Provide clear, actionable diagnostics when configuration is missing or invalid.
 * - Allow local development testing cleanly without hardcoding fake production URLs.
 */
import { config } from '../../config.ts';

export type PublicOriginStatus =
  | 'VALID_HTTPS'
  | 'MISSING'
  | 'INVALID_LOCALHOST'
  | 'INVALID_PROTOCOL'
  | 'INVALID_FORMAT';

export type RelationshipUrlMode = 'PUBLIC_HTTPS' | 'LOCAL_DEVELOPMENT' | 'UNCONFIGURED';

export interface PublicOriginValidation {
  status: PublicOriginStatus;
  origin: string | null;
  externalShareSafe: boolean;
  diagnosticCode: string | null;
  warning: string | null;
}

const LOCALHOST_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
const PRIVATE_LAN_IPV4_RE = /^(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})$/;

export function isLocalhostOrigin(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  if (/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    return LOCALHOST_HOST_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function isLocalOrLanOrigin(url: string | null | undefined): boolean {
  if (!url) return false;
  const trimmed = url.trim();
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOCALHOST_HOST_RE.test(parsed.hostname) || PRIVATE_LAN_IPV4_RE.test(parsed.hostname);
  } catch {
    return false;
  }
}

function getRawConfiguredPublicOrigin(rawOverride?: string | null): string {
  if (rawOverride !== undefined) {
    return String(rawOverride ?? '').trim();
  }
  return String(
    process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || process.env.VIYAAN_DOMAIN || config.publicAppUrl || ''
  ).trim();
}

export function validatePublicOrigin(rawOverride?: string | null): PublicOriginValidation {
  const rawCandidate = getRawConfiguredPublicOrigin(rawOverride);

  if (!rawCandidate) {
    return {
      status: 'MISSING',
      origin: null,
      externalShareSafe: false,
      diagnosticCode: 'PUBLIC_DOMAIN_MISSING',
      warning:
        'Public domain (PUBLIC_APP_URL) is not configured. You can test locally, but configure an HTTPS public domain (e.g. https://portal.yourcompany.com) before sharing links with external customers.',
    };
  }

  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(rawCandidate);
  const candidateToParse = hasExplicitScheme ? rawCandidate : `https://${rawCandidate}`;

  let parsed: URL;
  try {
    parsed = new URL(candidateToParse);
  } catch {
    return {
      status: 'INVALID_FORMAT',
      origin: null,
      externalShareSafe: false,
      diagnosticCode: 'PUBLIC_DOMAIN_INVALID',
      warning: `Configured public domain "${rawCandidate}" is not a valid URL. Use an HTTPS origin such as https://portal.yourcompany.com.`,
    };
  }

  if (LOCALHOST_HOST_RE.test(parsed.hostname)) {
    return {
      status: 'INVALID_LOCALHOST',
      origin: null,
      externalShareSafe: false,
      diagnosticCode: 'PUBLIC_DOMAIN_LOCALHOST',
      warning:
        'Configured public domain points to localhost/loopback, which external customers cannot open. Set PUBLIC_APP_URL to your HTTPS public domain.',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      status: 'INVALID_PROTOCOL',
      origin: null,
      externalShareSafe: false,
      diagnosticCode: 'PUBLIC_DOMAIN_NOT_HTTPS',
      warning: `Configured public domain "${rawCandidate}" must use HTTPS (not ${parsed.protocol.replace(':', '')}) for customer-facing links.`,
    };
  }

  if (!parsed.hostname.includes('.')) {
    return {
      status: 'INVALID_FORMAT',
      origin: null,
      externalShareSafe: false,
      diagnosticCode: 'PUBLIC_DOMAIN_INVALID',
      warning: `Configured public domain "${rawCandidate}" must be a fully qualified HTTPS domain (e.g. https://portal.yourcompany.com).`,
    };
  }

  return {
    status: 'VALID_HTTPS',
    origin: `${parsed.protocol}//${parsed.host}`,
    externalShareSafe: true,
    diagnosticCode: null,
    warning: null,
  };
}

function parseSafeOrigin(candidate: string | null | undefined): string | null {
  const raw = String(candidate || '').trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function buildRelationshipShareMetadata(
  relationshipPath: string | null,
  opts?: {
    publicOriginOverride?: string | null;
    localOrigin?: string | null;
    nodeEnv?: string;
  }
): {
  shareUrl: string | null;
  localPreviewUrl: string | null;
  effectiveUrl: string | null;
  urlMode: RelationshipUrlMode;
  publicOriginStatus: PublicOriginStatus;
  externalShareSafe: boolean;
  diagnosticCode: string | null;
  shareWarning: string | null;
} {
  const rawConfigured = getRawConfiguredPublicOrigin(opts?.publicOriginOverride);
  const validation = validatePublicOrigin(opts?.publicOriginOverride);
  const env = opts?.nodeEnv ?? config.nodeEnv;
  const isProduction = env === 'production';

  const normalizedPath = relationshipPath && relationshipPath.startsWith('/') ? relationshipPath : null;
  const shareUrl = normalizedPath && validation.origin ? `${validation.origin}${normalizedPath}` : null;

  // In non-production local development, resolve a working local/LAN URL cleanly so employees can
  // insert, preview, and open Relationship Spaces locally (while never labeling localhost as externally shareable).
  let localPreviewUrl: string | null = null;
  if (!isProduction && normalizedPath && !shareUrl) {
    // Prefer an explicitly configured local/LAN PUBLIC_APP_URL (e.g. http://localhost:5173 or LAN IP),
    // otherwise use the caller's request Origin (Vite dev frontend origin http://localhost:5173),
    // and only skip localPreviewUrl if PUBLIC_APP_URL was explicitly set to malformed garbage.
    if (validation.status !== 'INVALID_FORMAT') {
      const explicitLocal = rawConfigured && isLocalOrLanOrigin(rawConfigured) ? parseSafeOrigin(rawConfigured) : null;
      const reqLocal = parseSafeOrigin(opts?.localOrigin);
      const chosenLocalOrigin = explicitLocal || reqLocal || null;
      if (chosenLocalOrigin) {
        localPreviewUrl = `${chosenLocalOrigin}${normalizedPath}`;
      }
    }
  }

  const effectiveUrl = shareUrl || localPreviewUrl;
  const urlMode: RelationshipUrlMode = shareUrl
    ? 'PUBLIC_HTTPS'
    : localPreviewUrl
    ? 'LOCAL_DEVELOPMENT'
    : 'UNCONFIGURED';

  const shareWarning = normalizedPath
    ? isProduction && validation.warning
      ? validation.status === 'MISSING'
        ? 'The company customer portal domain is not configured yet. Please contact your workspace administrator before sharing links with customers.'
        : 'The configured customer portal domain requires HTTPS. Please contact your workspace administrator.'
      : validation.warning
    : null;

  return {
    shareUrl,
    localPreviewUrl,
    effectiveUrl,
    urlMode,
    publicOriginStatus: validation.status,
    externalShareSafe: Boolean(shareUrl && validation.externalShareSafe),
    diagnosticCode: validation.diagnosticCode,
    shareWarning,
  };
}
