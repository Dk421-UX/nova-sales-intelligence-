import { withPostgresTransaction } from '../db/postgres/transaction.ts';
import { assertValidSlug, TenantDomainError } from '../services/tenant/types.ts';
import { buildPublicContext, PublicContext } from './types.ts';

export interface PublicWorkspaceDetails {
  context: PublicContext;
  displayName: string;
  branding: Record<string, unknown>;
  locale: string;
  timezone: string;
}

export const publicWorkspaceRepository = {
  async resolvePublicWorkspaceBySlug(slug: string): Promise<PublicWorkspaceDetails> {
    const validSlug = assertValidSlug(slug);
    return withPostgresTransaction({ readOnly: true }, async db => {
      const res = await db.query<{
        id: string;
        slug: string;
        display_name: string;
        status: string;
        public_catalog_enabled: boolean;
        branding: Record<string, unknown>;
        locale: string;
        timezone: string;
      }>(
        `SELECT o.id, o.slug, o.display_name, o.status,
                s.public_catalog_enabled, s.branding, s.locale, s.timezone
         FROM organizations o
         JOIN organization_settings s ON s.organization_id = o.id
         WHERE o.slug = $1`,
        [validSlug]
      );
      const row = res.rows[0];
      if (!row || row.status !== 'ACTIVE' || !row.public_catalog_enabled) {
        throw new TenantDomainError(404, 'PUBLIC_WORKSPACE_NOT_FOUND', 'Published organization workspace not found.');
      }
      return {
        context: buildPublicContext(row.id, row.slug),
        displayName: row.display_name,
        branding: row.branding || {},
        locale: row.locale,
        timezone: row.timezone,
      };
    });
  },

  async resolveDefaultPublicWorkspace(): Promise<PublicWorkspaceDetails> {
    const configuredSlug = process.env.PUBLIC_DEFAULT_ORGANIZATION_SLUG?.trim();
    if (configuredSlug) {
      return this.resolvePublicWorkspaceBySlug(configuredSlug);
    }

    return withPostgresTransaction({ readOnly: true }, async db => {
      const res = await db.query<{
        id: string;
        slug: string;
        display_name: string;
        branding: Record<string, unknown>;
        locale: string;
        timezone: string;
      }>(
        `SELECT o.id, o.slug, o.display_name, s.branding, s.locale, s.timezone
         FROM organizations o
         JOIN organization_settings s ON s.organization_id = o.id
         WHERE o.status = 'ACTIVE' AND s.public_catalog_enabled = true
         ORDER BY o.created_at ASC
         LIMIT 2`
      );
      if (res.rows.length !== 1) {
        throw new TenantDomainError(
          400,
          'PUBLIC_WORKSPACE_REQUIRED',
          'Organization workspace slug is required for public catalog discovery.'
        );
      }
      const row = res.rows[0];
      return {
        context: buildPublicContext(row.id, row.slug),
        displayName: row.display_name,
        branding: row.branding || {},
        locale: row.locale,
        timezone: row.timezone,
      };
    });
  },
};
