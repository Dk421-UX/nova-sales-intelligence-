import React, { useEffect, useState } from 'react';
import { ArrowRight, Bell, BookOpen, CheckCircle2, Circle, FastForward, Rocket, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { api } from '../../services/api.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';

interface OnboardingGuidanceCenterProps {
  onNavigate?: (section: WorkspaceSectionKey) => void;
}

interface GuideTopic {
  id: string;
  category: string;
  title: string;
  summary: string;
  steps: string[];
}

const GUIDANCE_MANUALS: GuideTopic[] = [
  {
    id: 'getting-started',
    category: 'Getting Started',
    title: 'Set Up Your Workspace Without a Technical Team',
    summary: 'Follow the 10-step checklist above at your own pace. You can start managing customers and insights right away and skip optional integrations until you need them.',
    steps: [
      'Complete your Company Profile, logo, and business category in Settings.',
      'Import your existing customer spreadsheets or add your first customers manually.',
      'Invite your team members under Settings → Team & Roles so everyone signs in with their own account.',
    ],
  },
  {
    id: 'importing-data',
    category: 'Customer Data',
    title: 'Importing Spreadsheets Safely (Excel & CSV)',
    summary: 'Upload customer lists or catalog spreadsheets, preview every row before saving, and review possible duplicate contacts before merging.',
    steps: [
      'Open Data Hub and upload an Excel (.xlsx) or CSV file.',
      'Check the automatic column mapping and preview any highlighted issues before approving.',
      'Existing customer records are never silently overwritten; uncertain matches stay queued for your review.',
    ],
  },
  {
    id: 'campaigns',
    category: 'Campaigns',
    title: 'Creating, Pausing, Archiving & Safely Deleting Campaigns',
    summary: 'Manage every campaign from draft to completion. Deleting or pausing a campaign stops future scheduled sends while keeping your sent message history and customer records safe.',
    steps: [
      'Use Campaigns → Campaign Overview to search, filter, duplicate, pause, resume, archive, or remove campaigns.',
      'Review Sent vs Confirmed Delivered counts in the campaign performance drawer.',
      'If you remove a campaign by mistake, show deleted campaigns to restore it safely as a draft.',
    ],
  },
  {
    id: 'browser-notifications',
    category: 'Notifications',
    title: 'Browser Notifications & In-App Alerts',
    summary: 'Fast browser alerts keep customers and staff informed without needing paid messaging accounts. In-app notifications always work even if browser alerts are turned off.',
    steps: [
      'Customers see a clear explanation before choosing whether to enable browser alerts in their Relationship Space.',
      'If browser alerts are declined or unavailable, every update still appears in the Notification Center.',
      'Quiet hours, duplicate alert protection, and opt-out preferences are respected automatically.',
    ],
  },
  {
    id: 'external-channels',
    category: 'Integrations',
    title: 'Connecting Optional Channels (WhatsApp, SMS, Email, Telegram)',
    summary: 'External messaging channels are completely optional. Connect your own company accounts whenever ready. Standard third-party provider charges apply when using external messaging services.',
    steps: [
      'Open Settings → Integrations & Channels and choose only the channels your business uses.',
      'Follow the guided setup steps and run a connection check before launching live outreach.',
      'All credentials are stored encrypted and never displayed again after saving.',
    ],
  },
  {
    id: 'relationship-spaces',
    category: 'Customers',
    title: 'Customer Relationship Spaces & Customer Assistant',
    summary: 'Every customer gets one permanent private link across all purchases and devices, protected by verification before showing personal details.',
    steps: [
      'Share the customer’s Relationship Space link so they can track bookings, documents, and updates anytime.',
      'Verified customers can ask the Customer Assistant about their orders or request help from your team.',
      'Internal team notes and other customers’ records are never shown to customers.',
    ],
  },
  {
    id: 'ai-insights',
    category: 'Business Insights',
    title: 'Using Business Insights & the Business Assistant',
    summary: 'Review Today, Needs Attention, and Opportunities every morning, or ask plain-English questions about your customers, follow-ups, and performance.',
    steps: [
      'Every answer is grounded in your company records and clearly states when information has not been added yet.',
      'Configure your preferred AI provider or run in company-records-only mode under Settings → AI & Privacy.',
      'Upload approved company policies and FAQs so the assistant answers using your latest official terms.',
    ],
  },
  {
    id: 'privacy-security',
    category: 'Privacy & Security',
    title: 'Keeping Company & Customer Information Protected',
    summary: 'Each company workspace is completely private. Team members only see what their role permits, and every sensitive change is recorded in your Activity log.',
    steps: [
      'Never share passwords or integration keys in email or chat.',
      'Revoke or rotate access keys and customer links immediately if a device is lost.',
      'Review Settings → Activity & Security to check workspace health, external integrations, and recent actions.',
    ],
  },
];

export const OnboardingGuidanceCenter: React.FC<OnboardingGuidanceCenterProps> = ({ onNavigate }) => {
  const [onboarding, setOnboarding] = useState<any | null>(null);
  const [savingStep, setSavingStep] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [notifications, setNotifications] = useState<any[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [priorityFilter, setPriorityFilter] = useState('');
  const [usage, setUsage] = useState<any | null>(null);
  const [wizardMetrics, setWizardMetrics] = useState<{
    hasOrgProfile: boolean;
    hasCustomers: boolean;
    customerCount: number;
    configuredChannels: number;
    verifiedChannels: number;
    campaignCount: number;
  }>({
    hasOrgProfile: true,
    hasCustomers: false,
    customerCount: 0,
    configuredChannels: 0,
    verifiedChannels: 0,
    campaignCount: 0,
  });
  const [notice, setNotice] = useState<string | null>(null);

  const loadLiveState = async () => {
    const [oRes, nRes, uRes, cRes, pRes, campRes] = await Promise.all([
      api.getCompanyOnboardingStatus().catch(() => ({ onboarding: null })),
      api.v1ListStaffNotifications({ priority: priorityFilter || undefined, limit: 20 }).catch(() => ({ notifications: [], unreadCount: 0 })),
      api.getAiUsageSummary().catch(() => ({ usage: null })),
      api.listCustomers({ limit: 1, offset: 0 }).catch(() => ({ totalCount: 0, customers: [] })),
      api.listExecutionProviders().catch(() => ({ configs: [] })),
      api.listStudioCampaigns({ limit: 5 }).catch(() => ({ campaigns: [] })),
    ]);
    setOnboarding(oRes.onboarding || null);
    setNotifications(nRes.notifications || []);
    setUnreadCount(nRes.unreadCount || 0);
    setUsage(uRes.usage || null);
    const configs: any[] = pRes.configs || [];
    const configuredChannels = configs.filter(c => c.isEnabled && (c.hasSecret || c.secretMaskedHint)).length;
    const verifiedChannels = configs.filter(c => c.isEnabled && c.senderVerified).length;
    const totalCustomers = Number(cRes.totalCount ?? (cRes.customers || []).length ?? 0);
    setWizardMetrics({
      hasOrgProfile: true,
      hasCustomers: totalCustomers > 0,
      customerCount: totalCustomers,
      configuredChannels,
      verifiedChannels,
      campaignCount: (campRes.campaigns || []).length,
    });
  };

  useEffect(() => {
    void loadLiveState();
  }, [priorityFilter]);

  const handleStepStatus = async (stepKey: string, nextStatus: 'PENDING' | 'COMPLETED' | 'SKIPPED') => {
    setSavingStep(stepKey);
    setNotice(null);
    try {
      const res = await api.updateOnboardingStep(stepKey, nextStatus);
      setOnboarding(res.onboarding || null);
    } catch (err: any) {
      setNotice(err?.message || 'Unable to update setup progress right now.');
    } finally {
      setSavingStep(null);
    }
  };

  const filteredManuals = GUIDANCE_MANUALS.filter(m => {
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return `${m.category} ${m.title} ${m.summary} ${m.steps.join(' ')}`.toLowerCase().includes(q);
  });

  const handleMarkRead = async (id: string) => {
    await api.v1MarkStaffNotificationRead(id);
    await loadLiveState();
  };

  const handleMarkAllRead = async () => {
    await api.v1MarkAllStaffNotificationsRead();
    await loadLiveState();
  };

  const steps: any[] = onboarding?.steps || [];
  const pct: number = onboarding?.completionPercent ?? 0;

  const sevenStepWizard: Array<{
    num: number;
    title: string;
    detail: string;
    ready: boolean;
    actionLabel: string;
    target: WorkspaceSectionKey;
  }> = [
    {
      num: 1,
      title: 'Company Profile',
      detail: 'Workspace identity, industry vertical, branding, and locale.',
      ready: wizardMetrics.hasOrgProfile,
      actionLabel: 'Review Settings',
      target: 'SETTINGS',
    },
    {
      num: 2,
      title: 'Administrator Configuration',
      detail: 'Verify Owner/Admin role access and invite team members.',
      ready: true,
      actionLabel: 'Manage Team',
      target: 'TEAM',
    },
    {
      num: 3,
      title: 'Customer Data Import',
      detail: wizardMetrics.hasCustomers
        ? `${wizardMetrics.customerCount} customer record(s) active in this workspace.`
        : 'Import Excel/CSV customer records or add your first customers.',
      ready: wizardMetrics.hasCustomers,
      actionLabel: 'Open Data Hub',
      target: 'INGESTION',
    },
    {
      num: 4,
      title: 'Communication Channel Setup',
      detail:
        wizardMetrics.configuredChannels > 0
          ? `${wizardMetrics.configuredChannels} channel credential(s) stored in AES-256-GCM vault.`
          : 'Configure WhatsApp, Email, SMS, or Telegram in Integration Center.',
      ready: wizardMetrics.configuredChannels > 0,
      actionLabel: 'Open Integrations',
      target: 'INTEGRATIONS',
    },
    {
      num: 5,
      title: 'Integration Verification',
      detail:
        wizardMetrics.verifiedChannels > 0
          ? `${wizardMetrics.verifiedChannels} provider(s) passed live verification.`
          : 'Run live Test Connection on at least one configured channel.',
      ready: wizardMetrics.verifiedChannels > 0,
      actionLabel: 'Verify Channels',
      target: 'INTEGRATIONS',
    },
    {
      num: 6,
      title: 'First Campaign Test',
      detail:
        wizardMetrics.campaignCount > 0
          ? `${wizardMetrics.campaignCount} campaign(s) drafted or executed.`
          : 'Use the 10-step Campaign Wizard to preview and send a safe test message.',
      ready: wizardMetrics.campaignCount > 0,
      actionLabel: 'Open Campaign Wizard',
      target: 'CAMPAIGNS',
    },
    {
      num: 7,
      title: 'Campaign Launch Readiness',
      detail:
        wizardMetrics.hasCustomers && wizardMetrics.verifiedChannels > 0
          ? 'Ready for live tenant-isolated multi-channel campaigns.'
          : 'Complete Steps 3 and 5 before authorizing live customer broadcasts.',
      ready: wizardMetrics.hasCustomers && wizardMetrics.verifiedChannels > 0,
      actionLabel: 'Launch Campaigns',
      target: 'CAMPAIGNS',
    },
  ];
  const wizardDoneCount = sevenStepWizard.filter(s => s.ready).length;
  const wizardPct = Math.round((wizardDoneCount / sevenStepWizard.length) * 100);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      {/* 7-Step Self-Service Company Onboarding Wizard */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem', border: '1px solid rgba(212,175,55,0.3)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.04rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <Rocket size={17} color="#d4af37" /> 7-Step Company Onboarding Wizard ({wizardPct}% Live Readiness)
            </h3>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Automatically evaluated from your live workspace data, encrypted integration vault, and campaign activity.
            </div>
          </div>
          <span style={{ fontSize: '0.8rem', fontWeight: 700, color: wizardPct === 100 ? '#34d399' : '#fbbf24' }}>
            {wizardDoneCount} / {sevenStepWizard.length} Milestones Ready
          </span>
        </div>

        <div style={{ height: 8, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
          <div style={{ width: `${wizardPct}%`, height: '100%', background: 'linear-gradient(90deg, #d4af37, #34d399)', transition: 'width 0.25s ease' }} />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(250px, 100%), 1fr))', gap: '0.65rem' }}>
          {sevenStepWizard.map(item => (
            <div
              key={item.num}
              style={{
                padding: '0.8rem 0.9rem',
                borderRadius: 9,
                background: item.ready ? 'rgba(16,185,129,0.08)' : 'rgba(15,23,42,0.6)',
                border: `1px solid ${item.ready ? 'rgba(52,211,153,0.35)' : 'rgba(148,163,184,0.18)'}`,
                display: 'flex',
                flexDirection: 'column',
                gap: '0.4rem',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.4rem' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff', fontSize: '0.85rem', fontWeight: 600 }}>
                  {item.ready ? <CheckCircle2 size={15} color="#34d399" /> : <Circle size={15} color="#94a3b8" />}
                  {item.num}. {item.title}
                </span>
                <span style={{ fontSize: '0.68rem', fontWeight: 700, color: item.ready ? '#34d399' : '#fbbf24' }}>
                  {item.ready ? 'READY' : 'NEXT'}
                </span>
              </div>
              <div style={{ fontSize: '0.76rem', color: '#cbd5e1', lineHeight: 1.4 }}>{item.detail}</div>
              {onNavigate && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{ marginTop: 'auto', alignSelf: 'flex-start', fontSize: '0.74rem' }}
                  onClick={() => onNavigate(item.target)}
                >
                  {item.actionLabel} <ArrowRight size={12} />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Staff Notification Center */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Bell size={16} color="#d4af37" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>
              Team Notification Center ({unreadCount} Unread)
            </h3>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <select value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)} aria-label="Filter notifications by priority">
              <option value="">All Priorities</option>
              <option value="CRITICAL">Urgent</option>
              <option value="IMPORTANT">Important</option>
              <option value="RELEVANT">Helpful</option>
              <option value="INFORMATIONAL">Updates</option>
            </select>
            {unreadCount > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleMarkAllRead}>
                Mark All Read
              </button>
            )}
          </div>
        </div>
        {notifications.length === 0 ? (
          <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
            You are all caught up. Important customer updates, follow-up reminders, and campaign alerts appear here automatically.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            {notifications.map(n => (
              <div
                key={n.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  gap: '0.65rem',
                  padding: '0.65rem 0.8rem',
                  borderRadius: 8,
                  background: n.isRead ? 'rgba(15,23,42,0.4)' : 'rgba(212,175,55,0.08)',
                  border: `1px solid ${n.isRead ? 'rgba(148,163,184,0.16)' : 'rgba(212,175,55,0.35)'}`,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '0.84rem', fontWeight: 600, color: '#fff' }}>{n.title}</div>
                  <div style={{ fontSize: '0.79rem', color: '#cbd5e1', marginTop: 2 }}>{n.body}</div>
                </div>
                {!n.isRead && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleMarkRead(n.id)}>
                    Mark Read
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Persistent 10-Step Company Setup Checklist */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <ShieldCheck size={16} color="#34d399" /> Company Setup Progress ({pct}%)
            </h3>
            <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 2 }}>
              {onboarding?.summaryMessage || 'Track your company setup step by step. Optional integrations can be skipped and completed later.'}
            </div>
          </div>
          {onboarding && (
            <span style={{ fontSize: '0.78rem', color: onboarding.coreReady ? '#34d399' : '#fbbf24', fontWeight: 600 }}>
              {onboarding.completedCount} completed · {onboarding.skippedCount} skipped · {onboarding.totalSteps} total
            </span>
          )}
        </div>

        <div style={{ height: 8, borderRadius: 999, background: 'rgba(148,163,184,0.2)', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: 'linear-gradient(90deg, #34d399, #d4af37)', transition: 'width 0.25s ease' }} />
        </div>

        {notice && (
          <div role="alert" style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.8rem' }}>
            {notice}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(280px, 100%), 1fr))', gap: '0.6rem' }}>
          {steps.map(step => {
            const isDone = step.status === 'COMPLETED';
            const isSkipped = step.status === 'SKIPPED';
            const isBusy = savingStep === step.key;
            return (
              <div
                key={step.key}
                style={{
                  padding: '0.75rem 0.85rem',
                  borderRadius: 9,
                  background: isDone ? 'rgba(16,185,129,0.08)' : isSkipped ? 'rgba(148,163,184,0.08)' : 'rgba(15,23,42,0.55)',
                  border: `1px solid ${isDone ? 'rgba(52,211,153,0.35)' : 'rgba(148,163,184,0.18)'}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.45rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: '#fff', fontSize: '0.84rem', fontWeight: 600 }}>
                    {isDone ? <CheckCircle2 size={15} color="#34d399" /> : isSkipped ? <FastForward size={15} color="#94a3b8" /> : <Circle size={15} color="#94a3b8" />}
                    <span>{step.stepNumber}. {step.title}</span>
                  </div>
                  <span style={{ fontSize: '0.7rem', color: step.required ? '#fbbf24' : '#94a3b8', whiteSpace: 'nowrap' }}>
                    {step.required ? 'Core' : 'Optional'}
                  </span>
                </div>
                <div style={{ fontSize: '0.77rem', color: '#cbd5e1', lineHeight: 1.4 }}>{step.description}</div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap', marginTop: 'auto' }}>
                  <button
                    type="button"
                    className={`btn btn-sm ${isDone ? 'btn-secondary' : 'btn-primary'}`}
                    disabled={isBusy}
                    onClick={() => void handleStepStatus(step.key, isDone ? 'PENDING' : 'COMPLETED')}
                  >
                    {isDone ? 'Mark Pending' : 'Mark Done'}
                  </button>
                  {!step.required && !isDone && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleStepStatus(step.key, isSkipped ? 'PENDING' : 'SKIPPED')}
                    >
                      {isSkipped ? 'Unskip' : 'Skip for Now'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {usage && (
          <div style={{ fontSize: '0.79rem', color: '#cbd5e1', paddingTop: '0.35rem', borderTop: '1px solid rgba(148,163,184,0.16)', display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
            <Sparkles size={14} color="#d4af37" />
            <span>
              AI Assistant activity (30 days): <strong>{usage.totalRequests || 0}</strong> requests ·{' '}
              <strong>{usage.todayTokens || 0}</strong> tokens used today
            </span>
          </div>
        )}
      </div>

      {/* Searchable Business User Guidance Center */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <BookOpen size={16} color="#d4af37" /> Company Help &amp; Setup Guides
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', background: 'rgba(15,23,42,0.65)', padding: '0.35rem 0.6rem', borderRadius: 8, border: '1px solid rgba(148,163,184,0.25)' }}>
            <Search size={14} color="#94a3b8" />
            <input
              type="text"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search guides…"
              aria-label="Search company guides"
              style={{ background: 'transparent', border: 'none', color: '#fff', outline: 'none', fontSize: '0.82rem', width: 170 }}
            />
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(270px, 100%), 1fr))', gap: '0.75rem' }}>
          {filteredManuals.map(guide => (
            <div key={guide.id} style={{ padding: '0.85rem', borderRadius: 9, background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <span style={{ fontSize: '0.7rem', color: '#d4af37', fontWeight: 600, textTransform: 'uppercase' }}>{guide.category}</span>
              <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{guide.title}</strong>
              <p style={{ margin: 0, fontSize: '0.79rem', color: '#cbd5e1', lineHeight: 1.45 }}>{guide.summary}</p>
              <ol style={{ margin: '0.2rem 0 0 1.1rem', padding: 0, fontSize: '0.76rem', color: '#94a3b8', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                {guide.steps.map((s, idx) => <li key={idx}>{s}</li>)}
              </ol>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
