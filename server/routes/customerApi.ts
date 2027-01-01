import { Response, Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import { customerRepository } from '../repositories/customerRepository.ts';
import { parsePurchaseDate } from '../services/customer/purchaseAndCohortEngine.ts';
import { customerDocumentService } from '../services/relationship/customerDocumentService.ts';
import { customerProjectBookingService } from '../services/relationship/customerProjectBookingService.ts';
import { customerQrService } from '../services/relationship/customerQrService.ts';
import { MAX_CUSTOMER_DOCUMENT_BYTES } from '../services/storage/objectStorage.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

const customerDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CUSTOMER_DOCUMENT_BYTES, files: 10 },
});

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

function clampPagination(rawLimit: unknown, rawOffset: unknown, defaults = { limit: 50, maxLimit: 200, maxOffset: 50_000 }) {
  const parsedLimit = Number(rawLimit);
  const parsedOffset = Number(rawOffset);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
    ? Math.max(1, Math.min(defaults.maxLimit, Math.floor(parsedLimit)))
    : defaults.limit;
  const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0
    ? Math.max(0, Math.min(defaults.maxOffset, Math.floor(parsedOffset)))
    : 0;
  return { limit, offset };
}

const updatePurchaseSchema = z
  .object({
    purchaseReference: z.string().trim().max(120).nullable().optional(),
    projectId: z.string().trim().max(120).nullable().optional(),
    projectNameRaw: z.string().trim().max(160).nullable().optional(),
    propertyNumberRaw: z.string().trim().max(80).nullable().optional(),
    purchaseDate: z.string().trim().max(32).nullable().optional(),
    amount: z.number().min(0).nullable().optional(),
    currency: z.string().trim().max(10).optional(),
    transactionStatus: z
      .enum(['RECORDED', 'BOOKED', 'AGREEMENT_SIGNED', 'COMPLETED', 'CANCELLED', 'PENDING', 'INITIATED', 'PENDING_CONFIRMATION', 'CONFIRMED', 'PROCESSING'])
      .optional(),
    verificationStatus: z.enum(['UNVERIFIED', 'PENDING_REVIEW', 'VERIFIED', 'DISPUTED']).optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .strict();

const deletePurchaseSchema = z
  .object({
    permanent: z.boolean().optional(),
    reason: z.string().trim().max(400).nullable().optional(),
  })
  .strict();

const clearPurchasesSchema = z
  .object({
    permanent: z.boolean().optional(),
    confirmPermanent: z.boolean().optional(),
    confirmationPhrase: z.string().trim().max(120).nullable().optional(),
    reason: z.string().trim().max(400).nullable().optional(),
    idempotencyKey: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

customerRouter.get('/purchases/ledger', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const { limit, offset } = clampPagination(req.query.limit, req.query.offset, { limit: 100, maxLimit: 200, maxOffset: 50_000 });
    const filters = {
      customerId: req.query.customerId ? String(req.query.customerId) : undefined,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
      search: req.query.search ? String(req.query.search).slice(0, 160) : undefined,
      includeArchived: req.query.includeArchived === 'true',
      limit,
      offset,
    };
    const [purchases, summary] = await Promise.all([
      customerRepository.listPurchases(req.tenantContext!, filters),
      customerRepository.getPurchaseLedgerSummary(req.tenantContext!, filters),
    ]);
    res.json({ success: true, purchases, summary });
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

customerRouter.post('/purchases/clear-preview', authenticateToken, withSaasTenant('properties:write'), validateBody(clearPurchasesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await customerRepository.previewClearPurchases(req.tenantContext!, {
      permanent: Boolean(req.body?.permanent),
    });
    res.json({ success: true, preview });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to preview purchase history clearing.');
  }
});

customerRouter.post('/purchases/clear', authenticateToken, withSaasTenant('org:manage'), validateBody(clearPurchasesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'] : null;
    const result = await customerRepository.clearPurchases(req.tenantContext!, {
      permanent: Boolean(req.body?.permanent),
      confirmPermanent: Boolean(req.body?.confirmPermanent),
      confirmationPhrase: req.body?.confirmationPhrase ?? null,
      reason: req.body?.reason ?? null,
      idempotencyKey: req.body?.idempotencyKey || headerIdem,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to clear organization purchase history.');
  }
});

customerRouter.patch('/purchases/:purchaseId', authenticateToken, withSaasTenant('properties:write'), validateBody(updatePurchaseSchema), async (req: AuthRequest, res: Response) => {
  try {
    const purchase = await customerRepository.updatePurchase(req.tenantContext!, String(req.params.purchaseId), req.body);
    res.json({ success: true, purchase });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to update purchase record.');
  }
});

customerRouter.delete('/purchases/:purchaseId', authenticateToken, withSaasTenant('properties:write'), validateBody(deletePurchaseSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await customerRepository.deletePurchase(req.tenantContext!, String(req.params.purchaseId), {
      permanent: Boolean(req.body?.permanent),
      reason: req.body?.reason ?? null,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to delete purchase record.');
  }
});

customerRouter.post('/:customerId/purchases/clear-preview', authenticateToken, withSaasTenant('properties:write'), validateBody(clearPurchasesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const preview = await customerRepository.previewClearPurchases(req.tenantContext!, {
      customerId: String(req.params.customerId),
      permanent: Boolean(req.body?.permanent),
    });
    res.json({ success: true, preview });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to preview customer purchase history clearing.');
  }
});

customerRouter.post('/:customerId/purchases/clear', authenticateToken, withSaasTenant('properties:write'), validateBody(clearPurchasesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const headerIdem = typeof req.headers['x-idempotency-key'] === 'string' ? req.headers['x-idempotency-key'] : null;
    const result = await customerRepository.clearPurchases(req.tenantContext!, {
      customerId: String(req.params.customerId),
      permanent: Boolean(req.body?.permanent),
      confirmPermanent: Boolean(req.body?.confirmPermanent),
      confirmationPhrase: req.body?.confirmationPhrase ?? null,
      reason: req.body?.reason ?? null,
      idempotencyKey: req.body?.idempotencyKey || headerIdem,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to clear customer purchase history.');
  }
});

customerRouter.get('/ids', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const { limit } = clampPagination(req.query.limit, 0, { limit: 2000, maxLimit: 10000, maxOffset: 0 });
    const result = await customerRepository.listCustomerIds(req.tenantContext!, {
      q: req.query.q ? String(req.query.q).slice(0, 200) : undefined,
      city: req.query.city ? String(req.query.city).slice(0, 100) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      verificationStatus: req.query.verificationStatus ? String(req.query.verificationStatus) : undefined,
      segmentId: req.query.segmentId ? String(req.query.segmentId) : undefined,
      limit,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    handleCustomerError(res, err, 'Failed to resolve filtered customer IDs.');
  }
});

customerRouter.get('/', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const { limit, offset } = clampPagination(req.query.limit, req.query.offset, { limit: 50, maxLimit: 200, maxOffset: 50_000 });
    const filters = {
      q: req.query.q ? String(req.query.q).slice(0, 200) : undefined,
      city: req.query.city ? String(req.query.city).slice(0, 100) : undefined,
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
    res.json({ success: true, customers, totalCount, limit, offset });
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

// =========================================================================
// CUSTOMER DOCUMENTS (PRIVATE, TENANT + CUSTOMER SCOPED)
// =========================================================================
customerRouter.get(
  '/:customerId/documents',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const documents = await customerDocumentService.listForStaff(req.tenantContext!, String(req.params.customerId));
      res.json({ success: true, documents });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to load customer documents.');
    }
  }
);

customerRouter.post(
  '/:customerId/documents',
  authenticateToken,
  withSaasTenant('properties:write'),
  customerDocUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Document file is required.', code: 'FILE_REQUIRED' });
      }
      const doc = await customerDocumentService.uploadDocument(req.tenantContext!, {
        customerId: String(req.params.customerId),
        title: String(req.body?.title || req.file.originalname || '').trim(),
        description: req.body?.description ? String(req.body.description) : null,
        category: req.body?.category ? String(req.body.category) : 'OTHER',
        expiresAt: req.body?.expiresAt ? String(req.body.expiresAt) : null,
        projectId: req.body?.projectId ? String(req.body.projectId) : null,
        bookingId: req.body?.bookingId ? String(req.body.bookingId) : null,
        originalFilename: req.file.originalname || 'document.pdf',
        buffer: req.file.buffer,
        declaredMime: req.file.mimetype || null,
        notifyCustomer: req.body?.notifyCustomer !== 'false' && req.body?.notifyCustomer !== false,
      });
      res.status(201).json({ success: true, document: doc });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to upload customer document.');
    }
  }
);

customerRouter.post(
  '/:customerId/documents/:documentId/replace',
  authenticateToken,
  withSaasTenant('properties:write'),
  customerDocUpload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ error: 'Replacement document file is required.', code: 'FILE_REQUIRED' });
      }
      const doc = await customerDocumentService.replaceDocument(req.tenantContext!, String(req.params.documentId), {
        expectedCustomerId: String(req.params.customerId),
        title: req.body?.title ? String(req.body.title) : undefined,
        description: req.body?.description !== undefined ? String(req.body.description) : undefined,
        category: req.body?.category ? String(req.body.category) : undefined,
        expiresAt: req.body?.expiresAt !== undefined ? (req.body.expiresAt ? String(req.body.expiresAt) : null) : undefined,
        originalFilename: req.file.originalname || 'document.pdf',
        buffer: req.file.buffer,
        declaredMime: req.file.mimetype || null,
        notifyCustomer: req.body?.notifyCustomer !== 'false' && req.body?.notifyCustomer !== false,
      });
      res.status(201).json({ success: true, document: doc });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to replace customer document.');
    }
  }
);

