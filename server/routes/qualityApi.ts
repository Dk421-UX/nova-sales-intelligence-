import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { validateBody } from '../middleware/security.ts';
import { qualityRepository } from '../repositories/qualityRepository.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleQualityError(res: Response, err: unknown, fallback = 'Record quality request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Quality API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const updateRulesSchema = z.object({
  defaultCountryCode: z.string().trim().min(2).max(4).optional(),
  phoneDialCode: z.string().trim().min(1).max(8).optional(),
  defaultCurrency: z.string().trim().min(3).max(6).optional(),
  dateFormat: z.enum(['DMY', 'MDY', 'YMD']).optional(),
  thresholds: z.object({
    exact: z.number().int().min(60).max(100).optional(),
    strongProbable: z.number().int().min(40).max(95).optional(),
    possible: z.number().int().min(25).max(85).optional(),
  }).strict().optional(),
  customRules: z.record(z.string(), z.unknown()).optional(),
}).strict();

const updateIssueSchema = z.object({
  status: z.enum(['OPEN', 'RESOLVED', 'DISMISSED']),
}).strict();

const candidateDecisionSchema = z.object({
  decision: z.enum(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DEFERRED', 'CLOSED']),
  reviewNotes: z.string().max(1000).optional(),
}).strict();

const resolveConflictSchema = z.object({
  resolution: z.enum(['RESOLVED_LEFT', 'RESOLVED_RIGHT', 'RESOLVED_CUSTOM', 'DISMISSED']),
  customValue: z.string().max(500).optional(),
  resolutionNotes: z.string().max(1000).optional(),
}).strict();

const executeMergeSchema = z.object({
  survivingCustomerId: z.string().trim().min(1).max(160),
  mergedCustomerId: z.string().trim().min(1).max(160),
  candidateId: z.string().trim().max(160).nullable().optional(),
  idempotencyKey: z.string().trim().min(4).max(200).optional(),
  preferredFields: z.object({
    customerName: z.string().trim().min(1).max(200).optional(),
    city: z.string().trim().max(100).optional(),
    address: z.string().trim().max(500).optional(),
  }).strict().optional(),
  notes: z.string().max(1000).optional(),
}).strict();

const remediateMergeSchema = z.object({
  notes: z.string().max(1000).optional(),
}).strict();

export const qualityRouter = Router();

qualityRouter.get('/overview', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const overview = await qualityRepository.getQualityOverview(req.tenantContext!);
    res.json({ success: true, overview });
  } catch (err) {
    handleQualityError(res, err, 'Failed to load record quality overview.');
  }
});

qualityRouter.patch('/rules', authenticateToken, withSaasTenant('org:manage'), validateBody(updateRulesSchema), async (req: AuthRequest, res: Response) => {
  try {
    const rules = await qualityRepository.updateCleaningRules(req.tenantContext!, req.body);
    res.json({ success: true, rules });
  } catch (err) {
    handleQualityError(res, err, 'Failed to update regional standardization rules.');
  }
});

qualityRouter.post('/assess', authenticateToken, withSaasTenant('properties:write'), async (req: AuthRequest, res: Response) => {
  try {
    const summary = await qualityRepository.runRecordQualityAssessment(req.tenantContext!);
    res.json({ success: true, summary });
  } catch (err) {
    handleQualityError(res, err, 'Failed to run record quality assessment.');
  }
});

qualityRouter.get('/issues', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const issues = await qualityRepository.listQualityIssues(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      severity: typeof req.query.severity === 'string' ? req.query.severity : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, issues });
  } catch (err) {
    handleQualityError(res, err, 'Failed to list record quality issues.');
  }
});

qualityRouter.patch('/issues/:issueId', authenticateToken, withSaasTenant('properties:write'), validateBody(updateIssueSchema), async (req: AuthRequest, res: Response) => {
  try {
    const issue = await qualityRepository.updateQualityIssueStatus(req.tenantContext!, String(req.params.issueId), req.body.status);
    res.json({ success: true, issue });
  } catch (err) {
    handleQualityError(res, err, 'Failed to update issue status.');
  }
});

qualityRouter.get('/candidates', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const candidates = await qualityRepository.listMatchCandidates(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, candidates });
  } catch (err) {
    handleQualityError(res, err, 'Failed to list duplicate customer candidates.');
  }
});

qualityRouter.patch('/candidates/:candidateId/decision', authenticateToken, withSaasTenant('properties:write'), validateBody(candidateDecisionSchema), async (req: AuthRequest, res: Response) => {
  try {
    const candidate = await qualityRepository.updateCandidateDecision(
      req.tenantContext!,
      String(req.params.candidateId),
      req.body.decision,
      req.body.reviewNotes
    );
    res.json({ success: true, candidate });
  } catch (err) {
    handleQualityError(res, err, 'Failed to save duplicate review decision.');
  }
});

qualityRouter.get('/conflicts', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const conflicts = await qualityRepository.listFieldConflicts(req.tenantContext!, {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    });
    res.json({ success: true, conflicts });
  } catch (err) {
    handleQualityError(res, err, 'Failed to list information conflicts.');
  }
});

qualityRouter.patch('/conflicts/:conflictId/resolve', authenticateToken, withSaasTenant('properties:write'), validateBody(resolveConflictSchema), async (req: AuthRequest, res: Response) => {
  try {
    const conflict = await qualityRepository.resolveFieldConflict(req.tenantContext!, String(req.params.conflictId), req.body);
    res.json({ success: true, conflict });
  } catch (err) {
    handleQualityError(res, err, 'Failed to resolve information conflict.');
  }
});

qualityRouter.get('/merges', authenticateToken, withSaasTenant('org:read'), async (req: AuthRequest, res: Response) => {
  try {
    const merges = await qualityRepository.listMergeHistory(req.tenantContext!, req.query.limit ? Number(req.query.limit) : 50);
    res.json({ success: true, merges });
  } catch (err) {
    handleQualityError(res, err, 'Failed to list merge history.');
  }
});

qualityRouter.post('/merges', authenticateToken, withSaasTenant('properties:write'), validateBody(executeMergeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const merge = await qualityRepository.executeCustomerMerge(req.tenantContext!, req.body);
    res.status(merge.idempotentReplay ? 200 : 201).json({ success: true, merge, idempotentReplay: Boolean(merge.idempotentReplay) });
  } catch (err) {
    handleQualityError(res, err, 'Failed to merge customer profiles.');
  }
});

qualityRouter.post('/merges/:mergeId/remediate', authenticateToken, withSaasTenant('org:manage'), validateBody(remediateMergeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const merge = await qualityRepository.remediateCustomerMerge(req.tenantContext!, String(req.params.mergeId), req.body.notes);
    res.json({ success: true, merge });
  } catch (err) {
    handleQualityError(res, err, 'Failed to restore merged customer profile.');
  }
});
