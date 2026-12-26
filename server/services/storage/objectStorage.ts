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

const ALLOWED_EXTENSION_SET = new Set(['.xlsx', '.xls', '.csv', '.tsv']);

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

// =========================================================================
// PRIVATE ORGANIZATION-ISOLATED COMPANY LOGO STORAGE
// =========================================================================
export const MAX_LOGO_FILE_BYTES = 2 * 1024 * 1024; // 2MB

export function detectValidLogoImageType(buffer: Buffer): { ext: '.png' | '.jpg' | '.webp'; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' } | null {
  if (!buffer || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return { ext: '.png', mimeType: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg' };
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', mimeType: 'image/webp' };
  }
  return null;
}

export function assertLogoKeyBelongsToOrganization(organizationId: string, storageKey: string): string {
  const normalizedKey = String(storageKey || '').replace(/\\/g, '/').trim();
  if (
    !normalizedKey ||
    normalizedKey.startsWith('/') ||
    normalizedKey.includes('\0') ||
    normalizedKey.split('/').some(seg => seg === '..' || seg === '.')
  ) {
    throw new Error('Invalid logo storage key.');
  }
  const safeOrg = sanitizeSegment(organizationId);
  const expectedPrefix = `org/${safeOrg}/logos/`;
  if (!normalizedKey.startsWith(expectedPrefix)) {
    throw new Error('Cross-company logo access denied: logo does not belong to active company.');
  }
  return normalizedKey;
}

export async function putTenantLogoObject(input: {
  organizationId: string;
  buffer: Buffer;
}): Promise<StoredObjectDescriptor> {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error('Logo image file is empty.');
  }
  if (input.buffer.length > MAX_LOGO_FILE_BYTES) {
    throw new Error('Logo image exceeds maximum size of 2 MB.');
  }
  const detected = detectValidLogoImageType(input.buffer);
  if (!detected) {
    throw new Error('Invalid logo format. Only PNG, JPG, and WebP images are supported.');
  }

  const safeOrg = sanitizeSegment(input.organizationId);
  const storageKey = `org/${safeOrg}/logos/logo-${crypto.randomUUID()}${detected.ext}`;
  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');

  const fullPath = resolveLocalPrivatePath(storageKey);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, input.buffer);

  return {
    provider: 'local-private',
    bucket: PRIVATE_IMPORTS_BUCKET,
    storageKey,
    sizeBytes: input.buffer.length,
    sha256,
    mimeType: detected.mimeType,
  };
}

export async function getTenantLogoObject(organizationId: string, storageKey: string): Promise<{ buffer: Buffer; mimeType: string }> {
  const safeKey = assertLogoKeyBelongsToOrganization(organizationId, storageKey);
  const fullPath = resolveLocalPrivatePath(safeKey);
  if (!fs.existsSync(fullPath)) {
    throw new Error('Company logo not found.');
  }
  const buffer = fs.readFileSync(fullPath);
  const detected = detectValidLogoImageType(buffer);
  return {
    buffer,
    mimeType: detected?.mimeType || 'image/png',
  };
}

export async function deleteTenantLogoObject(organizationId: string, storageKey: string): Promise<boolean> {
  const safeKey = assertLogoKeyBelongsToOrganization(organizationId, storageKey);
  const fullPath = resolveLocalPrivatePath(safeKey);
  if (fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
    return true;
  }
  return false;
}

// =========================================================================
// PUBLIC NOTIFICATION BANNER IMAGE STORAGE (STRICTLY NON-CONFIDENTIAL MEDIA)
// =========================================================================
export const PUBLIC_NOTIFICATION_MEDIA_BUCKET = 'public-notification-media';
export const MAX_NOTIFICATION_IMAGE_BYTES = 1 * 1024 * 1024; // 1 MB (Android Chrome big-picture optimal ceiling)
const SAFE_PUBLIC_NOTIF_FILENAME_RE = /^notif-[a-f0-9]{24}\.(?:png|jpg|webp)$/;

function getLocalPublicNotificationMediaRoot(): string {
  return path.resolve(config.uploadsDir, '..', 'public_notification_media');
}

async function ensurePublicNotificationMediaBucket(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const supabase = getSupabaseAdmin();
  if (!supabase) return false;
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    throw new Error(`Unable to inspect Supabase storage buckets: ${error.message}`);
  }
  if (!(buckets || []).some(b => b.name === PUBLIC_NOTIFICATION_MEDIA_BUCKET)) {
    const { error: createErr } = await supabase.storage.createBucket(PUBLIC_NOTIFICATION_MEDIA_BUCKET, {
      public: true,
      fileSizeLimit: MAX_NOTIFICATION_IMAGE_BYTES,
      allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    });
    if (createErr && !createErr.message?.toLowerCase().includes('already exists')) {
      throw new Error(`Unable to provision public notification media bucket: ${createErr.message}`);
    }
  }
  return true;
}

