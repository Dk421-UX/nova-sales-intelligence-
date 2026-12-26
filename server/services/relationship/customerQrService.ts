/**
 * Personalized Customer Relationship Space QR Code Service
 *
 * Security invariants:
 * - Derives deterministically from the customer's existing active Relationship Space token
 *   (`buildCanonicalShareCode` + `active_token_version`) — NEVER invents a parallel auth system
 *   or duplicate permanent credential table.
 * - Never logs raw customer access URLs or tokens; never stores raw tokens in analytics or DB.
 * - Immediately stops working when staff rotate or revoke the customer's Relationship Space token
 *   or when the customer is soft-deleted.
 * - Generates ISO/IEC 18004 Error Correction Level H QR codes with >= 4-module white quiet zone.
 * - Company logo is placed cleanly ABOVE the QR card, strictly outside QR data modules.
 */
import QRCode from 'qrcode';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { ScopeContext } from '../../repositories/types.ts';
import {
  decodePngToRgba,
  encodeRgbaToPng,
  parseHexRgb,
  renderBrandedEmblemSquare,
  renderContainedSquareIcon,
  RgbaImage,
} from '../branding/iconGenerator.ts';
import { resolveTenantBrandingByOrgId } from '../branding/tenantBrandingService.ts';
import { getPublicTenantBrandAssetBytes } from '../storage/objectStorage.ts';
import { TenantDomainError } from '../tenant/types.ts';
import {
  buildCanonicalShareCode,
  buildRelationshipUrlPath,
  hashRelationshipToken,
  relationshipSpaceService,
} from './relationshipSpaceService.ts';

export interface CustomerQrMetadataDto {
  status: 'ACTIVE' | 'REVOKED' | 'SUSPENDED' | 'NOT_PROVISIONED';
  tokenVersion: number;
  companyName: string;
  companyShortName: string;
  companyLogoUrl: string | null;
  primaryColor: string;
  secondaryColor: string;
  backgroundColor: string;
  customerDisplayName: string;
  qrDownloadCount: number;
  qrLastDownloadedAt: string | null;
  instructions: string;
  privacyWarning: string;
  errorCorrectionLevel: 'H';
  canDownload: boolean;
}

function resolveCanonicalOrigin(): string {
  const configured = String(config.publicAppUrl || process.env.PUBLIC_APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured;
  }
  return 'https://viyaan-ai-data-intelligence-platform.vercel.app';
}

function safeDisplayName(fullName: string | null | undefined): string {
  const cleaned = String(fullName || '').trim();
  if (!cleaned) return 'Valued Customer';
  return cleaned.slice(0, 60);
}

interface ResolvedQrSpaceState {
  spaceId: string;
  organizationId: string;
  customerId: string;
  status: 'ACTIVE' | 'REVOKED' | 'SUSPENDED';
  tokenVersion: number;
  customerName: string;
  qrDownloadCount: number;
  qrLastDownloadedAt: string | null;
  canonicalShareCode: string;
}

/**
 * Loads the active Relationship Space state and verifies that the canonical short share token
 * matching `active_token_version` is registered and ACTIVE (ensuring zero stale/unregistered QR URLs).
 */
