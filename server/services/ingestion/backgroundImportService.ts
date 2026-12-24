/**
 * Milestone 6 — Durable Non-Blocking Background Import Execution Service
 *
 * Ensures large Excel/CSV confirmed imports execute asynchronously in bounded batches
 * without blocking Express HTTP requests or hitting Render request timeouts.
 * Progress, cancellation (`cancel_requested`), and failure recovery persist in the
 * existing `imports` table (`GET /api/crm/ingestion/:importId/progress`, `POST /:importId/recover`).
 */
import { ingestionRepository } from '../../repositories/ingestionRepository.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { TenantDomainError } from '../tenant/types.ts';
import { approveAndExecuteIngestion } from './orchestrator.ts';

interface InFlightImportJob {
  importId: string;
  organizationId: string;
  startedAt: string;
  promise: Promise<{ status: string; appliedCount?: number; failedCount?: number; error?: string }>;
}

const activeJobs = new Map<string, InFlightImportJob>();
// Keep the terminal result briefly after the in-process job leaves activeJobs.
// This closes the race where a fast import completes before the caller polls.
const completedJobs = new Map<string, { result: Awaited<InFlightImportJob['promise']>; completedAt: number }>();
const COMPLETED_RESULT_TTL_MS = 5 * 60_000;

function pruneCompletedJobs(now = Date.now()) {
  for (const [importId, entry] of completedJobs) {
    if (now - entry.completedAt > COMPLETED_RESULT_TTL_MS) completedJobs.delete(importId);
  }
}

export const backgroundImportService = {
  /**
   * Validates the staged import belongs to `ctx.organizationId`, checks idempotency so
   * already-processing or already-applied imports are not double-executed, and schedules
   * bounded-batch background execution returning promptly for HTTP 202 responses.
   */
  async enqueueApprovedImportAsync(
    ctx: ScopeContext,
    importId: string,
    options: { skipInvalid?: boolean; allowWarnings?: boolean; batchSize?: number; timeoutMs?: number } = {}
  ): Promise<{
    accepted: boolean;
    importId: string;
    status: string;
    alreadyInProgress?: boolean;
    alreadyApplied?: boolean;
    pollUrl: string;
  }> {
    assertStaffContext(ctx);
    const detail = await ingestionRepository.getImportDetail(ctx, importId, { limit: 1 });
    if (!detail?.importRecord) {
      throw new TenantDomainError(404, 'IMPORT_NOT_FOUND', `Import '${importId}' not found in this organization.`);
    }

    const currentStatus = String(detail.importRecord.lifecycle_status || detail.importRecord.status || '').toUpperCase();
    const pollUrl = `/api/crm/ingestion/${encodeURIComponent(importId)}/progress`;

    if (currentStatus === 'APPLIED' || currentStatus === 'COMPLETED') {
      return { accepted: true, importId, status: currentStatus, alreadyApplied: true, pollUrl };
    }
    if (activeJobs.has(importId) || currentStatus === 'PROCESSING') {
      return { accepted: true, importId, status: 'PROCESSING', alreadyInProgress: true, pollUrl };
    }

    const batchSize = Math.max(10, Math.min(500, Number(options.batchSize ?? 100)));
    const timeoutMs = Math.max(10_000, Math.min(300_000, Number(options.timeoutMs ?? 180_000)));

    const jobPromise = new Promise<{ status: string; appliedCount?: number; failedCount?: number; error?: string }>(resolve => {
      setImmediate(async () => {
        try {
          const res = await approveAndExecuteIngestion(ctx, importId, {
            skipInvalid: options.skipInvalid ?? true,
            allowWarnings: options.allowWarnings ?? true,
            batchSize,
            timeoutMs,
          });
          resolve({
            // Preserve the public/legacy import completion contract while the
            // persisted lifecycle column uses the more descriptive COMPLETED.
            status: res.lifecycleStatus === 'COMPLETED' ? 'APPLIED' : res.lifecycleStatus,
            appliedCount: res.appliedCount,
            failedCount: res.failedCount,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Background import execution failed.';
          console.error('[BackgroundImport] Execution failed', { importId, organizationId: ctx.organizationId, message: msg });
          resolve({ status: 'FAILED', error: msg });
        } finally {
          activeJobs.delete(importId);
        }
      });
    });

    // Capture the terminal result independently of activeJobs. The promise is
    // intentionally shared so waitForJob observes the same result whether the
    // import is still processing or has already completed.
    jobPromise.then(result => {
      completedJobs.set(importId, { result, completedAt: Date.now() });
      pruneCompletedJobs();
    });

    activeJobs.set(importId, {
      importId,
      organizationId: ctx.organizationId,
      startedAt: new Date().toISOString(),
      promise: jobPromise,
    });

    return {
      accepted: true,
      importId,
      status: 'PROCESSING',
      pollUrl,
    };
  },

  async waitForJob(importId: string): Promise<{ status: string; appliedCount?: number; failedCount?: number; error?: string } | null> {
    pruneCompletedJobs();
    const job = activeJobs.get(importId);
    if (job) return job.promise;
    return completedJobs.get(importId)?.result || null;
  },

  getActiveJobCount(): number {
    return activeJobs.size;
  },
};
