/**
 * Phase 8 — Operational Monitoring & Alerting Service
 *
 * Tracks application health, database connectivity, worker queue metrics,
 * communication failures, webhook delivery health, AI circuit health, and
 * process resource usage without exposing secrets or customer PII.
 */
import { getDb } from '../../db/database.ts';
import { getPostgresHealth, isPostgresEnabled } from '../../db/postgres/index.ts';
import { assertStaffContext, ScopeContext } from '../../repositories/types.ts';
import { getProviderCircuitHealth } from '../ai/universalAiGateway.ts';
import { getWorkerHealthMetrics } from '../../workers/commWorker.ts';

export interface OperationalAlert {
  severity: 'CRITICAL' | 'WARNING' | 'INFO';
  code: string;
  message: string;
  remediation: string;
}

export interface OperationalStatusReport {
  status: 'HEALTHY' | 'DEGRADED' | 'CRITICAL';
  checkedAt: string;
  uptimeSeconds: number;
  database: {
    engine: 'POSTGRESQL' | 'SQLITE';
    connected: boolean;
  };
  communications: {
    pending: number;
    retryWait: number;
    failed: number;
    deadLetter: number;
    delivered24h: number;
    workerMetrics: ReturnType<typeof getWorkerHealthMetrics>;
  };
  webhooks: {
    activeEndpoints: number;
    retryWaitDeliveries: number;
    deadLetterDeliveries: number;
    delivered24h: number;
  };
  notifications: {
    unreadStaff: number;
    unreadCustomers: number;
  };
  ai: {
    circuitBreakers: Record<string, unknown>;
    openCircuits: number;
    errors24h: number;
  };
  resources: {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
  };
  alerts: OperationalAlert[];
}

export const operationalMonitoringService = {
  async getOperationalStatus(ctx: ScopeContext): Promise<OperationalStatusReport> {
    assertStaffContext(ctx);
    const orgId = ctx.organizationId;
    const now = new Date();
    const yesterdayIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

    let dbConnected = true;
    const engine: 'POSTGRESQL' | 'SQLITE' = isPostgresEnabled() ? 'POSTGRESQL' : 'SQLITE';
    if (engine === 'POSTGRESQL') {
      const pg = await getPostgresHealth();
      dbConnected = pg.healthy;
    }

    const db = getDb();
    const safeCount = (sql: string, params: unknown[]): number => {
      try {
        const r = db.prepare(sql).get(...params) as { c?: number } | undefined;
        return Number(r?.c || 0);
      } catch {
        return 0;
      }
    };

    const commPending = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'PENDING'`, [orgId]);
    const commRetry = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'RETRY_WAIT'`, [orgId]);
    const commFailed = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'FAILED'`, [orgId]);
    const commDead = safeCount(`SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'DEAD_LETTER'`, [orgId]);
    const commDelivered24h = safeCount(
      `SELECT COUNT(*) AS c FROM comm_outbox_messages WHERE organization_id = ? AND status = 'DELIVERED' AND updated_at >= ?`,
      [orgId, yesterdayIso]
    );

    const activeEndpoints = safeCount(`SELECT COUNT(*) AS c FROM webhook_endpoints WHERE organization_id = ? AND status = 'ACTIVE'`, [orgId]);
    const whRetry = safeCount(`SELECT COUNT(*) AS c FROM webhook_deliveries WHERE organization_id = ? AND status = 'RETRY_WAIT'`, [orgId]);
    const whDead = safeCount(`SELECT COUNT(*) AS c FROM webhook_deliveries WHERE organization_id = ? AND status = 'DEAD_LETTER'`, [orgId]);
    const whDelivered24h = safeCount(
      `SELECT COUNT(*) AS c FROM webhook_deliveries WHERE organization_id = ? AND status = 'DELIVERED' AND updated_at >= ?`,
      [orgId, yesterdayIso]
    );

    const unreadStaff = safeCount(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE organization_id = ? AND audience_type = 'STAFF' AND is_read = 0`, [orgId]);
    const unreadCustomers = safeCount(`SELECT COUNT(*) AS c FROM viyaan_notifications WHERE organization_id = ? AND audience_type = 'CUSTOMER' AND is_read = 0`, [orgId]);

    const aiErrors24h = safeCount(
      `SELECT COUNT(*) AS c FROM ai_usage_ledger WHERE organization_id = ? AND status = 'ERROR' AND created_at >= ?`,
      [orgId, yesterdayIso]
    );

    const circuitBreakers: Record<string, any> = {
      groq: getProviderCircuitHealth(orgId, 'groq'),
      openai_compatible: getProviderCircuitHealth(orgId, 'openai_compatible'),
      ollama: getProviderCircuitHealth(orgId, 'ollama'),
      lm_studio: getProviderCircuitHealth(orgId, 'lm_studio'),
    };
    const openCircuits = Object.values(circuitBreakers).filter(v => v && v.state === 'OPEN').length;

    const mem = process.memoryUsage();
    const rssMb = Math.round((mem.rss / 1024 / 1024) * 10) / 10;
    const heapUsedMb = Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10;
    const heapTotalMb = Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10;

    const alerts: OperationalAlert[] = [];
    if (!dbConnected) {
      alerts.push({
        severity: 'CRITICAL',
        code: 'DATABASE_UNAVAILABLE',
        message: 'Primary database connection is currently unavailable.',
        remediation: 'Check database container health and connection environment variables.',
      });
    }
    if (commDead > 0) {
      alerts.push({
        severity: 'WARNING',
        code: 'COMM_DEAD_LETTER_BACKLOG',
        message: `${commDead} message(s) could not be delivered after all retry attempts.`,
        remediation: 'Review provider settings and delivery logs in Settings → Integrations & Channels.',
      });
    }
    if (whDead > 0) {
      alerts.push({
        severity: 'WARNING',
        code: 'WEBHOOK_DEAD_LETTER_BACKLOG',
        message: `${whDead} webhook event(s) failed after all retry attempts.`,
        remediation: 'Verify the receiving endpoint URL and response status in Settings → API & Webhooks.',
      });
    }
    if (openCircuits > 0) {
      alerts.push({
        severity: 'WARNING',
        code: 'AI_PROVIDER_CIRCUIT_OPEN',
        message: `${openCircuits} external AI provider connection(s) temporarily paused after repeated errors; company-records fallback is active.`,
        remediation: 'Verify AI provider credentials and endpoint availability in Settings → AI & Privacy.',
      });
    }

    const status: OperationalStatusReport['status'] = !dbConnected
      ? 'CRITICAL'
      : alerts.some(a => a.severity === 'WARNING')
        ? 'DEGRADED'
        : 'HEALTHY';

    return {
      status,
      checkedAt: now.toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database: { engine, connected: dbConnected },
      communications: {
        pending: commPending,
        retryWait: commRetry,
        failed: commFailed,
        deadLetter: commDead,
        delivered24h: commDelivered24h,
        workerMetrics: getWorkerHealthMetrics(),
      },
      webhooks: {
        activeEndpoints,
        retryWaitDeliveries: whRetry,
        deadLetterDeliveries: whDead,
        delivered24h: whDelivered24h,
      },
      notifications: { unreadStaff, unreadCustomers },
      ai: { circuitBreakers, openCircuits, errors24h: aiErrors24h },
      resources: { rssMb, heapUsedMb, heapTotalMb },
      alerts,
    };
  },
};