async function resolveSpaceStateForQr(
  organizationId: string,
  customerId: string,
  ensureCanonicalTokenRegistered: boolean
): Promise<ResolvedQrSpaceState | null> {
  let row: any = null;
  if (isPostgresEnabled()) {
    row = await withPostgresTransaction(
      { readOnly: true, tenantContext: { organizationId, source: 'system' } },
      async db => {
        let sRow: any = null;
        try {
          await db.query(`SAVEPOINT sp_qr_space_v2`);
          const res = await db.query<any>(
            `SELECT s.id, s.status, s.active_token_version, s.qr_download_count, s.qr_last_downloaded_at,
                    c.customer_name, c.deleted_at, c.customer_status
             FROM customer_relationship_spaces s
             JOIN customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
             WHERE s.organization_id = $1::uuid AND s.customer_id = $2 LIMIT 1`,
            [organizationId, customerId]
          );
          await db.query(`RELEASE SAVEPOINT sp_qr_space_v2`);
          sRow = res.rows[0] || null;
        } catch {
          try { await db.query(`ROLLBACK TO SAVEPOINT sp_qr_space_v2`); } catch {}
          const res = await db.query<any>(
            `SELECT s.id, s.status, s.active_token_version,
                    c.customer_name, c.deleted_at, c.customer_status
             FROM customer_relationship_spaces s
             JOIN customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
             WHERE s.organization_id = $1::uuid AND s.customer_id = $2 LIMIT 1`,
            [organizationId, customerId]
          );
          sRow = res.rows[0] || null;
        }
        return sRow;
      }
    );
  } else {
    const db = getDb();
    try {
      row = db
        .prepare(
          `SELECT s.id, s.status, s.active_token_version, s.qr_download_count, s.qr_last_downloaded_at,
                  c.customer_name, c.deleted_at, c.customer_status
           FROM customer_relationship_spaces s
           JOIN customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
           WHERE s.organization_id = ? AND s.customer_id = ? LIMIT 1`
        )
        .get(organizationId, customerId);
    } catch {
      row = db
        .prepare(
          `SELECT s.id, s.status, s.active_token_version,
                  c.customer_name, c.deleted_at, c.customer_status
           FROM customer_relationship_spaces s
           JOIN customers c ON c.organization_id = s.organization_id AND c.id = s.customer_id
           WHERE s.organization_id = ? AND s.customer_id = ? LIMIT 1`
        )
        .get(organizationId, customerId);
    }
  }

  if (!row) return null;
  if (row.deleted_at || String(row.customer_status || '').toUpperCase() === 'DELETED') {
    return null;
  }

  const spaceId = String(row.id);
  const status = String(row.status || 'ACTIVE').toUpperCase() as 'ACTIVE' | 'REVOKED' | 'SUSPENDED';
  const tokenVersion = Math.max(1, Number(row.active_token_version || 1));
  const canonicalShareCode = buildCanonicalShareCode(organizationId, spaceId, tokenVersion);

  // Ensure the deterministic canonical share token hash exists in `relationship_space_tokens`
  // so scanning the QR code resolves reliably via the existing `/r/:token` lookup.
  if (ensureCanonicalTokenRegistered && status === 'ACTIVE') {
    const tokenHash = hashRelationshipToken(canonicalShareCode);
    const tokenPrefix = canonicalShareCode.slice(0, 6);
    const now = new Date().toISOString();
    if (isPostgresEnabled()) {
      await withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' } },
        async db => {
          const exists = await db.query<any>(
            `SELECT id FROM relationship_space_tokens WHERE organization_id = $1::uuid AND token_hash = $2 AND status = 'ACTIVE' LIMIT 1`,
            [organizationId, tokenHash]
          );
          if (!exists.rows[0]) {
            await db.query(
              `INSERT INTO relationship_space_tokens (
                 id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
               ) VALUES ($1, $2::uuid, $3, $4, $5, $6, 'ACTIVE', 'system_qr', $7::timestamptz)
               ON CONFLICT (token_hash) DO NOTHING`,
              [`rst_qr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, organizationId, spaceId, tokenHash, tokenPrefix, tokenVersion, now]
            );
          }
        }
      );
    } else {
      const db = getDb();
      const exists = db
        .prepare(`SELECT id FROM relationship_space_tokens WHERE organization_id = ? AND token_hash = ? AND status = 'ACTIVE' LIMIT 1`)
        .get(organizationId, tokenHash);
      if (!exists) {
        db.prepare(
          `INSERT OR IGNORE INTO relationship_space_tokens (
             id, organization_id, relationship_space_id, token_hash, token_prefix, token_version, status, created_by, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 'system_qr', ?)`
        ).run(`rst_qr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, organizationId, spaceId, tokenHash, tokenPrefix, tokenVersion, now);
      }
    }
  }

  return {
    spaceId,
    organizationId,
    customerId,
    status,
    tokenVersion,
    customerName: String(row.customer_name || 'Customer'),
    qrDownloadCount: Number(row.qr_download_count || 0),
    qrLastDownloadedAt: row.qr_last_downloaded_at ? new Date(row.qr_last_downloaded_at).toISOString() : null,
    canonicalShareCode,
  };
}

async function incrementQrDownloadCounter(organizationId: string, spaceId: string): Promise<void> {
  const now = new Date().toISOString();
  if (isPostgresEnabled()) {
    try {
      await withPostgresTransaction(
        { tenantContext: { organizationId, source: 'system' } },
        async db => {
          await db.query(`SAVEPOINT sp_qr_cnt`);
          await db.query(
            `UPDATE customer_relationship_spaces
             SET qr_download_count = COALESCE(qr_download_count, 0) + 1,
                 qr_last_downloaded_at = $1::timestamptz,
                 updated_at = $1::timestamptz
             WHERE organization_id = $2::uuid AND id = $3`,
            [now, organizationId, spaceId]
          );
          await db.query(`RELEASE SAVEPOINT sp_qr_cnt`);
        }
      );
    } catch {}
    return;
  }
  try {
    getDb()
      .prepare(
        `UPDATE customer_relationship_spaces
         SET qr_download_count = COALESCE(qr_download_count, 0) + 1,
             qr_last_downloaded_at = ?,
             updated_at = ?
         WHERE organization_id = ? AND id = ?`
      )
      .run(now, now, organizationId, spaceId);
  } catch {}
}

/**
 * Generates a high-resolution (768x768) ISO/IEC 18004 Error Correction Level H PNG QR code
 * with a clean 4-module pure white quiet zone and high contrast.
 */
export async function renderHighResQrPng(targetUrl: string): Promise<Buffer> {
  return QRCode.toBuffer(targetUrl, {
    type: 'png',
    errorCorrectionLevel: 'H',
    width: 768,
    margin: 4,
    color: {
      dark: '#0B1220',
      light: '#FFFFFF',
    },
  });
}

function fillRect(
  img: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: [number, number, number],
  alpha = 255
): void {
  const xStart = Math.max(0, Math.floor(x0));
  const yStart = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(img.width, Math.floor(x0 + w));
  const yEnd = Math.min(img.height, Math.floor(y0 + h));
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const off = (y * img.width + x) * 4;
      img.data[off] = rgb[0];
      img.data[off + 1] = rgb[1];
      img.data[off + 2] = rgb[2];
      img.data[off + 3] = alpha;
    }
  }
}