/**
 * Stores an approved, non-confidential rich notification banner image (PNG/JPG/WebP <= 1 MB).
 * Uses public Supabase Storage bucket `public-notification-media` in production (strictly isolated
 * from private `tenant-imports` and `/uploads/*`), with safe local fallback in dev/test.
 */
export async function putPublicNotificationImage(input: {
  organizationId: string;
  buffer: Buffer;
}): Promise<{
  provider: 'supabase-public' | 'local-public';
  imageUrl: string;
  storageKey: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  sizeBytes: number;
  sha256: string;
}> {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error('Notification image file is empty.');
  }
  if (input.buffer.length > MAX_NOTIFICATION_IMAGE_BYTES) {
    throw new Error('Notification image must be 1 MB or smaller for reliable Android delivery.');
  }
  const detected = detectValidLogoImageType(input.buffer);
  if (!detected) {
    throw new Error('Unsupported image format. Only PNG, JPEG, and WebP images are permitted (SVG/HTML blocked).');
  }

  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const filename = `notif-${sha256.slice(0, 24)}${detected.ext}`;
  const safeOrg = sanitizeSegment(input.organizationId);
  const storageKey = `org/${safeOrg}/notifications/${filename}`;

  const useSupabase =
    isSupabaseConfigured() &&
    config.nodeEnv !== 'test' &&
    process.env.NOTIFICATION_MEDIA_STORAGE_DRIVER !== 'local';

  if (useSupabase) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      try {
        let uploadRes = await supabase.storage
          .from(PUBLIC_NOTIFICATION_MEDIA_BUCKET)
          .upload(storageKey, input.buffer, {
            contentType: detected.mimeType,
            cacheControl: '86400',
            upsert: true,
          });
        if (uploadRes.error && /not found|does not exist/i.test(uploadRes.error.message || '')) {
          await ensurePublicNotificationMediaBucket();
          uploadRes = await supabase.storage
            .from(PUBLIC_NOTIFICATION_MEDIA_BUCKET)
            .upload(storageKey, input.buffer, {
              contentType: detected.mimeType,
              cacheControl: '86400',
              upsert: true,
            });
        }
        if (uploadRes.error) {
          throw new Error(`Supabase public notification image upload failed: ${uploadRes.error.message}`);
        }
        const { data: pubData } = supabase.storage
          .from(PUBLIC_NOTIFICATION_MEDIA_BUCKET)
          .getPublicUrl(storageKey);
        if (pubData?.publicUrl && /^https:\/\//i.test(pubData.publicUrl)) {
          return {
            provider: 'supabase-public',
            imageUrl: pubData.publicUrl,
            storageKey,
            mimeType: detected.mimeType,
            sizeBytes: input.buffer.length,
            sha256,
          };
        }
      } catch (err: any) {
        console.warn(
          '[ObjectStorage] Supabase public notification media upload unavailable; falling back to local public media:',
          err?.message || err
        );
      }
    }
  }

  const root = getLocalPublicNotificationMediaRoot();
  fs.mkdirSync(root, { recursive: true });
  const fullPath = path.resolve(root, filename);
  if (!fullPath.startsWith(root + path.sep)) {
    throw new Error('Resolved notification image path escaped media directory.');
  }
  fs.writeFileSync(fullPath, input.buffer);

  const canonicalOrigin =
    config.publicAppUrl && /^https:\/\//i.test(config.publicAppUrl) && !/localhost|127\.0\.0\.1/i.test(config.publicAppUrl)
      ? config.publicAppUrl.replace(/\/+$/, '')
      : '';
  const publicPath = `/api/public/notification-media/${filename}`;

  return {
    provider: 'local-public',
    imageUrl: canonicalOrigin ? `${canonicalOrigin}${publicPath}` : publicPath,
    storageKey: filename,
    mimeType: detected.mimeType,
    sizeBytes: input.buffer.length,
    sha256,
  };
}

