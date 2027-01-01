import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { communicationRepository } from '../repositories/communicationRepository.ts';
import { SUPPORTED_TEMPLATE_VARIABLES } from '../services/communications/templateRegistry.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleCommError(res: Response, err: unknown, fallback = 'Communication operation failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Communications API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const channelSchema = z.object({
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP']),
  displayLabel: z.string().trim().min(2).max(120).optional(),
  providerName: z.string().trim().min(2).max(80).optional(),
  senderIdentifier: z.string().trim().max(160).nullable().optional(),
  businessAccountId: z.string().trim().max(160).nullable().optional(),
  isEnabled: z.boolean().optional(),
}).strict();

const consentSchema = z.object({
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP']),
  consentStatus: z.enum(['OPTED_IN', 'OPTED_OUT', 'UNSPECIFIED']),
  consentSource: z.string().trim().max(80).optional(),
  consentNotes: z.string().trim().max(400).nullable().optional(),
}).strict();

const templateSchema = z.object({
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'BULK_UPDATE', 'SMS_DLT']),
  purpose: z.enum([
    'RELATIONSHIP_MAINTENANCE',
    'NEW_PROJECT_ANNOUNCEMENT',
    'PROJECT_UPDATE',
    'ENQUIRY_FOLLOWUP',
    'SERVICE_UPDATE',
    'EVENT_INVITATION',
    'FEEDBACK_REQUEST',
  ]),
  name: z.string().trim().min(2).max(140),
  templateScope: z.enum(['INTERNAL_CRM', 'WHATSAPP_PROVIDER_TEMPLATE']).optional(),
  providerTemplateName: z.string().trim().max(140).nullable().optional(),
  languageCode: z.string().trim().min(2).max(16).optional(),
  approvalStatus: z.enum(['DRAFT', 'APPROVED', 'REJECTED']).optional(),
  subjectTemplate: z.string().trim().max(200).nullable().optional(),
  bodyTemplate: z.string().trim().min(5).max(4000),
}).strict();

const updateTemplateSchema = z.object({
  name: z.string().trim().min(2).max(140).optional(),
  purpose: z.enum([
    'RELATIONSHIP_MAINTENANCE',
    'NEW_PROJECT_ANNOUNCEMENT',
    'PROJECT_UPDATE',
    'ENQUIRY_FOLLOWUP',
    'SERVICE_UPDATE',
    'EVENT_INVITATION',
    'FEEDBACK_REQUEST',
  ]).optional(),
  templateScope: z.enum(['INTERNAL_CRM', 'WHATSAPP_PROVIDER_TEMPLATE']).optional(),
  providerTemplateName: z.string().trim().max(140).nullable().optional(),
  languageCode: z.string().trim().min(2).max(16).optional(),
  approvalStatus: z.enum(['DRAFT', 'APPROVED', 'REJECTED']).optional(),
  subjectTemplate: z.string().trim().max(200).nullable().optional(),
  bodyTemplate: z.string().trim().min(5).max(4000).optional(),
}).strict();

const previewTemplateSchema = z.object({
  subjectTemplate: z.string().trim().max(200).nullable().optional(),
  bodyTemplate: z.string().trim().min(1).max(4000),
  sampleValues: z.record(z.string(), z.string().nullable()).optional(),
}).strict();

const campaignSchema = z.object({
  name: z.string().trim().min(2).max(160),
  channelType: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP']),
  purpose: z.enum([
    'RELATIONSHIP_MAINTENANCE',
    'NEW_PROJECT_ANNOUNCEMENT',
    'PROJECT_UPDATE',
    'ENQUIRY_FOLLOWUP',
    'SERVICE_UPDATE',
    'EVENT_INVITATION',
    'FEEDBACK_REQUEST',
  ]),
  customerIds: z.array(z.string().trim().min(1).max(160)).max(200).optional(),
  segmentId: z.string().trim().max(160).nullable().optional(),
  templateId: z.string().trim().max(160).nullable().optional(),
  targetProjectId: z.string().trim().max(160).nullable().optional(),
}).strict();

