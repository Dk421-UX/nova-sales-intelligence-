import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { aiBiRepository } from '../repositories/aiBiRepository.ts';
import { getUnifiedBusinessAnalytics } from '../services/analytics/unifiedAnalyticsService.ts';
import { generateNextBestActions } from '../services/intelligence/nextBestActionEngine.ts';
import { hasRequiredPermissions } from '../services/aiBi/unifiedTools.ts';
import { PermissionKey, TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleAiBiError(res: Response, err: unknown, fallback = 'AI Business Intelligence request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[AI BI API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const askBiSchema = z.object({
  question: z.string().trim().min(2).max(2000),
  conversationId: z.string().trim().max(120).nullable().optional(),
  context: z.object({
    customerId: z.string().trim().max(160).nullable().optional(),
    projectId: z.string().trim().max(160).nullable().optional(),
    propertyIds: z.array(z.string().trim().min(1).max(160)).max(5).optional(),
  }).strict().optional(),
}).strict();

const permissionEnum = z.enum([
  'org:read',
  'org:manage',
  'members:read',
  'members:manage',
  'roles:read',
  'roles:manage',
  'projects:read',
  'projects:write',
  'properties:read',
  'properties:write',
  'imports:apply',
  'drafts:publish',
  'audit:read',
]);

const updateAiConfigSchema = z.object({
  providerType: z.enum(['deterministic_only', 'openai_compatible', 'ollama', 'lm_studio', 'groq']).optional(),
  endpointUrl: z.string().trim().max(400).nullable().optional(),
  modelName: z.string().trim().max(120).nullable().optional(),
  externalAiEnabled: z.boolean().optional(),
  maxContextChars: z.number().int().min(1000).max(32000).optional(),
  timeoutMs: z.number().int().min(2000).max(60000).optional(),
  piiPolicy: z.enum(['MASK_BEFORE_EXTERNAL_AI', 'BLOCK_EXTERNAL_IF_PII', 'ALLOW_STANDARD_REDACTION']).optional(),
  enabledModules: z.object({
    dataIntelligence: z.boolean().optional(),
    customerIntelligence: z.boolean().optional(),
    realEstateIntelligence: z.boolean().optional(),
    campaignStudio: z.boolean().optional(),
    communicationExecution: z.boolean().optional(),
    businessAnalytics: z.boolean().optional(),
    nextBestActions: z.boolean().optional(),
  }).strict().optional(),
  aiDataPolicy: z.object({
    allowKnowledgeDocs: z.boolean().optional(),
    allowCrossModuleQueries: z.boolean().optional(),
    requireEvidenceCitations: z.boolean().optional(),
  }).strict().optional(),
  aiFeaturePermissions: z.object({
    askAssistantMinPermission: permissionEnum.optional(),
    analyticsMinPermission: permissionEnum.optional(),
    recommendationsMinPermission: permissionEnum.optional(),
  }).strict().optional(),
  recommendationPolicy: z.object({
    enabled: z.boolean().optional(),
    maxRecommendations: z.number().int().min(1).max(50).optional(),
    includeDataQuality: z.boolean().optional(),
    includeFollowups: z.boolean().optional(),
    includePropertyMatches: z.boolean().optional(),
    includeCampaignConsent: z.boolean().optional(),
    includeFailedComms: z.boolean().optional(),
  }).strict().optional(),
  defaultDashboardConfig: z.object({
    defaultSubTab: z.enum(['ASK', 'ANALYTICS', 'RECOMMENDATIONS', 'INSIGHTS', 'DOCUMENTS', 'HISTORY', 'SETTINGS']).optional(),
    showUnavailableMetrics: z.boolean().optional(),
  }).strict().optional(),
}).strict();

const createDocSchema = z.object({
  title: z.string().trim().min(2).max(160),
  sourceType: z.enum(['COMPANY_DOC', 'PROJECT_NOTE', 'POLICY', 'FAQ']).optional(),
  sourceRef: z.string().trim().max(200).optional(),
  contentText: z.string().trim().min(10).max(40000),
}).strict();

export const aiBiRouter = Router();

aiBiRouter.get('/config', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const config = await aiBiRepository.getAiSettings(req.tenantContext!);
    res.json({ success: true, config });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load AI settings.');
  }
});

aiBiRouter.patch('/config', authenticateToken, withSaasTenant('org:manage'), validateBody(updateAiConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const config = await aiBiRepository.updateAiSettings(req.tenantContext!, req.body);
    res.json({ success: true, config });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to update AI settings.');
  }
});

