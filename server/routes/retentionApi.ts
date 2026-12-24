import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import { retentionRepository } from '../repositories/retentionRepository.ts';
import { campaignAutomationService } from '../services/intelligence/campaignAutomationService.ts';
import { customerEngagementEngine } from '../services/intelligence/customerEngagementEngine.ts';
import { explainableRetentionEngine } from '../services/intelligence/explainableRetentionEngine.ts';
import { phase2RetentionService } from '../services/retention/phase2RetentionService.ts';
import type { HistoricalRelationshipCohort, Phase2LifecycleClass } from '../services/retention/phase2LifecycleEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleRetentionError(res: Response, err: unknown, fallback = 'Customer retention request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Retention API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const segmentConditionSchema = z.object({
  field: z.enum([
    'lifecycle_stage',
    'city',
    'has_purchases',
    'min_purchases',
    'project_name',
    'has_enquiries',
    'unresolved_enquiry',
    'missing_contact',
    'inactive_days_gt',
    'customer_status',
    'verification_status',
  ]),
  operator: z.enum(['eq', 'neq', 'contains', 'gte', 'lte', 'is_true', 'is_false']),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
}).strict();

const updateConfigSchema = z.object({
  industryAdapter: z.enum(['universal', 'real_estate']).optional(),
  inactivityDays: z.number().int().min(7).max(730).optional(),
  followupCategories: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  stages: z.array(z.object({
    key: z.string().trim().min(1).max(60),
    label: z.string().trim().min(1).max(100),
    description: z.string().trim().max(300),
    order: z.number().int().min(1).max(50),
  }).strict()).max(20).optional(),
}).strict();

const manualLifecycleSchema = z.object({
  toStage: z.string().trim().min(1).max(60),
  reason: z.string().trim().min(2).max(500),
  evidence: z.record(z.string(), z.unknown()).optional(),
}).strict();

const logActivitySchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  activityType: z.string().trim().min(2).max(60),
  title: z.string().trim().min(2).max(200),
  details: z.record(z.string(), z.unknown()).optional(),
  source: z.string().trim().max(60).optional(),
  dedupeKey: z.string().trim().max(200).optional(),
  occurredAt: z.string().trim().max(64).optional(),
}).strict();

const previewSegmentSchema = z.object({
  logicOperator: z.enum(['AND', 'OR']).default('AND'),
  conditions: z.array(segmentConditionSchema).max(20),
}).strict();

const createSegmentSchema = z.object({
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(400).optional(),
  logicOperator: z.enum(['AND', 'OR']).default('AND'),
  conditions: z.array(segmentConditionSchema).max(20),
}).strict();

const updateSegmentSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(400).optional(),
  logicOperator: z.enum(['AND', 'OR']).optional(),
  conditions: z.array(segmentConditionSchema).max(20).optional(),
}).strict();

const updateRecSchema = z.object({
  status: z.enum(['OPEN', 'ACTIONED', 'DISMISSED']),
}).strict();

const createFollowupSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  assignedToUserId: z.string().trim().max(160).nullable().optional(),
  category: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(2).max(200),
  notes: z.string().max(2000).optional(),
  dueAt: z.string().trim().min(8).max(64),
  idempotencyKey: z.string().trim().min(4).max(200).optional(),
}).strict();

const updateFollowupSchema = z.object({
  status: z.enum(['PENDING', 'COMPLETED', 'CANCELLED']).optional(),
  dueAt: z.string().trim().min(8).max(64).optional(),
  notes: z.string().max(2000).optional(),
  title: z.string().trim().min(2).max(200).optional(),
}).strict();

const recordInboundReplySchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  channel: z.enum(['EMAIL', 'WHATSAPP', 'SMS', 'TELEGRAM', 'WEB_PUSH', 'PORTAL', 'PHONE']),
  messageText: z.string().trim().min(1).max(4000),
  providerMessageId: z.string().trim().max(200).nullable().optional(),
  assignedToUserId: z.string().trim().max(160).nullable().optional(),
}).strict();

