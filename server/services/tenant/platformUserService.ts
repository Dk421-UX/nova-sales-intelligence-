import crypto from 'crypto';
import type { DbExecutor } from '../../db/postgres/types.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { assertValidUuid, PlatformUser, TenantDomainError } from './types.ts';

interface PlatformUserRow {
  id: string;
  auth_subject: string;
  email: string | null;
  display_name: string | null;
  is_active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapPlatformUser(row: PlatformUserRow): PlatformUser {
  return {
    id: row.id,
    authSubject: row.auth_subject,
    email: row.email,
    displayName: row.display_name,
    isActive: Boolean(row.is_active),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function normalizeAuthSubject(authSubject: unknown): string {
  if (typeof authSubject !== 'string' || authSubject.trim().length === 0 || authSubject.trim().length > 256) {
    throw new TenantDomainError(400, 'INVALID_AUTH_SUBJECT', 'A non-empty authentication subject is required.');
  }
  return authSubject.trim();
}

export async function resolvePlatformUserBySubject(authSubject: string, executor?: DbExecutor): Promise<PlatformUser | null> {
  const subject = normalizeAuthSubject(authSubject);
  const run = async (db: DbExecutor) => {
    const result = await db.query<PlatformUserRow>(
      `SELECT id, auth_subject, email, display_name, is_active, created_at, updated_at
       FROM platform_users
       WHERE auth_subject = $1`,
      [subject]
    );
    return result.rows[0] ? mapPlatformUser(result.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function resolvePlatformUserById(userId: string, executor?: DbExecutor): Promise<PlatformUser | null> {
  const validId = assertValidUuid(userId, 'userId');
  const run = async (db: DbExecutor) => {
    const result = await db.query<PlatformUserRow>(
      `SELECT id, auth_subject, email, display_name, is_active, created_at, updated_at
       FROM platform_users
       WHERE id = $1`,
      [validId]
    );
    return result.rows[0] ? mapPlatformUser(result.rows[0]) : null;
  };
  return executor ? run(executor) : withPostgresTransaction({ readOnly: true }, run);
}

export async function ensurePlatformUser(
  input: { authSubject: string; email?: string | null; displayName?: string | null },
  executor?: DbExecutor
): Promise<PlatformUser> {
  const subject = normalizeAuthSubject(input.authSubject);
  const cleanEmail = typeof input.email === 'string' && input.email.trim() ? input.email.trim().toLowerCase() : null;
  const cleanDisplayName = typeof input.displayName === 'string' && input.displayName.trim() ? input.displayName.trim() : null;

  const run = async (db: DbExecutor) => {
    const result = await db.query<PlatformUserRow>(
      `INSERT INTO platform_users (id, auth_subject, email, display_name)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (auth_subject) DO UPDATE
       SET email = COALESCE(EXCLUDED.email, platform_users.email),
           display_name = COALESCE(EXCLUDED.display_name, platform_users.display_name),
           updated_at = now()
       RETURNING id, auth_subject, email, display_name, is_active, created_at, updated_at`,
      [crypto.randomUUID(), subject, cleanEmail, cleanDisplayName]
    );
    return mapPlatformUser(result.rows[0]);
  };
  return executor ? run(executor) : withPostgresTransaction({}, run);
}