const updateDraftSchema = z.object({
  subjectText: z.string().trim().max(200).optional(),
  personalizedBody: z.string().trim().min(5).max(4000),
}).strict();

const executeSchema = z.object({
  confirmed: z.boolean(),
}).strict();

const webhookEventSchema = z.object({
  providerMessageId: z.string().trim().min(1).max(200),
  status: z.enum(['DELIVERED', 'READ', 'FAILED']).optional(),
  replyText: z.string().trim().max(2000).optional(),
  errorMessage: z.string().trim().max(500).nullable().optional(),
}).strict();

export const communicationRouter = Router();

communicationRouter.get('/overview', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const overview = await communicationRepository.getOverview(req.tenantContext!);
    res.json({ success: true, overview });
  } catch (err) {
    handleCommError(res, err, 'Failed to load communications overview.');
  }
});

communicationRouter.get('/channels', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const channels = await communicationRepository.listChannels(req.tenantContext!);
    res.json({ success: true, channels });
  } catch (err) {
    handleCommError(res, err, 'Failed to load communication channels.');
  }
});

communicationRouter.patch('/channels', authenticateToken, withSaasTenant('org:manage'), validateBody(channelSchema), async (req: AuthRequest, res: Response) => {
  try {
    const channel = await communicationRepository.upsertChannel(req.tenantContext!, req.body);
    res.json({ success: true, channel });
  } catch (err) {
    handleCommError(res, err, 'Failed to save channel settings.');
  }
});

communicationRouter.get('/consents', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const ch = req.query.channelType ? String(req.query.channelType) as any : undefined;
    const consents = await communicationRepository.listConsents(req.tenantContext!, ch);
    res.json({ success: true, consents });
  } catch (err) {
    handleCommError(res, err, 'Failed to load consent directory.');
  }
});

communicationRouter.put('/consents/:customerId', authenticateToken, withSaasTenant('properties:write'), validateBody(consentSchema), async (req: AuthRequest, res: Response) => {
  try {
    const consent = await communicationRepository.setCustomerConsent(req.tenantContext!, String(req.params.customerId), req.body);
    res.json({ success: true, consent });
  } catch (err) {
    handleCommError(res, err, 'Failed to update customer consent.');
  }
});

communicationRouter.get('/templates/variables', authenticateToken, withSaasTenant('org:read'), (_req: AuthRequest, res: Response) => {
  res.json({ success: true, variables: SUPPORTED_TEMPLATE_VARIABLES });
});

communicationRouter.get('/templates', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const templates = await communicationRepository.listTemplates(req.tenantContext!, {
      includeArchived: String(req.query.includeArchived || '').toLowerCase() === 'true',
      channelType: typeof req.query.channelType === 'string' ? req.query.channelType : undefined,
      templateScope: typeof req.query.templateScope === 'string' ? req.query.templateScope : undefined,
    });
    res.json({ success: true, templates });
  } catch (err) {
    handleCommError(res, err, 'Failed to load message templates.');
  }
});

communicationRouter.post('/templates/preview', authenticateToken, withSaasTenant('org:read'), validateBody(previewTemplateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await communicationRepository.previewTemplate(req.tenantContext!, req.body);
    res.json({ success: true, preview });
  } catch (err) {
    handleCommError(res, err, 'Failed to preview template.');
  }
});

communicationRouter.post('/templates', authenticateToken, withSaasTenant('properties:write'), validateBody(templateSchema), async (req: AuthRequest, res: Response) => {
  try {
    const template = await communicationRepository.createTemplate(req.tenantContext!, req.body);
    res.status(201).json({ success: true, template });
  } catch (err) {
    handleCommError(res, err, 'Failed to create message template.');
  }
});