const reviewReplySchema = z.object({
  status: z.enum(['CONFIRMED', 'OVERRIDDEN']),
  reviewedIntent: z.enum([
    'INTERESTED',
    'NOT_INTERESTED',
    'WANTS_MORE_INFO',
    'REQUESTS_CALLBACK',
    'NEEDS_TIME_TO_DECIDE',
    'COMPLAINT',
    'WANTS_MEETING',
    'UNCERTAIN',
  ]).optional(),
}).strict();

const createAutomationSchema = z.object({
  name: z.string().trim().min(2).max(140),
  description: z.string().trim().max(500).nullable().optional(),
  triggerType: z.enum([
    'INACTIVE_CUSTOMER',
    'POST_PURCHASE_FOLLOWUP',
    'APPOINTMENT_REMINDER',
    'UNRESOLVED_FOLLOWUP',
    'LIFECYCLE_TRANSITION',
    'REPEAT_PURCHASE_OPPORTUNITY',
    'BEHAVIOUR_REPLY_TRIGGERED',
  ]),
  triggerConfig: z.record(z.string(), z.unknown()).optional(),
  channels: z.array(z.enum(['PERSONAL_SPACE', 'WEB_PUSH', 'TELEGRAM', 'EMAIL', 'WHATSAPP', 'SMS'])).min(1).max(6).optional(),
  routingMode: z.enum(['EXPLICIT', 'AUTO_LOWEST_COST']).optional(),
  approvalMode: z.enum(['REVIEW_BEFORE_SEND', 'AUTO_SEND_ELIGIBLE']).optional(),
  messageTitle: z.string().trim().min(2).max(200),
  messageTemplate: z.string().trim().min(4).max(4000),
  destinationUrl: z.string().trim().max(600).nullable().optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  activateImmediately: z.boolean().optional(),
}).strict();

export const retentionRouter = Router();

retentionRouter.get('/dashboard', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const dashboard = await retentionRepository.getRetentionDashboard(req.tenantContext!);
    res.json({ success: true, dashboard });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load customer retention dashboard.');
  }
});

// Phase 2: Scalable SQL-backed Lifecycle & Historical Cohort Summary (zero full-table JS scan)
retentionRouter.get('/phase2/summary', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await phase2RetentionService.getSqlRetentionSummary(req.tenantContext!);
    res.json({ success: true, summary });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load Phase 2 retention summary.');
  }
});

// Phase 2: SQL-Paginated Needs-Attention & Explainable Retention Queue
retentionRouter.get('/phase2/attention-queue', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 25;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const lifecycle = req.query.lifecycle ? (String(req.query.lifecycle) as Phase2LifecycleClass) : undefined;
    const cohort = req.query.cohort ? (String(req.query.cohort) as HistoricalRelationshipCohort) : undefined;
    const onlyNeedsAttention = req.query.onlyNeedsAttention === 'true';
    const queue = await phase2RetentionService.getPaginatedAttentionQueue(req.tenantContext!, {
      limit,
      offset,
      lifecycle,
      cohort,
      onlyNeedsAttention,
    });
    res.json({ success: true, ...queue });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load Phase 2 attention queue.');
  }
});

retentionRouter.get('/config', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const config = await retentionRepository.getLifecycleConfig(req.tenantContext!);
    res.json({ success: true, config });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load lifecycle configuration.');
  }
});

retentionRouter.patch('/config', authenticateToken, withSaasTenant('org:manage'), validateBody(updateConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const config = await retentionRepository.updateLifecycleConfig(req.tenantContext!, req.body);
    res.json({ success: true, config });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to update lifecycle configuration.');
  }
});

retentionRouter.post('/refresh', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await retentionRepository.refreshRetentionIntelligence(req.tenantContext!);
    res.json({ success: true, summary });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to refresh customer retention insights.');
  }
});

retentionRouter.post('/customers/:customerId/lifecycle', authenticateToken, withSaasTenant('properties:write'), validateBody(manualLifecycleSchema), async (req: AuthRequest, res: Response) => {
  try {
    const event = await retentionRepository.updateCustomerLifecycleManual(req.tenantContext!, String(req.params.customerId), req.body);
    res.status(201).json({ success: true, event });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to record lifecycle update.');
  }
});

