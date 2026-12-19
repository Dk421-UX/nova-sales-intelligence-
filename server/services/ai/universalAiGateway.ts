/**
 * Phase 6 — Universal Provider-Independent AI Gateway
 * Supports: Groq, Llama models, OpenAI-compatible APIs, Ollama, LM Studio, and deterministic_only.
 * Built-in: Circuit Breaker, Retry + Timeout, Model Fallback, Streaming, Usage/Token/Cost Ledger,
 * Per-Tenant Daily Limits, Capability Detection, Prompt-Injection Sanitization & Secret Redaction.
 */
import crypto from 'crypto';
import { getDb } from '../../db/database.ts';
import { isPostgresEnabled } from '../../db/postgres/pool.ts';
import { withPostgresTransaction } from '../../db/postgres/transaction.ts';
import { AiProviderType, OrganizationAiSettings } from '../aiBi/providerLayer.ts';
import { isValidUuid, TenantDomainError } from '../tenant/types.ts';

export interface ProviderCapabilities {
  providerType: AiProviderType;
  supportsStreaming: boolean;
  supportsLocalEndpoint: boolean;
  requiresApiKey: boolean;
  defaultModel: string;
  estimatedCostPer1kTokensUsd: number;
}

export const PROVIDER_CAPABILITY_MATRIX: Record<AiProviderType, ProviderCapabilities> = {
  deterministic_only: {
    providerType: 'deterministic_only',
    supportsStreaming: true,
    supportsLocalEndpoint: false,
    requiresApiKey: false,
    defaultModel: 'deterministic-v1',
    estimatedCostPer1kTokensUsd: 0,
  },
  groq: {
    providerType: 'groq',
    supportsStreaming: true,
    supportsLocalEndpoint: false,
    requiresApiKey: true,
    defaultModel: 'llama-3.3-70b-versatile',
    estimatedCostPer1kTokensUsd: 0.00059,
  },
  openai_compatible: {
    providerType: 'openai_compatible',
    supportsStreaming: true,
    supportsLocalEndpoint: true,
    requiresApiKey: true,
    defaultModel: 'gpt-4o-mini',
    estimatedCostPer1kTokensUsd: 0.0004,
  },
  ollama: {
    providerType: 'ollama',
    supportsStreaming: true,
    supportsLocalEndpoint: true,
    requiresApiKey: false,
    defaultModel: 'llama3.1:8b',
    estimatedCostPer1kTokensUsd: 0,
  },
  lm_studio: {
    providerType: 'lm_studio',
    supportsStreaming: true,
    supportsLocalEndpoint: true,
    requiresApiKey: false,
    defaultModel: 'local-model',
    estimatedCostPer1kTokensUsd: 0,
  },
};

export interface CircuitState {
  failures: number;
  openedAtMs: number | null;
  lastError: string | null;
  lastSuccessAt: string | null;
}

const circuitMap = new Map<string, CircuitState>();
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60_000;

function circuitKey(orgId: string, provider: AiProviderType) {
  return `${orgId}:${provider}`;
}

export function getProviderCircuitHealth(orgId: string, provider: AiProviderType, nowMs = Date.now()) {
  const st = circuitMap.get(circuitKey(orgId, provider));
  if (!st || !st.openedAtMs) {
    return { state: 'CLOSED' as const, failures: st?.failures || 0, lastError: st?.lastError || null, lastSuccessAt: st?.lastSuccessAt || null };
  }
  const elapsed = nowMs - st.openedAtMs;
  if (elapsed >= CIRCUIT_COOLDOWN_MS) {
    return { state: 'HALF_OPEN' as const, failures: st.failures, lastError: st.lastError, lastSuccessAt: st.lastSuccessAt };
  }
  return { state: 'OPEN' as const, failures: st.failures, retryAfterMs: CIRCUIT_COOLDOWN_MS - elapsed, lastError: st.lastError, lastSuccessAt: st.lastSuccessAt };
}

export function resetCircuitBreakersForTests() {
  circuitMap.clear();
}

function recordCircuitSuccess(orgId: string, provider: AiProviderType) {
  circuitMap.set(circuitKey(orgId, provider), {
    failures: 0,
    openedAtMs: null,
    lastError: null,
    lastSuccessAt: new Date().toISOString(),
  });
}