export function getLocalPublicNotificationImage(
  rawFilename: string
): { buffer: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' } | null {
  const filename = String(rawFilename || '').trim();
  if (!SAFE_PUBLIC_NOTIF_FILENAME_RE.test(filename)) return null;
  const root = getLocalPublicNotificationMediaRoot();
  const fullPath = path.resolve(root, filename);
  if (!fullPath.startsWith(root + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }
  const buffer = fs.readFileSync(fullPath);
  const detected = detectValidLogoImageType(buffer);
  if (!detected) return null;
  return { buffer, mimeType: detected.mimeType };
}

// =========================================================================
// PUBLIC MULTI-TENANT COMPANY BRANDING ASSET STORAGE (DURABLE OBJECT STORE)
// =========================================================================
export const PUBLIC_TENANT_BRANDING_BUCKET = 'public-tenant-branding';
export type TenantBrandAssetKind = 'logo' | 'icon192' | 'icon512' | 'maskable512' | 'badge';
const SAFE_PUBLIC_BRAND_FILENAME_RE = /^(?:logo|icon192|icon512|maskable512|badge)-[a-f0-9]{24}\.(?:png|jpg|webp)$/;

function getLocalPublicBrandAssetsRoot(): string {
  return path.resolve(config.uploadsDir, '..', 'public_tenant_branding');
}

async function ensurePublicTenantBrandingBucket(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const supabase = getSupabaseAdmin();
  if (!supabase) return false;
  const { data: buckets, error } = await supabase.storage.listBuckets();
  if (error) {
    throw new Error(`Unable to inspect Supabase branding storage buckets: ${error.message}`);
  }
  if (!(buckets || []).some(b => b.name === PUBLIC_TENANT_BRANDING_BUCKET)) {
    const { error: createErr } = await supabase.storage.createBucket(PUBLIC_TENANT_BRANDING_BUCKET, {
      public: true,
      fileSizeLimit: MAX_LOGO_FILE_BYTES,
      allowedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    });
    if (createErr && !createErr.message?.toLowerCase().includes('already exists')) {
      throw new Error(`Unable to provision public tenant branding bucket: ${createErr.message}`);
    }
  }
  return true;
}

/**
 * Stores a validated, content-addressed public company branding asset (logo / PWA icon / badge).
 * Strict durability guarantee: in production (unless BRANDING_STORAGE_DRIVER=local is explicitly
 * opted in), Supabase Storage failures throw rather than silently falling back to ephemeral disk.
 */
export async function putPublicTenantBrandAsset(input: {
  organizationId: string;
  kind: TenantBrandAssetKind;
  buffer: Buffer;
}): Promise<{
  provider: 'supabase-public' | 'local-dev';
  publicUrl: string;
  storageKey: string;
  filename: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  sizeBytes: number;
  sha256: string;
}> {
  if (!input.buffer || input.buffer.length === 0) {
    throw new Error('Branding image file is empty.');
  }
  if (input.buffer.length > MAX_LOGO_FILE_BYTES) {
    throw new Error('Branding image exceeds maximum size of 2 MB.');
  }
  const detected = detectValidLogoImageType(input.buffer);
  if (!detected) {
    throw new Error('Unsupported branding image format. Only PNG, JPEG, and WebP are permitted (SVG/HTML blocked).');
  }

  const safeOrg = sanitizeSegment(input.organizationId);
  const sha256 = crypto.createHash('sha256').update(input.buffer).digest('hex');
  const filename = `${input.kind}-${sha256.slice(0, 24)}${detected.ext}`;
  const storageKey = `org/${safeOrg}/brand/${filename}`;

  const explicitLocalDriver = process.env.BRANDING_STORAGE_DRIVER === 'local';
  const requireDurableStore = config.nodeEnv === 'production' && !explicitLocalDriver;
  const shouldUseSupabase = isSupabaseConfigured() && config.nodeEnv !== 'test' && !explicitLocalDriver;

  if (shouldUseSupabase) {
    const supabase = getSupabaseAdmin();
    if (!supabase) {
      if (requireDurableStore) {
        throw new Error('Durable Supabase branding storage client is not initialized.');
      }
    } else {
      try {
        let uploadRes = await supabase.storage
          .from(PUBLIC_TENANT_BRANDING_BUCKET)
          .upload(storageKey, input.buffer, {
            contentType: detected.mimeType,
            cacheControl: '31536000',
            upsert: true,
          });
        if (uploadRes.error && /not found|does not exist/i.test(uploadRes.error.message || '')) {
          await ensurePublicTenantBrandingBucket();
          uploadRes = await supabase.storage
            .from(PUBLIC_TENANT_BRANDING_BUCKET)
            .upload(storageKey, input.buffer, {
              contentType: detected.mimeType,
              cacheControl: '31536000',
              upsert: true,
            });
        }
        if (uploadRes.error) {
          throw new Error(`Supabase branding asset upload failed: ${uploadRes.error.message}`);
        }
        const { data: pubData } = supabase.storage
          .from(PUBLIC_TENANT_BRANDING_BUCKET)
          .getPublicUrl(storageKey);
        if (!pubData?.publicUrl || !/^https:\/\//i.test(pubData.publicUrl)) {
          throw new Error('Supabase branding storage did not return a valid HTTPS public URL.');
        }
        return {
          provider: 'supabase-public',
          publicUrl: pubData.publicUrl,
          storageKey,
          filename,
          mimeType: detected.mimeType,
          sizeBytes: input.buffer.length,
          sha256,
        };
      } catch (err: any) {
        if (requireDurableStore) {
          throw new Error(
            `Durable company logo storage unavailable (${err?.message || 'Supabase Storage error'}). Refusing ephemeral local storage in production.`
          );
        }
        console.warn(
          '[ObjectStorage] Supabase branding upload unavailable in non-production mode; using local-dev asset store:',
          err?.message || err
        );
      }
    }
  } else if (requireDurableStore) {
    throw new Error(
      'Durable object storage (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) is required for company branding logos in production.'
    );
  }

  const root = getLocalPublicBrandAssetsRoot();
  const orgDir = path.resolve(root, safeOrg);
  if (!orgDir.startsWith(root + path.sep)) {
    throw new Error('Invalid organization brand asset directory.');
  }
  fs.mkdirSync(orgDir, { recursive: true });
  const fullPath = path.resolve(orgDir, filename);
  if (!fullPath.startsWith(orgDir + path.sep)) {
    throw new Error('Resolved brand asset path escaped tenant directory.');
  }
  fs.writeFileSync(fullPath, input.buffer);

  const canonicalOrigin =
    config.publicAppUrl && /^https:\/\//i.test(config.publicAppUrl) && !/localhost|127\.0\.0\.1/i.test(config.publicAppUrl)
      ? config.publicAppUrl.replace(/\/+$/, '')
      : '';
  const publicPath = `/api/public/brand-assets/${encodeURIComponent(safeOrg)}/${encodeURIComponent(filename)}`;

  return {
    provider: 'local-dev',
    publicUrl: canonicalOrigin ? `${canonicalOrigin}${publicPath}` : publicPath,
    storageKey,
    filename,
    mimeType: detected.mimeType,
    sizeBytes: input.buffer.length,
    sha256,
  };
}

export function getLocalPublicTenantBrandAsset(
  organizationId: string,
  rawFilename: string
): { buffer: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' } | null {
  const safeOrg = sanitizeSegment(organizationId);
  const filename = String(rawFilename || '').trim();
  if (!safeOrg || !SAFE_PUBLIC_BRAND_FILENAME_RE.test(filename)) return null;
  const root = getLocalPublicBrandAssetsRoot();
  const orgDir = path.resolve(root, safeOrg);
  const fullPath = path.resolve(orgDir, filename);
  if (!orgDir.startsWith(root + path.sep) || !fullPath.startsWith(orgDir + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }
  const buffer = fs.readFileSync(fullPath);
  const detected = detectValidLogoImageType(buffer);
  if (!detected) return null;
  return { buffer, mimeType: detected.mimeType };
}

export async function deletePublicTenantBrandAsset(organizationId: string, storageKey: string): Promise<boolean> {
  const safeOrg = sanitizeSegment(organizationId);
  const normalizedKey = String(storageKey || '').replace(/\\/g, '/').trim();
  if (!normalizedKey.startsWith(`org/${safeOrg}/brand/`)) {
    throw new Error('Cross-company brand asset deletion denied.');
  }
  let deleted = false;
  if (isSupabaseConfigured() && config.nodeEnv !== 'test' && process.env.BRANDING_STORAGE_DRIVER !== 'local') {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const { error } = await supabase.storage.from(PUBLIC_TENANT_BRANDING_BUCKET).remove([normalizedKey]);
      if (!error) deleted = true;
    }
  }
  const filename = normalizedKey.slice(`org/${safeOrg}/brand/`.length);
  if (SAFE_PUBLIC_BRAND_FILENAME_RE.test(filename)) {
    const root = getLocalPublicBrandAssetsRoot();
    const fullPath = path.resolve(root, safeOrg, filename);
    if (fullPath.startsWith(path.resolve(root, safeOrg) + path.sep) && fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
      deleted = true;
    }
  }
  return deleted;
}