retentionRouter.get('/activities', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const activities = await retentionRepository.listActivities(req.tenantContext!, {
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, activities });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load customer activity history.');
  }
});

retentionRouter.post('/activities', authenticateToken, withSaasTenant('properties:write'), validateBody(logActivitySchema), async (req: AuthRequest, res: Response) => {
  try {
    const activity = await retentionRepository.logActivity(req.tenantContext!, req.body);
    res.status(201).json({ success: true, activity });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to log customer activity.');
  }
});

retentionRouter.post('/segments/preview', authenticateToken, withSaasTenant('org:read'), validateBody(previewSegmentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await retentionRepository.previewSegment(req.tenantContext!, req.body);
    res.json({ success: true, preview });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to preview customer segment.');
  }
});

retentionRouter.get('/segments', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const segments = await retentionRepository.listSegments(req.tenantContext!);
    res.json({ success: true, segments });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to list customer segments.');
  }
});

retentionRouter.post('/segments', authenticateToken, withSaasTenant('properties:write'), validateBody(createSegmentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const segment = await retentionRepository.createSegment(req.tenantContext!, req.body);
    res.status(201).json({ success: true, segment });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to save customer segment.');
  }
});

retentionRouter.patch('/segments/:segmentId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateSegmentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const segment = await retentionRepository.updateSegment(req.tenantContext!, String(req.params.segmentId), req.body);
    res.json({ success: true, segment });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to update customer segment.');
  }
});

retentionRouter.delete('/segments/:segmentId', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    await retentionRepository.deleteSegment(req.tenantContext!, String(req.params.segmentId));
    res.json({ success: true });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to delete customer segment.');
  }
});

retentionRouter.get('/segments/:segmentId/members', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await retentionRepository.evaluateSavedSegmentMembers(req.tenantContext!, String(req.params.segmentId));
    res.json({ success: true, ...data });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to evaluate segment members.');
  }
});

retentionRouter.get('/recommendations', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const recommendations = await retentionRepository.listRecommendations(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, recommendations });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load retention recommendations.');
  }
});

retentionRouter.patch('/recommendations/:recId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateRecSchema), async (req: AuthRequest, res: Response) => {
  try {
    const recommendation = await retentionRepository.updateRecommendationStatus(req.tenantContext!, String(req.params.recId), req.body.status);
    res.json({ success: true, recommendation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to update recommendation status.');
  }
});

retentionRouter.get('/followups', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const followups = await retentionRepository.listFollowups(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, followups });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load follow-ups.');
  }
});

retentionRouter.post('/followups', authenticateToken, withSaasTenant('properties:write'), validateBody(createFollowupSchema), async (req: AuthRequest, res: Response) => {
  try {
    const followup = await retentionRepository.createFollowup(req.tenantContext!, req.body);
    if (!followup.idempotentReplay && req.tenantContext?.organizationId) {
      import('../services/intelligence/universalBusinessInsightsService.ts')
        .then(m => m.invalidateBusinessPulseCache(req.tenantContext!.organizationId))
        .catch(() => {});
      import('../services/notifications/notificationIntelligenceService.ts')
        .then(m =>
          m.notificationIntelligenceService.emitNotification(req.tenantContext!, {
            audienceType: 'STAFF',
            eventType: 'NEW_FOLLOWUP',
            priority: 'RELEVANT',
            title: `New Follow-up Scheduled`,
            body: `${(followup as any).title || req.body?.title || 'Follow-up task'} due ${(followup as any).due_at || req.body?.dueAt || 'soon'}.`,
            deepLink: `/workspaces/${req.tenantContext!.organizationId}/customers`,
          })
        )
        .catch(() => {});
    }
    res.status(followup.idempotentReplay ? 200 : 201).json({ success: true, followup, idempotentReplay: Boolean(followup.idempotentReplay) });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to create follow-up.');
  }
});