aiBiRouter.post(
  '/ask',
  rateLimit('ai_bi', Number(process.env.AI_BI_RATE_LIMIT || 40), 60_000),
  authenticateToken,
  withSaasTenant('org:read'),
  validateBody(askBiSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const cfg = await aiBiRepository.getAiSettings(req.tenantContext!);
      const minPerm = (cfg.aiFeaturePermissions?.askAssistantMinPermission || 'org:read') as PermissionKey;
      const permCheck = hasRequiredPermissions(req.tenantContext!, [minPerm]);
      if (!permCheck.allowed) {
        return res.status(403).json({ error: `AI Assistant requires '${minPerm}' permission in this organization.`, code: 'PERMISSION_DENIED' });
      }
      const data = await aiBiRepository.askAndPersist(req.tenantContext!, {
        question: req.body.question,
        conversationId: req.body.conversationId || null,
        context: req.body.context,
      });
      res.json({ success: true, conversationId: data.conversationId, ...data.result });
    } catch (err) {
      handleAiBiError(res, err, 'Unable to answer business question.');
    }
  }
);

aiBiRouter.get('/analytics', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const cfg = await aiBiRepository.getAiSettings(req.tenantContext!);
    if (cfg.enabledModules?.businessAnalytics === false) {
      return res.status(403).json({ error: 'Unified Business Analytics is disabled in organization configuration.', code: 'MODULE_DISABLED' });
    }
    const minPerm = (cfg.aiFeaturePermissions?.analyticsMinPermission || 'org:read') as PermissionKey;
    const permCheck = hasRequiredPermissions(req.tenantContext!, [minPerm]);
    if (!permCheck.allowed) {
      return res.status(403).json({ error: `Business Analytics requires '${minPerm}' permission in this organization.`, code: 'PERMISSION_DENIED' });
    }
    const analytics = await getUnifiedBusinessAnalytics(req.tenantContext!);
    res.json({ success: true, analytics });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load unified business analytics.');
  }
});

aiBiRouter.get('/recommendations', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const cfg = await aiBiRepository.getAiSettings(req.tenantContext!);
    if (cfg.enabledModules?.nextBestActions === false) {
      return res.status(403).json({ error: 'Next Best Actions is disabled in organization configuration.', code: 'MODULE_DISABLED' });
    }
    const minPerm = (cfg.aiFeaturePermissions?.recommendationsMinPermission || 'org:read') as PermissionKey;
    const permCheck = hasRequiredPermissions(req.tenantContext!, [minPerm]);
    if (!permCheck.allowed) {
      return res.status(403).json({ error: `Next Best Actions requires '${minPerm}' permission in this organization.`, code: 'PERMISSION_DENIED' });
    }
    const data = await generateNextBestActions(req.tenantContext!, cfg.recommendationPolicy);
    res.json({ success: true, ...data });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to generate next best actions.');
  }
});

aiBiRouter.get('/insights', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await aiBiRepository.getExecutiveBusinessInsights(req.tenantContext!);
    res.json({ success: true, ...data });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load business insights.');
  }
});

aiBiRouter.get('/conversations', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const conversations = await aiBiRepository.listUserConversations(req.tenantContext!);
    res.json({ success: true, conversations });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load conversation history.');
  }
});

aiBiRouter.get('/conversations/:conversationId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await aiBiRepository.getUserConversation(req.tenantContext!, String(req.params.conversationId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load conversation.');
  }
});

aiBiRouter.delete('/conversations/:conversationId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    await aiBiRepository.deleteUserConversation(req.tenantContext!, String(req.params.conversationId));
    res.json({ success: true });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to delete conversation.');
  }
});

aiBiRouter.get('/documents', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const documents = await aiBiRepository.listKnowledgeDocuments(req.tenantContext!);
    res.json({ success: true, documents });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to load knowledge documents.');
  }
});

aiBiRouter.post('/documents', authenticateToken, withSaasTenant('properties:write'), validateBody(createDocSchema), async (req: AuthRequest, res: Response) => {
  try {
    const document = await aiBiRepository.createKnowledgeDocument(req.tenantContext!, req.body);
    res.status(201).json({ success: true, document });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to index knowledge document.');
  }
});

aiBiRouter.delete('/documents/:docId', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    await aiBiRepository.deleteKnowledgeDocument(req.tenantContext!, String(req.params.docId));
    res.json({ success: true });
  } catch (err) {
    handleAiBiError(res, err, 'Failed to remove knowledge document.');
  }
});
