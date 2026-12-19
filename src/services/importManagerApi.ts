// Dedicated client API module for the Data Import Manager & Safe Cleanup UI.
// Kept separate from src/services/api.ts so it stays inside the lazy-loaded Data Hub chunk.
import { isExpiredAccessTokenResponse, refreshStaffAccessToken } from './authRefresh.ts';

const API_BASE = '/api/crm/ingestion';
const AUTH_TOKEN_KEY = 'nova_auth_token';
const ACTIVE_ORG_KEY = 'nova_active_org_id';

function buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const orgId = localStorage.getItem(ACTIVE_ORG_KEY);
  if (orgId) headers['X-Organization-Id'] = orgId;
  return headers;
}

async function fetchJson<T>(path: string, init: RequestInit = {}, fallback = 'Request failed', didRefresh = false): Promise<T> {
  const reqHeaders = buildHeaders((init.headers as Record<string, string>) || {});
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: init.credentials ?? 'include',
    // Import history and deletion previews must always come from the server.
    // A stale history response could otherwise reintroduce a deleted import in
    // the Data Manager immediately after a successful cleanup.
    cache: init.cache ?? 'no-store',
    headers: reqHeaders,
  });
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const data = await res.json();
    if (!res.ok) {
      if (reqHeaders.Authorization && !didRefresh && isExpiredAccessTokenResponse(res.status, data)) {
        const nextToken = await refreshStaffAccessToken();
        if (nextToken) {
          return fetchJson<T>(path, init, fallback, true);
        }
      }
      const err: any = new Error(data?.error || data?.message || `${fallback} (HTTP ${res.status})`);
      err.status = res.status;
      err.code = data?.code;
      throw err;
    }
    return data as T;
  }
  const txt = await res.text().catch(() => '');
  throw new Error(txt.slice(0, 180) || `${fallback} (HTTP ${res.status})`);
}

export interface ManagedImportItem {
  id: string;
  organization_id: string;
  project_id?: string | null;
  filename: string;
  sheet_name?: string | null;
  dataset_category?: string;
  lifecycle_status: string;
  status?: string;
  uploaded_by?: string | null;
  total_rows: number;
  valid_rows: number;
  warning_rows: number;
  error_count: number;
  imported_count: number;
  processed_rows: number;
  progress_percent: number;
  source_size_bytes: number;
  has_source_file: boolean;
  is_test_import: boolean;
  is_protected: boolean;
  cancel_requested: boolean;
  duplicate_file_copies: number;
  is_actively_running: boolean;
  is_stuck: boolean;
  last_heartbeat_at?: string | null;
  failure_summary?: string | null;
  created_at?: string | null;
  completed_at?: string | null;
}

export interface ManagedImportsSummary {
  totalImports: number;
  testImportsCount: number;
  protectedCount: number;
  stuckOrFailedCount: number;
  duplicateUploadsCount: number;
  totalRows: number;
}

export interface ManagedImportsResponse {
  success: boolean;
  imports: ManagedImportItem[];
  summary: ManagedImportsSummary;
}

export interface ImportProgressReport {
  importId: string;
  filename: string;
  lifecycleStatus: string;
  totalRows: number;
  processedRows: number;
  progressPercent: number;
  batchSize: number;
  isActivelyRunning: boolean;
  isStuck: boolean;
  cancelRequested: boolean;
  lastHeartbeatAt: string | null;
  failureSummary: string | null;
  outcomeCounts: Record<string, number>;
  topErrors: Array<{ rowIndex: number; message: string }>;
}

export interface CleanupPlanPublic {
  importId: string;
  filename: string;
  lifecycleStatus: string;
  datasetCategory: string;
  isTestImport: boolean;
  isProtected: boolean;
  eligible: boolean;
  blockReason: string | null;
  sourceStorageKey: string | null;
  exclusiveDeleteCounts: {
    customers: number;
    customerPurchases: number;
    customerContacts: number;
    properties: number;
    projects: number;
    buildings: number;
    floors: number;
    enquiries: number;
    ingestionRecords: number;
    importRows: number;
    totalBusinessRecords: number;
  };
  preservedSharedCounts: {
    sharedOrCrossModuleCustomers: number;
    protectedOrReferencedProperties: number;
    protectedOrReferencedProjects: number;
    totalPreserved: number;
    reasons: string[];
  };
}

