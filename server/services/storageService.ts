import { diagnoseSupabaseConfiguration, getSupabaseAdmin, isSupabaseConfigured } from '../db/supabaseClient.ts';
import path from 'path';

const LAYOUTS_BUCKET = 'layouts';
const BRANDING_BUCKET = 'public-tenant-branding';
const CUSTOMER_DOCS_BUCKET = 'tenant-customer-documents';

/**
 * Ensures the 'layouts' public storage bucket exists in Supabase.
 */
export async function ensureLayoutsBucketExists(): Promise<boolean> {
  if (!isSupabaseConfigured()) return false;
  const supabase = getSupabaseAdmin();
  if (!supabase) return false;

  try {
    const { data: buckets, error: listErr } = await supabase.storage.listBuckets();
    if (listErr) {
      console.warn('[StorageService] Error listing buckets:', listErr.message);
      return false;
    }

    const bucketExists = (buckets || []).some(b => b.name === LAYOUTS_BUCKET);
    if (!bucketExists) {
      console.log(`[StorageService] Creating public storage bucket '${LAYOUTS_BUCKET}'...`);
      const { error: createErr } = await supabase.storage.createBucket(LAYOUTS_BUCKET, {
        public: true,
        fileSizeLimit: 52428800 // 50MB limit
      });
      if (createErr) {
        console.error('[StorageService] Failed to create bucket:', createErr.message);
        return false;
      }
      console.log(`[StorageService] ✓ Created public storage bucket '${LAYOUTS_BUCKET}'.`);
    }
    return true;
  } catch (err: any) {
    console.error('[StorageService] Exception verifying bucket:', err.message);
    return false;
  }
}

/**
 * Uploads a layout file (PNG, JPG, SVG, PDF) to Supabase Storage and returns its permanent public URL.
 */
export async function uploadLayoutToStorage(
  projectId: string,
  fileBuffer: Buffer,
  originalFilename: string,
  mimeType?: string,
  organizationId?: string
): Promise<{ success: boolean; publicUrl: string; storagePath: string; error?: string }> {
  if (!isSupabaseConfigured()) {
    return { success: false, publicUrl: '', storagePath: '', error: 'Supabase is not configured.' };
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { success: false, publicUrl: '', storagePath: '', error: 'Supabase admin client unavailable.' };
  }

  try {
    await ensureLayoutsBucketExists();

    const ext = path.extname(originalFilename).toLowerCase();
    const sanitizedProject = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const timestamp = Date.now();
    const orgPrefix = organizationId ? `org/${organizationId.replace(/[^a-zA-Z0-9_-]/g, '_')}/` : '';
    const storagePath = `${orgPrefix}${sanitizedProject}/${sanitizedProject}_layout_${timestamp}${ext}`;

    let contentType = mimeType;
    if (!contentType) {
      if (ext === '.svg') contentType = 'image/svg+xml';
      else if (ext === '.png') contentType = 'image/png';
      else if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg';
      else if (ext === '.pdf') contentType = 'application/pdf';
      else contentType = 'application/octet-stream';
    }

    const { data, error: uploadErr } = await supabase.storage
      .from(LAYOUTS_BUCKET)
      .upload(storagePath, fileBuffer, {
        contentType,
        cacheControl: '3600',
        upsert: true
      });

    if (uploadErr) {
      console.error('[StorageService] Upload failed:', uploadErr.message);
      return { success: false, publicUrl: '', storagePath: '', error: uploadErr.message };
    }

    const { data: pubUrlData } = supabase.storage
      .from(LAYOUTS_BUCKET)
      .getPublicUrl(storagePath);

    const publicUrl = pubUrlData.publicUrl;
    console.log(`[StorageService] ✓ Uploaded layout to Supabase Storage: ${publicUrl}`);

    return {
      success: true,
      publicUrl,
      storagePath,
    };
  } catch (err: any) {
    console.error('[StorageService] Exception uploading layout:', err.message);
    return { success: false, publicUrl: '', storagePath: '', error: err.message };
  }
}

export interface StorageHealthReport {
  configured: boolean;
  healthy: boolean;
  bucket: string;
  diagnosticCode?: string;
  hostname?: string | null;
  buckets?: {
    layouts: boolean;
    publicTenantBranding: boolean;
    customerDocuments: boolean;
  };
  error?: string;
}