retentionRouter.patch('/followups/:followupId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateFollowupSchema), async (req: AuthRequest, res: Response) => {
  try {
    const followup = await retentionRepository.updateFollowup(req.tenantContext!, String(req.params.followupId), req.body);
    res.json({ success: true, followup });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to update follow-up.');
  }
});

// =========================================================================
// Stage 3C — Real-Time Customer Engagement & Conversation Understanding
// =========================================================================

retentionRouter.post('/engagement/replies', authenticateToken, withSaasTenant('properties:write'), validateBody(recordInboundReplySchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await customerEngagementEngine.recordInboundCustomerReply(req.tenantContext!, req.body);
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to record and classify customer reply.');
  }
});

retentionRouter.post('/engagement/replies/:classificationId/review', authenticateToken, withSaasTenant('properties:write'), validateBody(reviewReplySchema), async (req: AuthRequest, res: Response) => {
  try {
    const record = await customerEngagementEngine.reviewReplyClassification(
      req.tenantContext!,
      String(req.params.classificationId),
      req.body
    );
    res.json({ success: true, record });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to save human review for reply classification.');
  }
});

retentionRouter.get('/engagement/summary', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await customerEngagementEngine.listEngagementSummary(req.tenantContext!, {
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, summary });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load customer engagement summary.');
  }
});

// =========================================================================
// Stage 3D — Explainable AI Retention Intelligence
// =========================================================================

retentionRouter.get('/explain', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const intelligence = await explainableRetentionEngine.assessWorkspace(req.tenantContext!, { limit });
    res.json({ success: true, intelligence });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to compute explainable retention intelligence.');
  }
});

retentionRouter.get('/explain/:customerId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const assessment = await explainableRetentionEngine.assessCustomer(req.tenantContext!, String(req.params.customerId));
    res.json({ success: true, assessment });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to compute customer retention assessment.');
  }
});

// =========================================================================
// Stage 3E — Intelligent Campaign Automation
// =========================================================================

retentionRouter.get('/automations', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const automations = await campaignAutomationService.listAutomations(req.tenantContext!);
    res.json({ success: true, automations });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load campaign automations.');
  }
});

retentionRouter.post('/automations', authenticateToken, withSaasTenant('properties:write'), validateBody(createAutomationSchema), async (req: AuthRequest, res: Response) => {
  try {
    const automation = await campaignAutomationService.createAutomation(req.tenantContext!, req.body);
    res.status(201).json({ success: true, automation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to create campaign automation.');
  }
});

retentionRouter.post('/automations/:ruleId/pause', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const automation = await campaignAutomationService.pauseAutomation(req.tenantContext!, String(req.params.ruleId));
    res.json({ success: true, automation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to pause campaign automation.');
  }
});

retentionRouter.post('/automations/:ruleId/resume', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const automation = await campaignAutomationService.resumeAutomation(req.tenantContext!, String(req.params.ruleId));
    res.json({ success: true, automation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to resume campaign automation.');
  }
});

retentionRouter.post('/automations/:ruleId/cancel', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const automation = await campaignAutomationService.cancelAutomation(req.tenantContext!, String(req.params.ruleId));
    res.json({ success: true, automation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to cancel campaign automation.');
  }
});

retentionRouter.post('/automations/:ruleId/evaluate', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const evaluation = await campaignAutomationService.evaluateAutomationRule(req.tenantContext!, String(req.params.ruleId));
    res.json({ success: true, evaluation });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to evaluate campaign automation.');
  }
});

retentionRouter.get('/automations/:ruleId/history', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const history = await campaignAutomationService.getAutomationHistory(req.tenantContext!, String(req.params.ruleId), limit);
    res.json({ success: true, history });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to load campaign automation history.');
  }
});

retentionRouter.post('/automations/runs/:runId/approve', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const run = await campaignAutomationService.approvePendingRun(req.tenantContext!, String(req.params.runId));
    res.json({ success: true, run });
  } catch (err) {
    handleRetentionError(res, err, 'Failed to approve automation run.');
  }
});