export interface CleanupPreviewResult {
  mode: 'SELECTED' | 'ALL_TEST_IMPORTS';
  imports: CleanupPlanPublic[];
  notFoundIds: string[];
  totals: {
    selectedImports: number;
    notFoundImports: number;
    eligibleImports: number;
    protectedImports: number;
    blockedImports: number;
    exclusiveRecordsToDelete: number;
    stagedRowsToDelete: number;
    preservedSharedRecords: number;
    storageFilesToDelete: number;
  };
  recommendations: string[];
}

export interface CleanupExecuteResult {
  success: boolean;
  deletedCount: number;
  skippedCount: number;
  failedCount: number;
  deletedImports: Array<{
    importId: string;
    filename: string;
    deletedCounts: CleanupPlanPublic['exclusiveDeleteCounts'];
    preservedCount: number;
    storageCleaned: boolean;
  }>;
  skippedImports: Array<{ importId: string; filename?: string; reason: string }>;
  failedImports: Array<{ importId: string; filename?: string; error: string }>;
}

export const importManagerApi = {
  listImports(params: {
    q?: string;
    status?: string;
    category?: string;
    onlyTest?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<ManagedImportsResponse> {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.status && params.status !== 'ALL') qs.set('status', params.status);
    if (params.category && params.category !== 'ALL') qs.set('category', params.category);
    if (params.onlyTest) qs.set('onlyTest', 'true');
    qs.set('limit', String(params.limit ?? 80));
    qs.set('offset', String(params.offset ?? 0));
    return fetchJson<ManagedImportsResponse>(`/history?${qs.toString()}`, { method: 'GET' }, 'Failed to load imports');
  },

  getProgress(importId: string): Promise<{ success: boolean; progress: ImportProgressReport }> {
    return fetchJson<{ success: boolean; progress: ImportProgressReport }>(
      `/${encodeURIComponent(importId)}/progress`,
      { method: 'GET' },
      'Failed to load import progress'
    );
  },

  async downloadOriginalFile(importId: string, fallbackFilename: string): Promise<void> {
    const res = await fetch(`${API_BASE}/${encodeURIComponent(importId)}/source-download`, {
      method: 'GET',
      headers: buildHeaders(),
    });
    if (!res.ok) {
      let msg = `Unable to download original file (HTTP ${res.status})`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {}
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackFilename || `import-${importId}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  cancelImport(importId: string): Promise<{ success: boolean; importRecord: any }> {
    return fetchJson<{ success: boolean; importRecord: any }>(
      `/${encodeURIComponent(importId)}/cancel`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      'Failed to cancel import'
    );
  },

  recoverImport(importId: string): Promise<{ success: boolean; importRecord: any }> {
    return fetchJson<{ success: boolean; importRecord: any }>(
      `/${encodeURIComponent(importId)}/recover`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
      'Failed to recover stuck import'
    );
  },

  updateFlags(importId: string, flags: { isTestImport?: boolean; isProtected?: boolean }): Promise<{ success: boolean; importRecord: any }> {
    return fetchJson<{ success: boolean; importRecord: any }>(
      `/${encodeURIComponent(importId)}/flags`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(flags) },
      'Failed to update import flags'
    );
  },

  previewCleanup(payload: { importIds?: string[]; mode?: 'SELECTED' | 'ALL_TEST_IMPORTS' }): Promise<{ success: boolean; preview: CleanupPreviewResult }> {
    return fetchJson<{ success: boolean; preview: CleanupPreviewResult }>(
      '/cleanup/preview',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to generate safe deletion preview'
    );
  },

  deleteSingle(importId: string, reason?: string): Promise<CleanupExecuteResult> {
    return fetchJson<CleanupExecuteResult>(
      `/${encodeURIComponent(importId)}?confirmed=true`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, reason: reason || 'Individual dataset deleted via Data Import Manager' }),
      },
      'Failed to delete dataset'
    );
  },

  executeBulkCleanup(payload: {
    importIds?: string[];
    mode?: 'SELECTED' | 'ALL_TEST_IMPORTS';
    confirmed: boolean;
    reason?: string;
  }): Promise<CleanupExecuteResult> {
    return fetchJson<CleanupExecuteResult>(
      '/cleanup/execute',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
      'Failed to execute bulk cleanup'
    );
  },
};
