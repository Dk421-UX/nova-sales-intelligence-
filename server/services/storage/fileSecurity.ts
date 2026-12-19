import fs from 'fs';
import path from 'path';

const ALLOWED_EXTENSION_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

/**
 * Canonical path resolution that blocks:
 *  - ../ and ..\ traversal
 *  - URL-encoded traversal (%2e, %2f, %5c)
 *  - null bytes
 *  - absolute paths and Windows drive letters
 *  - symbolic-link escapes outside baseDir
 */
export function resolveSafeFilePath(baseDir: string, requestedName: string): { safePath: string; filename: string; mimeType: string } | null {
  if (!requestedName || typeof requestedName !== 'string') return null;
  if (requestedName.includes('\0')) return null;

  let decoded = requestedName;
  try {
    decoded = decodeURIComponent(requestedName);
  } catch {
    return null;
  }

  // Only permit a flat safe filename (no slashes, backslashes, drive prefixes, or ..)
  const cleanName = decoded.replace(/^\/+/, '');
  if (
    !cleanName ||
    cleanName.includes('..') ||
    cleanName.includes('/') ||
    cleanName.includes('\\') ||
    cleanName.includes(':') ||
    !/^[a-zA-Z0-9._-]+$/.test(cleanName)
  ) {
    return null;
  }

  const ext = path.extname(cleanName).toLowerCase();
  const mimeType = ALLOWED_EXTENSION_MIME[ext];
  if (!mimeType) return null;

  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, cleanName);
  if (!candidate.startsWith(resolvedBase + path.sep)) {
    return null;
  }

  if (!fs.existsSync(candidate)) return null;

  // Defend against symlink escape outside baseDir
  try {
    const realBase = fs.realpathSync(resolvedBase);
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realBase + path.sep)) {
      return null;
    }
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    return { safePath: realCandidate, filename: cleanName, mimeType };
  } catch {
    return null;
  }
}

export function extractLayoutFilenameFromUrl(imageUrl?: string | null): string | null {
  if (!imageUrl || typeof imageUrl !== 'string') return null;
  const trimmed = imageUrl.trim();
  if (/^https?:\/\//i.test(trimmed)) return null;
  const withoutQuery = trimmed.split('?')[0].split('#')[0];
  const base = path.basename(withoutQuery);
  if (!base || base === '.' || base === '..') return null;
  return base;
}
