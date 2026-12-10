import crypto from 'crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const CURRENT_KEY_ID = process.env.COMM_CREDENTIAL_KEY_ID || 'v1';

// Ephemeral process key used ONLY in local dev/test when COMM_CREDENTIAL_MASTER_KEY is unset.
// Production deployments MUST configure COMM_CREDENTIAL_MASTER_KEY (32-byte hex or passphrase).
const EPHEMERAL_DEV_KEY = crypto.randomBytes(32);

export function isMasterEncryptionKeyConfigured(): boolean {
  return Boolean(process.env.COMM_CREDENTIAL_MASTER_KEY && process.env.COMM_CREDENTIAL_MASTER_KEY.trim().length >= 16);
}

function resolveKeyMaterial(keyId?: string | null): Buffer {
  const envKey =
    (keyId && keyId !== CURRENT_KEY_ID ? process.env[`COMM_CREDENTIAL_MASTER_KEY_${keyId.toUpperCase()}`] : null) ||
    process.env.COMM_CREDENTIAL_MASTER_KEY ||
    '';

  if (envKey.trim().length > 0) {
    // Derive an exact 32-byte AES-256 key deterministically from env secret
    return crypto.createHash('sha256').update(envKey.trim(), 'utf8').digest();
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('COMM_CREDENTIAL_MASTER_KEY must be configured in production for authenticated provider secret encryption.');
  }
  return EPHEMERAL_DEV_KEY;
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
  const key = resolveKeyMaterial(CURRENT_KEY_ID);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`,
    keyId: CURRENT_KEY_ID,
    maskedHint: maskSecretValue(clean),
  };
}

export function decryptProviderSecret(ciphertext?: string | null, keyId?: string | null): string | null {
  if (!ciphertext || !ciphertext.trim()) return null;
  const parts = ciphertext.split(':');
  if (parts.length !== 3) return null;
  const [ivHex, tagHex, dataHex] = parts;
  const key = resolveKeyMaterial(keyId);
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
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
