import { ScopeContext, assertStaffContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { realEstateCatalogAdapter } from './realEstateCatalogAdapter.ts';
import { recommendationFeedbackRepository } from './recommendationFeedbackRepository.ts';
import {
  CatalogMatchingAdapter,
  RecommendationFeedbackRecord,
  RecommendationFeedbackStatus,
  RecommendationOutcomeStatus,
  UniversalMatchingOverrides,
  UniversalMatchingResult,
} from './types.ts';
import { CatalogMatchingRegistry, runDeterministicUniversalMatching } from './universalMatchingEngine.ts';

function assertMatchingPermissions(ctx: ScopeContext): void {
  assertStaffContext(ctx);
  if (ctx.source !== 'staff') return;
  const perms = new Set(ctx.permissions || []);
  for (const perm of ['org:read', 'projects:read', 'properties:read'] as const) {
    if (!perms.has(perm)) {
      throw new TenantDomainError(
        403,
        'PERMISSION_DENIED',
        `Independent authorization failed: missing '${perm}' permission.`
      );
    }
  }
}

export const catalogMatchingRegistry = new CatalogMatchingRegistry<ScopeContext>();
catalogMatchingRegistry.register(realEstateCatalogAdapter);

export const universalMatchingService = {
  registerAdapter(adapter: CatalogMatchingAdapter<ScopeContext>) {
    catalogMatchingRegistry.register(adapter);
  },

  listAdapters() {
    return catalogMatchingRegistry.list();
  },

  async runUniversalMatching(
    ctx: ScopeContext,
    input: {
      customerId: string;
      industry?: string;
      parentGroupId?: string | null;
      overrides?: UniversalMatchingOverrides;
    }
  ): Promise<UniversalMatchingResult> {
    assertMatchingPermissions(ctx);

    const industry = (input.industry || 'real_estate').trim().toLowerCase();
    const adapter = catalogMatchingRegistry.get(industry);
    if (!adapter) {
      throw new TenantDomainError(
        400,
        'MATCHING_ADAPTER_NOT_FOUND',
        `No catalog matching adapter registered for industry '${industry}'.`
      );
    }

    const [profile, items, feedbackMap] = await Promise.all([
      adapter.extractCustomerProfile(ctx, input.customerId),
      adapter.loadCatalogItems(ctx, { parentGroupId: input.parentGroupId ?? null }),
      recommendationFeedbackRepository.getLatestFeedbackMapForCustomer(ctx, input.customerId),
    ]);

    if (!profile) {
      throw new TenantDomainError(404, 'CUSTOMER_NOT_FOUND', 'Customer not found in this organization.');
    }

    const criteria = await adapter.buildCriteria(ctx, profile, {
      ...input.overrides,
      requiredParentGroupId: input.overrides?.requiredParentGroupId ?? input.parentGroupId ?? null,
    });

    return runDeterministicUniversalMatching({
      adapterId: adapter.adapterId,
      adapterVersion: adapter.adapterVersion,
      industry: adapter.industry,
      profile,
      items,
      criteria,
      overrides: input.overrides,
      feedbackByItemId: feedbackMap,
      scoreSoftCriteria: (item, p, c, ov) => adapter.scoreSoftCriteria(item, p, c, ov),
      suggestNextAction: (item, p, ev) => adapter.suggestNextAction(item, p, ev),
    });
  },

  async recordRecommendationFeedback(
    ctx: ScopeContext,
    input: {
      customerId: string;
      catalogItemId: string;
      industry?: string;
      runId?: string | null;
      feedbackStatus: RecommendationFeedbackStatus;
      outcomeStatus?: RecommendationOutcomeStatus;
      notes?: string | null;
      mismatchReason?: string | null;
      matchScoreSnapshot?: number | null;
      confidenceSnapshot?: number | null;
    }
  ): Promise<RecommendationFeedbackRecord> {
    assertMatchingPermissions(ctx);
    return recommendationFeedbackRepository.recordFeedback(ctx, input);
  },

  async listRecommendationFeedback(
    ctx: ScopeContext,
    filters: { customerId?: string; catalogItemId?: string; outcomeStatus?: string; limit?: number } = {}
  ): Promise<RecommendationFeedbackRecord[]> {
    assertMatchingPermissions(ctx);
    return recommendationFeedbackRepository.listFeedback(ctx, filters);
  },
};