function blitRgba(dst: RgbaImage, src: RgbaImage, dx0: number, dy0: number): void {
  for (let sy = 0; sy < src.height; sy++) {
    const dy = dy0 + sy;
    if (dy < 0 || dy >= dst.height) continue;
    for (let sx = 0; sx < src.width; sx++) {
      const dx = dx0 + sx;
      if (dx < 0 || dx >= dst.width) continue;
      const sOff = (sy * src.width + sx) * 4;
      const a = src.data[sOff + 3] / 255;
      if (a <= 0) continue;
      const dOff = (dy * dst.width + dx) * 4;
      if (a >= 0.999) {
        dst.data[dOff] = src.data[sOff];
        dst.data[dOff + 1] = src.data[sOff + 1];
        dst.data[dOff + 2] = src.data[sOff + 2];
        dst.data[dOff + 3] = 255;
      } else {
        dst.data[dOff] = Math.round(src.data[sOff] * a + dst.data[dOff] * (1 - a));
        dst.data[dOff + 1] = Math.round(src.data[sOff + 1] * a + dst.data[dOff + 1] * (1 - a));
        dst.data[dOff + 2] = Math.round(src.data[sOff + 2] * a + dst.data[dOff + 2] * (1 - a));
        dst.data[dOff + 3] = 255;
      }
    }
  }
}

/**
 * Generates a high-resolution (900x1120) Company-Branded QR Card PNG with:
 * - Tenant brand colors & background
 * - Company logo badge positioned cleanly ABOVE the QR code (strictly outside QR modules)
 * - Pure white inner card + >= 4-module white quiet zone + pixel-exact EC-H QR matrix
 */
