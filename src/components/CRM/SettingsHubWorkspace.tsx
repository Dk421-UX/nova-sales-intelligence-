import React, { lazy, useEffect, useState } from 'react';
import { BookOpen, Building2, Database, History, MessageSquare, ShieldCheck, Sparkles, Users } from 'lucide-react';
import { api } from '../../services/api.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';
import { LazyBoundary } from './LazyBoundary.tsx';

const AuditLogViewer = lazy(() =>
  import('./AuditLogViewer.tsx').then(m => ({ default: m.AuditLogViewer }))
);
const ApiWebhooksAndHealthPanel = lazy(() =>
  import('./ApiWebhooksAndHealthPanel.tsx').then(m => ({ default: m.ApiWebhooksAndHealthPanel }))
);
const CommunicationSettingsPanel = lazy(() =>
  import('./CommunicationSettingsPanel.tsx').then(m => ({ default: m.CommunicationSettingsPanel }))
);
const DataManagementCenterWorkspace = lazy(() =>
  import('./DataManagementCenterWorkspace.tsx').then(m => ({ default: m.DataManagementCenterWorkspace }))
);
const OnboardingGuidanceCenter = lazy(() =>
  import('./OnboardingGuidanceCenter.tsx').then(m => ({ default: m.OnboardingGuidanceCenter }))
);
const TeamSettingsWorkspace = lazy(() =>
  import('./TeamSettingsWorkspace.tsx').then(m => ({ default: m.TeamSettingsWorkspace }))
);

export type SettingsHubTab = 'PROFILE' | 'TEAM' | 'DATA_MANAGEMENT' | 'AI_PRIVACY' | 'CHANNELS' | 'GUIDANCE' | 'ACTIVITY';

interface SettingsHubWorkspaceProps {
  organizationId: string;
  initialTab?: SettingsHubTab;
  isAdmin: boolean;
  canViewAudit: boolean;
  onConfigUpdated: () => void | Promise<void>;
  onOpenCommunicationsChannels: () => void;
  onNavigate?: (section: WorkspaceSectionKey) => void;
}

