import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { intelligenceRepository } from '../repositories/intelligenceRepository.ts';
import { excelReportService, ExcelReportType, SUPPORTED_EXCEL_REPORT_TYPES } from '../services/intelligence/excelReportService.ts';
import { listAuthorizedMetrics } from '../services/intelligence/metricRegistry.ts';
import { salesIntelligenceService } from '../services/intelligence/salesIntelligenceService.ts';
import { universalBusinessInsightsService } from '../services/intelligence/universalBusinessInsightsService.ts';
import { universalMatchingService } from '../services/matching/universalMatchingService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleIntelError(res: Response, err: unknown, fallback = 'Business intelligence request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Intelligence API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const updateLabelsSchema = z.object({
  industryType: z.string().trim().min(2).max(60).optional(),
  projectLabel: z.string().trim().min(2).max(60).optional(),
  inventoryLabel: z.string().trim().min(2).max(60).optional(),
  unitLabel: z.string().trim().min(2).max(60).optional(),
}).strict();

const updateInventoryStatusSchema = z.object({
  newStatus: z.enum(['AVAILABLE', 'BOOKED', 'REGISTERED', 'SOLD', 'RESERVED', 'BLOCKED']),
  newPrice: z.number().finite().nonnegative().nullable().optional(),
  ownerCustomerId: z.string().trim().max(160).nullable().optional(),
  reason: z.string().trim().max(500).optional(),
}).strict();

const reviewOpportunitySchema = z.object({
  status: z.enum(['NEW', 'REVIEWED', 'ACTIONED', 'DISMISSED']),
  reviewNotes: z.string().max(1000).optional(),
}).strict();

const updateMatchingConfigSchema = z.object({
  weights: z.object({
    budget: z.number().finite().min(0).max(100).optional(),
    area: z.number().finite().min(0).max(100).optional(),
    location: z.number().finite().min(0).max(100).optional(),
    facing: z.number().finite().min(0).max(100).optional(),
    propertyType: z.number().finite().min(0).max(100).optional(),
    otherPreferences: z.number().finite().min(0).max(100).optional(),
  }).strict().optional(),
  freshHours: z.number().int().min(1).max(8760).optional(),
  agingHours: z.number().int().min(1).max(17520).optional(),
  excludeStaleInventory: z.boolean().optional(),
}).strict();

const runMatchingSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  projectScopeId: z.string().trim().max(160).nullable().optional(),
  saveHistory: z.boolean().optional(),
  overrides: z.object({
    maxBudgetHard: z.number().finite().positive().nullable().optional(),
    minAreaSqftHard: z.number().finite().positive().nullable().optional(),
    requiredProjectId: z.string().trim().max(160).nullable().optional(),
    mandatoryPropertyType: z.string().trim().max(60).nullable().optional(),
    preferredFacing: z.string().trim().max(40).nullable().optional(),
    preferredCities: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
    excludeStaleInventory: z.boolean().optional(),
  }).strict().optional(),
}).strict();

const comparePropertiesSchema = z.object({
  propertyIds: z.array(z.string().trim().min(1).max(160)).min(2).max(5),
  customerId: z.string().trim().max(160).nullable().optional(),
}).strict();

const runUniversalMatchingSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  industry: z.string().trim().min(2).max(60).optional(),
  parentGroupId: z.string().trim().max(160).nullable().optional(),
  overrides: z.object({
    maxBudgetHard: z.number().finite().positive().nullable().optional(),
    minUnitSizeHard: z.number().finite().positive().nullable().optional(),
    requiredParentGroupId: z.string().trim().max(160).nullable().optional(),
    requiredCategory: z.string().trim().max(60).nullable().optional(),
    preferredLocations: z.array(z.string().trim().min(1).max(80)).max(10).optional(),
    preferredAttributes: z.record(z.string(), z.unknown()).optional(),
    excludeStaleInventory: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  }).strict().optional(),
}).strict();

const recordFeedbackSchema = z.object({
  customerId: z.string().trim().min(1).max(160),
  catalogItemId: z.string().trim().min(1).max(160),
  industry: z.string().trim().min(2).max(60).optional(),
  runId: z.string().trim().max(160).nullable().optional(),
  feedbackStatus: z.enum([
    'PENDING',
    'INTERESTED',
    'SHORTLISTED',
    'SITE_VISIT_SCHEDULED',
    'NOT_INTERESTED',
    'REJECTED_PRICE',
    'REJECTED_LOCATION',
    'REJECTED_SIZE',
    'CONVERTED',
  ]),
  outcomeStatus: z.enum(['OPEN', 'FOLLOW_UP_NEEDED', 'WON', 'LOST', 'DEFERRED']).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  mismatchReason: z.string().trim().max(400).nullable().optional(),
  matchScoreSnapshot: z.number().finite().min(0).max(100).nullable().optional(),
  confidenceSnapshot: z.number().finite().min(0).max(100).nullable().optional(),
}).strict();

