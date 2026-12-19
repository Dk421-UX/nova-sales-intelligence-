import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { campaignStudioRepository } from '../repositories/campaignStudioRepository.ts';
import { campaignIntelligenceRepository } from '../repositories/campaignIntelligenceRepository.ts';
import { campaignLifecycleService } from '../services/campaigns/campaignLifecycleService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleStudioError(res: Response, err: unknown, fallback = 'Campaign Studio operation failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Campaign Studio API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelEnum = z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'SMS_DLT', 'TELEGRAM_BOT']);
const statusEnum = z.enum([
  'DRAFT',
  'AUDIENCE_CONFIGURED',
  'CONTENT_READY',
  'VALIDATION_REQUIRED',
  'PENDING_APPROVAL',
  'APPROVED',
  'READY_FOR_EXECUTION',
  'ARCHIVED',
]);

const audienceCriteriaSchema = z.object({
  segmentId: z.string().trim().max(160).nullable().optional(),
  customerIds: z.array(z.string().trim().min(1).max(160)).max(250).optional(),
  lifecycleStages: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  cities: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  requirePurchaseHistory: z.boolean().optional(),
  usePropertyMatching: z.boolean().optional(),
  minMatchScore: z.number().finite().min(0).max(100).nullable().optional(),
}).strict();

const updatePolicySchema = z.object({
  customCampaignTypes: z.array(z.string().trim().min(2).max(60)).max(30).optional(),
  customTonePresets: z.array(z.string().trim().min(2).max(40)).max(20).optional(),
  allowSelfApproval: z.boolean().optional(),
  requireOptOutNotice: z.boolean().optional(),
  maxAudienceSize: z.number().int().min(1).max(500000).optional(),
  allowedChannels: z.array(channelEnum).min(1).max(4).optional(),
}).strict();

const createCampaignSchema = z.object({
  name: z.string().trim().min(2).max(160),
  objective: z.string().trim().min(5).max(500),
  campaignType: z.string().trim().min(2).max(80),
  description: z.string().trim().max(1000).nullable().optional(),
  primaryChannel: channelEnum,
  selectedChannels: z.array(channelEnum).min(1).max(4).optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  templateVersion: z.number().int().min(1).nullable().optional(),
  languageCode: z.enum(['en', 'ta']).optional(),
  toneStyle: z.string().trim().min(2).max(60).optional(),
  subjectTemplate: z.string().trim().max(240).nullable().optional(),
  bodyTemplate: z.string().max(4000).optional(),
  approvedFactualNotes: z.string().trim().max(2000).nullable().optional(),
  audienceConfig: audienceCriteriaSchema.optional(),
  personalizationConfig: z.record(z.string(), z.unknown()).optional(),
}).strict();

const updateCampaignSchema = createCampaignSchema.partial().extend({
  nextStatus: statusEnum.optional(),
}).strict();

const audiencePreviewSchema = z.object({
  channelType: channelEnum,
  criteria: audienceCriteriaSchema.optional(),
}).strict();

const snapshotSchema = z.object({
  criteria: audienceCriteriaSchema.optional(),
}).strict();

const personalizationPreviewSchema = z.object({
  campaignId: z.string().trim().max(160).nullable().optional(),
  customerIds: z.array(z.string().trim().min(1).max(160)).max(10).optional(),
  subjectTemplate: z.string().max(240).nullable().optional(),
  bodyTemplate: z.string().max(4000).optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
  primaryChannel: channelEnum.optional(),
}).strict();

const groqDraftSchema = z.object({
  campaignId: z.string().trim().max(160).nullable().optional(),
  action: z.enum(['DRAFT', 'REWRITE', 'TONE_VARIANT', 'SHORTEN', 'EXPAND', 'CHANNEL_ADAPT', 'TRANSLATE_TAMIL_ENGLISH', 'SUBJECT_SUGGEST']),
  campaignName: z.string().trim().max(160).optional(),
  objective: z.string().trim().max(500).optional(),
  campaignType: z.string().trim().max(80).optional(),
  channelType: channelEnum.optional(),
  toneStyle: z.string().trim().max(60).optional(),
  languageCode: z.enum(['en', 'ta']).optional(),
  existingSubject: z.string().max(240).nullable().optional(),
  existingBody: z.string().max(4000).nullable().optional(),
  approvedFactualNotes: z.string().max(2000).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
}).strict();

const createTemplateSchema = z.object({
  channelType: channelEnum,
  purpose: z.string().trim().max(80).optional(),
  name: z.string().trim().min(2).max(140),
  languageCode: z.enum(['en', 'ta']).optional(),
  subjectTemplate: z.string().trim().max(240).nullable().optional(),
  bodyTemplate: z.string().trim().min(10).max(4000),
  changeNote: z.string().trim().max(300).optional(),
}).strict();