communicationRouter.put(
  '/templates/:templateId',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(updateTemplateSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const template = await communicationRepository.updateTemplate(req.tenantContext!, String(req.params.templateId), req.body);
      res.json({ success: true, template });
    } catch (err) {
      handleCommError(res, err, 'Failed to update message template.');
    }
  }
);

communicationRouter.post(
  '/templates/:templateId/duplicate',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(z.object({ name: z.string().trim().min(2).max(140).optional() }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const template = await communicationRepository.duplicateTemplate(req.tenantContext!, String(req.params.templateId), req.body?.name);
      res.status(201).json({ success: true, template });
    } catch (err) {
      handleCommError(res, err, 'Failed to duplicate message template.');
    }
  }
);

communicationRouter.post(
  '/templates/:templateId/archive',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(z.object({ archived: z.boolean().default(true) }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const template = await communicationRepository.setTemplateArchived(req.tenantContext!, String(req.params.templateId), Boolean(req.body.archived));
      res.json({ success: true, template });
    } catch (err) {
      handleCommError(res, err, 'Failed to update template archival status.');
    }
  }
);

communicationRouter.patch(
  '/templates/:templateId',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(z.object({ approvalStatus: z.enum(['DRAFT', 'APPROVED', 'REJECTED']) }).strict()),
  async (req: AuthRequest, res: Response) => {
    try {
      const template = await communicationRepository.updateTemplateStatus(req.tenantContext!, String(req.params.templateId), req.body.approvalStatus);
      res.json({ success: true, template });
    } catch (err) {
      handleCommError(res, err, 'Failed to update template status.');
    }
  }
);

communicationRouter.get('/campaigns', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const campaigns = await communicationRepository.listCampaigns(req.tenantContext!);
    res.json({ success: true, campaigns });
  } catch (err) {
    handleCommError(res, err, 'Failed to load campaigns.');
  }
});

communicationRouter.post('/campaigns', authenticateToken, withSaasTenant('properties:write'), validateBody(campaignSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await communicationRepository.createCampaignWithPersonalizedDrafts(req.tenantContext!, req.body);
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    handleCommError(res, err, 'Failed to create personalized campaign.');
  }
});

communicationRouter.get('/campaigns/:campaignId', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await communicationRepository.getCampaignDetail(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, ...detail });
  } catch (err) {
    handleCommError(res, err, 'Failed to load campaign details.');
  }
});

communicationRouter.patch('/messages/:messageId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateDraftSchema), async (req: AuthRequest, res: Response) => {
  try {
    const message = await communicationRepository.updateMessageDraft(req.tenantContext!, String(req.params.messageId), req.body);
    res.json({ success: true, message });
  } catch (err) {
    handleCommError(res, err, 'Failed to update message draft.');
  }
});

communicationRouter.post('/campaigns/:campaignId/approve', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await communicationRepository.approveCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, campaign });
  } catch (err) {
    handleCommError(res, err, 'Failed to approve campaign.');
  }
});

communicationRouter.post(
  '/campaigns/:campaignId/execute',
  authenticateToken,
  withSaasTenant('org:manage'),
  rateLimit('comm_execute', 15, 60_000, { keyStrategy: 'user_or_tenant' }),
  validateBody(executeSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await communicationRepository.executeCampaign(req.tenantContext!, String(req.params.campaignId), {
        confirmed: req.body.confirmed,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      handleCommError(res, err, 'Failed to execute campaign.');
    }
  }
);

communicationRouter.post('/campaigns/:campaignId/cancel', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const campaign = await communicationRepository.cancelCampaign(req.tenantContext!, String(req.params.campaignId));
    res.json({ success: true, campaign });
  } catch (err) {
    handleCommError(res, err, 'Failed to cancel campaign.');
  }
});

communicationRouter.post('/webhooks/delivery', authenticateToken, withSaasTenant('org:manage'), validateBody(webhookEventSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await communicationRepository.recordDeliveryOrReplyEvent(req.tenantContext!, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    handleCommError(res, err, 'Failed to record delivery or reply event.');
  }
});