customerRouter.post(
  '/:customerId/documents/:documentId/revoke',
  authenticateToken,
  withSaasTenant('properties:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const reason = req.body?.reason ? String(req.body.reason) : null;
      const document = await customerDocumentService.revokeDocument(
        req.tenantContext!,
        String(req.params.documentId),
        reason,
        String(req.params.customerId)
      );
      res.json({ success: true, document });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to revoke document access.');
    }
  }
);

customerRouter.get(
  '/:customerId/documents/:documentId/events',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const events = await customerDocumentService.listDocumentEvents(
        req.tenantContext!,
        String(req.params.documentId),
        String(req.params.customerId)
      );
      res.json({ success: true, events });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to load document access history.');
    }
  }
);

customerRouter.get(
  '/:customerId/documents/:documentId/download',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const dl = await customerDocumentService.authorizeStaffDownload(
        req.tenantContext!,
        String(req.params.documentId),
        String(req.params.customerId)
      );
      res.setHeader('Cache-Control', 'no-store, private');
      if (req.query.format === 'json' && dl.signedUrl) {
        return res.json({ success: true, signedUrl: dl.signedUrl, expiresInSeconds: dl.expiresInSeconds, filename: dl.filename });
      }
      if (dl.signedUrl) {
        return res.redirect(302, dl.signedUrl);
      }
      res.setHeader('Content-Type', dl.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename="${dl.filename.replace(/["\\]/g, '_')}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.status(200).send(dl.buffer);
    } catch (err) {
      handleCustomerError(res, err, 'Failed to download customer document.');
    }
  }
);