const updateTemplateSchema = z.object({
  name: z.string().trim().min(2).max(140).optional(),
  languageCode: z.enum(['en', 'ta']).optional(),
  subjectTemplate: z.string().trim().max(240).nullable().optional(),
  bodyTemplate: z.string().trim().min(10).max(4000).optional(),
  changeNote: z.string().trim().max(300).optional(),
  isArchived: z.boolean().optional(),
}).strict();

const approvalActionSchema = z.object({
  action: z.enum(['SUBMIT', 'APPROVE', 'REJECT', 'REQUEST_CHANGES', 'WITHDRAW', 'MARK_READY', 'ARCHIVE']),
  reason: z.string().trim().max(800).nullable().optional(),
}).strict();

export const campaignStudioRouter = Router();

// Overview, catalogs & policy
campaignStudioRouter.get('/overview', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const overview = await campaignStudioRepository.getStudioOverview(req.tenantContext!);
    res.json({ success: true, ...overview });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load Campaign Studio overview.');
  }
});

campaignStudioRouter.get('/policy', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const policy = await campaignStudioRepository.getPolicy(req.tenantContext!);
    res.json({ success: true, policy });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load organization campaign policy.');
  }
});

campaignStudioRouter.patch('/policy', authenticateToken, withSaasTenant('org:manage'), validateBody(updatePolicySchema), async (req: AuthRequest, res: Response) => {
  try {
    const policy = await campaignStudioRepository.updatePolicy(req.tenantContext!, req.body);
    res.json({ success: true, policy });
  } catch (err) {
    handleStudioError(res, err, 'Failed to update organization campaign policy.');
  }
});

// Campaigns CRUD
campaignStudioRouter.get('/campaigns', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const campaigns = await campaignStudioRepository.listCampaigns(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, campaigns });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load studio campaigns.');
  }
});

campaignStudioRouter.post('/campaigns', authenticateToken, withSaasTenant('properties:write'), validateBody(createCampaignSchema), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await campaignStudioRepository.createCampaign(req.tenantContext!, req.body);
    res.status(201).json({ success: true, campaign });
  } catch (err) {
    handleStudioError(res, err, 'Failed to create campaign.');
  }
});

campaignStudioRouter.get('/campaigns/:campaignId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await campaignStudioRepository.getCampaignDetail(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...detail });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load campaign detail.');
  }
});

campaignStudioRouter.patch('/campaigns/:campaignId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateCampaignSchema), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await campaignStudioRepository.updateCampaign(req.tenantContext!, String(req.params.campaignId), req.body);
    res.json({ success: true, campaign });
  } catch (err) {
    handleStudioError(res, err, 'Failed to update campaign.');
  }
});

// Audience Builder & Immutable Snapshots
campaignStudioRouter.post('/audience/preview', authenticateToken, withSaasTenant('properties:read'), validateBody(audiencePreviewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignStudioRepository.previewAudience(req.tenantContext!, req.body);
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to preview campaign audience.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/audience-snapshot', authenticateToken, withSaasTenant('properties:write'), validateBody(snapshotSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignStudioRepository.saveAudienceSnapshot(req.tenantContext!, String(req.params.campaignId), req.body.criteria);
    res.status(201).json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to save immutable audience snapshot.');
  }
});

// Personalization Preview
campaignStudioRouter.post('/personalization/preview', authenticateToken, withSaasTenant('properties:read'), validateBody(personalizationPreviewSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignStudioRepository.previewCustomerPersonalization(req.tenantContext!, req.body);
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to render customer personalization preview.');
  }
});

// Groq Content Studio (rate-limited, never sends messages, preserves drafts on failure)
campaignStudioRouter.post(
  '/content/generate',
  rateLimit('campaign_groq', Number(process.env.AI_BI_RATE_LIMIT || 40), 60_000),
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(groqDraftSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await campaignStudioRepository.generateContentWithGroq(req.tenantContext!, req.body);
      res.json({ success: true, ...result });
    } catch (err) {
      handleStudioError(res, err, 'Failed to run Groq content studio.');
    }
  }
);

// Versioned Template Library
campaignStudioRouter.get('/templates', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const templates = await campaignStudioRepository.listVersionedTemplates(
      req.tenantContext!,
      req.query.includeArchived === 'true'
    );
    res.json({ success: true, templates });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load versioned templates.');
  }
});

campaignStudioRouter.post('/templates', authenticateToken, withSaasTenant('properties:write'), validateBody(createTemplateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const template = await campaignStudioRepository.createVersionedTemplate(req.tenantContext!, req.body);
    res.status(201).json({ success: true, template });
  } catch (err) {
    handleStudioError(res, err, 'Failed to create versioned template.');
  }
});

