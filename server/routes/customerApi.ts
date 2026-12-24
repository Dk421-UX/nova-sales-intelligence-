import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import { customerRepository } from '../repositories/customerRepository.ts';
import { parsePurchaseDate } from '../services/customer/purchaseAndCohortEngine.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleCustomerError(res: Response, err: unknown, fallback = 'Customer request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Customer API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const createCustomerSchema = z.object({
  customerName: z.string().trim().min(1).max(200),
  externalCustomerCode: z.string().trim().max(100).nullable().optional(),
  address: z.string().trim().max(500).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  country: z.string().trim().max(100).nullable().optional(),
  customerStatus: z.enum(['ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED']).optional(),
  verificationStatus: z.enum(['UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED']).optional(),
  notes: z.string().max(2000).nullable().optional(),
  contacts: z.array(z.object({
    contactType: z.enum(['PHONE', 'ALTERNATE_PHONE', 'EMAIL', 'ALTERNATE_EMAIL']),
    value: z.string().trim().min(2).max(200),
    isPrimary: z.boolean().optional(),
  }).strict()).max(10).optional(),
}).strict();

const addContactSchema = z.object({
  contactType: z.enum(['PHONE', 'ALTERNATE_PHONE', 'EMAIL', 'ALTERNATE_EMAIL']),
  value: z.string().trim().min(2).max(200),
  isPrimary: z.boolean().optional(),
}).strict();

const createPurchaseSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  purchaseReference: z.string().trim().max(120).nullable().optional(),
  projectId: z.string().trim().max(160).nullable().optional(),
  projectNameRaw: z.string().trim().max(200).nullable().optional(),
  propertyId: z.string().trim().max(160).nullable().optional(),
  propertyNumberRaw: z.string().trim().max(120).nullable().optional(),
  purchaseDate: z.string().trim().max(32).nullable().optional(),
  amount: z.number().finite().nonnegative().nullable().optional(),
  currency: z.string().trim().min(3).max(8).optional(),
  transactionStatus: z.enum(['RECORDED', 'BOOKED', 'AGREEMENT_SIGNED', 'COMPLETED', 'CANCELLED', 'PENDING']).optional(),
  notes: z.string().max(2000).nullable().optional(),
}).strict();

export const customerRouter = Router();

customerRouter.get('/analytics/summary', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const analytics = await customerRepository.getWorkspaceAnalytics(req.tenantContext!);
    res.json({ success: true, analytics });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load workspace analytics.');
  }
});

// Stage 6.7 Phase B: Configurable Purchase-Recency Cohorts & Explainable Relationship Priority
const cohortRuleSchema = z.object({
  key: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(120),
  minDays: z.number().int().min(0).nullable(),
  maxDays: z.number().int().min(0).nullable(),
  minInclusive: z.boolean().optional(),
  maxInclusive: z.boolean().optional(),
}).strict();

const customerIntelligenceConfigSchema = z.object({
  cohorts: z.array(cohortRuleSchema).min(1).max(12).optional(),
  dateBasis: z.enum(['LATEST_PURCHASE', 'FIRST_PURCHASE']).optional(),
  timezone: z.string().trim().min(2).max(80).optional(),
  priorityWeights: z.object({
    purchaseCountPoints: z.number().min(0).max(100).optional(),
    repeatBuyerBonus: z.number().min(0).max(100).optional(),
    recordedValuePoints: z.number().min(0).max(100).optional(),
    interactionHistoryPoints: z.number().min(0).max(100).optional(),
    followupHistoryPoints: z.number().min(0).max(100).optional(),
    campaignEngagementPoints: z.number().min(0).max(100).optional(),
    preferencesRecordedPoints: z.number().min(0).max(100).optional(),
    verifiedImportanceBonus: z.number().min(0).max(100).optional(),
  }).strict().optional(),
}).strict();

customerRouter.get('/intelligence/config', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const config = await customerRepository.getCustomerIntelligenceConfig(req.tenantContext!);
    res.json({ success: true, config });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load customer intelligence configuration.');
  }
});

customerRouter.put('/intelligence/config', authenticateToken, withSaasTenant('org:manage'), validateBody(customerIntelligenceConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const config = await customerRepository.updateCustomerIntelligenceConfig(req.tenantContext!, req.body);
    res.json({ success: true, config });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to save customer intelligence configuration.');
  }
});

customerRouter.get('/intelligence/summary', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await customerRepository.getCustomerIntelligenceSummary(req.tenantContext!, {
      cohortKey: req.query.cohortKey ? String(req.query.cohortKey) : undefined,
      priorityLevel: req.query.priorityLevel ? String(req.query.priorityLevel) : undefined,
      onlyRepeat: req.query.onlyRepeat === 'true',
      onlyIncompletePurchases: req.query.onlyIncompletePurchases === 'true',
      onlyNoInteraction: req.query.onlyNoInteraction === 'true',
    });
    res.json({ success: true, ...summary });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load customer intelligence summary.');
  }
});

