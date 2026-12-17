import React, { useEffect, useState } from 'react';
import { Bell, BookOpen, CheckCircle2, Circle, Search, ShieldCheck, Sparkles } from 'lucide-react';
import { api } from '../../services/api.ts';

interface GuideTopic {
  id: string;
  category: string;
  title: string;
  summary: string;
  steps: string[];
}

const ONBOARDING_STEPS = [
  { key: 'org', label: '1. Create organization workspace', required: true },
  { key: 'brand', label: '2. Configure business identity & branding', required: true },
  { key: 'industry', label: '3. Select industry & catalog terminology', required: true },
  { key: 'catalog', label: '4. Add products, projects, or inventory', required: true },
  { key: 'import', label: '5. Import existing customer data (Excel/CSV)', required: false },
  { key: 'invite', label: '6. Invite employees with role permissions', required: false },
  { key: 'roles', label: '7. Verify team RBAC & owner protection', required: true },
  { key: 'relspace', label: '8. Activate Customer Relationship Spaces (/r/:token)', required: true },
  { key: 'webpush', label: '9. Enable Priority 1 native Browser Notifications (VAPID)', required: false },
  { key: 'external', label: '10. Connect optional external channels (WhatsApp/SMS/Email/Telegram)', required: false },
  { key: 'ai', label: '11. Configure AI provider (Groq, Ollama, LM Studio, or Deterministic)', required: false },
  { key: 'knowledge', label: '12. Upload approved company policies & FAQs', required: false },
];

const GUIDANCE_MANUALS: GuideTopic[] = [
  {
    id: 'getting-started',
    category: 'Getting Started',
    title: 'Launch Your VIYAAN AI Workspace Without Engineers',
    summary: 'Follow the 12-step checklist above. Browser notifications and Relationship Spaces work out of the box; optional external messaging channels can be added anytime.',
    steps: [
      'Complete Company Profile & Branding in Settings.',
      'Import existing customer or inventory spreadsheets via Data Hub.',
      'Invite staff from Settings → Team & Roles (never share one owner login).',
    ],
  },
  {
    id: 'browser-notifications',
    category: 'Notifications',
    title: 'Priority 1: Native Browser Notifications & Notification Center',
    summary: 'Low-cost, standards-based Web Push (VAPID) plus in-app fallback so every customer and employee receives timely updates without requiring paid SMS/WhatsApp providers.',
    steps: [
      'Customers opt in voluntarily inside their Relationship Space after seeing the benefit prompt.',
      'If browser permission is denied or unsupported, updates remain safely available in the in-app Notification Center.',
      'Quiet hours, deduplication, and opt-out rules are enforced deterministically on every send.',
    ],
  },
  {
    id: 'external-channels',
    category: 'Integrations',
    title: 'Priority 2: Optional External Channels (Company-Owned vs VIYAAN-Managed)',
    summary: 'WhatsApp, SMS, Email, and Telegram are optional add-ons. Choose Model A (connect your own encrypted provider account) or Model B (VIYAAN-managed billing where enabled). Third-party delivery fees apply to external providers.',
    steps: [
      'Open Settings → Integrations & Channels and select only the channels you need.',
      'Follow the step-by-step wizard and save credentials in the AES-256-GCM vault.',
      'Run Test Connection before enabling live campaigns.',
    ],
  },
  {
    id: 'relationship-spaces',
    category: 'Customers',
    title: 'Permanent Customer Relationship Spaces & AI Companion',
    summary: 'Every customer gets one permanent opaque link (/r/:token) across all purchases and devices, protected by verification before showing personal details.',
    steps: [
      'Booking confirmations automatically link to the customer’s permanent Relationship Space.',
      'Verified customers can view purchases, authorized documents, notifications, and chat with the Relationship AI Companion.',
      'Internal staff notes, margins, and other customers’ data are strictly excluded.',
    ],
  },
  {
    id: 'ai-config',
    category: 'Intelligence',
    title: 'Provider-Independent AI Configuration & Privacy Controls',
    summary: 'Choose Groq, OpenAI-compatible APIs, local Ollama/LM Studio endpoints, or deterministic-only mode with automatic circuit-breaker fallback.',
    steps: [
      'Configure your provider and PII masking policy in Settings → AI & Privacy.',
      'Upload approved Policies & FAQs in Ask AI → Knowledge Documents.',
      'Review, correct, or delete conversational memory items anytime.',
    ],
  },
  {
    id: 'privacy-security',
    category: 'Security',
    title: 'Tenant Isolation, RBAC, Consent & Troubleshooting',
    summary: 'PostgreSQL Row-Level Security, encrypted credentials, SHA-256 API keys, and deterministic consent enforcement protect every organization.',
    steps: [
      'Never share provider API keys or passwords in support chat.',
      'Inspect Delivery Logs in Settings → Integrations & Channels to troubleshoot suppressed or failed messages.',
      'Rotate compromised Relationship URLs or API keys immediately from Settings.',
    ],
  },
];