// =========================================================================
// CUSTOMER PROJECTS (MY PROJECTS MANAGEMENT)
// =========================================================================
const projectMilestoneSchema = z.object({
  id: z.string().trim().max(80).optional(),
  title: z.string().trim().min(1).max(160),
  status: z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED']).optional(),
  targetDate: z.string().trim().max(40).nullable().optional(),
  completedAt: z.string().trim().max(40).nullable().optional(),
  note: z.string().trim().max(400).nullable().optional(),
}).strict();

const projectMediaSchema = z.object({
  id: z.string().trim().max(80).optional(),
  title: z.string().trim().max(140).optional(),
  url: z.string().trim().min(1).max(500),
  kind: z.enum(['IMAGE', 'DOCUMENT']).optional(),
}).strict();

const customerProjectStatusEnum = z.enum(['PLANNING', 'UPCOMING', 'IN_PROGRESS', 'ON_HOLD', 'COMPLETED', 'CANCELLED']);

const createCustomerProjectSchema = z.object({
  catalogProjectId: z.string().trim().max(160).nullable().optional(),
  title: z.string().trim().max(180).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  location: z.string().trim().max(180).nullable().optional(),
  city: z.string().trim().max(120).nullable().optional(),
  category: z.string().trim().max(80).nullable().optional(),
  status: customerProjectStatusEnum.optional(),
  progressPercent: z.number().finite().min(0).max(100).optional(),
  startDate: z.string().trim().max(40).nullable().optional(),
  expectedCompletionDate: z.string().trim().max(40).nullable().optional(),
  milestones: z.array(projectMilestoneSchema).max(30).optional(),
  customerNotes: z.string().trim().max(2000).nullable().optional(),
  internalNotes: z.string().trim().max(2000).nullable().optional(),
  media: z.array(projectMediaSchema).max(20).optional(),
  notifyCustomer: z.boolean().optional(),
}).strict();

const updateCustomerProjectSchema = createCustomerProjectSchema
  .omit({ catalogProjectId: true })
  .extend({ archive: z.boolean().optional() })
  .strict();

const paymentMilestoneSchema = z.object({
  id: z.string().trim().max(80).optional(),
  label: z.string().trim().min(1).max(160).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  dueDate: z.string().trim().max(40).nullable().optional(),
  status: z.enum(['PENDING', 'PAID', 'OVERDUE', 'WAIVED']).optional(),
  amount: z.number().finite().nonnegative().nullable().optional(),
}).strict();

const customerBookingStatusEnum = z.enum([
  'INITIATED', 'PENDING_CONFIRMATION', 'CONFIRMED', 'PROCESSING', 'COMPLETED', 'CANCELLED',
  'RECORDED', 'BOOKED', 'AGREEMENT_SIGNED', 'PENDING',
]);

