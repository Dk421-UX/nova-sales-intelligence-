/**
 * Shared frontend runtime URL resolution for HTTP APIs and WebSockets.
 * - Defaults to same-origin `/api` (proxied cleanly by Vercel rewrites or Vite dev proxy).
 * - Supports optional `VITE_API_BASE_URL` for direct API overrides.
 * - Supports optional `VITE_WS_BASE_URL` (e.g. `wss://nova-property-explorer.onrender.com`)
 *   for WebSocket upgrades when the SPA is hosted on Vercel Edge.
 */

function readViteEnv(key: 'VITE_API_BASE_URL' | 'VITE_WS_BASE_URL'): string {
  try {
    const metaEnv = (import.meta as any)?.env;
    if (metaEnv && typeof metaEnv[key] === 'string') {
      return metaEnv[key].trim();
    }
  } catch {}
  return '';
}

export function resolveApiBaseUrl(rawOverride?: string | null): string {
  const raw = (rawOverride !== undefined ? String(rawOverride || '') : readViteEnv('VITE_API_BASE_URL')).trim();
  if (!raw) return '/api';

  const trimmed = raw.replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    return /\/api$/i.test(trimmed) ? trimmed : `${trimmed}/api`;
  }
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function resolveApiUrl(endpoint: string, rawOverride?: string | null): string {
  if (/^https?:\/\//i.test(endpoint)) {
    return endpoint;
  }
  const base = resolveApiBaseUrl(rawOverride);
  const normalizedPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return `${base}${normalizedPath}`;
}

export function resolveWebSocketUrl(
  wsPath: string,
  ticket: string,
  opts?: {
    wsBaseUrl?: string | null;
    locationProtocol?: string;
    locationHost?: string;
  }
): string {
  const normalizedPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const query = `ticket=${encodeURIComponent(ticket)}`;
  const rawBase = (
    opts?.wsBaseUrl !== undefined ? String(opts.wsBaseUrl || '') : readViteEnv('VITE_WS_BASE_URL')
  ).trim();

  if (rawBase) {
    const cleanBase = rawBase
      .replace(/^https:\/\//i, 'wss://')
      .replace(/^http:\/\//i, 'ws://')
      .replace(/\/+$/, '');
    return `${cleanBase}${normalizedPath}?${query}`;
  }

  const protocol =
    opts?.locationProtocol ?? (typeof window !== 'undefined' ? window.location.protocol : 'https:');
  const host =
    opts?.locationHost ?? (typeof window !== 'undefined' ? window.location.host : 'localhost');
  const proto = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${host}${normalizedPath}?${query}`;
}
