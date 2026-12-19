// VIYAAN CONNECT Phase 3 — Secure Private File Attachment Storage & Download Authorization
// Aligned with connect_attachments(id, organization_id, message_id, original_filename, mime_type,
// byte_size, sha256_hash, storage_key, uploaded_by_type, uploaded_by_id, created_at).
//
// Security guarantees:
// 1. Strict extension + MIME + magic-byte validation (blocks HTML, SVG, JS, executables, null bytes, traversal).
// 2. Max 5 MB per attachment.
// 3. Stored strictly in private tenant-scoped directory (private_object_storage/connect/...), NEVER public uploads.
// 4. Every attachment is bound to a connect_messages row; customers can ONLY download attachments on
//    their own conversations where connect_messages.visibility = 'PUBLIC' (never INTERNAL_NOTE).

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from '../../config.ts';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { TenantDomainError } from '../tenant/types.ts';

export const MAX_CONNECT_ATTACHMENT_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_ATTACHMENTS: Record<string, { mime: string; checkMagic: (buf: Buffer) => boolean }> = {
  '.pdf': {
    mime: 'application/pdf',
    checkMagic: buf => buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF',
  },
  '.png': {
    mime: 'image/png',
    checkMagic: buf => buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47,
  },
  '.jpg': {
    mime: 'image/jpeg',
    checkMagic: buf => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  },
  '.jpeg': {
    mime: 'image/jpeg',
    checkMagic: buf => buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff,
  },
  '.webp': {
    mime: 'image/webp',
    checkMagic: buf =>
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP',
  },
  '.txt': {
    mime: 'text/plain',
    checkMagic: buf => !buf.includes(0x00),
  },
  '.csv': {
    mime: 'text/csv',
    checkMagic: buf => !buf.includes(0x00),
  },
  '.xlsx': {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    checkMagic: buf => buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05),
  },
};

function sanitizeSegment(raw: string, fallback = 'item'): string {
  return (
    String(raw || '')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/^_+/, '')
      .slice(0, 80) || fallback
  );
}

export function sanitizeDisplayFilename(originalName: string): { displayName: string; ext: string } {
  const raw = String(originalName || '').trim();
  if (!raw || raw.includes('\0')) {
    throw new TenantDomainError(400, 'INVALID_FILENAME', 'Invalid attachment filename.');
  }
  const base = path.basename(raw.replace(/\\/g, '/'));
  const ext = path.extname(base).toLowerCase();
  if (!ALLOWED_ATTACHMENTS[ext]) {
    throw new TenantDomainError(
      400,
      'UNSUPPORTED_FILE_TYPE',
      `Unsupported file type '${ext || 'unknown'}'. Permitted types: PDF, PNG, JPG, WEBP, TXT, CSV, XLSX.`
    );
  }
  const stem = sanitizeSegment(base.slice(0, Math.max(0, base.length - ext.length)), 'attachment');
  return { displayName: `${stem}${ext}`, ext };
}

function getPrivateConnectRoot(): string {
  return path.resolve(config.uploadsDir, '..', 'private_object_storage', 'connect');
}

function resolvePrivateAttachmentPath(storageKey: string): string {
  const cleanKey = String(storageKey || '').replace(/\\/g, '/').trim();
  if (!cleanKey || cleanKey.startsWith('/') || cleanKey.includes('\0') || cleanKey.split('/').some(s => s === '..' || s === '.')) {
    throw new TenantDomainError(400, 'INVALID_STORAGE_KEY', 'Invalid attachment storage key.');
  }
  const root = getPrivateConnectRoot();
  const resolved = path.resolve(root, cleanKey);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new TenantDomainError(403, 'STORAGE_BOUNDARY_VIOLATION', 'Storage key escapes private boundary.');
  }
  return resolved;
}

export interface ConnectAttachmentRecord {
  id: string;
  organization_id: string;
  message_id: string;
  original_filename: string;
  mime_type: string;
  byte_size: number;
  sha256_hash: string;
  storage_key: string;
  uploaded_by_type: 'STAFF' | 'CUSTOMER';
  uploaded_by_id: string | null;
  created_at: string;
}