const createCustomerBookingSchema = z.object({
  purchaseReference: z.string().trim().max(120).nullable().optional(),
  projectId: z.string().trim().max(160).nullable().optional(),
  projectName: z.string().trim().max(180).nullable().optional(),
  propertyId: z.string().trim().max(160).nullable().optional(),
  unitLabel: z.string().trim().max(120).nullable().optional(),
  purchaseDate: z.string().trim().max(40).nullable().optional(),
  amount: z.number().finite().nonnegative().max(100_000_000_000).nullable().optional(),
  currency: z.string().trim().min(3).max(10).optional(),
  transactionStatus: customerBookingStatusEnum.optional(),
  paymentStatus: z.string().trim().max(48).nullable().optional(),
  paymentMilestones: z.array(paymentMilestoneSchema).max(25).optional(),
  registrationStatus: z.string().trim().max(80).nullable().optional(),
  showAmountToCustomer: z.boolean().optional(),
  customerNotes: z.string().trim().max(2000).nullable().optional(),
  internalNotes: z.string().trim().max(2000).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  notifyCustomer: z.boolean().optional(),
}).strict();

const updateCustomerBookingSchema = createCustomerBookingSchema
  .omit({ propertyId: true, metadata: true })
  .extend({ archive: z.boolean().optional() })
  .strict();

customerRouter.get(
  '/:customerId/projects',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const projects = await customerProjectBookingService.listCustomerProjectsForStaff(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, projects });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to load customer projects.');
    }
  }
);

customerRouter.post(
  '/:customerId/projects',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(createCustomerProjectSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const project = await customerProjectBookingService.createCustomerProject(req.tenantContext!, {
        ...req.body,
        customerId: String(req.params.customerId),
      });
      res.status(201).json({ success: true, project });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to create customer project.');
    }
  }
);

customerRouter.patch(
  '/:customerId/projects/:projectId',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(updateCustomerProjectSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const project = await customerProjectBookingService.updateCustomerProject(
        req.tenantContext!,
        String(req.params.projectId),
        req.body,
        String(req.params.customerId)
      );
      res.json({ success: true, project });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to update customer project.');
    }
  }
);

// =========================================================================
// CUSTOMER BOOKINGS & PURCHASES (EXTENDING EXISTING `customer_purchases`)
// =========================================================================
customerRouter.get(
  '/:customerId/bookings',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const bookings = await customerProjectBookingService.listBookingsForStaff(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.json({ success: true, bookings });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to load customer bookings.');
    }
  }
);

customerRouter.post(
  '/:customerId/bookings',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(createCustomerBookingSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const booking = await customerProjectBookingService.createCustomerBooking(req.tenantContext!, {
        ...req.body,
        customerId: String(req.params.customerId),
      });
      res.status(201).json({ success: true, booking });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to create customer booking.');
    }
  }
);

customerRouter.patch(
  '/:customerId/bookings/:bookingId',
  authenticateToken,
  withSaasTenant('properties:write'),
  validateBody(updateCustomerBookingSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const booking = await customerProjectBookingService.updateCustomerBooking(
        req.tenantContext!,
        String(req.params.bookingId),
        req.body,
        String(req.params.customerId)
      );
      res.json({ success: true, booking });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to update customer booking.');
    }
  }
);

// =========================================================================
// PERSONALIZED CUSTOMER QR CODE MANAGEMENT (STAFF)
// =========================================================================
customerRouter.get(
  '/:customerId/qr/meta',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const qr = await customerQrService.getMetadataForStaff(req.tenantContext!, String(req.params.customerId));
      res.setHeader('Cache-Control', 'no-store, private');
      res.json({ success: true, qr });
    } catch (err) {
      handleCustomerError(res, err, 'Failed to load customer QR metadata.');
    }
  }
);

customerRouter.get(
  '/:customerId/qr/image.png',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const artifact = await customerQrService.generateQrArtifactForStaff(
        req.tenantContext!,
        String(req.params.customerId),
        'qr',
        req.query.download === '1'
      );
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      handleCustomerError(res, err, 'Failed to generate customer QR image.');
    }
  }
);

customerRouter.get(
  '/:customerId/qr/card.png',
  authenticateToken,
  withSaasTenant('properties:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const artifact = await customerQrService.generateQrArtifactForStaff(
        req.tenantContext!,
        String(req.params.customerId),
        'card',
        req.query.download === '1'
      );
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store, private');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
      }
      res.status(200).send(artifact.pngBuffer);
    } catch (err) {
      handleCustomerError(res, err, 'Failed to generate branded customer QR card.');
    }
  }
);