campaignStudioRouter.patch('/templates/:templateId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateTemplateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const template = await campaignStudioRepository.updateVersionedTemplate(req.tenantContext!, String(req.params.templateId), req.body);
    res.json({ success: true, template });
  } catch (err) {
    handleStudioError(res, err, 'Failed to update versioned template.');
  }
});

campaignStudioRouter.post('/templates/:templateId/duplicate', authenticateToken, withSaasTenant('properties:write'), validateBody(z.object({ name: z.string().trim().min(2).max(140).optional() }).strict()), async (req: AuthRequest, res: Response) => {
  try {
    const template = await campaignStudioRepository.duplicateVersionedTemplate(req.tenantContext!, String(req.params.templateId), req.body.name);
    res.status(201).json({ success: true, template });
  } catch (err) {
    handleStudioError(res, err, 'Failed to duplicate template.');
  }
});

// Deterministic Validation & Approval Workflow (NO message sending in Stage 5.5!)
campaignStudioRouter.post('/campaigns/:campaignId/validate', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignStudioRepository.validateCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to validate campaign.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/approval', authenticateToken, withSaasTenant('org:read'), validateBody(approvalActionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignStudioRepository.executeApprovalAction(req.tenantContext!, String(req.params.campaignId), req.body);
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to process campaign approval action.');
  }
});

// Stage 6.7 Phase D: Campaign Strategy, Customer-Level Explainable Personalization & Bounded Journeys
const humanDraftEditSchema = z.object({
  humanEditedBody: z.string().trim().min(5).max(4000),
}).strict();

const createJourneySchema = z.object({
  campaignId: z.string().trim().max(160).nullable().optional(),
  name: z.string().trim().min(2).max(160),
  objective: z.string().trim().min(2).max(100),
  entryCriteria: z.record(z.string(), z.unknown()).optional(),
  exitCriteria: z.record(z.string(), z.unknown()).optional(),
  maxMessagesPerCustomer: z.number().int().min(1).max(10).optional(),
  minHoursBetweenMessages: z.number().int().min(1).max(720).optional(),
  maxRetries: z.number().int().min(0).max(5).optional(),
  humanEscalationEnabled: z.boolean().optional(),
  steps: z.array(z.object({
    stepIndex: z.number().int().min(0).optional(),
    stepType: z.enum(['INITIAL_MESSAGE', 'SCHEDULED_FOLLOWUP', 'NO_RESPONSE_FOLLOWUP', 'HUMAN_ESCALATION']),
    delayHours: z.number().int().min(0).max(720),
    channelType: channelEnum,
    messagePrompt: z.string().trim().min(2).max(2000),
  }).strict()).min(1).max(10),
}).strict();

campaignStudioRouter.post('/campaigns/:campaignId/strategy', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await campaignIntelligenceRepository.generateCampaignStrategy(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to generate campaign strategy.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/personalize-customers', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = Math.max(1, Math.min(100, Number(req.body?.limit || 50)));
    const data = await campaignIntelligenceRepository.generateCustomerStrategies(req.tenantContext!, String(req.params.campaignId), limit);
    res.json({ success: true, ...data });
  } catch (err) {
    handleStudioError(res, err, 'Failed to generate individualized customer strategies.');
  }
});

campaignStudioRouter.get('/campaigns/:campaignId/customer-strategies', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const strategies = await campaignIntelligenceRepository.listCustomerStrategies(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, strategies });
  } catch (err) {
    handleStudioError(res, err, 'Failed to list customer campaign strategies.');
  }
});

campaignStudioRouter.patch('/campaigns/:campaignId/customer-strategies/:customerId', authenticateToken, withSaasTenant('properties:write'), validateBody(humanDraftEditSchema), async (req: AuthRequest, res: Response) => {
  try {
    const updated = await campaignIntelligenceRepository.updateCustomerStrategyDraft(
      req.tenantContext!,
      String(req.params.campaignId),
      String(req.params.customerId),
      req.body.humanEditedBody
    );
    res.json({ success: true, strategy: updated });
  } catch (err) {
    handleStudioError(res, err, 'Failed to update customer draft.');
  }
});

campaignStudioRouter.get('/journeys', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const journeys = await campaignIntelligenceRepository.listJourneys(req.tenantContext!);
    res.json({ success: true, journeys });
  } catch (err) {
    handleStudioError(res, err, 'Failed to load campaign journeys.');
  }
});