function classifyStorageFetchError(err: any): { code: string; message: string } {
  const cause = err?.cause;
  const causeCode = String(cause?.code || err?.code || '').trim();
  const rawMsg = String(err?.message || 'Supabase Storage request failed');
  const causeMsg = String(cause?.message || '');
  const combined = `${rawMsg} ${causeCode} ${causeMsg}`.trim();

  if (/ENOTFOUND|EAI_AGAIN/i.test(combined)) {
    return {
      code: 'DNS_LOOKUP_FAILED',
      message: `DNS resolution failed for Supabase Storage host (${causeCode || 'ENOTFOUND'}). Verify SUPABASE_URL is https://<project-ref>.supabase.co and the Supabase project is active.`,
    };
  }
  if (/SELF_SIGNED|CERT_|UNABLE_TO_VERIFY|ERR_TLS/i.test(combined)) {
    return {
      code: 'TLS_CERTIFICATE_ERROR',
      message: `TLS verification failed connecting to Supabase Storage (${causeCode || 'TLS'}).`,
    };
  }
  if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|UND_ERR_CONNECT_TIMEOUT|AbortError/i.test(combined)) {
    return {
      code: 'NETWORK_UNREACHABLE',
      message: `Network connection to Supabase Storage failed (${causeCode || 'TIMEOUT'}).`,
    };
  }
  if (/401|403|invalid jwt|unauthorized|forbidden/i.test(combined)) {
    return {
      code: 'AUTH_REJECTED',
      message: 'Supabase Storage rejected credentials. Verify SUPABASE_SERVICE_ROLE_KEY matches SUPABASE_URL.',
    };
  }
  return {
    code: causeCode ? `STORAGE_${causeCode.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}` : 'STORAGE_FETCH_FAILED',
    message: causeCode ? `${rawMsg} (${causeCode})` : rawMsg,
  };
}

/**
 * Checks the operational health of Supabase Storage with secret-free diagnostics.
 */
export async function checkStorageHealth(): Promise<StorageHealthReport> {
  const cfgDiag = diagnoseSupabaseConfiguration();
  if (!cfgDiag.configured) {
    return {
      configured: false,
      healthy: false,
      bucket: LAYOUTS_BUCKET,
      diagnosticCode: cfgDiag.diagnosticCode,
      hostname: cfgDiag.hostname,
      error: cfgDiag.diagnosticMessage || 'Not configured',
    };
  }
  if (cfgDiag.diagnosticCode !== 'OK') {
    return {
      configured: true,
      healthy: false,
      bucket: LAYOUTS_BUCKET,
      diagnosticCode: cfgDiag.diagnosticCode,
      hostname: cfgDiag.hostname,
      error: cfgDiag.diagnosticMessage || 'Invalid Supabase Storage URL configuration.',
    };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return {
      configured: true,
      healthy: false,
      bucket: LAYOUTS_BUCKET,
      diagnosticCode: 'MISSING_SERVICE_ROLE_KEY',
      hostname: cfgDiag.hostname,
      error: 'SUPABASE_SERVICE_ROLE_KEY is required for durable Storage operations.',
    };
  }

  try {
    const { data: buckets, error } = await supabase.storage.listBuckets();
    if (error) {
      const classified = classifyStorageFetchError(error);
      return {
        configured: true,
        healthy: false,
        bucket: LAYOUTS_BUCKET,
        diagnosticCode: classified.code,
        hostname: cfgDiag.hostname,
        error: classified.message,
      };
    }
    const names = new Set((buckets || []).map(b => b.name));
    const hasLayouts = names.has(LAYOUTS_BUCKET);
    const hasBranding = names.has(BRANDING_BUCKET);
    const hasCustomerDocs = names.has(CUSTOMER_DOCS_BUCKET);
    return {
      configured: true,
      healthy: hasLayouts || hasBranding || hasCustomerDocs,
      bucket: LAYOUTS_BUCKET,
      diagnosticCode: hasLayouts ? 'OK' : 'LAYOUTS_BUCKET_NOT_PROVISIONED',
      hostname: cfgDiag.hostname,
      buckets: {
        layouts: hasLayouts,
        publicTenantBranding: hasBranding,
        customerDocuments: hasCustomerDocs,
      },
      ...(hasLayouts
        ? {}
        : { error: `Bucket '${LAYOUTS_BUCKET}' not found yet in Supabase Storage (auto-provisions on first upload).` }),
    };
  } catch (err: any) {
    const classified = classifyStorageFetchError(err);
    return {
      configured: true,
      healthy: false,
      bucket: LAYOUTS_BUCKET,
      diagnosticCode: classified.code,
      hostname: cfgDiag.hostname,
      error: classified.message,
    };
  }
}
