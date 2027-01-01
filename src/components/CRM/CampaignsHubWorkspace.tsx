import React, { lazy, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Bell,
  CheckCircle2,
  ClipboardCheck,
  LayoutDashboard,
  Megaphone,
  MessageSquare,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { LazyBoundary } from './LazyBoundary.tsx';

const CampaignStudioWorkspace = lazy(() =>
  import('./CampaignStudioWorkspace.tsx').then(m => ({ default: m.CampaignStudioWorkspace }))
);
const CommunicationExecutionWorkspace = lazy(() =>
  import('./CommunicationExecutionWorkspace.tsx').then(m => ({ default: m.CommunicationExecutionWorkspace }))
);
const CampaignAudienceConsentPanel = lazy(() =>
  import('./CampaignAudienceConsentPanel.tsx').then(m => ({ default: m.CampaignAudienceConsentPanel }))
);
const CampaignPerformancePanel = lazy(() =>
  import('./CampaignPerformancePanel.tsx').then(m => ({ default: m.CampaignPerformancePanel }))
);
const CampaignManagerPanel = lazy(() =>
  import('./CampaignManagerPanel.tsx').then(m => ({ default: m.CampaignManagerPanel }))
);
const BusinessUpdatesPublisherPanel = lazy(() =>
  import('./BusinessUpdatesPublisherPanel.tsx').then(m => ({ default: m.BusinessUpdatesPublisherPanel }))
);
const BulkPushNotificationCenter = lazy(() =>
  import('./BulkPushNotificationCenter.tsx').then(m => ({ default: m.BulkPushNotificationCenter }))
);
const UniversalCommunicationCenter = lazy(() =>
  import('./UniversalCommunicationCenter.tsx').then(m => ({ default: m.UniversalCommunicationCenter }))
);
const CampaignWizardPanel = lazy(() =>
  import('./CampaignWizardPanel.tsx').then(m => ({ default: m.CampaignWizardPanel }))
);
const CommunicationsWorkspace = lazy(() =>
  import('./CommunicationsWorkspace.tsx').then(m => ({ default: m.CommunicationsWorkspace }))
);

export type CampaignsHubTab =
  | 'OVERVIEW'
  | 'UPDATES'
  | 'BULK_PUSH'
  | 'CUSTOMER_MESSAGES'
  | 'COMM_CENTER'
  | 'TEMPLATES'
  | 'FAILED_DELIVERIES'
  | 'WIZARD'
  | 'STUDIO'
  | 'AUDIENCE'
  | 'PREFERENCES'
  | 'APPROVALS'
  | 'DELIVERY'
  | 'PERFORMANCE';

interface CampaignsHubWorkspaceProps {
  organizationId: string;
  projects: Project[];
  propertiesEnabled?: boolean;
  isAdmin?: boolean;
  initialTab?: CampaignsHubTab;
  initialSegmentPreset?: string | null;
  onOpenChannelSettings?: () => void;
  onAskAi?: (prompt: string, context?: { contextLabel?: string | null }) => void;
}

const CHANNEL_CATALOG: Array<{
  channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT';
  label: string;
  prerequisite: string;
}> = [
  {
    channelType: 'WHATSAPP_OFFICIAL',
    label: 'WhatsApp Business Cloud API',
    prerequisite: 'Requires Meta Phone Number ID, Cloud API token, approved templates, and HTTPS webhook.',
  },
  {
    channelType: 'EMAIL_SMTP',
    label: 'Configurable Email',
    prerequisite: 'Requires authenticated email API/SMTP provider, verified sender domain (SPF/DKIM/DMARC).',
  },
  {
    channelType: 'SMS_DLT',
    label: 'SMS (India TRAI DLT)',
    prerequisite: 'Requires DLT Principal Entity ID, approved sender header, DLT template ID, and SMS gateway.',
  },
  {
    channelType: 'TELEGRAM_BOT',
    label: 'Telegram Bot API',
    prerequisite: 'Requires Bot API token; recipients must start or explicitly authorize the bot chat first.',
  },
];

function classifyProviderReadiness(cfg: any | undefined): { label: string; color: string; bg: string } {
  if (!cfg) return { label: 'Not Configured', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  if (!cfg.isEnabled && !cfg.is_enabled) return { label: 'Disabled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  const pname = String(cfg.providerName || cfg.provider_name || '');
  if (pname.startsWith('mock_')) {
    return { label: 'Mock Test Mode (Not Live)', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' };
  }
  const hasSecret = Boolean(cfg.hasSecret || cfg.secretMaskedHint || cfg.secret_masked_hint);
  const verified = Boolean(cfg.senderVerified ?? cfg.sender_verified);
  if (!hasSecret) return { label: 'Configuration Incomplete', color: '#f87171', bg: 'rgba(248,113,113,0.14)' };
  if (!verified) return { label: 'Awaiting Verification', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' };
  return { label: 'Ready for Approved Execution', color: '#34d399', bg: 'rgba(16,185,129,0.14)' };
}

export const CampaignsHubWorkspace: React.FC<CampaignsHubWorkspaceProps> = ({
  organizationId,
  projects,
  propertiesEnabled = false,
  isAdmin = true,
  initialTab = 'OVERVIEW',
  initialSegmentPreset = null,
  onOpenChannelSettings,
  onAskAi,
}) => {
  const [tab, setTab] = useState<CampaignsHubTab>(initialSegmentPreset ? 'WIZARD' : initialTab);
  const [studioOverview, setStudioOverview] = useState<any | null>(null);
  const [execAnalytics, setExecAnalytics] = useState<any | null>(null);
  const [providers, setProviders] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [validatingChannel, setValidatingChannel] = useState<string | null>(null);
  const [validationMsg, setValidationMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recentUpdates, setRecentUpdates] = useState<any[]>([]);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  useEffect(() => {
    if (initialSegmentPreset) {
      setTab('WIZARD');
    }
  }, [initialSegmentPreset]);

  const loadOverview = async () => {
    setLoading(true);
    setError(null);
    try {
      const [stOv, exAn, prRes, updRes] = await Promise.all([
        api.getCampaignStudioOverview().catch(() => null),
        api.getExecutionAnalytics().catch(() => null),
        api.listExecutionProviders().catch(() => ({ configs: [] })),
        api.listBusinessUpdates().catch(() => ({ updates: [] })),
      ]);
      setStudioOverview(stOv);
      setExecAnalytics(exAn);
      setProviders(prRes.configs || (prRes as any).providers || []);
      setRecentUpdates(updRes.updates || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load campaign overview.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setValidationMsg(null);
    void loadOverview();
  }, [organizationId]);

  const handleValidateProvider = async (channelType: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP' | 'SMS_DLT' | 'TELEGRAM_BOT') => {
    setValidatingChannel(channelType);
    setValidationMsg(null);
    setError(null);
    try {
      const res = await api.validateExecutionProvider(channelType);
      const val = res.validation || res;
      if (val.valid) {
        setValidationMsg(`${channelType}: Configuration check passed (${val.liveReady ? 'Live ready' : 'Test/unverified mode'}).`);
      } else {
        setValidationMsg(`${channelType}: Needs attention — ${(val.errors || []).join(' ') || 'Incomplete configuration.'}`);
      }
    } catch (err: any) {
      setError(err?.message || `Could not validate ${channelType}.`);
    } finally {
      setValidatingChannel(null);
    }
  };

  const counts = execAnalytics?.analytics || execAnalytics?.summary || execAnalytics || {};

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      {/* Simplified 8-Section Non-Technical Communication Centre Navigation */}
      <div className="viyaan-subtabs" role="tablist" aria-label="Communication Centre Sections">
        {[
          { key: 'UPDATES' as CampaignsHubTab, label: 'Send Update', icon: Sparkles },
          { key: 'BULK_PUSH' as CampaignsHubTab, label: 'Bulk Notifications', icon: Bell },
          { key: 'CUSTOMER_MESSAGES' as CampaignsHubTab, label: 'Customer Messages', icon: MessageSquare },
          { key: 'COMM_CENTER' as CampaignsHubTab, label: 'WhatsApp Distribution', icon: Megaphone },
          { key: 'TEMPLATES' as CampaignsHubTab, label: 'Templates', icon: ClipboardCheck },
          { key: 'STUDIO' as CampaignsHubTab, label: 'Campaign History', icon: LayoutDashboard },
          { key: 'DELIVERY' as CampaignsHubTab, label: 'Delivery Reports', icon: Activity },
          { key: 'FAILED_DELIVERIES' as CampaignsHubTab, label: 'Failed Deliveries', icon: AlertTriangle },
          { key: 'OVERVIEW' as CampaignsHubTab, label: 'Overview', icon: BarChart3 },
          { key: 'PREFERENCES' as CampaignsHubTab, label: 'Preferences', icon: ShieldCheck },
        ].map(t => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setTab(t.key)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
            >
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {/* ==================== TAB 1: CAMPAIGN OVERVIEW ==================== */}
      {tab === 'OVERVIEW' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0 }}>
          {/* End-to-End Lifecycle Banner */}
          <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.06rem', color: '#fff' }}>Campaign Lifecycle</h3>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                  Plan → Audience → Content → Validate → Approve → Send → Monitor → Learn
                </div>
              </div>
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab('WIZARD')}>
                  <Sparkles size={13} /> Launch Guided Wizard <ArrowRight size={13} />
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTab('STUDIO')}>
                  Campaign Studio
                </button>
                {onAskAi && (
                  <button
                    type="button"
                    className="btn btn-outline-gold btn-sm"
                    onClick={() =>
                      onAskAi('Which customer segments are eligible for a campaign right now and what campaign purpose should we plan next?', {
                        contextLabel: 'Campaign Overview',
                      })
                    }
                  >
                    <Sparkles size={14} /> Ask AI
                  </button>
                )}
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOverview()} disabled={loading}>
                  <RefreshCw size={14} /> Refresh
                </button>
              </div>
            </div>

            {error && (
              <div role="alert" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.83rem' }}>
                {error}
              </div>
            )}
            {validationMsg && (
              <div role="status" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(56,189,248,0.12)', border: '1px solid rgba(56,189,248,0.3)', color: '#7dd3fc', fontSize: '0.83rem' }}>
                {validationMsg}
              </div>
            )}

            {/* Honest Campaign & Execution KPIs */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(145px, 100%), 1fr))', gap: '0.65rem' }}>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Total Campaigns</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fff' }}>{studioOverview?.planningMetrics?.totalCampaigns ?? 0}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Awaiting Approval</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fbbf24' }}>{studioOverview?.planningMetrics?.pendingApprovalCount ?? 0}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Ready to Send</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#34d399' }}>{studioOverview?.planningMetrics?.readyForExecutionCount ?? 0}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Confirmed Delivered</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#38bdf8' }}>{Number(counts.delivered ?? counts.deliveredCount ?? 0)}</div>
              </div>
              <div style={{ background: '#0f172a', padding: '0.8rem 0.95rem', borderRadius: 8 }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Unknown / Review</div>
                <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#f87171' }}>{Number(counts.unknown ?? counts.unknownCount ?? 0)}</div>
              </div>
            </div>
          </div>

          {/* Complete Campaign Manager: Search, Filter, Lifecycle, Performance & Safe Delete */}
          <LazyBoundary label="Campaign Manager">
            <CampaignManagerPanel organizationId={organizationId} onChanged={() => void loadOverview()} />
          </LazyBoundary>

          {/* Real Provider Readiness Matrix */}
          <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                  <ShieldCheck size={16} color="var(--brand-gold)" /> Communication Channel Readiness
                </h3>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                  Actual server-side operational status per channel. Mock adapters are clearly labeled and never presented as live delivery.
                </div>
              </div>
              {isAdmin && onOpenChannelSettings && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenChannelSettings}>
                  <Settings size={14} /> Configure Channels
                </button>
              )}
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', gap: '0.7rem' }}>
              {CHANNEL_CATALOG.map(ch => {
                const match = providers.find(
                  p => String(p.channelType || p.channel_type).toUpperCase() === ch.channelType
                );
                const status = classifyProviderReadiness(match);
                return (
                  <div key={ch.channelType} style={{ background: '#0f172a', padding: '0.9rem 1rem', borderRadius: 8, border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.4rem', flexWrap: 'wrap' }}>
                      <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{ch.label}</strong>
                      <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.15rem 0.5rem', borderRadius: 999, color: status.color, background: status.bg }}>
                        {status.label}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: 1.45 }}>
                      {ch.prerequisite}
                    </div>
                    <div style={{ marginTop: 'auto', paddingTop: '0.35rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
                      <span style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                        {match ? `Adapter: ${match.providerName || match.provider_name}` : 'No adapter saved'}
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={validatingChannel === ch.channelType}
                        onClick={() => void handleValidateProvider(ch.channelType)}
                        style={{ fontSize: '0.72rem' }}
                      >
                        <CheckCircle2 size={12} /> {validatingChannel === ch.channelType ? 'Checking…' : 'Check Config'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Safe Testing & Dispatch Policy Card */}
          <div className="card" style={{ padding: '0.9rem 1.15rem', fontSize: '0.8rem', color: '#cbd5e1', lineHeight: 1.55 }}>
            <strong style={{ color: '#fff' }}>Execution Safety Guarantees: </strong>
            Consent and active opt-out suppressions are revalidated immediately before dispatch. Approved audience snapshots cannot silently change after approval. Uncertain provider timeouts are marked <strong>UNKNOWN</strong> for human reconciliation instead of blindly resending duplicates.
          </div>
        </div>
      )}

      {/* ==================== TAB: GUIDED 10-STEP CAMPAIGN WIZARD ==================== */}
      {tab === 'WIZARD' && (
        <LazyBoundary label="Guided Campaign Wizard">
          <CampaignWizardPanel
            key={`ch-wizard-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSegmentPreset={initialSegmentPreset}
            onOpenIntegrations={onOpenChannelSettings}
            onCompleted={() => void loadOverview()}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB: UNIVERSAL COMMUNICATION CENTER ==================== */}
      {tab === 'COMM_CENTER' && (
        <LazyBoundary label="Communication Center">
          <UniversalCommunicationCenter key={`ch-comm-${organizationId}`} organizationId={organizationId} projects={projects} />
        </LazyBoundary>
      )}

      {/* ==================== TAB: BULK WEB PUSH NOTIFICATIONS ==================== */}
      {tab === 'BULK_PUSH' && (
        <LazyBoundary label="Bulk Notifications">
          <BulkPushNotificationCenter key={`ch-push-${organizationId}`} organizationId={organizationId} projects={projects} />
        </LazyBoundary>
      )}

      {/* ==================== TAB: CUSTOMER MESSAGES ==================== */}
      {tab === 'CUSTOMER_MESSAGES' && (
        <LazyBoundary label="Customer Messages">
          <CommunicationsWorkspace
            key={`ch-msg-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSubTab="INBOX"
            isAdmin={isAdmin}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB: FAILED DELIVERIES INSPECTOR ==================== */}
      {tab === 'FAILED_DELIVERIES' && (
        <div className="card" style={{ padding: '1.1rem 1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h3 style={{ margin: 0, color: '#fff', fontSize: '1.02rem' }}>Failed Deliveries &amp; Quick Retry</h3>
              <p style={{ margin: '0.2rem 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Inspect campaigns with failed or retrying deliveries and retry only the failed recipients without re-sending to customers who already received the update.
              </p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOverview()}>
              <RefreshCw size={13} /> Refresh
            </button>
          </div>
          {validationMsg && (
            <div style={{ padding: '0.55rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', color: '#a7f3d0', fontSize: '0.8rem' }}>
              {validationMsg}
            </div>
          )}
          {recentUpdates.filter(u => Number(u.deliverySummary?.FAILED || 0) > 0 || Number(u.deliverySummary?.RETRY_WAIT || 0) > 0).length === 0 ? (
            <div style={{ padding: '1.5rem', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem', border: '1px dashed var(--border-medium)', borderRadius: 8 }}>
              No failed campaign deliveries right now. All completed updates are healthy.
            </div>
          ) : (
            recentUpdates
              .filter(u => Number(u.deliverySummary?.FAILED || 0) > 0 || Number(u.deliverySummary?.RETRY_WAIT || 0) > 0)
              .map(u => (
                <div key={u.id} style={{ padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(239,68,68,0.3)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                  <div>
                    <div style={{ fontWeight: 700, color: '#fff', fontSize: '0.88rem' }}>{u.campaignName || u.title}</div>
                    <div style={{ fontSize: '0.75rem', color: '#fca5a5', marginTop: 2 }}>
                      Failed: {u.deliverySummary?.FAILED || 0} · Retrying: {u.deliverySummary?.RETRY_WAIT || 0} · Delivered/Accepted: {(u.deliverySummary?.SENT || 0) + (u.deliverySummary?.DELIVERED || 0)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.45rem' }}>
                    <button
                      type="button"
                      className="btn btn-warning btn-sm"
                      disabled={retryingId === u.id}
                      onClick={async () => {
                        setRetryingId(u.id);
                        try {
                          const r = await api.retryFailedBusinessUpdate(u.id);
                          setValidationMsg(`Requeued ${r.requeuedCount || 0} failed delivery(ies) for "${u.title}".`);
                          await loadOverview();
                        } finally {
                          setRetryingId(null);
                        }
                      }}
                    >
                      <RotateCcw size={13} /> {retryingId === u.id ? 'Retrying…' : 'Retry Failed'}
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTab('DELIVERY')}>
                      View Report
                    </button>
                  </div>
                </div>
              ))
          )}
        </div>
      )}

      {/* ==================== TAB: CUSTOMER UPDATES PUBLISHER ==================== */}
      {tab === 'UPDATES' && (
        <LazyBoundary label="Send Update">
          <BusinessUpdatesPublisherPanel key={`ch-upd-${organizationId}`} organizationId={organizationId} projects={projects} />
        </LazyBoundary>
      )}

      {/* ==================== TAB: REUSABLE TEMPLATES ==================== */}
      {tab === 'TEMPLATES' && (
        <LazyBoundary label="Templates">
          <CommunicationsWorkspace
            key={`ch-tpl-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSubTab="TEMPLATES"
            isAdmin={isAdmin}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB: CUSTOMER PREFERENCES & SUPPRESSIONS ==================== */}
      {tab === 'PREFERENCES' && (
        <LazyBoundary label="Preferences & Suppressions">
          <CommunicationsWorkspace
            key={`ch-pref-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSubTab="CONSENTS"
            isAdmin={isAdmin}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 2: CAMPAIGN STUDIO ==================== */}
      {tab === 'STUDIO' && (
        <LazyBoundary label="Campaign Studio">
          <CampaignStudioWorkspace
            key={`ch-studio-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSection="CAMPAIGNS"
            propertiesEnabled={propertiesEnabled}
            onGoToDelivery={() => setTab('DELIVERY')}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 3: AUDIENCE & CONSENT ==================== */}
      {tab === 'AUDIENCE' && (
        <LazyBoundary label="Audience & Consent">
          <CampaignAudienceConsentPanel key={`ch-aud-${organizationId}`} organizationId={organizationId} />
        </LazyBoundary>
      )}

      {/* ==================== TAB 4: APPROVALS ==================== */}
      {tab === 'APPROVALS' && (
        <LazyBoundary label="Approvals">
          <CampaignStudioWorkspace
            key={`ch-appr-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            initialSection="APPROVALS"
            propertiesEnabled={propertiesEnabled}
            onGoToDelivery={() => setTab('DELIVERY')}
          />
        </LazyBoundary>
      )}

      {/* ==================== TAB 5: DELIVERY & ACTIVITY ==================== */}
      {tab === 'DELIVERY' && (
        <LazyBoundary label="Delivery & Activity">
          <CommunicationExecutionWorkspace key={`ch-del-${organizationId}`} organizationId={organizationId} />
        </LazyBoundary>
      )}

      {/* ==================== TAB 6: PERFORMANCE ==================== */}
      {tab === 'PERFORMANCE' && (
        <LazyBoundary label="Performance">
          <CampaignPerformancePanel
            key={`ch-perf-${organizationId}`}
            organizationId={organizationId}
            onAskAi={onAskAi}
          />
        </LazyBoundary>
      )}
    </div>
  );
};