export const OnboardingGuidanceCenter: React.FC = () => {
  const [completed, setCompleted] = useState<Record<string, boolean>>({ org: true, roles: true, relspace: true });
  const [query, setQuery] = useState('');
  const [notifications, setNotifications] = useState<any[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [priorityFilter, setPriorityFilter] = useState('');
  const [usage, setUsage] = useState<any | null>(null);

  const loadLiveState = async () => {
    const [nRes, uRes] = await Promise.all([
      api.v1ListStaffNotifications({ priority: priorityFilter || undefined, limit: 20 }).catch(() => ({ notifications: [], unreadCount: 0 })),
      api.getAiUsageSummary().catch(() => ({ usage: null })),
    ]);
    setNotifications(nRes.notifications || []);
    setUnreadCount(nRes.unreadCount || 0);
    setUsage(uRes.usage || null);
  };

  useEffect(() => {
    void loadLiveState();
  }, [priorityFilter]);

  const toggleStep = (key: string) => setCompleted(prev => ({ ...prev, [key]: !prev[key] }));
  const doneCount = ONBOARDING_STEPS.filter(s => completed[s.key]).length;
  const pct = Math.round((doneCount / ONBOARDING_STEPS.length) * 100);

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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      {/* Staff Notification Center */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Bell size={16} color="#d4af37" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>
              Staff Notification Center ({unreadCount} Unread)
            </h3>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            <select value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)} aria-label="Filter notifications by priority">
              <option value="">All Priorities</option>
              <option value="CRITICAL">Critical</option>
              <option value="IMPORTANT">Important</option>
              <option value="RELEVANT">Relevant</option>
              <option value="INFORMATIONAL">Informational</option>
            </select>
            {unreadCount > 0 && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={handleMarkAllRead}>
                Mark All Read
              </button>
            )}
          </div>
        </div>
        {notifications.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No staff notifications yet. High-priority booking updates, overdue follow-ups, and customer handoff requests appear here automatically.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
            {notifications.slice(0, 8).map(n => (
              <div key={n.id} style={{ padding: '0.65rem 0.85rem', borderRadius: 8, background: n.isRead ? 'rgba(15,23,42,0.35)' : 'rgba(56,189,248,0.09)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <div style={{ fontSize: '0.8rem' }}>
                  <span style={{ fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(212,175,55,0.16)', color: '#fde68a', marginRight: 6 }}>{n.priority}</span>
                  <strong style={{ color: '#fff' }}>{n.title}</strong>
                  <div style={{ color: '#cbd5e1', marginTop: 2 }}>{n.body}</div>
                </div>
                {!n.isRead && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleMarkRead(n.id)}>
                    Mark Read
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Universal Company Onboarding Checklist */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Sparkles size={16} color="#34d399" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Universal Company Onboarding Progress ({pct}%)</h3>
          </div>
          {usage && (
            <span style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
              AI Usage: {usage.totalRequests} requests · {usage.totalTokens} tokens · Est. ${usage.estimatedCostUsd}
            </span>
          )}
        </div>
        <div style={{ height: 6, borderRadius: 999, background: 'rgba(148,163,184,0.18)', overflow: 'hidden' }}>
          <div style={{ width: `${pct}%`, height: '100%', background: '#34d399', transition: 'width 0.2s ease' }} />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: '0.45rem' }}>
          {ONBOARDING_STEPS.map(step => (
            <button
              key={step.key}
              type="button"
              onClick={() => toggleStep(step.key)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                textAlign: 'left',
                padding: '0.5rem 0.65rem',
                borderRadius: 8,
                background: 'rgba(15,23,42,0.45)',
                border: '1px solid rgba(148,163,184,0.16)',
                color: completed[step.key] ? '#6ee7b7' : '#cbd5e1',
                fontSize: '0.79rem',
                cursor: 'pointer',
              }}
            >
              {completed[step.key] ? <CheckCircle2 size={14} color="#34d399" /> : <Circle size={14} color="#64748b" />}
              <span>
                {step.label}{' '}
                {!step.required && <em style={{ color: '#94a3b8', fontSize: '0.72rem' }}>(Optional)</em>}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Searchable Company Guidance Center */}
      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <BookOpen size={16} color="#7dd3fc" />
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1rem' }}>Company Guidance Center</h3>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
            <Search size={14} color="#94a3b8" />
            <input
              type="search"
              placeholder="Search manuals (notifications, AI, imports...)"
              value={query}
              onChange={e => setQuery(e.target.value)}
              style={{ minWidth: 230 }}
            />
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '0.75rem' }}>
          {filteredManuals.map(m => (
            <div key={m.id} style={{ padding: '0.9rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <div style={{ fontSize: '0.72rem', color: '#7dd3fc', fontWeight: 600 }}>{m.category}</div>
              <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{m.title}</strong>
              <p style={{ margin: 0, fontSize: '0.79rem', color: '#cbd5e1', lineHeight: 1.5 }}>{m.summary}</p>
              <ul style={{ margin: '0.2rem 0 0', paddingLeft: '1.1rem', fontSize: '0.76rem', color: '#94a3b8', lineHeight: 1.45 }}>
                {m.steps.map(s => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.76rem', color: '#94a3b8' }}>
          <ShieldCheck size={14} color="#34d399" />
          All instructions reflect live VIYAAN AI features with tenant isolation, encrypted credentials, and deterministic fallback.
        </div>
      </div>
    </div>
  );
};