customerRouter.post('/intelligence/parse-date', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const parsed = parsePurchaseDate(req.body?.value, { preferDayFirst: req.body?.preferDayFirst !== false });
    res.json({ success: true, parsed });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to parse purchase date.');
  }
});

customerRouter.get('/purchases/ledger', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const purchases = await customerRepository.listPurchases(req.tenantContext!, {
      customerId: req.query.customerId ? String(req.query.customerId) : undefined,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 50,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    res.json({ success: true, purchases });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load purchase ledger.');
  }
});

customerRouter.post('/purchases', authenticateToken, withSaasTenant('properties:write'), validateBody(createPurchaseSchema), async (req: AuthRequest, res: Response) => {
  try {
    const purchase = await customerRepository.createPurchase(req.tenantContext!, req.body);
    res.status(201).json({ success: true, purchase });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to record purchase.');
  }
});

customerRouter.get('/ids', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await customerRepository.listCustomerIds(req.tenantContext!, {
      q: req.query.q ? String(req.query.q) : undefined,
      city: req.query.city ? String(req.query.city) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      verificationStatus: req.query.verificationStatus ? String(req.query.verificationStatus) : undefined,
      segmentId: req.query.segmentId ? String(req.query.segmentId) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 500,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to resolve filtered customer IDs.');
  }
});

customerRouter.get('/', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const offset = req.query.offset ? Number(req.query.offset) : 0;
    const filters = {
      q: req.query.q ? String(req.query.q) : undefined,
      city: req.query.city ? String(req.query.city) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      verificationStatus: req.query.verificationStatus ? String(req.query.verificationStatus) : undefined,
      segmentId: req.query.segmentId ? String(req.query.segmentId) : undefined,
      sortBy: req.query.sortBy ? String(req.query.sortBy) : undefined,
      limit,
      offset,
    };
    const [customers, totalCount] = await Promise.all([
      customerRepository.listCustomers(req.tenantContext!, filters),
      customerRepository.countCustomers(req.tenantContext!, filters),
    ]);
    res.json({ success: true, customers, totalCount, limit: Math.max(1, Math.min(200, limit || 50)), offset: Math.max(0, offset || 0) });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load customer directory.');
  }
});

customerRouter.post('/', authenticateToken, withSaasTenant('properties:write'), validateBody(createCustomerSchema), async (req: AuthRequest, res: Response) => {
  try {
    const created = await customerRepository.createCustomer(req.tenantContext!, req.body);
    try {
      const { notificationIntelligenceService } = await import('../services/notifications/notificationIntelligenceService.ts');
      const { invalidateBusinessPulseCache } = await import('../services/intelligence/universalBusinessInsightsService.ts');
      invalidateBusinessPulseCache(req.tenantContext!.organizationId);
      void notificationIntelligenceService.emitNotification(req.tenantContext!, {
        audienceType: 'STAFF',
        eventType: 'NEW_CUSTOMER',
        priority: 'RELEVANT',
        title: `New Customer Added: ${created.customer?.customer_name || req.body.customerName}`,
        body: `${created.customer?.customer_name || req.body.customerName} was added to your customer directory.`,
        deepLink: `/workspaces/${req.tenantContext!.organizationId}/customers`,
      }).catch(() => {});
    } catch {}
    res.status(201).json({ success: true, ...created });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to create customer.');
  }
});

const updateCustomerSchema = z.object({
  customerName: z.string().trim().min(1).max(200).optional(),
  address: z.string().trim().max(500).nullable().optional(),
  city: z.string().trim().max(100).nullable().optional(),
  state: z.string().trim().max(100).nullable().optional(),
  country: z.string().trim().max(100).nullable().optional(),
  customerStatus: z.enum(['ACTIVE', 'PROSPECT', 'INACTIVE', 'ARCHIVED']).optional(),
  verificationStatus: z.enum(['UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED']).optional(),
  notes: z.string().max(2000).nullable().optional(),
}).strict();

const addIdentifierSchema = z.object({
  aliasType: z.enum(['EXTERNAL_CODE', 'ALTERNATE_NAME']),
  rawValue: z.string().trim().min(1).max(200),
  sourceSystem: z.string().trim().max(120).nullable().optional(),
  verificationStatus: z.enum(['UNVERIFIED', 'SOURCE_BACKED', 'VERIFIED', 'CONFLICTING']).optional(),
}).strict();

const preferencesSchema = z.object({
  preferredCities: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  preferredCategories: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  budgetMin: z.number().finite().nonnegative().max(100000000000).nullable().optional(),
  budgetMax: z.number().finite().nonnegative().max(100000000000).nullable().optional(),
  preferredAreaMinSqft: z.number().finite().nonnegative().max(10000000).nullable().optional(),
  preferredAreaMaxSqft: z.number().finite().nonnegative().max(10000000).nullable().optional(),
  preferredFacing: z.string().trim().max(80).nullable().optional(),
  preferredChannel: z.enum(['WHATSAPP_OFFICIAL', 'EMAIL_SMTP', 'PHONE', 'IN_PERSON']).nullable().optional(),
  customPreferences: z.record(z.string(), z.unknown()).optional(),
  preferenceSource: z.string().trim().max(80).optional(),
  verificationStatus: z.enum(['UNVERIFIED', 'SOURCE_BACKED', 'VERIFIED']).optional(),
  notes: z.string().max(1000).nullable().optional(),
}).strict();

