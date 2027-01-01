import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Inbox,
  Info,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  XCircle,
  Zap,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

interface CommunicationExecutionWorkspaceProps {
  organizationId?: string;
}

type ExecTab = 'OVERVIEW' | 'PROVIDERS' | 'EXECUTIONS' | 'INBOUND';

export const CommunicationExecutionWorkspace: React.FC<CommunicationExecutionWorkspaceProps> = ({
  organizationId,
}) => {
  const loadEpochRef = useRef(0);
  const [tab, setTab] = useState<ExecTab>('OVERVIEW');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [analytics, setAnalytics] = useState<any | null>(null);
  const [providerData, setProviderData] = useState<any | null>(null);
  const [executions, setExecutions] = useState<any[]>([]);
  const [selectedExec, setSelectedExec] = useState<any | null>(null);
  const [readyCampaigns, setReadyCampaigns] = useState<any[]>([]);
  const [inboundMsgs, setInboundMsgs] = useState<any[]>([]);
  const [suppressions, setSuppressions] = useState<any[]>([]);

  // Provider Config form
  const [provChannel, setProvChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT'>('WHATSAPP_OFFICIAL');
  const [provName, setProvName] = useState('mock_whatsapp');
  const [provLabel, setProvLabel] = useState('');
  const [provSender, setProvSender] = useState('');
  const [provEndpoint, setProvEndpoint] = useState('');
  const [provSecret, setProvSecret] = useState('');
  const [provWebhookSecret, setProvWebhookSecret] = useState('');
  const [provEnabled, setProvEnabled] = useState(true);
  const [provVerified, setProvVerified] = useState(true);
  const [provRateLimit, setProvRateLimit] = useState('60');
  const [provPeId, setProvPeId] = useState('');
  const [savingProv, setSavingProv] = useState(false);

  // Preflight & Create Execution
  const [preflightCampaignId, setPreflightCampaignId] = useState('');
  const [providerTemplateName, setProviderTemplateName] = useState('');
  const [dltTemplateId, setDltTemplateId] = useState('');
  const [preflightResult, setPreflightResult] = useState<any | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    setSelectedExec(null);
    setPreflightResult(null);
    setError(null);
    setNotice(null);
    void loadAll(epoch);
  }, [organizationId]);

  const loadAll = async (epoch = loadEpochRef.current) => {
    setLoading(true);
    try {
      const [an, pr, ex, camps, inb, sup] = await Promise.all([
        api.getExecutionAnalytics(),
        api.listExecutionProviders(),
        api.listExecutions(),
        api.listStudioCampaigns().catch(() => ({ campaigns: [] })),
        api.listInboundCommunications().catch(() => ({ messages: [] })),
        api.listCommunicationSuppressions().catch(() => ({ suppressions: [] })),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setAnalytics(an);
      setProviderData(pr);
      setExecutions(ex.executions || []);
      const eligibleCamps = (camps.campaigns || []).filter(
        (c: any) => c.status === 'READY_FOR_EXECUTION' || c.status === 'APPROVED'
      );
      setReadyCampaigns(eligibleCamps);
      if (eligibleCamps.length > 0 && !preflightCampaignId) {
        setPreflightCampaignId(eligibleCamps[0].id);
      }
      setInboundMsgs(inb.messages || []);
      setSuppressions(sup.suppressions || []);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setError(err?.message || 'Failed to load Communication Execution Engine.');
    } finally {
      if (epoch === loadEpochRef.current) setLoading(false);
    }
  };

  const openExecution = async (executionId: string) => {
    setError(null);
    try {
      const det = await api.getExecutionDetail(executionId);
      setSelectedExec(det);
      setTab('EXECUTIONS');
    } catch (err: any) {
      setError(err?.message || 'Unable to load execution details.');
    }
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProv(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.upsertExecutionProvider({
        channelType: provChannel,
        providerName: provName,
        displayLabel: provLabel.trim() || `${provName} (${provChannel})`,
        isEnabled: provEnabled,
        senderIdentifier: provSender.trim() || null,
        senderVerified: provVerified,
        endpointUrl: provEndpoint.trim() || null,
        secretValue: provSecret.trim() || null,
        webhookSecret: provWebhookSecret.trim() || null,
        rateLimitPerMinute: Number(provRateLimit) || 60,
        metadata: provChannel === 'SMS_DLT' ? { peId: provPeId.trim(), peTmBound: Boolean(provPeId.trim()) } : {},
      });
      setProvSecret(''); // Clear secret from browser memory immediately after save
      setProvWebhookSecret('');
      setNotice(`Provider ${res.config.providerName} saved with server-side encrypted credentials (${res.config.secretMaskedHint}).`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Could not save provider configuration.');
    } finally {
      setSavingProv(false);
    }
  };

  const handleRunPreflight = async () => {
    if (!preflightCampaignId) return;
    setBusyAction(true);
    setError(null);
    setPreflightResult(null);
    try {
      const res = await api.preflightCampaignExecution({
        campaignId: preflightCampaignId,
        providerTemplateName: providerTemplateName.trim() || null,
        dltTemplateId: dltTemplateId.trim() || null,
      });
      setPreflightResult(res.preflight);
    } catch (err: any) {
      setError(err?.message || 'Preflight validation failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateExecution = async () => {
    if (!preflightCampaignId) return;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createCampaignExecution({
        campaignId: preflightCampaignId,
        providerTemplateName: providerTemplateName.trim() || null,
        dltTemplateId: dltTemplateId.trim() || null,
      });
      setSelectedExec(res);
      setNotice(`Execution ${res.execution.id} queued (${res.execution.total_items} recipient item(s)) via ${res.execution.provider_name}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to create execution.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleControl = async (action: 'START' | 'PAUSE' | 'RESUME' | 'CANCEL') => {
    if (!selectedExec) return;
    if (action === 'CANCEL' && !window.confirm('Cancel remaining unsent messages? Already submitted messages cannot be recalled.')) {
      return;
    }
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const det = await api.controlCampaignExecution(selectedExec.execution.id, { action });
      setSelectedExec(det);
      setNotice(`Execution transitioned to ${det.execution.status}.`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || `Action ${action} failed.`);
    } finally {
      setBusyAction(false);
    }
  };

  const handleWorkerTick = async () => {
    if (!selectedExec) return;
    setBusyAction(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.triggerExecutionWorkerTick({ executionId: selectedExec.execution.id, batchSize: 20 });
      const s = res.summary;
      setNotice(
        `Worker ${s.workerId}: claimed ${s.claimedCount}, submitted ${s.submitted}, skipped ${s.skipped}, retried ${s.retried}, dead-letter ${s.deadLettered}, unknown ${s.unknown}.`
      );
      await openExecution(selectedExec.execution.id);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Worker tick failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRetryItem = async (itemId: string) => {
    setBusyAction(true);
    setError(null);
    try {
      await api.retryExecutionItem(itemId);
      setNotice(`Item ${itemId} re-queued for safe retry.`);
      if (selectedExec) await openExecution(selectedExec.execution.id);
    } catch (err: any) {
      setError(err?.message || 'Retry failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleReconcileItem = async (itemId: string, resolution: 'MARK_DELIVERED' | 'MARK_FAILED' | 'CANCEL') => {
    setBusyAction(true);
    setError(null);
    try {
      await api.reconcileUnknownExecutionItem(itemId, {
        resolution,
        reason: `Operator verified status in Execution Monitor (${resolution})`,
      });
      setNotice(`Uncertain item ${itemId} reconciled (${resolution}).`);
      if (selectedExec) await openExecution(selectedExec.execution.id);
    } catch (err: any) {
      setError(err?.message || 'Reconciliation failed.');
    } finally {
      setBusyAction(false);
    }
  };

  const m = analytics?.metrics;
  const health = analytics?.operationalHealth;

  const providerOptionsByChannel: Record<string, string[]> = {
    WHATSAPP_OFFICIAL: ['mock_whatsapp', 'meta_whatsapp'],
    EMAIL_SMTP: ['mock_email', 'configurable_email'],
    SMS_DLT: ['mock_sms', 'india_dlt_sms'],
    TELEGRAM_BOT: ['mock_telegram', 'telegram_bot'],
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', width: '100%' }}>
      {/* Sub-Header */}
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Zap size={16} color="#34d399" />
            <strong style={{ color: '#fff', fontSize: '1rem' }}>Multi-Channel Communication Execution Engine (Stage 5.6)</strong>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
            Durable queue, 20-point pre-dispatch consent revalidation, provider adapters, webhook delivery tracking, and dead-letter recovery.
          </div>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {[
            { key: 'OVERVIEW', label: 'Analytics & Health', icon: Activity },
            { key: 'PROVIDERS', label: `Providers (${providerData?.configs?.length ?? 0})`, icon: Server },
            { key: 'EXECUTIONS', label: `Executions (${executions.length})`, icon: Play },
            { key: 'INBOUND', label: `Inbound & Opt-Outs (${inboundMsgs.length})`, icon: Inbox },
          ].map(t => {
            const Icon = t.icon;
            return (
              <button
                key={t.key}
                className={`btn btn-sm ${tab === t.key ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setTab(t.key as ExecTab)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <Icon size={13} /> {t.label}
              </button>
            );
          })}
          <button className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {error && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {notice}
        </div>
      )}

      {/* TAB 1: ANALYTICS & HEALTH */}
      {tab === 'OVERVIEW' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.7rem' }}>
            {[
              { label: 'Active Executions', value: m?.activeExecutions ?? 0 },
              { label: 'Queued', value: m?.queuedMessages ?? 0 },
              { label: 'Provider Accepted', value: m?.submittedAcceptedMessages ?? 0 },
              { label: 'Delivered', value: m?.deliveredMessages ?? 0 },
              { label: 'Read', value: m?.readMessages ?? 0 },
              { label: 'Dead Letter / Failed', value: (m?.deadLetterMessages ?? 0) + (m?.failedMessages ?? 0) },
              { label: 'Unknown (Reconcile)', value: m?.unknownReconciliationMessages ?? 0 },
              { label: 'Inbound Replies', value: m?.inboundReplies ?? 0 },
              { label: 'Opt-Outs / Suppressed', value: `${m?.optOutEvents ?? 0} / ${m?.activeSuppressions ?? 0}` },
            ].map(k => (
              <div key={k.label} className="card" style={{ padding: '0.85rem 1rem' }}>
                <div style={{ fontSize: '0.7rem', color: '#94a3b8', textTransform: 'uppercase' }}>{k.label}</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fff', marginTop: '0.2rem' }}>{k.value}</div>
              </div>
            ))}
          </div>
          {m?.metricsDefinitionsNotice && (
            <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.24)', fontSize: '0.8rem', color: '#cbd5e1' }}>
              <Info size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              {m.metricsDefinitionsNotice}
            </div>
          )}
          {health && (
            <div className="card" style={{ padding: '0.95rem 1.1rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
              <strong style={{ color: '#fff' }}>Operational Health:</strong>{' '}
              Enabled Providers: <strong>{health.enabledProvidersCount}/{health.configuredProvidersCount}</strong> · Queue Depth: <strong>{health.queueDepth}</strong> · Dead Letter: <strong>{health.deadLetterDepth}</strong> · Master Encryption Key: <strong>{health.masterEncryptionKeyConfigured ? 'Configured (ENV)' : 'Local Dev Ephemeral Key'}</strong>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: PROVIDER CONFIGURATION */}
      {tab === 'PROVIDERS' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          <form onSubmit={handleSaveProvider} className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Configure Channel Provider</strong>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <select
                value={provChannel}
                onChange={e => {
                  const ch = e.target.value as any;
                  setProvChannel(ch);
                  setProvName(providerOptionsByChannel[ch][0]);
                }}
              >
                <option value="WHATSAPP_OFFICIAL">WhatsApp Official</option>
                <option value="EMAIL_SMTP">Email Channel</option>
                <option value="SMS_DLT">SMS (India DLT)</option>
                <option value="TELEGRAM_BOT">Telegram Bot</option>
              </select>
              <select value={provName} onChange={e => setProvName(e.target.value)}>
                {(providerOptionsByChannel[provChannel] || []).map(p => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
            <input placeholder="Display label" value={provLabel} onChange={e => setProvLabel(e.target.value)} />
            <input placeholder="Sender ID / Phone Number ID / From Email / 6-char SMS Header" value={provSender} onChange={e => setProvSender(e.target.value)} />
            <input placeholder="Provider Endpoint URL (optional for WhatsApp/Telegram/Mock)" value={provEndpoint} onChange={e => setProvEndpoint(e.target.value)} />
            {provChannel === 'SMS_DLT' && (
              <input placeholder="TRAI DLT Principal Entity ID (e.g. TM-123456789012)" value={provPeId} onChange={e => setProvPeId(e.target.value)} />
            )}
            <input type="password" placeholder="API Token / Secret (encrypted server-side, never shown again)" value={provSecret} onChange={e => setProvSecret(e.target.value)} />
            <input type="password" placeholder="Webhook Verification Secret (optional)" value={provWebhookSecret} onChange={e => setProvWebhookSecret(e.target.value)} />
            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.8rem', color: '#cbd5e1' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}><input type="checkbox" checked={provEnabled} onChange={e => setProvEnabled(e.target.checked)} style={{ width: 'auto' }} /> Enabled</label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}><input type="checkbox" checked={provVerified} onChange={e => setProvVerified(e.target.checked)} style={{ width: 'auto' }} /> Sender Verified</label>
              <QuantityStepper
                label="Rate limit:"
                value={Number(provRateLimit) || 60}
                onChange={v => setProvRateLimit(String(v))}
                min={1}
                max={10000}
                step={10}
                unit="/min"
                ariaLabel="Provider rate limit per minute"
              />
            </div>
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingProv}>
              <ShieldCheck size={14} /> {savingProv ? 'Encrypting & Saving...' : 'Save Provider Configuration'}
            </button>
          </form>

          <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Configured Providers (Masked Credentials)</strong>
            {(providerData?.configs || []).length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No providers configured yet. Use a mock provider for zero-cost testing.</div>
            ) : (
              (providerData?.configs || []).map((c: any) => (
                <div key={c.id} style={{ padding: '0.7rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', fontSize: '0.8rem', color: '#cbd5e1' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff' }}>{c.displayLabel}</strong>
                    <span style={{ color: c.isEnabled ? '#34d399' : '#94a3b8', fontWeight: 700 }}>{c.isEnabled ? 'ENABLED' : 'DISABLED'}</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                    {c.channelType} · {c.providerName} {c.isMock ? '(Mock — Local Only)' : '(Live Adapter)'} · Rate: {c.rateLimitPerMinute}/min
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '0.15rem' }}>
                    Secret: {c.secretMaskedHint} · Webhook Secret: {c.webhookSecretMaskedHint}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* TAB 3: PREFLIGHT, EXECUTIONS & MESSAGE INSPECTOR */}
      {tab === 'EXECUTIONS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Preflight & Queue Creation */}
          <div className="card" style={{ padding: '1.05rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Preflight &amp; Queue Approved Stage 5.5 Campaign</strong>
            {readyCampaigns.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>
                No APPROVED or READY_FOR_EXECUTION campaigns yet. Approve a campaign in Campaign Studio first.
              </div>
            ) : (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.55rem' }}>
                  <select value={preflightCampaignId} onChange={e => setPreflightCampaignId(e.target.value)}>
                    {readyCampaigns.map(c => (
                      <option key={c.id} value={c.id}>{c.name} ({c.primary_channel} · {c.status})</option>
                    ))}
                  </select>
                  <input placeholder="Meta Template Name (for live WhatsApp)" value={providerTemplateName} onChange={e => setProviderTemplateName(e.target.value)} />
                  <input placeholder="TRAI DLT Template ID (for live SMS)" value={dltTemplateId} onChange={e => setDltTemplateId(e.target.value)} />
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleRunPreflight} disabled={busyAction}>
                    Run Preflight Revalidation
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleCreateExecution} disabled={busyAction}>
                    Queue Durable Execution
                  </button>
                </div>
              </>
            )}

            {preflightResult && (
              <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', fontSize: '0.8rem', color: '#cbd5e1' }}>
                <div>
                  Preflight: <strong style={{ color: preflightResult.readyToExecute ? '#34d399' : '#f87171' }}>{preflightResult.readyToExecute ? 'READY' : 'BLOCKED'}</strong> · Live Eligible: <strong>{preflightResult.liveEligibleCount}</strong> · Opted-Out Now: <strong>{preflightResult.optedOutNow}</strong> · Suppressed: <strong>{preflightResult.suppressedNow}</strong>
                </div>
                {(preflightResult.blockingErrors || []).map((e: string, i: number) => (
                  <div key={i} style={{ color: '#fca5a5' }}>• [BLOCKING] {e}</div>
                ))}
                {(preflightResult.warnings || []).map((w: string, i: number) => (
                  <div key={i} style={{ color: '#fde68a' }}>• [WARNING] {w}</div>
                ))}
              </div>
            )}
          </div>

          {/* Executions List */}
          <div className="card" style={{ padding: '1.05rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Campaign Executions ({executions.length})</strong>
            {executions.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No executions queued yet.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                {executions.map(ex => (
                  <button
                    key={ex.id}
                    type="button"
                    onClick={() => void openExecution(ex.id)}
                    style={{
                      textAlign: 'left',
                      padding: '0.65rem 0.8rem',
                      borderRadius: 8,
                      background: selectedExec?.execution?.id === ex.id ? 'rgba(212,175,55,0.14)' : 'rgba(15,23,42,0.5)',
                      border: `1px solid ${selectedExec?.execution?.id === ex.id ? 'rgba(212,175,55,0.55)' : 'rgba(148,163,184,0.18)'}`,
                      cursor: 'pointer',
                      color: '#cbd5e1',
                      fontSize: '0.8rem',
                    }}
                  >
                    <strong style={{ color: '#fff' }}>{ex.id}</strong> · {ex.channel_type} ({ex.provider_name}) · Status: <strong style={{ color: '#d4af37' }}>{ex.status}</strong> · Items: {ex.total_items}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Selected Execution Monitor & Message Inspector */}
          {selectedExec && (
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                <div>
                  <strong style={{ color: '#fff', fontSize: '0.96rem' }}>Execution {selectedExec.execution.id}</strong>
                  <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                    Status: <strong style={{ color: '#d4af37' }}>{selectedExec.execution.status}</strong> · Provider: {selectedExec.execution.provider_name}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  {['CREATED', 'PREFLIGHT_PASSED'].includes(selectedExec.execution.status) && (
                    <button className="btn btn-primary btn-sm" onClick={() => void handleControl('START')} disabled={busyAction}>
                      <Play size={13} /> Start
                    </button>
                  )}
                  {selectedExec.execution.status === 'RUNNING' && (
                    <>
                      <button className="btn btn-primary btn-sm" onClick={() => void handleWorkerTick()} disabled={busyAction}>
                        <Zap size={13} /> Process Batch
                      </button>
                      <button className="btn btn-secondary btn-sm" onClick={() => void handleControl('PAUSE')} disabled={busyAction}>
                        <Pause size={13} /> Pause
                      </button>
                    </>
                  )}
                  {selectedExec.execution.status === 'PAUSED' && (
                    <button className="btn btn-primary btn-sm" onClick={() => void handleControl('RESUME')} disabled={busyAction}>
                      <Play size={13} /> Resume
                    </button>
                  )}
                  {!['COMPLETED', 'CANCELLED'].includes(selectedExec.execution.status) && (
                    <button className="btn btn-secondary btn-sm" onClick={() => void handleControl('CANCEL')} disabled={busyAction}>
                      <XCircle size={13} /> Cancel Unsent
                    </button>
                  )}
                </div>
              </div>

              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid rgba(148,163,184,0.2)', textAlign: 'left', color: '#94a3b8' }}>
                      <th style={{ padding: '0.45rem' }}>Recipient</th>
                      <th style={{ padding: '0.45rem' }}>State</th>
                      <th style={{ padding: '0.45rem' }}>Attempts</th>
                      <th style={{ padding: '0.45rem' }}>Consent Check</th>
                      <th style={{ padding: '0.45rem' }}>Provider Ref / Error</th>
                      <th style={{ padding: '0.45rem' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(selectedExec.items || []).map((it: any) => (
                      <tr key={it.id} style={{ borderBottom: '1px solid rgba(148,163,184,0.12)', color: '#e2e8f0' }}>
                        <td style={{ padding: '0.45rem' }}>{it.maskedRecipient}</td>
                        <td style={{ padding: '0.45rem', fontWeight: 700 }}>{it.dispatchState}</td>
                        <td style={{ padding: '0.45rem' }}>{it.attemptCount}/{it.maxAttempts}</td>
                        <td style={{ padding: '0.45rem' }}>{it.consentRevalidationStatus}</td>
                        <td style={{ padding: '0.45rem' }}>{it.providerMessageId || it.lastErrorMessage || '—'}</td>
                        <td style={{ padding: '0.45rem' }}>
                          {(it.dispatchState === 'DEAD_LETTER' || it.dispatchState === 'FAILED') && (
                            <button className="btn btn-secondary btn-sm" onClick={() => void handleRetryItem(it.id)} disabled={busyAction}>
                              <RotateCcw size={12} /> Retry
                            </button>
                          )}
                          {it.dispatchState === 'UNKNOWN' && (
                            <div style={{ display: 'flex', gap: '0.3rem', flexWrap: 'wrap' }}>
                              <button className="btn btn-secondary btn-sm" onClick={() => void handleReconcileItem(it.id, 'MARK_DELIVERED')} disabled={busyAction}>
                                <CheckCircle2 size={12} /> Delivered
                              </button>
                              <button className="btn btn-secondary btn-sm" onClick={() => void handleReconcileItem(it.id, 'MARK_FAILED')} disabled={busyAction}>
                                <AlertTriangle size={12} /> Failed
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: INBOUND REPLIES & SUPPRESSIONS */}
      {tab === 'INBOUND' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          <div className="card" style={{ padding: '1.05rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Inbound Replies &amp; Opt-Outs ({inboundMsgs.length})</strong>
            {inboundMsgs.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No inbound provider messages recorded yet.</div>
            ) : (
              inboundMsgs.map(im => (
                <div key={im.id} style={{ padding: '0.65rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', fontSize: '0.79rem', color: '#cbd5e1' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.35rem' }}>
                    <strong style={{ color: '#fff' }}>{im.maskedSender} ({im.channelType})</strong>
                    <span style={{ color: im.isOptOut ? '#f87171' : '#34d399', fontWeight: 700 }}>
                      {im.isOptOut ? `OPT-OUT (${im.optOutKeyword})` : im.resolutionStatus}
                    </span>
                  </div>
                  <div style={{ marginTop: '0.2rem' }}>{im.messageText}</div>
                </div>
              ))
            )}
          </div>

          <div className="card" style={{ padding: '1.05rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.94rem' }}>Channel Suppression List ({suppressions.length})</strong>
            {suppressions.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No suppressed contacts recorded.</div>
            ) : (
              suppressions.map((s: any) => (
                <div key={s.id} style={{ padding: '0.6rem', borderRadius: 8, background: 'rgba(239,68,68,0.08)', fontSize: '0.78rem', color: '#fca5a5' }}>
                  <strong>{s.masked_contact}</strong> ({s.channel_type}) — {s.reason} via {s.source}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};