export async function renderBrandedQrCardPng(input: {
  targetUrl: string;
  primaryColor: string;
  backgroundColor: string;
  logoPngBuffer?: Buffer | null;
}): Promise<Buffer> {
  const width = 900;
  const height = 1120;
  const bgRgb = parseHexRgb(input.backgroundColor, [10, 15, 28]);
  const primaryRgb = parseHexRgb(input.primaryColor, [212, 175, 55]);
  const white: [number, number, number] = [255, 255, 255];
  const darkInk: [number, number, number] = [11, 18, 32];
  const borderRgb: [number, number, number] = [
    Math.min(255, Math.round(primaryRgb[0] * 0.55 + bgRgb[0] * 0.45)),
    Math.min(255, Math.round(primaryRgb[1] * 0.55 + bgRgb[1] * 0.45)),
    Math.min(255, Math.round(primaryRgb[2] * 0.55 + bgRgb[2] * 0.45)),
  ];

  const canvas: RgbaImage = {
    width,
    height,
    data: new Uint8Array(width * height * 4),
  };
  fillRect(canvas, 0, 0, width, height, bgRgb);
  // Top & bottom brand accent bars
  fillRect(canvas, 0, 0, width, 18, primaryRgb);
  fillRect(canvas, 0, height - 18, width, 18, primaryRgb);

  // Subtle frame
  fillRect(canvas, 44, 44, width - 88, 2, borderRgb);
  fillRect(canvas, 44, height - 46, width - 88, 2, borderRgb);
  fillRect(canvas, 44, 44, 2, height - 88, borderRgb);
  fillRect(canvas, width - 46, 44, 2, height - 88, borderRgb);

  // Company logo badge centered at top (strictly outside QR quiet zone)
  const logoBoxSize = 156;
  const logoX = Math.floor((width - logoBoxSize) / 2);
  const logoY = 74;
  fillRect(canvas, logoX - 6, logoY - 6, logoBoxSize + 12, logoBoxSize + 12, primaryRgb);
  const decodedLogo = input.logoPngBuffer ? decodePngToRgba(input.logoPngBuffer) : null;
  const badgeImg = decodedLogo
    ? renderContainedSquareIcon(decodedLogo, logoBoxSize, white, 0.1)
    : renderBrandedEmblemSquare(logoBoxSize, bgRgb, primaryRgb, 0.1);
  blitRgba(canvas, badgeImg, logoX, logoY);

  // Crisp pure white QR plate centered below the logo
  const qrModel = QRCode.create(input.targetUrl, { errorCorrectionLevel: 'H' });
  const moduleCount = qrModel.modules.size;
  const quietModules = 4;
  const totalModules = moduleCount + quietModules * 2;
  const plateSize = 720;
  const plateX = Math.floor((width - plateSize) / 2);
  const plateY = 278;

  // Brand border around white QR plate
  fillRect(canvas, plateX - 8, plateY - 8, plateSize + 16, plateSize + 16, primaryRgb);
  fillRect(canvas, plateX, plateY, plateSize, plateSize, white);

  // Pixel-exact integer cell sizing so every module edge is razor sharp for phone cameras
  const cellPx = Math.max(4, Math.floor((plateSize - 32) / totalModules));
  const qrPixelSpan = cellPx * totalModules;
  const qrOriginX = plateX + Math.floor((plateSize - qrPixelSpan) / 2);
  const qrOriginY = plateY + Math.floor((plateSize - qrPixelSpan) / 2);

  for (let row = 0; row < moduleCount; row++) {
    for (let col = 0; col < moduleCount; col++) {
      if (qrModel.modules.get(row, col)) {
        fillRect(
          canvas,
          qrOriginX + (col + quietModules) * cellPx,
          qrOriginY + (row + quietModules) * cellPx,
          cellPx,
          cellPx,
          darkInk
        );
      }
    }
  }

  // Bottom decorative accent divider beneath the QR plate
  fillRect(canvas, 280, plateY + plateSize + 44, width - 560, 4, primaryRgb);

  return encodeRgbaToPng(canvas);
}