export const attachmentService = {
  validateFileBuffer(originalFilename: string, buffer: Buffer): { displayName: string; ext: string; mimeType: string; sha256: string } {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new TenantDomainError(400, 'EMPTY_FILE', 'Attachment file is empty.');
    }
    if (buffer.length > MAX_CONNECT_ATTACHMENT_BYTES) {
      throw new TenantDomainError(413, 'FILE_TOO_LARGE', 'Attachment exceeds maximum allowed size of 5 MB.');
    }
    const { displayName, ext } = sanitizeDisplayFilename(originalFilename);
    const rule = ALLOWED_ATTACHMENTS[ext];
    if (!rule.checkMagic(buffer)) {
      throw new TenantDomainError(
        400,
        'FILE_SIGNATURE_MISMATCH',
        `File contents do not match declared ${ext.toUpperCase()} format.`
      );
    }
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    return { displayName, ext, mimeType: rule.mime, sha256 };
  },

  async saveAttachment(input: {
    organizationId: string;
    conversationId: string;
    messageId: string;
    uploadedByType: 'STAFF' | 'CUSTOMER';
    uploadedById: string;
    originalFilename: string;
    buffer: Buffer;
    tenantTxContext?: any;
  }): Promise<ConnectAttachmentRecord> {
    const validated = this.validateFileBuffer(input.originalFilename, input.buffer);
    const id = `catt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const safeOrg = sanitizeSegment(input.organizationId);
    const safeConv = sanitizeSegment(input.conversationId);
    const storageKey = `org/${safeOrg}/conv/${safeConv}/${id}${validated.ext}`;
    const absPath = resolvePrivateAttachmentPath(storageKey);

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, input.buffer, { mode: 0o600 });

    const nowIso = new Date().toISOString();
    const record: ConnectAttachmentRecord = {
      id,
      organization_id: input.organizationId,
      message_id: input.messageId,
      original_filename: validated.displayName,
      mime_type: validated.mimeType,
      byte_size: input.buffer.length,
      sha256_hash: validated.sha256,
      storage_key: storageKey,
      uploaded_by_type: input.uploadedByType,
      uploaded_by_id: input.uploadedById,
      created_at: nowIso,
    };

    try {
      if (isPostgresEnabled()) {
        await withPostgresTransaction(
          { tenantContext: input.tenantTxContext || { organizationId: input.organizationId, source: 'system' } },
          async pg => {
            await pg.query(
              `INSERT INTO connect_attachments (
                 id, organization_id, message_id, original_filename, mime_type,
                 byte_size, sha256_hash, storage_key, uploaded_by_type, uploaded_by_id, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
              [
                record.id, record.organization_id, record.message_id, record.original_filename,
                record.mime_type, record.byte_size, record.sha256_hash, record.storage_key,
                record.uploaded_by_type, record.uploaded_by_id, record.created_at,
              ]
            );
          }
        );
      } else {
        getDb()
          .prepare(
            `INSERT INTO connect_attachments (
               id, organization_id, message_id, original_filename, mime_type,
               byte_size, sha256_hash, storage_key, uploaded_by_type, uploaded_by_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            record.id, record.organization_id, record.message_id, record.original_filename,
            record.mime_type, record.byte_size, record.sha256_hash, record.storage_key,
            record.uploaded_by_type, record.uploaded_by_id, record.created_at
          );
      }
    } catch (err) {
      try { fs.unlinkSync(absPath); } catch {}
      throw err;
    }

    return record;
  },

  async listConversationAttachments(input: {
    organizationId: string;
    conversationId: string;
    customerOnly?: boolean;
    customerId?: string;
    tenantTxContext?: any;
  }): Promise<Array<{ id: string; conversationId: string; messageId: string; originalFilename: string; mimeType: string; sizeBytes: number; uploadedByType: string; createdAt: string }>> {
    let rows: any[] = [];
    if (isPostgresEnabled()) {
      rows = await withPostgresTransaction(
        { readOnly: true, tenantContext: input.tenantTxContext || { organizationId: input.organizationId, source: 'system' } },
        async pg => {
          if (input.customerOnly && input.customerId) {
            const res = await pg.query<any>(
              `SELECT a.*, m.conversation_id
               FROM connect_attachments a
               JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
               JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
               WHERE a.organization_id = $1 AND m.conversation_id = $2 AND c.customer_id = $3
                 AND m.visibility = 'PUBLIC'
               ORDER BY a.created_at ASC`,
              [input.organizationId, input.conversationId, input.customerId]
            );
            return res.rows;
          }
          const res = await pg.query<any>(
            `SELECT a.*, m.conversation_id
             FROM connect_attachments a
             JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
             WHERE a.organization_id = $1 AND m.conversation_id = $2
             ORDER BY a.created_at ASC`,
            [input.organizationId, input.conversationId]
          );
          return res.rows;
        }
      );
    } else {
      const db = getDb();
      if (input.customerOnly && input.customerId) {
        rows = db
          .prepare(
            `SELECT a.*, m.conversation_id
             FROM connect_attachments a
             JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
             JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
             WHERE a.organization_id = ? AND m.conversation_id = ? AND c.customer_id = ?
               AND m.visibility = 'PUBLIC'
             ORDER BY a.created_at ASC`
          )
          .all(input.organizationId, input.conversationId, input.customerId) as any[];
      } else {
        rows = db
          .prepare(
            `SELECT a.*, m.conversation_id
             FROM connect_attachments a
             JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
             WHERE a.organization_id = ? AND m.conversation_id = ?
             ORDER BY a.created_at ASC`
          )
          .all(input.organizationId, input.conversationId) as any[];
      }
    }

    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      messageId: r.message_id,
      originalFilename: r.original_filename,
      mimeType: r.mime_type,
      sizeBytes: Number(r.byte_size),
      uploadedByType: r.uploaded_by_type,
      createdAt: r.created_at,
    }));
  },

  async readAuthorizedAttachment(input: {
    organizationId: string;
    attachmentId: string;
    customerId?: string;
    tenantTxContext?: any;
  }): Promise<{ record: ConnectAttachmentRecord; buffer: Buffer } | null> {
    let row: any = null;
    if (isPostgresEnabled()) {
      row = await withPostgresTransaction(
        { readOnly: true, tenantContext: input.tenantTxContext || { organizationId: input.organizationId, source: 'system' } },
        async pg => {
          if (input.customerId) {
            const res = await pg.query<any>(
              `SELECT a.*
               FROM connect_attachments a
               JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
               JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
               WHERE a.organization_id = $1 AND a.id = $2 AND c.customer_id = $3
                 AND m.visibility = 'PUBLIC'
               LIMIT 1`,
              [input.organizationId, input.attachmentId, input.customerId]
            );
            return res.rows[0] || null;
          }
          const res = await pg.query<any>(
            `SELECT * FROM connect_attachments WHERE organization_id = $1 AND id = $2 LIMIT 1`,
            [input.organizationId, input.attachmentId]
          );
          return res.rows[0] || null;
        }
      );
    } else {
      const db = getDb();
      if (input.customerId) {
        row = db
          .prepare(
            `SELECT a.*
             FROM connect_attachments a
             JOIN connect_messages m ON m.id = a.message_id AND m.organization_id = a.organization_id
             JOIN connect_conversations c ON c.id = m.conversation_id AND c.organization_id = m.organization_id
             WHERE a.organization_id = ? AND a.id = ? AND c.customer_id = ?
               AND m.visibility = 'PUBLIC'
             LIMIT 1`
          )
          .get(input.organizationId, input.attachmentId, input.customerId) as any;
      } else {
        row = db
          .prepare(`SELECT * FROM connect_attachments WHERE organization_id = ? AND id = ? LIMIT 1`)
          .get(input.organizationId, input.attachmentId) as any;
      }
    }

    if (!row) return null;

    const safeOrg = sanitizeSegment(input.organizationId);
    if (!String(row.storage_key || '').startsWith(`org/${safeOrg}/conv/`)) {
      throw new TenantDomainError(403, 'CROSS_TENANT_STORAGE_DENIED', 'Cross-tenant attachment access denied.');
    }

    const absPath = resolvePrivateAttachmentPath(row.storage_key);
    if (!fs.existsSync(absPath)) {
      throw new TenantDomainError(404, 'ATTACHMENT_FILE_MISSING', 'Attachment file is no longer available.');
    }
    const buffer = fs.readFileSync(absPath);
    return { record: row as ConnectAttachmentRecord, buffer };
  },
};