export const intelligenceRouter = Router();

intelligenceRouter.get(
  '/overview',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('analytics_read', Number(process.env.ANALYTICS_RATE_LIMIT || 120), 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const overview = await intelligenceRepository.getIntelligenceOverview(req.tenantContext!);
    res.json({ success: true, overview });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load business intelligence overview.');
  }
});

intelligenceRouter.patch('/labels', authenticateToken, withSaasTenant('org:manage'), validateBody(updateLabelsSchema), async (req: AuthRequest, res: Response) => {
  try {
    const labels = await intelligenceRepository.updateIntelligenceLabels(req.tenantContext!, req.body);
    res.json({ success: true, labels });
  } catch (err) {
    handleIntelError(res, err, 'Failed to update industry labels.');
  }
});

intelligenceRouter.get('/projects', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const overview = await intelligenceRepository.getIntelligenceOverview(req.tenantContext!);
    res.json({ success: true, projects: overview.projectSummaries, labels: overview.labels });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load project intelligence.');
  }
});

intelligenceRouter.get('/inventory', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await intelligenceRepository.searchInventoryExplorer(req.tenantContext!, {
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      propertyType: typeof req.query.propertyType === 'string' ? req.query.propertyType : undefined,
      completeness: typeof req.query.completeness === 'string' ? req.query.completeness : undefined,
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
      offset: req.query.offset ? Number(req.query.offset) : undefined,
    });
    res.json({ success: true, ...data });
  } catch (err) {
    handleIntelError(res, err, 'Failed to search inventory.');
  }
});

intelligenceRouter.get('/inventory/:propertyId', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const detail = await intelligenceRepository.getInventoryDetail(req.tenantContext!, String(req.params.propertyId));
    res.json({ success: true, ...detail });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load inventory detail.');
  }
});

intelligenceRouter.post('/inventory/:propertyId/status', authenticateToken, withSaasTenant('properties:write'), validateBody(updateInventoryStatusSchema), async (req: AuthRequest, res: Response) => {
  try {
    const historyEntry = await intelligenceRepository.updateInventoryStatusWithHistory(req.tenantContext!, String(req.params.propertyId), req.body);
    res.status(201).json({ success: true, historyEntry });
  } catch (err) {
    handleIntelError(res, err, 'Failed to update inventory status.');
  }
});

intelligenceRouter.post('/opportunities/discover', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await intelligenceRepository.discoverAndPersistOpportunities(req.tenantContext!);
    res.json({ success: true, summary });
  } catch (err) {
    handleIntelError(res, err, 'Failed to run business opportunity discovery.');
  }
});

intelligenceRouter.get('/opportunities', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const opportunities = await intelligenceRepository.listOpportunities(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      priority: typeof req.query.priority === 'string' ? req.query.priority : undefined,
      opportunityType: typeof req.query.opportunityType === 'string' ? req.query.opportunityType : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, opportunities });
  } catch (err) {
    handleIntelError(res, err, 'Failed to list business opportunities.');
  }
});

intelligenceRouter.patch('/opportunities/:opportunityId', authenticateToken, withSaasTenant('properties:write'), validateBody(reviewOpportunitySchema), async (req: AuthRequest, res: Response) => {
  try {
    const opportunity = await intelligenceRepository.reviewOpportunity(req.tenantContext!, String(req.params.opportunityId), req.body);
    res.json({ success: true, opportunity });
  } catch (err) {
    handleIntelError(res, err, 'Failed to save opportunity review.');
  }
});

// =========================================================================
// Stage 5.4: Real-Estate Property Intelligence, Matching & Comparison
// =========================================================================

intelligenceRouter.get('/matching/config', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const config = await intelligenceRepository.getMatchingConfig(req.tenantContext!);
    res.json({ success: true, config });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load property matching configuration.');
  }
});

intelligenceRouter.patch('/matching/config', authenticateToken, withSaasTenant('org:manage'), validateBody(updateMatchingConfigSchema), async (req: AuthRequest, res: Response) => {
  try {
    const config = await intelligenceRepository.updateMatchingConfig(req.tenantContext!, req.body);
    res.json({ success: true, config });
  } catch (err) {
    handleIntelError(res, err, 'Failed to update property matching configuration.');
  }
});

