/**
 * Controlled One-Time NOVA Life Space Administrator Provisioning Script
 *
 * Never hardcodes credentials in Git or source files.
 * Supply credentials via process environment variables only:
 *   NOVA_ADMIN_EMAIL=...
 *   NOVA_ADMIN_NAME="NOVA Administrator"
 *   NOVA_ADMIN_TEMP_PASSWORD=...
 *
 * Behavior:
 *  - Inspects whether the NOVA organization (slug = 'nova') already exists.
 *  - Never creates a duplicate NOVA organization.
 *  - Never overwrites an existing administrator account.
 *  - Sets must_change_password = true so the administrator MUST set a new password on first login.
 */
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { getDb } from '../server/db/database.ts';
import { runMigrations as runSqliteMigrations } from '../server/db/migrations.ts';
import { closePostgresPool, isPostgresEnabled, withPostgresTransaction } from '../server/db/postgres/index.ts';
import { seedDefaultRolesForOrganization } from '../server/services/tenant/roleService.ts';
import { DEFAULT_ENABLED_MODULES } from '../server/services/tenant/saasAuthService.ts';

async function provisionNovaAdmin() {
  const email = (process.env.NOVA_ADMIN_EMAIL || '').trim().toLowerCase();
  const displayName = (process.env.NOVA_ADMIN_NAME || 'NOVA Administrator').trim();
  const tempPassword = process.env.NOVA_ADMIN_TEMP_PASSWORD || '';
  const issueReset = process.env.NOVA_ADMIN_ISSUE_RESET === 'true';

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    throw new Error('NOVA_ADMIN_EMAIL must be provided as a valid email address via environment variable.');
  }
  if (!issueReset && (!tempPassword || tempPassword.length < 8)) {
    throw new Error('NOVA_ADMIN_TEMP_PASSWORD must be provided (minimum 8 characters) via environment variable.');
  }

  const passwordHash = tempPassword ? bcrypt.hashSync(tempPassword, 10) : '';

  if (isPostgresEnabled()) {
    try {
      const result = await withPostgresTransaction({}, async db => {
        // 1. Inspect existing NOVA organization (never duplicate)
        let orgRow = (await db.query<any>(`SELECT id, slug, display_name FROM organizations WHERE slug = 'nova' LIMIT 1`)).rows[0];
        let orgCreated = false;
        if (!orgRow) {
          const orgId = crypto.randomUUID();
          orgRow = (
            await db.query<any>(
              `INSERT INTO organizations (id, slug, display_name, status)
               VALUES ($1, 'nova', 'NOVA Life Space', 'ACTIVE')
               RETURNING id, slug, display_name`,
              [orgId]
            )
          ).rows[0];
          await db.query(
            `INSERT INTO organization_settings (
               organization_id, branding, public_catalog_enabled, locale, timezone,
               business_category, business_email, country, enabled_modules, custom_config
             ) VALUES ($1, $2::jsonb, false, 'en-IN', 'Asia/Kolkata', 'real_estate', $3, 'India', $4::jsonb, '{}'::jsonb)
             ON CONFLICT (organization_id) DO NOTHING`,
            [
              orgId,
              JSON.stringify({ brandName: 'NOVA Life Space', tagline: 'Verified Plots, Villas & Apartments' }),
              email,
              JSON.stringify(DEFAULT_ENABLED_MODULES),
            ]
          );
          orgCreated = true;
        }

        const roleIds = await seedDefaultRolesForOrganization(orgRow.id, db);
        const ownerRoleId = roleIds.get('OWNER');
        if (!ownerRoleId) throw new Error('Unable to resolve OWNER role for NOVA organization.');

        // 2. Inspect existing user by email (never overwrite existing account)
        const existingUser = (
          await db.query<any>(`SELECT id, email, is_active FROM platform_users WHERE LOWER(email) = LOWER($1) LIMIT 1`, [email])
        ).rows[0];

        if (existingUser) {
          const existingMem = (
            await db.query<any>(
              `SELECT id, status FROM organization_memberships WHERE organization_id = $1 AND user_id = $2 LIMIT 1`,
              [orgRow.id, existingUser.id]
            )
          ).rows[0];
          if (issueReset) {
            const rawToken = crypto.randomBytes(24).toString('hex');
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
            const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
            await db.query(
              `UPDATE platform_users
               SET password_reset_token_hash = $2,
                   password_reset_expires_at = $3,
                   must_change_password = true,
                   updated_at = now()
               WHERE id = $1`,
              [existingUser.id, tokenHash, expiresAt]
            );
            return {
              mode: 'postgres',
              organizationId: orgRow.id,
              organizationCreated: orgCreated,
              adminCreated: false,
              membershipStatus: existingMem?.status || 'NONE',
              resetIssued: true,
              resetExpiresAt: expiresAt,
              // Operator-only single-use token (only printed when explicitly requested via NOVA_ADMIN_ISSUE_RESET=true)
              oneTimeResetToken: rawToken,
              message: 'Issued a single-use 30-minute password reset token for existing NOVA administrator without overwriting password.',
            };
          }
          return {
            mode: 'postgres',
            organizationId: orgRow.id,
            organizationCreated: orgCreated,
            adminCreated: false,
            membershipStatus: existingMem?.status || 'NONE',
            message: 'Administrator email already exists; existing account was preserved without overwriting.',
          };
        }

        if (issueReset) {
          throw new Error('NOVA_ADMIN_ISSUE_RESET=true requires an existing administrator account matching NOVA_ADMIN_EMAIL.');
        }

        const userId = crypto.randomUUID();
        await db.query(
          `INSERT INTO platform_users (
             id, auth_subject, email, display_name, password_hash,
             email_verified, must_change_password, is_active
           ) VALUES ($1::uuid, $2::text, $3, $4, $5, true, true, true)`,
          [userId, userId, email, displayName, passwordHash]
        );

        const memId = crypto.randomUUID();
        await db.query(
          `INSERT INTO organization_memberships (id, organization_id, user_id, status, invited_by, joined_at, version)
           VALUES ($1, $2, $3, 'ACTIVE', $3, now(), 1)`,
          [memId, orgRow.id, userId]
        );
        await db.query(
          `INSERT INTO membership_roles (organization_id, membership_id, role_id, assigned_by)
           VALUES ($1, $2, $3, $4)`,
          [orgRow.id, memId, ownerRoleId, userId]
        );

        return {
          mode: 'postgres',
          organizationId: orgRow.id,
          organizationCreated: orgCreated,
          adminCreated: true,
          mustChangePassword: true,
          message: 'NOVA initial administrator provisioned with first-login password change enforced.',
        };
      });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      await closePostgresPool();
    }
    return;
  }

  // SQLite local controlled provisioning
  const db = getDb();
  runSqliteMigrations(db);
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    let org = db.prepare(`SELECT id, slug FROM saas_organizations WHERE slug = 'nova' LIMIT 1`).get() as any;
    let orgCreated = false;
    if (!org) {
      const novaId = '00000000-0000-4000-8000-000000000001';
      db.prepare(`INSERT INTO saas_organizations (id, slug, display_name, status, created_at, updated_at) VALUES (?, 'nova', 'NOVA Life Space', 'ACTIVE', ?, ?)`)
        .run(novaId, now, now);
      db.prepare(
        `INSERT INTO saas_organization_settings (
           organization_id, branding, public_catalog_enabled, business_category, business_email, country, enabled_modules, custom_config, created_at, updated_at
         ) VALUES (?, ?, 0, 'real_estate', ?, 'India', ?, '{}', ?, ?)`
      ).run(novaId, JSON.stringify({ brandName: 'NOVA Life Space' }), email, JSON.stringify(DEFAULT_ENABLED_MODULES), now, now);
      org = { id: novaId, slug: 'nova' };
      orgCreated = true;
    }

    const existingUser = db.prepare(`SELECT id FROM saas_users WHERE LOWER(email) = LOWER(?) LIMIT 1`).get(email) as any;
    if (existingUser) {
      const existingMem = db.prepare(`SELECT status FROM saas_memberships WHERE organization_id = ? AND user_id = ? LIMIT 1`).get(org.id, existingUser.id) as any;
      if (issueReset) {
        const rawToken = crypto.randomBytes(24).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
        const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        db.prepare(
          `UPDATE saas_users
           SET password_reset_token_hash = ?, password_reset_expires_at = ?, must_change_password = 1, updated_at = ?
           WHERE id = ?`
        ).run(tokenHash, expiresAt, now, existingUser.id);
        return {
          mode: 'sqlite',
          organizationId: org.id,
          organizationCreated: orgCreated,
          adminCreated: false,
          membershipStatus: existingMem?.status || 'NONE',
          resetIssued: true,
          resetExpiresAt: expiresAt,
          oneTimeResetToken: rawToken,
          message: 'Issued a single-use 30-minute password reset token for existing NOVA administrator without overwriting password.',
        };
      }
      return {
        mode: 'sqlite',
        organizationId: org.id,
        organizationCreated: orgCreated,
        adminCreated: false,
        membershipStatus: existingMem?.status || 'NONE',
        message: 'Administrator email already exists; existing account was preserved without overwriting.',
      };
    }

    if (issueReset) {
      throw new Error('NOVA_ADMIN_ISSUE_RESET=true requires an existing administrator account matching NOVA_ADMIN_EMAIL.');
    }

    const userId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO saas_users (id, auth_subject, email, display_name, password_hash, email_verified, must_change_password, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, 1, ?, ?)`
    ).run(userId, userId, email, displayName, passwordHash, now, now);

    db.prepare(
      `INSERT INTO saas_memberships (id, organization_id, user_id, status, role_keys, permissions, invited_by, joined_at, version, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', '["OWNER","ADMIN"]', '["org:read","org:manage","members:read","members:manage","roles:manage","projects:read","projects:write","properties:read","properties:write","imports:manage","publish:execute","audit:read","enquiries:read"]', ?, ?, 1, ?, ?)`
    ).run(crypto.randomUUID(), org.id, userId, userId, now, now, now);

    return {
      mode: 'sqlite',
      organizationId: org.id,
      organizationCreated: orgCreated,
      adminCreated: true,
      mustChangePassword: true,
      message: 'NOVA initial administrator provisioned with first-login password change enforced.',
    };
  });

  console.log(JSON.stringify(tx(), null, 2));
}

provisionNovaAdmin().catch(err => {
  console.error('[NOVA Provisioning Failed]:', err instanceof Error ? err.message : err);
  process.exit(1);
});
