import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../../config.ts';
import { getSupabaseAdmin, isSupabaseConfigured } from '../../db/supabaseClient.ts';

export const PRIVATE_IMPORTS_BUCKET = 'tenant-imports';
export const MAX_INGESTION_FILE_BYTES = 15 * 1024 * 1024; // 15MB

export interface StoredObjectDescriptor {
  provider: 'supabase' | 'local-private';
  bucket: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
}

const ALLOWED_EXTENSION_SET = new Set(['.xlsx', '.xls', '.csv']);

function sanitizeSegment(value: string, fallback = 'item'): string {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^_+/, '');
  return cleaned || fallback;
}

export function sanitizeImportFilename(originalFilename: string): string {
  const base = path.basename(String(originalFilename || 'dataset.csv'));
  const ext = path.extname(base).toLowerCase();
  const safeExt = ALLOWED_EXTENSION_SET.has(ext) ? ext : '.dat';
  const stem = base.slice(0, Math.max(0, base.length - ext.length));
  const safeStem = sanitizeSegment(stem, 'dataset').slice(0, 80);
  return `${safeStem}${safeExt}`;
}

export function buildTenantImportStorageKey(organizationId: string, importId: string, filename: string): string {
  const safeOrg = sanitizeSegment(organizationId);
  const safeImp = sanitizeSegment(importId);
  const safeFile = sanitizeImportFilename(filename);
  return `org/${safeOrg}/imports/${safeImp}/source/${safeFile}`;
}

export function assertStorageKeyBelongsToOrganization(organizationId: string, storageKey: string): string {
  const normalizedKey = String(storageKey || '').replace(/\\/g, '/').trim();
  if (
    !normalizedKey ||
    normalizedKey.startsWith('/') ||
    normalizedKey.includes('\0') ||
    normalizedKey.split('/').some(seg => seg === '..' || seg === '.')
  ) {
    throw new Error('Invalid storage key.');
  }
  const safeOrg = sanitizeSegment(organizationId);
  const expectedPrefix = `org/${safeOrg}/imports/`;
  if (!normalizedKey.startsWith(expectedPrefix)) {
    throw new Error('Cross-tenant storage access denied: object key does not belong to active organization.');
  }
  return normalizedKey;
}

function getLocalPrivateStorageRoot(): string {
  // Stored outside config.uploadsDir and public/ so static web routes can never serve private source spreadsheets.
  return path.resolve(config.uploadsDir, '..', 'private_object_storage');
}

function resolveLocalPrivatePath(storageKey: string): string {
  const root = getLocalPrivateStorageRoot();
  const resolved = path.resolve(root, storageKey);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Resolved storage path escaped private storage root.');
  }
  return resolved;
}

async function ensurePrivateImportsBucket(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const supabase = getSupabaseAdmin();
  if (!supabase) return false;

  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    throw new Error(`Unable to inspect Supabase storage buckets: ${error.message}`);
  }
  if (!(buckets || []).some(b => b.name === PRIVATE_IMPORTS_BUCKET)) {
    const { error: createErr } = await supabase.storage.createBucket(PRIVATE_IMPORTS_BUCKET, {
      public: false,
      fileSizeLimit: MAX_INGESTION_FILE_BYTES,
      allowedMimeTypes: [
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.ms-excel',
        'text/csv',
        'application/csv',
        'text/plain',
        'application/octet-stream',
      ],
    });
    if (createErr && !createErr.message?.toLowerCase().includes('already exists')) {
      throw new Error(`Unable to provision private imports bucket: ${createErr.message}`);
    }
  }
  return true;
}