intelligenceRouter.post('/matching/run', authenticateToken, withSaasTenant('properties:read'), validateBody(runMatchingSchema), async (req: AuthRequest, res: Response) => {
  try {
    // Independent customer/project AND property permissions are verified inside runCustomerPropertyMatching
    const data = await intelligenceRepository.runCustomerPropertyMatching(req.tenantContext!, {
      customerId: req.body.customerId,
      projectScopeId: req.body.projectScopeId ?? null,
      overrides: req.body.overrides,
      saveHistory: req.body.saveHistory,
    });
    res.status(201).json({ success: true, ...data });
  } catch (err) {
    handleIntelError(res, err, 'Failed to execute customer-to-property matching.');
  }
});

intelligenceRouter.get('/matching/history', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const runs = await intelligenceRepository.listMatchingRuns(req.tenantContext!, {
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, runs });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load matching history.');
  }
});

intelligenceRouter.post('/properties/compare', authenticateToken, withSaasTenant('properties:read'), validateBody(comparePropertiesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const comparison = await intelligenceRepository.compareProperties(req.tenantContext!, {
      propertyIds: req.body.propertyIds,
      customerId: req.body.customerId ?? null,
    });
    res.json({ success: true, comparison });
  } catch (err) {
    handleIntelError(res, err, 'Failed to compare properties.');
  }
});

intelligenceRouter.get('/properties/assessed', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const data = await intelligenceRepository.queryAssessedProperties(req.tenantContext!, {
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : null,
      maxPrice: req.query.maxPrice ? Number(req.query.maxPrice) : null,
      minPrice: req.query.minPrice ? Number(req.query.minPrice) : null,
      minAreaSqft: req.query.minAreaSqft ? Number(req.query.minAreaSqft) : null,
      maxAreaSqft: req.query.maxAreaSqft ? Number(req.query.maxAreaSqft) : null,
      facing: typeof req.query.facing === 'string' ? req.query.facing : null,
      city: typeof req.query.city === 'string' ? req.query.city : null,
      propertyType: typeof req.query.propertyType === 'string' ? req.query.propertyType : null,
      onlyConfirmedAvailable: req.query.onlyConfirmedAvailable === 'true',
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, ...data });
  } catch (err) {
    handleIntelError(res, err, 'Failed to query assessed properties.');
  }
});

// =========================================================================
// Phase 3: Universal Product / Project Matching Intelligence & Feedback
// =========================================================================

intelligenceRouter.get('/matching/adapters', authenticateToken, withSaasTenant('org:read'), async (_req: AuthRequest, res: Response) => {
  res.json({ success: true, adapters: universalMatchingService.listAdapters() });
});

intelligenceRouter.post('/matching/universal/run', authenticateToken, withSaasTenant('properties:read'), validateBody(runUniversalMatchingSchema), async (req: AuthRequest, res: Response) => {
  try {
    const result = await universalMatchingService.runUniversalMatching(req.tenantContext!, {
      customerId: req.body.customerId,
      industry: req.body.industry,
      parentGroupId: req.body.parentGroupId ?? null,
      overrides: req.body.overrides,
    });
    res.json({ success: true, result });
  } catch (err) {
    handleIntelError(res, err, 'Failed to run universal catalog matching.');
  }
});

intelligenceRouter.get('/matching/recommendations/:customerId', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const limit = req.query.limit ? Math.max(1, Math.min(50, Number(req.query.limit))) : 10;
    const industry = typeof req.query.industry === 'string' ? req.query.industry : 'real_estate';
    const parentGroupId = typeof req.query.projectId === 'string' && req.query.projectId.trim() ? req.query.projectId.trim() : null;
    const result = await universalMatchingService.runUniversalMatching(req.tenantContext!, {
      customerId: String(req.params.customerId),
      industry,
      parentGroupId,
      overrides: { limit },
    });
    res.json({ success: true, result });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load customer recommendations.');
  }
});

intelligenceRouter.post('/matching/feedback', authenticateToken, withSaasTenant('properties:read'), validateBody(recordFeedbackSchema), async (req: AuthRequest, res: Response) => {
  try {
    const feedback = await universalMatchingService.recordRecommendationFeedback(req.tenantContext!, req.body);
    res.status(201).json({ success: true, feedback });
  } catch (err) {
    handleIntelError(res, err, 'Failed to record recommendation feedback.');
  }
});

intelligenceRouter.get('/matching/feedback', authenticateToken, withSaasTenant('properties:read'), async (req: AuthRequest, res: Response) => {
  try {
    const feedback = await universalMatchingService.listRecommendationFeedback(req.tenantContext!, {
      customerId: typeof req.query.customerId === 'string' ? req.query.customerId : undefined,
      catalogItemId: typeof req.query.catalogItemId === 'string' ? req.query.catalogItemId : undefined,
      outcomeStatus: typeof req.query.outcomeStatus === 'string' ? req.query.outcomeStatus : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, feedback });
  } catch (err) {
    handleIntelError(res, err, 'Failed to load recommendation feedback.');
  }
});

