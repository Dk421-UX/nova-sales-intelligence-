import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const HKDF_SALT_BYTES = 16;
const HKDF_INFO = Buffer.from('viyaan-ai-comm-credential-vault-v2', 'utf8');
const CURRENT_KEY_ID = process.env.COMM_CREDENTIAL_KEY_ID || 'v1';

// Ephemeral process key used ONLY in local dev/test when COMM_CREDENTIAL_MASTER_KEY is unset.
// Production deployments MUST configure COMM_CREDENTIAL_MASTER_KEY (32-byte hex or passphrase).
const EPHEMERAL_DEV_KEY = crypto.randomBytes(32);

export function isMasterEncryptionKeyConfigured(): boolean {
  return Boolean(process.env.COMM_CREDENTIAL_MASTER_KEY && process.env.COMM_CREDENTIAL_MASTER_KEY.trim().length >= 16);
}

function resolveRawMasterSecret(keyId?: string | null): Buffer {
  const envKey =
    (keyId && keyId !== CURRENT_KEY_ID ? process.env[`COMM_CREDENTIAL_MASTER_KEY_${keyId.toUpperCase()}`] : null) ||
    process.env.COMM_CREDENTIAL_MASTER_KEY ||
    '';

  if (envKey.trim().length > 0) {
    return Buffer.from(envKey.trim(), 'utf8');
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('COMM_CREDENTIAL_MASTER_KEY must be configured in production for authenticated provider secret encryption.');
  }
  return EPHEMERAL_DEV_KEY;
}

function deriveLegacyV1Key(keyId?: string | null): Buffer {
  const raw = resolveRawMasterSecret(keyId);
  if (raw === EPHEMERAL_DEV_KEY) return raw;
  return crypto.createHash('sha256').update(raw).digest();
}

function deriveHkdfV2Key(salt: Buffer, keyId?: string | null): Buffer {
  const raw = resolveRawMasterSecret(keyId);
  return Buffer.from(crypto.hkdfSync('sha256', raw, salt, HKDF_INFO, 32));
}

export interface EncryptedSecretEnvelope {
  ciphertext: string; // format: ivHex:tagHex:cipherHex
  keyId: string;
  maskedHint: string;
}

export function maskSecretValue(rawSecret?: string | null): string {
  const s = String(rawSecret || '').trim();
  if (!s) return 'Not configured';
  if (s.length <= 6) return '••••••';
  return `${s.slice(0, 2)}••••••${s.slice(-4)}`;
}

export function encryptProviderSecret(plaintext: string): EncryptedSecretEnvelope {
  const clean = String(plaintext || '').trim();
  if (!clean) {
    throw new Error('Cannot encrypt an empty provider secret.');
  }
  const salt = crypto.randomBytes(HKDF_SALT_BYTES);
  const key = deriveHkdfV2Key(salt, CURRENT_KEY_ID);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    // v2 envelope: v2:saltHex:ivHex:tagHex:cipherHex (HKDF-SHA256 with unique per-secret salt)
    ciphertext: `v2:${salt.toString('hex')}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`,
    keyId: CURRENT_KEY_ID,
    maskedHint: maskSecretValue(clean),
  };
}

export function decryptProviderSecret(ciphertext?: string | null, keyId?: string | null): string | null {
  if (!ciphertext || !ciphertext.trim()) return null;
  const parts = ciphertext.split(':');

  // v2 HKDF-SHA256 envelope
  if (parts.length === 5 && parts[0] === 'v2') {
    const [, saltHex, ivHex, tagHex, dataHex] = parts;
    const salt = Buffer.from(saltHex, 'hex');
    const key = deriveHkdfV2Key(salt, keyId);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  }

  // Backward-compatible v1 legacy SHA-256 envelope (never invalidates existing stored credentials)
  if (parts.length === 3) {
    const [ivHex, tagHex, dataHex] = parts;
    const key = deriveLegacyV1Key(keyId);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  }

  return null;
}

/**
 * Safely re-encrypts an existing v1 or previous-keyId ciphertext under the active HKDF v2 key
 * without exposing plaintext outside the vault boundary.
 */
export function rotateEncryptedSecret(ciphertext: string, oldKeyId?: string | null): EncryptedSecretEnvelope {
  const plaintext = decryptProviderSecret(ciphertext, oldKeyId);
  if (!plaintext) {
    throw new Error('Unable to decrypt existing credential during key rotation.');
  }
  return encryptProviderSecret(plaintext);
}

const SENSITIVE_KEYS = /(token|secret|password|apikey|api_key|authorization|master_key|ciphertext|encrypted)/i;

export function redactSecretsFromObject(obj: unknown): unknown {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    return obj.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
  }
  if (Array.isArray(obj)) return obj.map(redactSecretsFromObject);
  if (typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.test(k) ? '[REDACTED]' : redactSecretsFromObject(v);
    }
    return out;
  }
  return obj;
}
