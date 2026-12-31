import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';
import { BusinessPulsePanel } from './BusinessPulsePanel.tsx';

interface OverviewWorkspaceProps {
  organizationId: string;
  organizationName: string;
  workspaceConfig: any | null;
  workspaceAnalytics: any | null;
  analyticsWarning: string | null;
  projects: Project[];
  propertiesCount: number;
  propertiesEnabled: boolean;
  isAdmin: boolean;
  onNavigate: (section: WorkspaceSectionKey) => void;
  onQuickAsk: (question: string) => void;
  onCreateProject: () => void;
  onRetryAnalytics: () => void;
}

interface SetupStep {
  id: string;
  label: string;
  detail: string;
  completed: boolean;
  optional?: boolean;
  actionLabel: string;
  targetSection: WorkspaceSectionKey;
}

export const OverviewWorkspace: React.FC<OverviewWorkspaceProps> = ({
  organizationId,
  organizationName,
  workspaceConfig,
  workspaceAnalytics,
  analyticsWarning,
  projects,
  propertiesCount,
  propertiesEnabled,
  isAdmin,
  onNavigate,
  onQuickAsk,
  onCreateProject,
  onRetryAnalytics,
}) => {
  const epochRef = useRef(0);
  const [quickQuestion, setQuickQuestion] = useState('');
  const [recommendations, setRecommendations] = useState<any[]>([]);
  const [loadingNba, setLoadingNba] = useState(true);
  const [nbaNotice, setNbaNotice] = useState<string | null>(null);

  // Real system-derived state for Setup Checklist
  const [membersCount, setMembersCount] = useState<number | null>(null);
  const [aiConfig, setAiConfig] = useState<any | null>(null);
  const [providersCount, setProvidersCount] = useState<number>(0);

  const dismissStorageKey = `viyaan_setup_dismissed_${organizationId}`;
  const [checklistDismissed, setChecklistDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(dismissStorageKey) === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      setChecklistDismissed(localStorage.getItem(dismissStorageKey) === 'true');
    } catch {
      setChecklistDismissed(false);
    }
  }, [dismissStorageKey]);

  const loadOverviewSignals = async () => {
    const epoch = ++epochRef.current;
    setLoadingNba(true);
    setNbaNotice(null);
    const [nbaRes, aiRes, memRes, provRes] = await Promise.allSettled([
      api.getNextBestActions(),
      api.getAiBiConfig(),
      isAdmin ? api.listWorkspaceMembers(organizationId) : Promise.resolve(null),
      api.listExecutionProviders(),
    ]);
    if (epoch !== epochRef.current) return;

    if (nbaRes.status === 'fulfilled') {
      setRecommendations(nbaRes.value?.recommendations || []);
    } else {
      setRecommendations([]);
      setNbaNotice('Recommendations are currently unavailable for your role or workspace configuration.');
    }

    if (aiRes.status === 'fulfilled') {
      setAiConfig(aiRes.value?.config || null);
    }
    if (memRes.status === 'fulfilled' && memRes.value) {
      const list = (memRes.value as any)?.members || (memRes.value as any)?.data || [];
      setMembersCount(Array.isArray(list) ? list.length : null);
    }
    if (provRes.status === 'fulfilled') {
      const cfgs = (provRes.value as any)?.configs || [];
      setProvidersCount(Array.isArray(cfgs) ? cfgs.filter((c: any) => c.isEnabled).length : 0);
    }
    setLoadingNba(false);
  };

  useEffect(() => {
    if (!organizationId) return;
    void loadOverviewSignals();
    return () => {
      // Invalidate any in-flight responses if unmounted or switched to another organization
      epochRef.current += 1;
    };
  }, [organizationId]);

  const toggleDismissChecklist = (dismiss: boolean) => {
    setChecklistDismissed(dismiss);
    try {
      localStorage.setItem(dismissStorageKey, String(dismiss));
    } catch {}
  };

  const totalCustomers = workspaceAnalytics?.total_customers ?? 0;
  const totalPurchases = workspaceAnalytics?.total_purchases ?? 0;
  const totalProjects = workspaceAnalytics?.total_projects ?? projects.length;
  const totalInventory = workspaceAnalytics?.total_properties ?? propertiesCount;
  const completedImports = workspaceAnalytics?.completed_imports ?? 0;

  // Setup checklist derived strictly from real workspace state (never faked)
  const setupSteps: SetupStep[] = [
    {
      id: 'profile',
      label: 'Complete company profile & branding',
      detail: organizationName ? `Active workspace: ${organizationName}` : 'Add your business details and optional logo.',
      completed: Boolean(organizationName && (workspaceConfig?.settings?.businessCategory || workspaceConfig?.organization?.businessCategory)),
      actionLabel: 'Company Profile',
      targetSection: 'SETTINGS',
    },
    {
      id: 'team',
      label: 'Invite team members & assign roles',
      detail: membersCount !== null ? `${membersCount} active member(s) in this workspace.` : 'Add sales, CRM, or analyst staff when ready.',
      completed: (membersCount ?? 0) > 1,
      optional: true,
      actionLabel: 'Manage Team',
      targetSection: 'TEAM',
    },
    {
      id: 'upload',
      label: 'Upload business data (Excel or CSV)',
      detail: completedImports > 0 ? `${completedImports} import(s) completed.` : 'Bring customer, purchase, or inventory sheets into Data Hub.',
      completed: completedImports > 0 || totalProjects > 0,
      actionLabel: 'Open Data Hub',
      targetSection: 'INGESTION',
    },
    {
      id: 'records',
      label: 'Review imported customer or inventory records',
      detail: totalCustomers > 0 || totalInventory > 0 ? `${totalCustomers} customer(s) · ${totalInventory} active inventory record(s).` : 'Verify your imported directory before outreach.',
      completed: totalCustomers > 0 || totalInventory > 0,
      actionLabel: 'View Customers',
      targetSection: 'CUSTOMERS',
    },
    {
      id: 'ai',
      label: 'Review AI & privacy preferences',
      detail: aiConfig
        ? `Mode: ${aiConfig.externalAiEnabled ? aiConfig.providerType : 'Company Records Only'} · Privacy protection active`
        : 'Confirm how your assistant summarizes company records.',
      completed: Boolean(aiConfig),
      actionLabel: 'AI Settings',
      targetSection: 'SETTINGS',
    },
    {
      id: 'channels',
      label: 'Configure communication channels (optional)',
      detail: providersCount > 0 ? `${providersCount} channel(s) configured.` : 'Optional — connect WhatsApp, Email, SMS, or Telegram when ready to send campaigns.',
      completed: providersCount > 0,
      optional: true,
      actionLabel: 'Channel Setup',
      targetSection: 'COMMUNICATIONS',
    },
  ];

  const requiredSteps = setupSteps.filter(s => !s.optional);
  const completedRequired = requiredSteps.filter(s => s.completed).length;
  const allCoreSetupDone = completedRequired === requiredSteps.length;

  const handleQuickAskSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickQuestion.trim();
    if (!trimmed) {
      onNavigate('AI_BI');
      return;
    }
    onQuickAsk(trimmed);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {analyticsWarning && (
        <div
          style={{
            padding: '0.65rem 0.95rem',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(245, 158, 11, 0.1)',
            border: '1px solid rgba(245, 158, 11, 0.3)',
            color: '#fbbf24',
            fontSize: '0.84rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <span>{analyticsWarning}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRetryAnalytics}>
            Retry
          </button>
        </div>
      )}

      {/* 1. Proactive Business Pulse (Today, Needs Attention, Opportunities) */}
      <BusinessPulsePanel organizationId={organizationId} onNavigate={onNavigate} />

      {/* 2. Clean Business Summary KPIs (Real DB Counts Only) */}
      <section aria-label="Business Summary">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '0.85rem' }}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem 1.15rem' }}>
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>Total Customers</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 700, color: '#fff' }}>{totalCustomers}</div>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
              {workspaceAnalytics?.total_contacts ?? 0} verified contact record(s)
            </div>
          </div>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem 1.15rem' }}>
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>Purchase Records</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 700, color: '#fff' }}>{totalPurchases}</div>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
              Value: {workspaceAnalytics?.total_purchase_value ? `₹${Number(workspaceAnalytics.total_purchase_value).toLocaleString()}` : '₹0'}
            </div>
          </div>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem 1.15rem' }}>
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>Projects</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 700, color: '#fff' }}>{totalProjects}</div>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
              {totalProjects === 0 ? 'No projects yet' : 'Active in workspace'}
            </div>
          </div>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem 1.15rem' }}>
            <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>Active Inventory</div>
            <div style={{ fontSize: '1.45rem', fontWeight: 700, color: '#fff' }}>{totalInventory}</div>
            <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
              {completedImports} completed data import(s)
            </div>
          </div>
        </div>
      </section>

      {/* 2. Quick Ask AI Launcher */}
      <section
        aria-label="Quick Ask AI"
        className="viyaan-ask-panel"
        style={{
          border: '1px solid rgba(212, 175, 55, 0.28)',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
            <Sparkles size={17} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
            <h2 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>Ask AI about your business</h2>
          </div>
          <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            Grounded in your authorized company records · Read-only
          </span>
        </div>

        <form onSubmit={handleQuickAskSubmit} className="viyaan-ask-form">
          <input
            type="text"
            aria-label="Ask a business question"
            value={quickQuestion}
            onChange={e => setQuickQuestion(e.target.value)}
            placeholder="Ask about customers, overdue follow-ups, inventory availability, or recent campaigns…"
            className="viyaan-ask-input"
            style={{ background: 'var(--bg-surface-raised)' }}
          />
          <button type="submit" className="btn btn-primary btn-sm viyaan-ask-submit">
            Ask AI <ArrowRight size={14} />
          </button>
        </form>

        <div className="viyaan-ask-prompts">
          {[
            'How many active customers do we have and which have overdue follow-ups?',
            'What changed in our inventory recently?',
            'What are our main data-quality problems?',
          ].map(prompt => (
            <button
              key={prompt}
              type="button"
              className="btn btn-secondary btn-sm viyaan-ask-prompt-btn"
              onClick={() => onQuickAsk(prompt)}
              style={{ fontSize: '0.78rem' }}
            >
              {prompt}
            </button>
          ))}
        </div>
      </section>

      {/* 3. Guided Organization Setup Checklist (Real System State, Dismissible & Revisitable) */}
      {!checklistDismissed ? (
        <section
          aria-label="Workspace Setup Checklist"
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            padding: '1.15rem 1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.85rem',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h2 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>
                Workspace Setup Checklist ({completedRequired}/{requiredSteps.length} core steps complete)
              </h2>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
                {allCoreSetupDone
                  ? 'Core workspace setup is complete. Optional items can be configured anytime.'
                  : 'Complete these steps to organize your company records and unlock full intelligence.'}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
              {propertiesEnabled && totalProjects === 0 && (
                <button type="button" className="btn btn-primary btn-sm" onClick={onCreateProject}>
                  + Create First Project
                </button>
              )}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => toggleDismissChecklist(true)}>
                Hide Checklist
              </button>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '0.65rem' }}>
            {setupSteps.map(step => (
              <div
                key={step.id}
                style={{
                  background: 'var(--bg-surface-raised)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '0.75rem 0.9rem',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                }}
              >
                <div style={{ display: 'flex', gap: '0.55rem', alignItems: 'flex-start' }}>
                  {step.completed ? (
                    <CheckCircle2 size={17} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
                  ) : (
                    <Circle size={17} color="var(--text-muted)" style={{ flexShrink: 0, marginTop: 2 }} />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#f8fafc' }}>
                      {step.label}
                      {step.optional && (
                        <span style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 500, marginLeft: 6 }}>
                          Optional
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: 2 }}>{step.detail}</div>
                  </div>
                </div>
                <div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => onNavigate(step.targetSection)}
                    style={{ fontSize: '0.76rem' }}
                  >
                    {step.actionLabel}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : (
        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => toggleDismissChecklist(false)}>
            Show Setup Checklist ({completedRequired}/{requiredSteps.length})
          </button>
        </div>
      )}

      {/* 4. Top Evidence-Backed Recommended Actions */}
      <section
        aria-label="Recommended Next Actions"
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-medium)',
          borderRadius: 'var(--radius-md)',
          padding: '1.15rem 1.25rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>What Needs Attention</h2>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.15rem' }}>
              Advisory next best actions derived from verified company records. Human approval is always required.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOverviewSignals()} disabled={loadingNba}>
              <RefreshCw size={13} /> Refresh
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate('INTELLIGENCE')}>
              Open Insights
            </button>
          </div>
        </div>

        {loadingNba ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>Checking workspace priorities…</div>
        ) : nbaNotice ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>{nbaNotice}</div>
        ) : recommendations.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            No urgent follow-ups, record conflicts, or delivery issues are currently flagged in this workspace.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {recommendations.slice(0, 3).map(rec => (
              <div
                key={rec.id}
                style={{
                  background: 'var(--bg-surface-raised)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '0.8rem 0.95rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.3rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <strong style={{ color: '#f8fafc', fontSize: '0.88rem' }}>{rec.recommendation}</strong>
                  <span
                    style={{
                      fontSize: '0.7rem',
                      fontWeight: 700,
                      padding: '0.12rem 0.45rem',
                      borderRadius: 999,
                      background: rec.priority === 'HIGH' ? 'rgba(239, 68, 68, 0.18)' : 'rgba(245, 158, 11, 0.18)',
                      color: rec.priority === 'HIGH' ? '#fca5a5' : '#fbbf24',
                    }}
                  >
                    {rec.priority}
                  </span>
                </div>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>{rec.reason}</div>
                <div style={{ fontSize: '0.76rem', color: 'var(--brand-gold)' }}>{rec.suggestedNextStep}</div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Quick Jump for Real-Estate Plot Explorer when enabled */}
      {propertiesEnabled && (
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-md)',
            padding: '1rem 1.25rem',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '0.75rem',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.92rem' }}>
              {workspaceConfig?.applicationProfile?.isNovaTenant ? 'NOVA Plot Explorer & Property Inventory' : 'Properties & Inventory Workspace'}
            </div>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Explore interactive layouts, manage unit status drafts, or run deterministic customer-to-property matching.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-outline-gold btn-sm" onClick={() => onNavigate('PLOT_EXPLORER')}>
              {workspaceConfig?.applicationProfile?.isNovaTenant ? 'NOVA Plot Explorer' : 'Open Plot Explorer'}
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate('INVENTORY')}>
              Manage Inventory
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
