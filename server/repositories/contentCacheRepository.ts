import crypto from 'crypto';
import type { DbExecutor } from '../db/postgres/types.ts';
import { runScopedRead, runScopedWrite, ScopeContext } from './types.ts';

export const contentCacheRepository = {
  async getCachedOfficialContent(ctx: ScopeContext, projectId: string, tx?: DbExecutor) {
    return runScopedRead(ctx, async db => {
      const res = await db.query<any>(
        `SELECT * FROM official_content_cache
         WHERE organization_id = $1 AND project_id = $2 AND status = 'ACTIVE'
         ORDER BY last_verified_at DESC LIMIT 1`,
        [ctx.organizationId, projectId]
      );
      return res.rows[0] || null;
    }, tx);
  },

  async upsertCachedOfficialContent(
    ctx: ScopeContext,
    input: {
      projectId: string;
      sourceUrl: string;
      title?: string | null;
      description?: string | null;
      amenities?: string[];
      mediaUrls?: string[];
    },
    tx?: DbExecutor
  ) {
    return runScopedWrite(ctx, async db => {
      const id = `occ_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      await db.query(
        `DELETE FROM official_content_cache WHERE organization_id = $1 AND project_id = $2`,
        [ctx.organizationId, input.projectId]
      );
      const res = await db.query<any>(
        `INSERT INTO official_content_cache (
           id, organization_id, project_id, source_url, title, description, amenities, media_urls
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
         RETURNING *`,
        [
          id,
          ctx.organizationId,
          input.projectId,
          input.sourceUrl,
          input.title ?? null,
          input.description ?? null,
          JSON.stringify(input.amenities || []),
          JSON.stringify(input.mediaUrls || []),
        ]
      );
      return res.rows[0];
    }, tx);
  },
};