// =========================================================================
// Phase 7: Universal Business Pulse, Trends & Proactive Attention Board
// =========================================================================

intelligenceRouter.get('/business-pulse', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const pulse = await universalBusinessInsightsService.getBusinessPulse(req.tenantContext!, {
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
      industryOverride: typeof req.query.industry === 'string' ? req.query.industry : null,
    });
    res.json({ success: true, pulse });
  } catch (err) {
    handleIntelError(res, err, 'Unable to load your business overview right now.');
  }
});

intelligenceRouter.get(
  '/analytics/series',
  authenticateToken,
  withSaasTenant('org:read'),
  rateLimit('analytics_read', Number(process.env.ANALYTICS_RATE_LIMIT || 120), 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const series = await universalBusinessInsightsService.getAdvancedAnalyticsSeries(req.tenantContext!, {
      days: req.query.days ? Number(req.query.days) : undefined,
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
    });
    res.json({ success: true, series });
  } catch (err) {
    handleIntelError(res, err, 'Unable to load advanced analytics series.');
  }
});

// =========================================================================
// Milestones 5 & 6 (Stage 3G): Metric Registry, Sales/Employee Intelligence & Excel Reports
// =========================================================================

intelligenceRouter.get('/metrics/registry', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const metrics = listAuthorizedMetrics(req.tenantContext!);
    res.json({ success: true, metrics });
  } catch (err) {
    handleIntelError(res, err, 'Unable to load business metric definitions.');
  }
});

intelligenceRouter.get('/sales', authenticateToken, withSaasTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const compare = req.query.compare === 'yoy' ? 'yoy' : 'previous_period';
    const report = await salesIntelligenceService.getSalesOverview(req.tenantContext!, {
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
      compare,
    });
    res.json({ success: true, report });
  } catch (err) {
    handleIntelError(res, err, 'Unable to compute sales intelligence.');
  }
});

intelligenceRouter.get('/employees', authenticateToken, withSaasTenant('org:manage'), async (req: AuthRequest, res: Response) => {
  try {
    const report = await salesIntelligenceService.getEmployeePerformance(req.tenantContext!, {
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
    });
    res.json({ success: true, report });
  } catch (err) {
    handleIntelError(res, err, 'Unable to compute employee performance intelligence.');
  }
});

intelligenceRouter.get('/anomalies', authenticateToken, withSaasTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const sales = await salesIntelligenceService.getSalesOverview(req.tenantContext!, {
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
    });
    res.json({ success: true, anomalies: sales.anomalies, forecastEligibility: sales.forecastEligibility });
  } catch (err) {
    handleIntelError(res, err, 'Unable to compute business anomalies.');
  }
});

intelligenceRouter.get('/forecast', authenticateToken, withSaasTenant('projects:read'), async (req: AuthRequest, res: Response) => {
  try {
    const sales = await salesIntelligenceService.getSalesOverview(req.tenantContext!);
    res.json({ success: true, forecast: sales.forecastEligibility });
  } catch (err) {
    handleIntelError(res, err, 'Unable to assess forecast eligibility.');
  }
});

intelligenceRouter.get(
  '/reports/export',
  authenticateToken,
  withSaasTenant('projects:read'),
  rateLimit('analytics_export', Number(process.env.ANALYTICS_EXPORT_RATE_LIMIT || 30), 60_000, { keyStrategy: 'user_or_tenant' }),
  async (req: AuthRequest, res: Response) => {
  try {
    const rawType = String(req.query.type || 'SALES_PERFORMANCE').trim().toUpperCase() as ExcelReportType;
    if (!SUPPORTED_EXCEL_REPORT_TYPES.includes(rawType)) {
      return res.status(400).json({
        error: `Unsupported report type '${rawType}'. Supported: ${SUPPORTED_EXCEL_REPORT_TYPES.join(', ')}`,
      });
    }
    const generated = await excelReportService.generateIntelligenceExcelReport(req.tenantContext!, {
      reportType: rawType,
      from: typeof req.query.from === 'string' ? req.query.from : null,
      to: typeof req.query.to === 'string' ? req.query.to : null,
    });
    res.setHeader('Content-Type', generated.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${generated.filename}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(generated.buffer);
  } catch (err) {
    handleIntelError(res, err, 'Failed to generate Excel intelligence report.');
  }
});