customerRouter.get('/:customerId', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const timelineOffset = req.query.timelineOffset ? Number(req.query.timelineOffset) : 0;
    const timelineLimit = req.query.timelineLimit ? Number(req.query.timelineLimit) : 40;
    const profile = await customerRepository.getCustomer360(req.tenantContext!, String(req.params.customerId), {
      offset: Number.isFinite(timelineOffset) ? timelineOffset : 0,
      limit: Number.isFinite(timelineLimit) ? timelineLimit : 40,
    });
    if (!profile) return res.status(404).json({ error: 'Customer not found in organization.' });
    const profileWithExtensions = profile as any;
    res.json({
      success: true,
      ...profileWithExtensions,
      // Explicitly serialize the Stage 3C–3E extensions while preserving the
      // enumerable Stage 2A 24-key object contract for internal consumers.
      connectInteractions: profileWithExtensions.connectInteractions,
      replyClassifications: profileWithExtensions.replyClassifications,
      automationRuns: profileWithExtensions.automationRuns,
      explainableRetention: profileWithExtensions.explainableRetention,
    });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to load customer 360 profile.');
  }
});

customerRouter.patch('/:customerId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateCustomerSchema), async (req: AuthRequest, res: Response) => {
  try {
    const updated = await customerRepository.updateCustomer(req.tenantContext!, String(req.params.customerId), req.body);
    res.json({ success: true, customer: updated });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to update customer record.');
  }
});

customerRouter.post('/:customerId/contacts', authenticateToken, withSaasTenant('properties:write'), validateBody(addContactSchema), async (req: AuthRequest, res: Response) => {
  try {
    const contact = await customerRepository.addContact(req.tenantContext!, String(req.params.customerId), req.body);
    res.status(201).json({ success: true, contact });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to add customer contact.');
  }
});

customerRouter.post('/:customerId/identifiers', authenticateToken, withSaasTenant('properties:write'), validateBody(addIdentifierSchema), async (req: AuthRequest, res: Response) => {
  try {
    const identifier = await customerRepository.addSourceIdentifier(req.tenantContext!, String(req.params.customerId), req.body);
    res.status(201).json({ success: true, identifier });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to add source identifier.');
  }
});

const updateContactSchema = z.object({
  value: z.string().trim().min(2).max(200).optional(),
  isPrimary: z.boolean().optional(),
  verificationStatus: z.enum(['UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED']).optional(),
}).strict();

const deleteCustomerSchema = z.object({
  confirmName: z.string().trim().min(1).max(200),
  reason: z.string().trim().max(500).nullable().optional(),
  permanent: z.boolean().optional(),
}).strict();

customerRouter.get('/:customerId/deletion-impact', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const impact = await customerRepository.getDeletionImpact(req.tenantContext!, String(req.params.customerId));
    res.json({ success: true, impact });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to evaluate customer deletion impact.');
  }
});

customerRouter.delete('/:customerId', authenticateToken, withSaasTenant('properties:write'), validateBody(deleteCustomerSchema), async (req: AuthRequest, res: Response) => {
  try {
    const { confirmName, reason, permanent } = req.body;
    if (permanent) {
      const ctx = req.tenantContext!;
      const canPermDelete = ctx.permissions.includes('org:manage') && (ctx.roleKeys.includes('OWNER') || ctx.roleKeys.includes('ADMIN'));
      if (!canPermDelete) {
        return res.status(403).json({
          error: 'Permanent customer deletion is restricted to authorized Organization Owners and Admins.',
          code: 'ADMIN_REQUIRED',
        });
      }
      const result = await customerRepository.permanentlyDeleteCustomer(ctx, String(req.params.customerId), { confirmName, reason });
      return res.json({ success: true, ...result });
    }
    const result = await customerRepository.softDeleteCustomer(req.tenantContext!, String(req.params.customerId), { confirmName, reason });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to delete customer record.');
  }
});

customerRouter.post('/:customerId/restore', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const customer = await customerRepository.restoreDeletedCustomer(req.tenantContext!, String(req.params.customerId));
    res.json({ success: true, customer });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to restore soft-deleted customer.');
  }
});

customerRouter.patch('/:customerId/contacts/:contactId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateContactSchema), async (req: AuthRequest, res: Response) => {
  try {
    const contact = await customerRepository.updateContact(req.tenantContext!, String(req.params.customerId), String(req.params.contactId), req.body);
    res.json({ success: true, contact });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to update customer contact.');
  }
});

customerRouter.put('/:customerId/preferences', authenticateToken, withSaasTenant('properties:write'), validateBody(preferencesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preferences = await customerRepository.upsertCustomerPreferences(req.tenantContext!, String(req.params.customerId), req.body);
    res.json({ success: true, preferences });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to save customer preferences.');
  }
});
