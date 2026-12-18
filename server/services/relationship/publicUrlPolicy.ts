/**
 * Canonical Public Origin & Relationship Space URL Policy
 *
 * Single source of truth for validating `PUBLIC_APP_URL` and constructing
 * external customer-facing Relationship Space URLs vs local development preview URLs.
 *
 * Security invariants:
 * - Never classify a localhost / loopback URL as valid for external customer sharing.
 * - Require HTTPS for external customer-facing public origins.
 * - Provide clear, actionable diagnostics when configuration is missing or invalid.
 * - Never block local development testing when clearly distinguished from external sharing.
 */
import { config } from '../../config.ts';

export type PublicOriginStatus =
  | 'VALID_HTTPS'
  | 'MISSING'
  | 'INVALID_LOCALHOST'
  | 'INVALID_PROTOCOL'
  | 'INVALID_FORMAT';

export interface PublicOriginValidation {
  status: PublicOriginStatus;
  origin: string | null;
  externalShareSafe: boolean;
  diagnosticCode: string | null;
  warning: string | null;
}

const LOCALHOST_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;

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

export function validatePublicOrigin(rawOverride?: string | null): PublicOriginValidation {
  const rawCandidate =
    rawOverride !== undefined
      ? String(rawOverride ?? '').trim()
      : String(process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || process.env.VIYAAN_DOMAIN || config.publicAppUrl || '').trim();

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
  publicOriginStatus: PublicOriginStatus;
  externalShareSafe: boolean;
  diagnosticCode: string | null;
  shareWarning: string | null;
} {
  const validation = validatePublicOrigin(opts?.publicOriginOverride);
  const env = opts?.nodeEnv ?? config.nodeEnv;
  const isProduction = env === 'production';

  const normalizedPath = relationshipPath && relationshipPath.startsWith('/') ? relationshipPath : null;
  const shareUrl = normalizedPath && validation.origin ? `${validation.origin}${normalizedPath}` : null;

  let localPreviewUrl: string | null = null;
  if (!isProduction && normalizedPath && opts?.localOrigin) {
    const cleanLocal = opts.localOrigin.trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(cleanLocal)) {
      localPreviewUrl = `${cleanLocal}${normalizedPath}`;
    }
  }

  return {
    shareUrl,
    localPreviewUrl,
    publicOriginStatus: validation.status,
    externalShareSafe: Boolean(shareUrl && validation.externalShareSafe),
    diagnosticCode: validation.diagnosticCode,
    shareWarning: normalizedPath ? validation.warning : null,
  };
}