export const customerQrService = {
  async getMetadataForCustomer(organizationId: string, customerId: string): Promise<CustomerQrMetadataDto> {
    const [branding, state] = await Promise.all([
      resolveTenantBrandingByOrgId(organizationId),
      resolveSpaceStateForQr(organizationId, customerId, true),
    ]);

    const companyName = branding?.displayName || 'Company Workspace';
    const companyShortName = branding?.shortName || companyName.slice(0, 20);
    const primaryColor = branding?.primaryColor || '#d4af37';
    const secondaryColor = branding?.secondaryColor || '#1e293b';
    const backgroundColor = branding?.backgroundColor || '#0a0f1c';

    if (!state) {
      return {
        status: 'NOT_PROVISIONED',
        tokenVersion: 0,
        companyName,
        companyShortName,
        companyLogoUrl: branding?.logoUrl || null,
        primaryColor,
        secondaryColor,
        backgroundColor,
        customerDisplayName: 'Valued Customer',
        qrDownloadCount: 0,
        qrLastDownloadedAt: null,
        instructions: 'Save your personal QR code. Scan it anytime to access your Customer Relationship Space.',
        privacyWarning:
          'Treat this QR code as a private access key. Anyone who scans an active QR code can open your Relationship Space until the company rotates or revokes access.',
        errorCorrectionLevel: 'H',
        canDownload: false,
      };
    }

    return {
      status: state.status,
      tokenVersion: state.tokenVersion,
      companyName,
      companyShortName,
      companyLogoUrl: branding?.logoUrl || null,
      primaryColor,
      secondaryColor,
      backgroundColor,
      customerDisplayName: safeDisplayName(state.customerName),
      qrDownloadCount: state.qrDownloadCount,
      qrLastDownloadedAt: state.qrLastDownloadedAt,
      instructions: 'Save your personal QR code. Scan it anytime to access your Customer Relationship Space.',
      privacyWarning:
        'Keep this personal QR code private. Anyone who possesses an active QR image can open your Relationship Space. Contact your company anytime to rotate or revoke access.',
      errorCorrectionLevel: 'H',
      canDownload: state.status === 'ACTIVE',
    };
  },

  async generateQrArtifactForCustomer(input: {
    organizationId: string;
    customerId: string;
    variant: 'qr' | 'card';
    recordDownload?: boolean;
  }): Promise<{
    pngBuffer: Buffer;
    filename: string;
    tokenVersion: number;
    companySlug: string;
  }> {
    const state = await resolveSpaceStateForQr(input.organizationId, input.customerId, true);
    if (!state) {
      throw new TenantDomainError(404, 'RELATIONSHIP_SPACE_NOT_FOUND', 'Personal Relationship Space is not active for this customer.');
    }
    if (state.status !== 'ACTIVE') {
      throw new TenantDomainError(
        403,
        'RELATIONSHIP_SPACE_REVOKED',
        'Personal Relationship Space access is currently suspended or revoked.'
      );
    }

    const branding = await resolveTenantBrandingByOrgId(input.organizationId);
    const accessUrl = `${resolveCanonicalOrigin()}${buildRelationshipUrlPath(state.canonicalShareCode)}`;

    let pngBuffer: Buffer;
    if (input.variant === 'card') {
      let logoPngBuffer: Buffer | null = null;
      const logoKey = branding?.icon192StorageKey || branding?.logoStorageKey || null;
      if (logoKey) {
        const asset = await getPublicTenantBrandAssetBytes(input.organizationId, logoKey).catch(() => null);
        if (asset && asset.mimeType === 'image/png') {
          logoPngBuffer = asset.buffer;
        }
      }
      pngBuffer = await renderBrandedQrCardPng({
        targetUrl: accessUrl,
        primaryColor: branding?.primaryColor || '#d4af37',
        backgroundColor: branding?.backgroundColor || '#0a0f1c',
        logoPngBuffer,
      });
    } else {
      pngBuffer = await renderHighResQrPng(accessUrl);
    }

    if (input.recordDownload) {
      await incrementQrDownloadCounter(input.organizationId, state.spaceId);
    }

    const slug = (branding?.slug || 'company').replace(/[^a-z0-9-]/gi, '-');
    const filename =
      input.variant === 'card'
        ? `${slug}-personal-qr-card-v${state.tokenVersion}.png`
        : `${slug}-personal-qr-v${state.tokenVersion}.png`;

    return {
      pngBuffer,
      filename,
      tokenVersion: state.tokenVersion,
      companySlug: slug,
    };
  },

  async getMetadataForStaff(ctx: ScopeContext, customerId: string): Promise<CustomerQrMetadataDto> {
    if (!ctx?.organizationId) {
      throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context is required.');
    }
    // Ensure a permanent Relationship Space exists for active customers without rotating existing active tokens
    const existing = await resolveSpaceStateForQr(ctx.organizationId, customerId, false);
    if (!existing) {
      await relationshipSpaceService.ensureRelationshipSpace(ctx, { customerId, source: 'STAFF_QR_VIEW' });
    }
    return this.getMetadataForCustomer(ctx.organizationId, customerId);
  },

  async generateQrArtifactForStaff(
    ctx: ScopeContext,
    customerId: string,
    variant: 'qr' | 'card',
    recordDownload = false
  ) {
    if (!ctx?.organizationId) {
      throw new TenantDomainError(403, 'TENANT_CONTEXT_REQUIRED', 'Active company context is required.');
    }
    const existing = await resolveSpaceStateForQr(ctx.organizationId, customerId, false);
    if (!existing) {
      await relationshipSpaceService.ensureRelationshipSpace(ctx, { customerId, source: 'STAFF_QR_DOWNLOAD' });
    }
    return this.generateQrArtifactForCustomer({
      organizationId: ctx.organizationId,
      customerId,
      variant,
      recordDownload,
    });
  },
};