export async function putTenantImportObject(input: {
  organizationId: string;
  importId: string;
  filename: string;
  buffer: Buffer;
  mimeType: string;
}): Promise<StoredObjectDescriptor> {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error('Cannot store empty import file.');
  }
  if (input.buffer.length > MAX_INGESTION_FILE_BYTES) {
    throw new Error(`File exceeds maximum size of ${Math.round(MAX_INGESTION_FILE_BYTES / (1024 * 1024))}MB.`);
  }

  const storageKey = buildTenantImportStorageKey(input.organizationId, input.importId, input.filename);
  assertStorageKeyBelongsToOrganization(input.organizationId, storageKey);
  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

  const useSupabase = isSupabaseConfigured() && config.nodeEnv !== 'test' && process.env.INGESTION_STORAGE_DRIVER !== 'local';

  if (useSupabase) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      try {
        await ensurePrivateImportsBucket();
        const { error } = await supabase.storage
          .from(PRIVATE_IMPORTS_BUCKET)
          .upload(storageKey, input.buffer, {
            contentType: input.mimeType || 'application/octet-stream',
            cacheControl: '0',
            upsert: true,
          });
        if (error) {
          throw new Error(`Supabase private import upload failed: ${error.message}`);
        }
        return {
          provider: 'supabase',
          bucket: PRIVATE_IMPORTS_BUCKET,
          storageKey,
          sizeBytes: input.buffer.length,
          sha256,
          mimeType: input.mimeType,
        };
      } catch (err: any) {
        if (config.nodeEnv === 'production') {
          throw err;
        }
        console.warn('[ObjectStorage] Supabase upload unavailable in non-production mode; falling back to local-private storage:', err?.message || err);
      }
    }
  }

  const fullPath = resolveLocalPrivatePath(storageKey);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, input.buffer, { mode: 0o600 });

  return {
    provider: 'local-private',
    bucket: PRIVATE_IMPORTS_BUCKET,
    storageKey,
    sizeBytes: input.buffer.length,
    sha256,
    mimeType: input.mimeType,
  };
}

export async function getTenantImportObject(organizationId: string, storageKey: string): Promise<Buffer> {
  const safeKey = assertStorageKeyBelongsToOrganization(organizationId, storageKey);
  const fullPath = resolveLocalPrivatePath(safeKey);
  const useSupabase = isSupabaseConfigured() && config.nodeEnv !== 'test' && process.env.INGESTION_STORAGE_DRIVER !== 'local';

  if (useSupabase && !fs.existsSync(fullPath)) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const { data, error } = await supabase.storage.from(PRIVATE_IMPORTS_BUCKET).download(safeKey);
      if (!error && data) {
        return Buffer.from(await data.arrayBuffer());
      }
      if (error) {
        throw new Error(`Failed to fetch private import object: ${error.message}`);
      }
    }
  }

  if (!fs.existsSync(fullPath)) {
    throw new Error('Stored import source object not found.');
  }
  return fs.readFileSync(fullPath);
}

export async function createSignedImportDownloadUrl(
  organizationId: string,
  storageKey: string,
  ttlSeconds = 60
): Promise<{ provider: 'supabase' | 'local-private'; signedUrl: string | null; expiresInSeconds: number }> {
  const safeKey = assertStorageKeyBelongsToOrganization(organizationId, storageKey);
  const boundedTtl = Math.max(15, Math.min(300, Math.floor(ttlSeconds)));
  const useSupabase = isSupabaseConfigured() && config.nodeEnv !== 'test' && process.env.INGESTION_STORAGE_DRIVER !== 'local';

  if (useSupabase && !fs.existsSync(resolveLocalPrivatePath(safeKey))) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const { data, error } = await supabase.storage
        .from(PRIVATE_IMPORTS_BUCKET)
        .createSignedUrl(safeKey, boundedTtl, { download: true });
      if (error) {
        throw new Error(`Failed to create signed download URL: ${error.message}`);
      }
      return {
        provider: 'supabase',
        signedUrl: data?.signedUrl || null,
        expiresInSeconds: boundedTtl,
      };
    }
  }

  // Local dev/test mode serves download cleanly only via authenticated API stream rather than exposing a local disk path.
  return {
    provider: 'local-private',
    signedUrl: null,
    expiresInSeconds: boundedTtl,
  };
}

export async function deleteTenantImportObject(organizationId: string, storageKey: string): Promise<boolean> {
  const safeKey = assertStorageKeyBelongsToOrganization(organizationId, storageKey);
  let deleted = false;
  const useSupabase = isSupabaseConfigured() && config.nodeEnv !== 'test' && process.env.INGESTION_STORAGE_DRIVER !== 'local';

  if (useSupabase) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const { error } = await supabase.storage.from(PRIVATE_IMPORTS_BUCKET).remove([safeKey]);
      if (!error) deleted = true;
    }
  }

  const fullPath = resolveLocalPrivatePath(safeKey);
  if (fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
    deleted = true;
  }
  return deleted;
}