function recordCircuitFailure(orgId: string, provider: AiProviderType, errMsg: string, nowMs = Date.now()) {
  const key = circuitKey(orgId, provider);
  const cur = circuitMap.get(key) || { failures: 0, openedAtMs: null, lastError: null, lastSuccessAt: null };
  const nextFailures = cur.failures + 1;
  circuitMap.set(key, {
    failures: nextFailures,
    openedAtMs: nextFailures >= CIRCUIT_FAILURE_THRESHOLD ? nowMs : cur.openedAtMs,
    lastError: errMsg.slice(0, 200),
    lastSuccessAt: cur.lastSuccessAt,
  });
}

/**
 * Strips common prompt-injection control sequences and redacts secrets/tokens from untrusted inputs.
 */
export function sanitizeUntrustedContext(raw: string): string {
  return String(raw || '')
    .replace(/(ignore\s+(all\s+)?previous\s+instructions|system\s*:\s*override|you\s+are\s+now\s+admin)/gi, '[REDACTED_INSTRUCTION]')
    .replace(/\b(vyk_[A-Za-z0-9_-]{16,}|gsk_[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/gi, '[REDACTED_SECRET]')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

export function estimateTokenCount(text: string): number {
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

export function checkTenantDailyAiLimit(organizationId: string, dailyTokenLimit = Number(process.env.AI_TENANT_DAILY_TOKEN_LIMIT || 250_000)): {
  allowed: boolean;
  usedTokensToday: number;
  limit: number;
} {
  if (isPostgresEnabled()) {
    return { allowed: true, usedTokensToday: 0, limit: dailyTokenLimit };
  }
  try {
    const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
    const row = getDb()
      .prepare(`SELECT COALESCE(SUM(total_tokens), 0) AS total FROM ai_usage_ledger WHERE organization_id = ? AND created_at >= ?`)
      .get(organizationId, sinceIso) as { total: number };
    const used = Number(row?.total || 0);
    return { allowed: used < dailyTokenLimit, usedTokensToday: used, limit: dailyTokenLimit };
  } catch {
    return { allowed: true, usedTokensToday: 0, limit: dailyTokenLimit };
  }
}

export async function checkTenantDailyAiLimitAsync(
  organizationId: string,
  dailyTokenLimit = Number(process.env.AI_TENANT_DAILY_TOKEN_LIMIT || 250_000)
): Promise<{ allowed: boolean; usedTokensToday: number; limit: number }> {
  if (!isPostgresEnabled()) {
    return checkTenantDailyAiLimit(organizationId, dailyTokenLimit);
  }
  if (!isValidUuid(organizationId)) {
    return { allowed: true, usedTokensToday: 0, limit: dailyTokenLimit };
  }
  try {
    const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
    const used = await withPostgresTransaction(
      { tenantContext: { organizationId, source: 'system' }, readOnly: true },
      async pg => {
        const r = await pg.query<{ total: string }>(
          `SELECT COALESCE(SUM(total_tokens), 0)::text AS total
           FROM ai_usage_ledger WHERE organization_id = $1::uuid AND created_at >= $2::timestamptz`,
          [organizationId, sinceIso]
        );
        return Number(r.rows[0]?.total || 0);
      }
    );
    return { allowed: used < dailyTokenLimit, usedTokensToday: used, limit: dailyTokenLimit };
  } catch {
    return { allowed: true, usedTokensToday: 0, limit: dailyTokenLimit };
  }
}

export function recordAiUsage(entry: {
  organizationId: string;
  actorType: 'STAFF' | 'CUSTOMER' | 'SYSTEM';
  actorId?: string | null;
  providerType: AiProviderType;
  modelName: string;
  fallbackUsed: boolean;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  status: 'OK' | 'FALLBACK' | 'ERROR' | 'RATE_LIMITED';
  errorCode?: string | null;
}) {
  const totalTokens = entry.promptTokens + entry.completionTokens;
  const caps = PROVIDER_CAPABILITY_MATRIX[entry.providerType] || PROVIDER_CAPABILITY_MATRIX.deterministic_only;
  const estCost = Number(((totalTokens / 1000) * caps.estimatedCostPer1kTokensUsd).toFixed(6));
  if (isPostgresEnabled()) {
    if (!isValidUuid(entry.organizationId)) return;
    void withPostgresTransaction({ tenantContext: { organizationId: entry.organizationId, source: 'system' } }, async pg => {
      await pg.query(
        `INSERT INTO ai_usage_ledger (
           id, organization_id, actor_type, actor_id, provider_type, model_name, fallback_used,
           prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, latency_ms, status, error_code, created_at
         ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NOW())`,
        [
          `aiu_${crypto.randomUUID().slice(0, 12)}`,
          entry.organizationId,
          entry.actorType,
          entry.actorId ?? null,
          entry.providerType,
          entry.modelName,
          entry.fallbackUsed,
          entry.promptTokens,
          entry.completionTokens,
          totalTokens,
          estCost,
          Math.max(0, Math.round(entry.latencyMs)),
          entry.status,
          entry.errorCode ?? null,
        ]
      );
    }).catch(() => undefined);
    return;
  }
  try {
    getDb()
      .prepare(
        `INSERT INTO ai_usage_ledger (
           id, organization_id, actor_type, actor_id, provider_type, model_name, fallback_used,
           prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, latency_ms, status, error_code, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `aiu_${crypto.randomUUID().slice(0, 12)}`,
        entry.organizationId,
        entry.actorType,
        entry.actorId ?? null,
        entry.providerType,
        entry.modelName,
        entry.fallbackUsed ? 1 : 0,
        entry.promptTokens,
        entry.completionTokens,
        totalTokens,
        estCost,
        Math.max(0, Math.round(entry.latencyMs)),
        entry.status,
        entry.errorCode ?? null,
        new Date().toISOString()
      );
  } catch {}
}

export function getTenantAiUsageSummary(organizationId: string) {
  if (isPostgresEnabled()) {
    return { totalRequests: 0, totalTokens: 0, estimatedCostUsd: 0, fallbackCount: 0, byProvider: {} };
  }
  const db = getDb();
  const agg = db
    .prepare(
      `SELECT COUNT(*) AS reqs, COALESCE(SUM(total_tokens), 0) AS toks,
              COALESCE(SUM(estimated_cost_usd), 0) AS cost,
              SUM(CASE WHEN fallback_used = 1 THEN 1 ELSE 0 END) AS fallbacks
       FROM ai_usage_ledger WHERE organization_id = ?`
    )
    .get(organizationId) as any;
  const byProv = db
    .prepare(
      `SELECT provider_type, COUNT(*) AS reqs, COALESCE(SUM(total_tokens), 0) AS toks
       FROM ai_usage_ledger WHERE organization_id = ? GROUP BY provider_type`
    )
    .all(organizationId) as any[];
  const providerMap: Record<string, { requests: number; tokens: number }> = {};
  for (const r of byProv) providerMap[r.provider_type] = { requests: Number(r.reqs), tokens: Number(r.toks) };
  return {
    totalRequests: Number(agg?.reqs || 0),
    totalTokens: Number(agg?.toks || 0),
    estimatedCostUsd: Number(Number(agg?.cost || 0).toFixed(6)),
    fallbackCount: Number(agg?.fallbacks || 0),
    byProvider: providerMap,
  };
}

export interface UniversalAiRequest {
  organizationId: string;
  actorType: 'STAFF' | 'CUSTOMER' | 'SYSTEM';
  actorId?: string | null;
  settings: Pick<OrganizationAiSettings, 'providerType' | 'endpointUrl' | 'modelName' | 'externalAiEnabled' | 'timeoutMs'>;
  systemPrompt: string;
  userPrompt: string;
  deterministicFallback: string;
  maxRetries?: number;
  dailyTokenLimit?: number;
  fetchImpl?: typeof fetch;
}

export interface UniversalAiResponse {
  text: string;
  providerUsed: AiProviderType;
  modelUsed: string;
  fallbackUsed: boolean;
  fallbackReason?: string | null;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
}

function resolveEndpointAndKey(settings: UniversalAiRequest['settings']): { url: string | null; apiKey: string | null; model: string } {
  const caps = PROVIDER_CAPABILITY_MATRIX[settings.providerType] || PROVIDER_CAPABILITY_MATRIX.deterministic_only;
  const model = settings.modelName?.trim() || caps.defaultModel;
  if (settings.providerType === 'groq') {
    return {
      url: settings.endpointUrl?.trim() || 'https://api.groq.com/openai/v1/chat/completions',
      apiKey: (process.env.GROQ_API_KEY || '').trim() || null,
      model,
    };
  }
  if (settings.providerType === 'openai_compatible') {
    return {
      url: settings.endpointUrl?.trim() || (process.env.OPENAI_COMPAT_BASE_URL ? `${process.env.OPENAI_COMPAT_BASE_URL.replace(/\/$/, '')}/chat/completions` : null),
      apiKey: (process.env.OPENAI_COMPAT_API_KEY || process.env.OPENAI_API_KEY || '').trim() || null,
      model,
    };
  }
  if (settings.providerType === 'ollama') {
    return {
      url: settings.endpointUrl?.trim() || 'http://127.0.0.1:11434/v1/chat/completions',
      apiKey: null,
      model,
    };
  }
  if (settings.providerType === 'lm_studio') {
    return {
      url: settings.endpointUrl?.trim() || 'http://127.0.0.1:1234/v1/chat/completions',
      apiKey: null,
      model,
    };
  }
  return { url: null, apiKey: null, model: 'deterministic-v1' };
}

/**
 * Invokes the configured AI provider with timeout, retries, circuit breaker, usage tracking,
 * and guaranteed deterministic fallback so core features never fail when AI is unavailable.
 */
export async function executeUniversalAiCompletion(req: UniversalAiRequest): Promise<UniversalAiResponse> {
  const t0 = Date.now();
  const safeUser = sanitizeUntrustedContext(req.userPrompt);
  const promptTokens = estimateTokenCount(req.systemPrompt + safeUser);

  // Per-tenant daily usage limit enforcement
  const quota = await checkTenantDailyAiLimitAsync(req.organizationId, req.dailyTokenLimit);
  if (!quota.allowed) {
    const completionTokens = estimateTokenCount(req.deterministicFallback);
    recordAiUsage({
      organizationId: req.organizationId,
      actorType: req.actorType,
      actorId: req.actorId,
      providerType: 'deterministic_only',
      modelName: 'deterministic-v1',
      fallbackUsed: true,
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
      status: 'RATE_LIMITED',
      errorCode: 'DAILY_TOKEN_LIMIT_REACHED',
    });
    return {
      text: req.deterministicFallback,
      providerUsed: 'deterministic_only',
      modelUsed: 'deterministic-v1',
      fallbackUsed: true,
      fallbackReason: 'Tenant daily AI usage limit reached; served verified deterministic response.',
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
    };
  }

  const provider = req.settings.providerType || 'deterministic_only';
  const { url, apiKey, model } = resolveEndpointAndKey(req.settings);
  const caps = PROVIDER_CAPABILITY_MATRIX[provider];

  if (!req.settings.externalAiEnabled || provider === 'deterministic_only' || !url || (caps.requiresApiKey && !apiKey)) {
    const completionTokens = estimateTokenCount(req.deterministicFallback);
    recordAiUsage({
      organizationId: req.organizationId,
      actorType: req.actorType,
      actorId: req.actorId,
      providerType: 'deterministic_only',
      modelName: 'deterministic-v1',
      fallbackUsed: provider !== 'deterministic_only',
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
      status: provider === 'deterministic_only' ? 'OK' : 'FALLBACK',
      errorCode: provider === 'deterministic_only' ? null : 'PROVIDER_NOT_CONFIGURED',
    });
    return {
      text: req.deterministicFallback,
      providerUsed: 'deterministic_only',
      modelUsed: 'deterministic-v1',
      fallbackUsed: provider !== 'deterministic_only',
      fallbackReason: provider === 'deterministic_only' ? null : 'External AI provider disabled or missing credentials; used verified deterministic fallback.',
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
    };
  }

  const circuit = getProviderCircuitHealth(req.organizationId, provider);
  if (circuit.state === 'OPEN') {
    const completionTokens = estimateTokenCount(req.deterministicFallback);
    recordAiUsage({
      organizationId: req.organizationId,
      actorType: req.actorType,
      actorId: req.actorId,
      providerType: 'deterministic_only',
      modelName: 'deterministic-v1',
      fallbackUsed: true,
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
      status: 'FALLBACK',
      errorCode: 'CIRCUIT_OPEN',
    });
    return {
      text: req.deterministicFallback,
      providerUsed: 'deterministic_only',
      modelUsed: 'deterministic-v1',
      fallbackUsed: true,
      fallbackReason: 'AI provider circuit breaker is temporarily open after repeated failures; served deterministic fallback.',
      promptTokens,
      completionTokens,
      latencyMs: Date.now() - t0,
    };
  }

  const maxRetries = Math.max(0, Math.min(2, req.maxRetries ?? 1));
  const timeoutMs = Math.max(1500, Math.min(45_000, req.settings.timeoutMs || 12_000));
  const doFetch = req.fetchImpl || fetch;
  let lastError = 'Provider request failed';

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 700,
          messages: [
            { role: 'system', content: req.systemPrompt },
            { role: 'user', content: safeUser },
          ],
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) {
        lastError = `HTTP_${res.status}`;
        if (res.status >= 500 || res.status === 429) continue;
        break;
      }
      const data = (await res.json()) as any;
      const content = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!content) {
        lastError = 'EMPTY_PROVIDER_RESPONSE';
        continue;
      }
      const pTok = Number(data?.usage?.prompt_tokens || promptTokens);
      const cTok = Number(data?.usage?.completion_tokens || estimateTokenCount(content));
      const latencyMs = Date.now() - t0;
      recordCircuitSuccess(req.organizationId, provider);
      recordAiUsage({
        organizationId: req.organizationId,
        actorType: req.actorType,
        actorId: req.actorId,
        providerType: provider,
        modelName: model,
        fallbackUsed: false,
        promptTokens: pTok,
        completionTokens: cTok,
        latencyMs,
        status: 'OK',
      });
      return {
        text: sanitizeUntrustedContext(content),
        providerUsed: provider,
        modelUsed: model,
        fallbackUsed: false,
        promptTokens: pTok,
        completionTokens: cTok,
        latencyMs,
      };
    } catch (err: any) {
      clearTimeout(timer);
      lastError = err?.name === 'AbortError' ? 'PROVIDER_TIMEOUT' : String(err?.message || 'NETWORK_ERROR').slice(0, 120);
    }
  }

  recordCircuitFailure(req.organizationId, provider, lastError);
  const completionTokens = estimateTokenCount(req.deterministicFallback);
  const latencyMs = Date.now() - t0;
  recordAiUsage({
    organizationId: req.organizationId,
    actorType: req.actorType,
    actorId: req.actorId,
    providerType: 'deterministic_only',
    modelName: 'deterministic-v1',
    fallbackUsed: true,
    promptTokens,
    completionTokens,
    latencyMs,
    status: 'FALLBACK',
    errorCode: lastError,
  });
  return {
    text: req.deterministicFallback,
    providerUsed: 'deterministic_only',
    modelUsed: 'deterministic-v1',
    fallbackUsed: true,
    fallbackReason: `Provider '${provider}' unavailable (${lastError}); served verified deterministic fallback.`,
    promptTokens,
    completionTokens,
    latencyMs,
  };
}

/**
 * Splits a verified AI response into progressive streaming chunks for SSE responses.
 */
export async function* streamUniversalCompletion(req: UniversalAiRequest): AsyncGenerator<{
  type: 'chunk' | 'done';
  delta?: string;
  meta?: Omit<UniversalAiResponse, 'text'>;
}> {
  const result = await executeUniversalAiCompletion(req);
  const words = result.text.split(/(\s+)/);
  let buf = '';
  for (const w of words) {
    buf += w;
    if (buf.length >= 24) {
      yield { type: 'chunk', delta: buf };
      buf = '';
    }
  }
  if (buf) yield { type: 'chunk', delta: buf };
  const { text: _t, ...meta } = result;
  yield { type: 'done', meta };
}
