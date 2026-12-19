import { Router, Request, Response } from 'express';
import { aiService } from '../services/ai/aiService.ts';
import { z } from 'zod';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { isPostgresEnabled } from '../db/postgres/pool.ts';
import { publicWorkspaceRepository } from '../repositories/index.ts';
import { tenantDomainService } from '../services/tenantDomainService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';

export const aiRouter = Router();

const askSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().trim().min(1).max(4000)
  }).strict()).min(1).max(20),
  projectSlug: z.string().trim().max(160).optional(),
  workspaceSlug: z.string().trim().max(63).optional(),
}).strict();

aiRouter.post('/ask', rateLimit('ai', Number(process.env.AI_RATE_LIMIT || 30), 60_000), validateBody(askSchema), async (req: Request, res: Response) => {
  try {
    const { messages, projectSlug, workspaceSlug } = req.body;
    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required.' });
    }

    if (isPostgresEnabled()) {
      const requestedSlug = (typeof req.headers['x-organization-slug'] === 'string' && req.headers['x-organization-slug'].trim())
        || workspaceSlug
        || undefined;
      const workspace = requestedSlug
        ? await publicWorkspaceRepository.resolvePublicWorkspaceBySlug(requestedSlug)
        : await publicWorkspaceRepository.resolveDefaultPublicWorkspace();

      const projects = await tenantDomainService.listProjects(workspace.context, false);
      const scopedProject = projectSlug
        ? projects.find(p => p.slug === projectSlug) || null
        : null;
      const props = await tenantDomainService.listProperties(workspace.context, {
        projectId: scopedProject?.id,
        includeDrafts: false,
        limit: 10,
      });

      return res.json({
        success: true,
        answer: scopedProject
          ? `${workspace.displayName} — ${scopedProject.name}: ${props.total} published properties found.`
          : `${workspace.displayName}: ${projects.length} published projects and ${props.total} published properties available.`,
        executedTools: ['tenant_scoped_catalog_lookup'],
        verifiedData: {
          workspace: workspace.context.workspaceSlug,
          projects: projects.map(p => ({ id: p.id, slug: p.slug, name: p.name, stats: p.stats })),
          properties: props.properties.slice(0, 10),
        },
      });
    }

    const response = await aiService.askNova(messages, projectSlug);
    res.json({
      success: true,
      answer: response.text,
      executedTools: response.executedTools,
      verifiedData: response.verifiedData
    });
  } catch (err: any) {
    if (err instanceof TenantDomainError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('[AI Route Error]:', err?.message || 'Unexpected AI error');
    res.status(500).json({
      error: 'Ask Nova is currently unable to process your request. Please try again or explore properties directly on the interactive map.'
    });
  }
});