export const SettingsHubWorkspace: React.FC<SettingsHubWorkspaceProps> = ({
  organizationId,
  initialTab = 'PROFILE',
  isAdmin,
  canViewAudit,
  onConfigUpdated,
  onOpenCommunicationsChannels,
  onNavigate,
}) => {
  const [tab, setTab] = useState<SettingsHubTab>(initialTab);
  const [aiConfig, setAiConfig] = useState<any | null>(null);
  const [loadingAi, setLoadingAi] = useState(false);
  const [savingAi, setSavingAi] = useState(false);
  const [aiMessage, setAiMessage] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (tab !== 'AI_PRIVACY') return;
    let active = true;
    setLoadingAi(true);
    setAiMessage(null);
    api
      .getAiBiConfig()
      .then(res => {
        if (active) setAiConfig(res.config || null);
      })
      .catch(() => {
        if (active) setAiConfig(null);
      })
      .finally(() => {
        if (active) setLoadingAi(false);
      });
    return () => {
      active = false;
    };
  }, [tab, organizationId]);

  const handleSaveAiConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiConfig) return;
    setSavingAi(true);
    setAiMessage(null);
    try {
      const res = await api.updateAiBiConfig({
        providerType: aiConfig.providerType || 'deterministic_only',
        modelName: aiConfig.modelName ?? null,
        endpointUrl: aiConfig.endpointUrl ?? null,
        externalAiEnabled: Boolean(aiConfig.externalAiEnabled),
        timeoutMs: Number(aiConfig.timeoutMs) || 12000,
        piiPolicy: aiConfig.piiPolicy || 'MASK_BEFORE_EXTERNAL_AI',
        enabledModules: aiConfig.enabledModules,
        aiDataPolicy: aiConfig.aiDataPolicy,
        recommendationPolicy: aiConfig.recommendationPolicy,
        defaultDashboardConfig: aiConfig.defaultDashboardConfig,
      });
      setAiConfig(res.config);
      setAiMessage('AI and privacy preferences saved.');
    } catch (err: any) {
      setAiMessage(err?.message || 'Unable to save AI settings. Administrator permission is required.');
    } finally {
      setSavingAi(false);
    }
  };

  const tabs: Array<{ key: SettingsHubTab; label: string; icon: React.ComponentType<{ size?: number }>; visible: boolean }> = [
    { key: 'PROFILE', label: 'Company Profile & Branding', icon: Building2, visible: true },
    { key: 'DATA_MANAGEMENT', label: 'Data Management & Trash', icon: Database, visible: true },
    { key: 'TEAM', label: 'Team & Roles', icon: Users, visible: isAdmin },
    { key: 'AI_PRIVACY', label: 'AI & Privacy', icon: Sparkles, visible: isAdmin },
    { key: 'CHANNELS', label: 'Integrations & Channels', icon: MessageSquare, visible: isAdmin },
    { key: 'GUIDANCE', label: 'Onboarding & Guidance', icon: BookOpen, visible: true },
    { key: 'ACTIVITY', label: 'Activity & Security', icon: History, visible: canViewAudit },
  ];

  const visibleTabs = tabs.filter(t => t.visible);
  const effectiveTab = visibleTabs.some(t => t.key === tab) ? tab : 'PROFILE';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Settings Categories">
        {visibleTabs.map(t => {
          const Icon = t.icon;
          const active = effectiveTab === t.key;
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

      {!isAdmin && (
        <div
          style={{
            padding: '0.65rem 0.9rem',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(56, 189, 248, 0.08)',
            border: '1px solid rgba(56, 189, 248, 0.22)',
            fontSize: '0.82rem',
            color: 'var(--text-secondary)',
            display: 'flex',
            alignItems: 'center',
            gap: '0.45rem',
          }}
        >
          <ShieldCheck size={15} color="#38bdf8" />
          Administrative settings (Team Roles, AI Policies, and Channel Credentials) are restricted to organization administrators.
        </div>
      )}

      {effectiveTab === 'PROFILE' && (
        <LazyBoundary label="Company Profile" resetKey={`set-profile-${organizationId}`}>
          <TeamSettingsWorkspace
            key={`set-profile-${organizationId}`}
            organizationId={organizationId}
            initialView="SETTINGS"
            onConfigUpdated={onConfigUpdated}
          />
        </LazyBoundary>
      )}

      {effectiveTab === 'TEAM' && isAdmin && (
        <LazyBoundary label="Team Settings" resetKey={`set-team-${organizationId}`}>
          <TeamSettingsWorkspace
            key={`set-team-${organizationId}`}
            organizationId={organizationId}
            initialView="TEAM"
            onConfigUpdated={onConfigUpdated}
          />
        </LazyBoundary>
      )}

      {effectiveTab === 'AI_PRIVACY' && isAdmin && (
        <form
          onSubmit={handleSaveAiConfig}
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            padding: '1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.9rem',
            maxWidth: 680,
          }}
        >
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>AI &amp; Privacy Policies</h3>
            <p style={{ margin: '0.25rem 0 0', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
              Control whether summarized company insights can be phrased by your configured AI model (such as Groq Llama 3.3 70B) and how customer PII is protected. API keys stay strictly on the server.
            </p>
          </div>

          {loadingAi ? (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Loading AI configuration…</div>
          ) : aiConfig ? (
            <>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#fff' }}>
                AI Engine Mode
                <select
                  value={aiConfig.providerType || 'deterministic_only'}
                  onChange={e => setAiConfig({ ...aiConfig, providerType: e.target.value })}
                  style={{ padding: '0.58rem 0.78rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                >
                  <option value="deterministic_only">Built-in Verified Engine (No External AI)</option>
                  <option value="groq">Groq Language Model (Llama 3.3 70B)</option>
                  <option value="openai_compatible">OpenAI-Compatible Cloud Model</option>
                  <option value="ollama">Local Model Server (Ollama)</option>
                  <option value="lm_studio">Local Model Server (LM Studio)</option>
                </select>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem', color: '#fff' }}>
                <input
                  type="checkbox"
                  checked={Boolean(aiConfig.externalAiEnabled)}
                  onChange={e => setAiConfig({ ...aiConfig, externalAiEnabled: e.target.checked })}
                />
                Allow external AI narrative synthesis over verified deterministic facts
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#fff' }}>
                Customer PII Handling Policy
                <select
                  value={aiConfig.piiPolicy || 'MASK_BEFORE_EXTERNAL_AI'}
                  onChange={e => setAiConfig({ ...aiConfig, piiPolicy: e.target.value })}
                  style={{ padding: '0.58rem 0.78rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                >
                  <option value="MASK_BEFORE_EXTERNAL_AI">Mask Emails &amp; Phone Numbers Before External AI (Recommended)</option>
                  <option value="BLOCK_EXTERNAL_IF_PII">Block External AI When Personal Details Are Detected (Company Records Only)</option>
                  <option value="ALLOW_STANDARD_REDACTION">Standard Summary Mode</option>
                </select>
              </label>

              <div style={{ padding: '0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                <strong style={{ fontSize: '0.82rem', color: '#fff' }}>Enabled Intelligence Modules</strong>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.4rem', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  {[
                    ['dataIntelligence', 'Data Hub'],
                    ['customerIntelligence', 'Customer Intelligence'],
                    ['realEstateIntelligence', 'Properties & Matching'],
                    ['campaignStudio', 'Campaigns'],
                    ['communicationExecution', 'Communications'],
                    ['businessAnalytics', 'Unified Insights'],
                    ['nextBestActions', 'Next Best Actions'],
                  ].map(([k, lbl]) => (
                    <label key={k} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <input
                        type="checkbox"
                        checked={aiConfig.enabledModules?.[k] !== false}
                        onChange={e =>
                          setAiConfig({
                            ...aiConfig,
                            enabledModules: { ...(aiConfig.enabledModules || {}), [k]: e.target.checked },
                          })
                        }
                      />
                      {lbl}
                    </label>
                  ))}
                </div>
              </div>

              {aiMessage && <div style={{ fontSize: '0.84rem', color: 'var(--brand-gold)' }}>{aiMessage}</div>}
              <div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={savingAi}>
                  {savingAi ? 'Saving…' : 'Save AI & Privacy Settings'}
                </button>
              </div>
            </>
          ) : (
            <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>Unable to load AI configuration.</div>
          )}
        </form>
      )}

      {effectiveTab === 'DATA_MANAGEMENT' && (
        <LazyBoundary label="Data Management Centre" resetKey={`set-dm-${organizationId}`}>
          <DataManagementCenterWorkspace
            key={`set-dm-${organizationId}`}
            organizationId={organizationId}
            isAdmin={isAdmin}
          />
        </LazyBoundary>
      )}

      {effectiveTab === 'CHANNELS' && isAdmin && (
        <LazyBoundary label="Communication Channels" resetKey={`set-channels-${organizationId}`}>
          <CommunicationSettingsPanel onOpenFullCommunicationsWorkspace={onOpenCommunicationsChannels} />
        </LazyBoundary>
      )}

      {effectiveTab === 'GUIDANCE' && (
        <LazyBoundary label="Onboarding Guidance" resetKey={`set-guidance-${organizationId}`}>
          <OnboardingGuidanceCenter onNavigate={onNavigate} />
        </LazyBoundary>
      )}

      {effectiveTab === 'ACTIVITY' && canViewAudit && (
        <LazyBoundary label="Activity & System Health" resetKey={`set-activity-${organizationId}`}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
            {isAdmin && <ApiWebhooksAndHealthPanel organizationId={organizationId} />}
            <AuditLogViewer key={`set-audit-${organizationId}`} />
          </div>
        </LazyBoundary>
      )}
    </div>
  );
};