campaignStudioRouter.post('/journeys', authenticateToken, withSaasTenant('properties:write'), validateBody(createJourneySchema), async (req: AuthRequest, res: Response) => {
  try {
    const journey = await campaignIntelligenceRepository.createJourney(req.tenantContext!, req.body);
    res.status(201).json({ success: true, journey });
  } catch (err) {
    handleStudioError(res, err, 'Failed to create campaign journey.');
  }
});

campaignStudioRouter.post('/journeys/:journeyId/enroll', authenticateToken, withSaasTenant('properties:write'), validateBody(z.object({ customerId: z.string().trim().min(1).max(160) }).strict()), async (req: AuthRequest, res: Response) => {
  try {
    const enrollment = await campaignIntelligenceRepository.enrollCustomer(req.tenantContext!, String(req.params.journeyId), req.body.customerId);
    res.status(201).json({ success: true, enrollment });
  } catch (err) {
    handleStudioError(res, err, 'Failed to enroll customer in journey.');
  }
});

campaignStudioRouter.post('/journeys/:journeyId/tick', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await campaignIntelligenceRepository.tickJourney(
      req.tenantContext!,
      String(req.params.journeyId),
      typeof req.body?.simulatedNowIso === 'string' ? req.body.simulatedNowIso : undefined
    );
    res.json({ success: true, ...result });
  } catch (err) {
    handleStudioError(res, err, 'Failed to process journey tick.');
  }
});

// =========================================================================
// Phase 7: Complete Campaign Management Lifecycle, Safe Delete & Performance
// =========================================================================

campaignStudioRouter.post(
  '/audience-intelligence',
  authenticateToken,
  withSaasTenant('org:read'),
  validateBody(
    z.object({
      segmentRule: z.enum(['INTERESTED_IN_PROJECT', 'OVERDUE_FOLLOWUPS', 'EXISTING_BUYERS', 'REPEAT_BUYERS', 'NO_RECENT_INTERACTION']),
      channel: z.enum(['WHATSAPP', 'EMAIL', 'SMS', 'TELEGRAM', 'WEB_PUSH']),
      projectId: z.string().trim().max(160).nullable().optional(),
      inactiveDays: z.number().int().min(7).max(365).optional(),
    }).strict()
  ),
  async (req: AuthRequest, res: Response) => {
    try {
      const audience = await campaignLifecycleService.evaluateAudienceIntelligence(req.tenantContext!, req.body);
      res.json({ success: true, audience });
    } catch (err) {
      handleStudioError(res, err, 'Unable to evaluate campaign audience.');
    }
  }
);

campaignStudioRouter.get('/managed', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const campaigns = await campaignLifecycleService.listManagedCampaigns(req.tenantContext!, {
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      fromDate: typeof req.query.fromDate === 'string' ? req.query.fromDate : undefined,
      toDate: typeof req.query.toDate === 'string' ? req.query.toDate : undefined,
      includeArchived: req.query.includeArchived === 'true',
      includeDeleted: req.query.includeDeleted === 'true',
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, campaigns });
  } catch (err) {
    handleStudioError(res, err, 'Unable to load your campaigns right now.');
  }
});

campaignStudioRouter.get('/campaigns/:campaignId/performance', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const performance = await campaignLifecycleService.getCampaignPerformance(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, performance });
  } catch (err) {
    handleStudioError(res, err, 'Unable to load campaign performance.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/duplicate', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await campaignLifecycleService.duplicateCampaign(
      req.tenantContext!,
      String(req.params.campaignId),
      typeof req.body?.name === 'string' ? req.body.name : undefined
    );
    res.status(201).json({ success: true, campaign });
  } catch (err) {
    handleStudioError(res, err, 'Unable to duplicate this campaign.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/pause', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await campaignLifecycleService.pauseCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleStudioError(res, err, 'Unable to pause this campaign.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/resume', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await campaignLifecycleService.resumeCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, campaign });
  } catch (err) {
    handleStudioError(res, err, 'Unable to resume this campaign.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/archive', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await campaignLifecycleService.archiveCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...result });
  } catch (err) {
    handleStudioError(res, err, 'Unable to archive this campaign.');
  }
});

campaignStudioRouter.post('/campaigns/:campaignId/restore', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await campaignLifecycleService.restoreCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, campaign });
  } catch (err) {
    handleStudioError(res, err, 'Unable to restore this campaign.');
  }
});

campaignStudioRouter.delete('/campaigns/:campaignId', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() ? req.body.reason.trim() : 'Deleted from Campaign Manager';
    const result = await campaignLifecycleService.safeDeleteCampaign(req.tenantContext!, String(req.params.campaignId), reason);
    res.json({ success: true, ...result });
  } catch (err) {
    handleStudioError(res, err, 'Unable to delete this campaign.');
  }
});
