import express, { Request, Response } from 'express';
import { z } from 'zod';
import { authenticateToken, AuthRequest } from '../middleware/auth.ts';
import { rateLimit, validateBody } from '../middleware/security.ts';
import { relationshipSpaceService } from '../services/relationship/relationshipSpaceService.ts';
import { TenantDomainError } from '../services/tenant/types.ts';
import { withSaasTenant } from './saasApi.ts';

function handleRelationshipError(res: Response, err: unknown, fallback = 'Relationship space request failed.') {
  if (err instanceof TenantDomainError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  console.error('[Relationship API Error]', { message: err instanceof Error ? err.message : 'unknown error' });
  return res.status(500).json({ error: fallback });
}

const reasonSchema = z.object({
  reason: z.string().trim().min(3).max(300).optional(),
}).strict();

// =========================================================================
// Public / Customer-Facing Relationship Space Routes (/api/r/:token/*)
// =========================================================================
export const publicRelationshipRouter = express.Router();

publicRelationshipRouter.get(
  '/:token',
  rateLimit('relationship-public', 60, 60_000),
  async (req: Request, res: Response) => {
    try {
      const overview = await relationshipSpaceService.resolvePublicSpaceByToken(String(req.params.token || ''), {
        userAgent: req.headers['user-agent'] || null,
        ip: req.ip || null,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, overview });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load relationship space.');
    }
  }
);

publicRelationshipRouter.get(
  '/:token/workspace',
  rateLimit('relationship-verified', 90, 60_000),
  async (req: Request, res: Response) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const workspace = await relationshipSpaceService.resolveVerifiedSpaceByToken(
        String(req.params.token || ''),
        bearer,
        {
          userAgent: req.headers['user-agent'] || null,
          ip: req.ip || null,
        }
      );
      res.setHeader('Cache-Control', 'no-store');
      res.json({ success: true, workspace });
    } catch (err) {
      handleRelationshipError(res, err, 'Unable to load verified relationship workspace.');
    }
  }
);

// =========================================================================
// Staff / CRM Relationship Space Management Routes (/api/crm/relationships/*)
// =========================================================================
export const crmRelationshipRouter = express.Router();

crmRelationshipRouter.get(
  '/customer/:customerId',
  authenticateToken,
  withSaasTenant('org:read'),
  async (req: AuthRequest, res: Response) => {
    try {
      const detail = await relationshipSpaceService.getSpaceForCustomer(req.tenantContext!, String(req.params.customerId));
      res.json({ success: true, relationshipSpace: detail });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to load customer relationship space.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/provision',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.ensureRelationshipSpace(req.tenantContext!, {
        customerId: String(req.params.customerId),
        source: 'STAFF_PROVISION',
      });
      res.status(result.created ? 201 : 200).json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to provision customer relationship space.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/rotate',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(reasonSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.rotateToken(
        req.tenantContext!,
        String(req.params.customerId),
        req.body?.reason
      );
      res.json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to rotate relationship URL token.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/revoke',
  authenticateToken,
  withSaasTenant('org:manage'),
  validateBody(reasonSchema),
  async (req: AuthRequest, res: Response) => {
    try {
      const space = await relationshipSpaceService.revokeToken(
        req.tenantContext!,
        String(req.params.customerId),
        req.body?.reason
      );
      res.json({ success: true, space });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to revoke relationship URL token.');
    }
  }
);

crmRelationshipRouter.post(
  '/customer/:customerId/onboard',
  authenticateToken,
  withSaasTenant('projects:write'),
  async (req: AuthRequest, res: Response) => {
    try {
      const result = await relationshipSpaceService.onboardHistoricalCustomer(
        req.tenantContext!,
        String(req.params.customerId)
      );
      res.status(result.spaceCreated ? 201 : 200).json({ success: true, ...result });
    } catch (err) {
      handleRelationshipError(res, err, 'Failed to onboard historical customer into relationship space.');
    }
  }
);
