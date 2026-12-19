import dns from 'dns';
import net from 'net';
import { TenantDomainError } from '../services/tenant/types.ts';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '0.0.0.0',
  '::1',
  '[::1]',
  '169.254.169.254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const oct = Number(p);
    if (oct < 0 || oct > 255) return null;
    num = ((num << 8) | oct) >>> 0;
  }
  return num;
}

function extractMappedIpv4FromIpv6(normalizedV6: string): string | null {
  // Handle ::ffff:127.0.0.1 and ::ffff:7f00:1 forms
  const lower = normalizedV6.toLowerCase();
  const dotted = lower.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) return dotted[1];
  const hexForm = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexForm) {
    const hi = parseInt(hexForm[1], 16);
    const lo = parseInt(hexForm[2], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to loopback, RFC1918 private space,
 * cloud metadata / link-local, CGNAT (100.64.0.0/10), IPv6 ULA (fc00::/7), multicast, or unspecified ranges.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!ip) return true;

  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) {
    const n = ipv4ToUint32(ip);
    if (n === null) return true;
    const a = (n >>> 24) & 0xff;
    const b = (n >>> 16) & 0xff;
    // 0.0.0.0/8 (this network), 10.0.0.0/8, 127.0.0.0/8 (loopback)
    if (a === 0 || a === 10 || a === 127) return true;
    // 100.64.0.0/10 (Carrier-Grade NAT / shared address space)
    if (a === 100 && b >= 64 && b <= 127) return true;
    // 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS metadata)
    if (a === 169 && b === 254) return true;
    // 172.16.0.0/12 (RFC1918)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // 192.168.0.0/16 (RFC1918)
    if (a === 192 && b === 168) return true;
    // 192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15 (benchmarking), 198.51.100.0/24, 203.0.113.0/24
    if (a === 198 && (b === 18 || b === 19)) return true;
    // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved / broadcast
    if (a >= 224) return true;
    return false;
  }

  if (ipVersion === 6) {
    if (ip === '::' || ip === '::1') return true;
    const mappedV4 = extractMappedIpv4FromIpv6(ip);
    if (mappedV4) return isPrivateOrReservedIp(mappedV4);
    // ULA fc00::/7 (fc.. or fd..), link-local fe80::/10 (fe8..feb..), multicast ff00::/8
    if (/^(?:fc|fd)[0-9a-f]{2}:/.test(ip)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;
    if (/^ff[0-9a-f]{2}:/.test(ip)) return true;
    return false;
  }

  return true;
}

export interface OutboundUrlValidationOptions {
  allowPrivateForTests?: boolean;
  allowHttpInNonProd?: boolean;
  requireHttpsAlways?: boolean;
  errorCode?: string;
  label?: string;
}

/**
 * Synchronous syntax, protocol, hostname, and literal-IP SSRF validation.
 */
export function validateOutboundUrlSyntax(
  rawUrl: string,
  opts: OutboundUrlValidationOptions = {}
): string {
  const label = opts.label || 'URL';
  const invalidCode = opts.errorCode || 'INVALID_OUTBOUND_URL';
  let parsed: URL;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new TenantDomainError(400, invalidCode, `Please enter a valid ${label} starting with https://.`);
  }

  if (parsed.username || parsed.password) {
    throw new TenantDomainError(400, invalidCode, `${label} must not embed username/password credentials.`);
  }

  const isProd = process.env.NODE_ENV === 'production';
  const allowHttp = !opts.requireHttpsAlways && (opts.allowHttpInNonProd !== false) && !isProd;
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowHttp)) {
    throw new TenantDomainError(400, invalidCode, `${label} must use HTTPS.`);
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!opts.allowPrivateForTests) {
    if (
      !host ||
      BLOCKED_HOSTNAMES.has(host) ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.localhost') ||
      (net.isIP(host) !== 0 && isPrivateOrReservedIp(host))
    ) {
      throw new TenantDomainError(
        400,
        'SSRF_TARGET_BLOCKED',
        `${label} cannot target local, link-local, metadata, or private network addresses.`
      );
    }
  }

  return parsed.toString();
}

/**
 * Full async SSRF guard: validates URL syntax AND resolves DNS records to ensure
 * every A/AAAA target is a public IP address before initiating outbound HTTP fetch.
 */
export async function assertSsrfSafeOutboundUrl(
  rawUrl: string,
  opts: OutboundUrlValidationOptions & { skipDnsLookup?: boolean } = {}
): Promise<string> {
  const cleanUrl = validateOutboundUrlSyntax(rawUrl, opts);
  if (opts.allowPrivateForTests || opts.skipDnsLookup) {
    return cleanUrl;
  }

  const parsed = new URL(cleanUrl);
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new TenantDomainError(
        400,
        'SSRF_TARGET_BLOCKED',
        'Target IP address is in a private or reserved network range.'
      );
    }
    return cleanUrl;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new TenantDomainError(400, 'SSRF_DNS_RESOLUTION_FAILED', 'Unable to resolve target hostname.');
  }

  if (!records || records.length === 0) {
    throw new TenantDomainError(400, 'SSRF_DNS_RESOLUTION_FAILED', 'Target hostname resolved to no IP addresses.');
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new TenantDomainError(
        400,
        'SSRF_TARGET_BLOCKED',
        'Target hostname resolves to a private, loopback, or metadata IP address.'
      );
    }
  }

  return cleanUrl;
}
