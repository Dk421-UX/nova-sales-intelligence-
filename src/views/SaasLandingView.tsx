import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  BookOpen,
  Building2,
  CheckCircle2,
  FileSpreadsheet,
  Lock,
  Mail,
  MessageSquare,
  Send,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { api } from '../services/api.ts';

interface SaasLandingViewProps {
  onGetStarted: () => void;
  onSignIn: () => void;
  onAcceptInvite: () => void;
  onOpenTenantShowcase?: (slug: string) => void;
}

export const SaasLandingView: React.FC<SaasLandingViewProps> = ({
  onGetStarted,
  onSignIn,
  onAcceptInvite,
}) => {
  const [productName, setProductName] = useState('Universal Data Intelligence Platform');
  const [productTagline, setProductTagline] = useState(
    'An intelligent business platform that helps organizations unify scattered spreadsheets, understand every customer relationship, and make evidence-backed decisions with grounded AI.'
  );
  const [activeDocTopic, setActiveDocTopic] = useState<'getting-started' | 'onboarding' | 'workspace' | 'data' | 'security' | 'integrations'>('getting-started');
  const [contactName, setContactName] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactCompany, setContactCompany] = useState('');
  const [contactIndustry, setContactIndustry] = useState('Real Estate');
  const [contactMessage, setContactMessage] = useState('');
  const [contactWebsite, setContactWebsite] = useState(''); // honeypot
  const [contactBusy, setContactBusy] = useState(false);
  const [contactSuccess, setContactSuccess] = useState<string | null>(null);
  const [contactError, setContactError] = useState<string | null>(null);

  const handleContactSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setContactError(null);
    setContactSuccess(null);
    if (contactName.trim().length < 2 || !contactEmail.includes('@') || contactCompany.trim().length < 2 || contactMessage.trim().length < 10) {
      setContactError('Please complete your name, work email, company name, and a short message (at least 10 characters).');
      return;
    }
    setContactBusy(true);
    try {
      const res = await api.submitPublicContact({
        fullName: contactName.trim(),
        workEmail: contactEmail.trim(),
        companyName: contactCompany.trim(),
        industry: contactIndustry,
        message: contactMessage.trim(),
        website: contactWebsite,
      });
      setContactSuccess(`${res.message} Reference: ${res.referenceId}`);
      setContactName('');
      setContactEmail('');
      setContactCompany('');
      setContactMessage('');
      setContactWebsite('');
    } catch (err: any) {
      setContactError(err?.message || 'Could not submit your enquiry. Please try again.');
    } finally {
      setContactBusy(false);
    }
  };

  useEffect(() => {
    api
      .getPlatformMeta()
      .then(meta => {
        if (meta.productName) setProductName(meta.productName);
        if (meta.productTagline) setProductTagline(meta.productTagline);
      })
      .catch(() => {
        // Keep clean default copy; never expose any organization names
      });
  }, []);

  return (
    <div style={{ minHeight: '100vh', background: '#0b0f17', color: '#e2e8f0', display: 'flex', flexDirection: 'column', overflowX: 'hidden' }}>
      {/* Public Navigation */}
      <header
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 40,
          background: 'rgba(11, 15, 23, 0.94)',
          backdropFilter: 'blur(10px)',
          borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
        }}
      >
        <div className="max-w-7xl saas-nav-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0 }}>
            <img
              src="/viyaan-ai-logo.png"
              alt="Viyaan AI"
              style={{
                height: 36,
                width: 'auto',
                borderRadius: 6,
                objectFit: 'contain',
                flexShrink: 0,
              }}
            />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: '0.96rem', color: '#f8fafc', letterSpacing: '-0.01em', lineHeight: 1.2 }}>
                {productName}
              </div>
              <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Powered by Viyaan AI</div>
            </div>
          </div>

          <nav className="saas-nav-actions" aria-label="Primary Navigation">
            <a href="#capabilities" className="saas-nav-link">Platform</a>
            <a href="#solutions" className="saas-nav-link">Solutions</a>
            <a href="#pricing" className="saas-nav-link">Pricing</a>
            <a href="#docs" className="saas-nav-link">Docs</a>
            <a href="#contact" className="saas-nav-link">Contact</a>
            <button className="btn btn-secondary btn-sm" onClick={onSignIn}>
              Sign In to Your Account
            </button>
            <button className="btn btn-primary btn-sm" onClick={onGetStarted}>
              Create Company Workspace <ArrowRight size={14} />
            </button>
          </nav>
        </div>
      </header>

      <main style={{ flex: 1 }}>
        {/* Hero Section */}
        <section className="max-w-7xl saas-hero-grid">
          <div style={{ minWidth: 0 }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                padding: '0.32rem 0.78rem',
                borderRadius: 999,
                background: 'rgba(56, 189, 248, 0.1)',
                border: '1px solid rgba(56, 189, 248, 0.25)',
                color: '#7dd3fc',
                fontSize: '0.78rem',
                fontWeight: 600,
                marginBottom: '1.1rem',
              }}
            >
              <Sparkles size={13} /> Private Company Workspaces by Viyaan AI
            </div>
            <h1
              style={{
                margin: 0,
                fontSize: 'clamp(1.75rem, 4vw, 3.05rem)',
                lineHeight: 1.14,
                fontWeight: 800,
                color: '#f8fafc',
                letterSpacing: '-0.025em',
              }}
            >
              Understand your data, customers, and opportunities in one simple workspace.
            </h1>
            <p style={{ margin: '1.15rem 0 1.8rem', fontSize: '1.02rem', lineHeight: 1.65, color: '#94a3b8', maxWidth: 620 }}>
              {productTagline}
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button className="btn btn-secondary" onClick={onSignIn}>
                Sign In to Your Account
              </button>
              <button className="btn btn-primary" onClick={onGetStarted}>
                Create Company Workspace <ArrowRight size={16} />
              </button>
            </div>
          </div>

          {/* Right Summary Panel */}
          <div
            className="card"
            style={{
              padding: '1.5rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '1rem',
              background: '#111827',
              border: '1px solid rgba(148, 163, 184, 0.2)',
              minWidth: 0,
            }}
          >
            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              Designed for Growing Teams
            </div>
            {[
              {
                title: 'Completely Private Company Spaces',
                desc: 'Your company receives its own branded workspace, customer directory, settings, and access controls—never visible to other companies.',
              },
              {
                title: 'One Simple Login for Every Employee',
                desc: 'Every team member signs in once with their own account—start with one administrator and invite staff anytime.',
              },
              {
                title: 'Clean, Verified Customer Records',
                desc: 'Import spreadsheets, review duplicate customers side by side, resolve conflicting details, and keep complete record history.',
              },
            ].map(item => (
              <div key={item.title} style={{ display: 'flex', gap: '0.75rem', alignItems: 'flex-start' }}>
                <CheckCircle2 size={18} color="#34d399" style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div style={{ fontWeight: 600, fontSize: '0.94rem', color: '#f8fafc' }}>{item.title}</div>
                  <div style={{ fontSize: '0.83rem', color: '#94a3b8', lineHeight: 1.5, marginTop: 2 }}>{item.desc}</div>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* How Viyaan AI Works + Grounded AI Explanation */}
        <section id="how-it-works" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '2.75rem 1.25rem' }}>
          <div className="max-w-7xl" style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
            <div style={{ maxWidth: 680 }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--brand-gold)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                How Viyaan AI Works
              </span>
              <h2 style={{ margin: '0.35rem 0 0', fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
                Powerful intelligence underneath. Simple daily workflow on the surface.
              </h2>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem' }}>
              {[
                {
                  step: '01',
                  title: 'Connect & Import Your Data',
                  desc: 'Upload Excel or CSV spreadsheets, preview every column, review warnings and duplicates, and import approved records without losing original source values.',
                },
                {
                  step: '02',
                  title: 'Understand Customers & Operations',
                  desc: 'Bring purchase history, preferences, follow-ups, and real-time analytics together in one clear view—honestly separating verified zeros from missing records.',
                },
                {
                  step: '03',
                  title: 'Ask AI & Take Approved Action',
                  desc: 'Ask plain-language questions grounded strictly in your authorized company records, review evidence-backed recommendations, and run consent-verified campaigns.',
                },
              ].map(item => (
                <div key={item.step} className="card" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <span style={{ fontSize: '0.76rem', fontWeight: 800, color: 'var(--brand-gold)' }}>STEP {item.step}</span>
                  <h3 style={{ margin: 0, fontSize: '1.02rem', color: '#f8fafc' }}>{item.title}</h3>
                  <p style={{ margin: 0, fontSize: '0.86rem', color: '#94a3b8', lineHeight: 1.55 }}>{item.desc}</p>
                </div>
              ))}
            </div>

            <div
              className="card"
              style={{
                padding: '1.25rem 1.4rem',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '1rem',
                border: '1px solid rgba(212, 175, 55, 0.28)',
              }}
            >
              <div style={{ maxWidth: 740 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', color: 'var(--brand-gold)', fontWeight: 700, fontSize: '0.84rem', marginBottom: '0.25rem' }}>
                  <ShieldCheck size={16} /> Evidence-Grounded AI Built for Business Trust
                </div>
                <div style={{ fontSize: '0.88rem', color: '#cbd5e1', lineHeight: 1.6 }}>
                  Every AI answer cites supporting company records, respects each employee&apos;s workspace permissions, protects customer contact details before external language-model phrasing, and never invents figures or sends messages automatically.
                </div>
              </div>
              <button className="btn btn-primary btn-sm" onClick={onGetStarted}>
                Start Private Workspace <ArrowRight size={14} />
              </button>
            </div>
          </div>
        </section>

        {/* Capabilities */}
        <section id="capabilities" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem' }}>
          <div className="max-w-7xl">
            <div style={{ marginBottom: '1.75rem', maxWidth: 660 }}>
              <h2 style={{ margin: 0, fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
                Everything your team needs to keep business records accurate
              </h2>
              <p style={{ margin: '0.5rem 0 0', fontSize: '0.95rem', color: '#94a3b8' }}>
                Built for business owners, operations managers, and customer teams—no technical background required.
              </p>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem' }}>
              {[
                {
                  icon: FileSpreadsheet,
                  title: 'Import Business Records',
                  desc: 'Upload Excel and CSV files from your existing workflow, preview every column, and review errors before anything is saved.',
                },
                {
                  icon: Users,
                  title: 'Unified Customer Directory',
                  desc: 'View every customer profile with all phone numbers, emails, purchase history, and where each record came from.',
                },
                {
                  icon: CheckCircle2,
                  title: 'Identify Duplicate Customers',
                  desc: 'Review possible duplicate profiles side by side with clear reasons, merge approved records safely, and restore if needed.',
                },
                {
                  icon: Building2,
                  title: 'Industry-Ready Modules',
                  desc: 'Enable modules tailored to your business—including inventory management, property layouts, and customer retention tracking.',
                },
              ].map(card => {
                const Icon = card.icon;
                return (
                  <div key={card.title} className="card" style={{ padding: '1.35rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                    <div
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 9,
                        background: 'rgba(56, 189, 248, 0.1)',
                        color: '#38bdf8',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Icon size={18} />
                    </div>
                    <h3 style={{ margin: 0, fontSize: '1.02rem', fontWeight: 700, color: '#f8fafc' }}>{card.title}</h3>
                    <p style={{ margin: 0, fontSize: '0.86rem', color: '#94a3b8', lineHeight: 1.55 }}>{card.desc}</p>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Industry Solutions */}
        <section id="solutions" aria-labelledby="solutions-heading" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem' }}>
          <div className="max-w-7xl">
            <div style={{ marginBottom: '1.75rem', maxWidth: 720 }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                Universal Core + Configurable Industry Modules
              </span>
              <h2 id="solutions-heading" style={{ margin: '0.35rem 0 0', fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
                Industry Solutions Built on One Reusable Intelligence Engine
              </h2>
              <p style={{ margin: '0.5rem 0 0', fontSize: '0.94rem', color: '#94a3b8', lineHeight: 1.6 }}>
                Every company receives the same secure universal core—organization management, Excel/CSV ingestion, Customer 360, retention insights, evidence-grounded AI analytics, and consent-first communications—paired with industry modules as needed.
              </p>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: '1rem' }}>
              {[
                {
                  industry: 'Real Estate & Property Developers',
                  status: 'Pilot Module Available',
                  statusColor: '#34d399',
                  problem: 'Project availability, plot dimensions, buyer records, and enquiries scattered across spreadsheets.',
                  capabilities: 'Project & inventory explorer, interactive layout viewing, Customer 360, retention follow-ups, and consented campaign drafts.',
                },
                {
                  industry: 'Retail & Commerce',
                  status: 'Universal Core Ready',
                  statusColor: '#38bdf8',
                  problem: 'Disconnected customer lists, repeat purchase tracking, and duplicate contact entries.',
                  capabilities: 'Universal spreadsheet ingestion, duplicate resolution, configurable catalog terminology, and purchase history tracking.',
                },
                {
                  industry: 'Education & Training',
                  status: 'Universal Core Ready',
                  statusColor: '#38bdf8',
                  problem: 'Enquiries, admissions follow-ups, and alumni contact records stored across multiple sheets.',
                  capabilities: 'Unified contact directory, configurable lifecycle stages, follow-up queues, and consent-verified announcements.',
                },
                {
                  industry: 'Professional Services',
                  status: 'Universal Core Ready',
                  statusColor: '#38bdf8',
                  problem: 'Client engagement history and team account ownership spread across ad-hoc files.',
                  capabilities: 'Role-based private workspaces, client activity timelines, data quality checks, and evidence-grounded AI summaries.',
                },
              ].map(sol => (
                <div key={sol.industry} className="card" style={{ padding: '1.3rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700, color: '#f8fafc' }}>{sol.industry}</h3>
                    <span style={{ fontSize: '0.7rem', fontWeight: 700, padding: '0.18rem 0.5rem', borderRadius: 999, border: `1px solid ${sol.statusColor}`, color: sol.statusColor }}>
                      {sol.status}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '0.83rem', color: '#94a3b8', lineHeight: 1.5 }}>
                    <strong style={{ color: '#cbd5e1' }}>Challenge:</strong> {sol.problem}
                  </p>
                  <p style={{ margin: 0, fontSize: '0.83rem', color: '#94a3b8', lineHeight: 1.5 }}>
                    <strong style={{ color: '#cbd5e1' }}>Available Workflow:</strong> {sol.capabilities}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Transparent Pricing / Contact for Pricing */}
        <section id="pricing" aria-labelledby="pricing-heading" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem', background: 'rgba(15, 23, 42, 0.28)' }}>
          <div className="max-w-7xl">
            <div style={{ marginBottom: '1.5rem', maxWidth: 720 }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                Transparent Commercial Model
              </span>
              <h2 id="pricing-heading" style={{ margin: '0.35rem 0 0', fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
                Workspace Plans Tailored to Your Organization
              </h2>
              <p style={{ margin: '0.5rem 0 0', fontSize: '0.94rem', color: '#94a3b8', lineHeight: 1.6 }}>
                Commercial pricing is configured per organization based on team size, enabled industry modules, and optional third-party provider usage. No hidden fees or unverified unlimited claims.
              </p>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1rem' }}>
              <div className="card" style={{ padding: '1.4rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#38bdf8' }}>INCLUDED PLATFORM CORE</div>
                <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#f8fafc' }}>Private Company Workspace</h3>
                <ul style={{ margin: 0, paddingLeft: '1.15rem', color: '#94a3b8', fontSize: '0.85rem', lineHeight: 1.7 }}>
                  <li>Isolated company workspace &amp; custom branding</li>
                  <li>Role-based team access &amp; invitations</li>
                  <li>Excel/CSV ingestion, duplicate review &amp; Customer 360</li>
                  <li>Deterministic retention, opportunity &amp; BI analytics</li>
                </ul>
                <button className="btn btn-primary btn-sm" onClick={onGetStarted} style={{ marginTop: 'auto', alignSelf: 'flex-start' }}>
                  Create Company Workspace <ArrowRight size={14} />
                </button>
              </div>
              <div className="card" style={{ padding: '1.4rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#fbbf24' }}>OPTIONAL USAGE-BASED INTEGRATIONS</div>
                <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#f8fafc' }}>External Channels &amp; Cloud AI</h3>
                <ul style={{ margin: 0, paddingLeft: '1.15rem', color: '#94a3b8', fontSize: '0.85rem', lineHeight: 1.7 }}>
                  <li>Official Meta WhatsApp Business Platform (billed by Meta per conversation)</li>
                  <li>Transactional Email / SMTP relay (provider usage limits apply)</li>
                  <li>Optional external LLM API synthesis (deterministic engine works without paid AI)</li>
                  <li>Dedicated industry modules &amp; onboarding assistance</li>
                </ul>
                <a href="#contact" className="btn btn-secondary btn-sm" style={{ marginTop: 'auto', alignSelf: 'flex-start', textDecoration: 'none' }}>
                  Contact for Commercial Pricing
                </a>
              </div>
            </div>
          </div>
        </section>

        {/* Documentation Entry Point */}
        <section id="docs" aria-labelledby="docs-heading" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem' }}>
          <div className="max-w-7xl">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#38bdf8', fontSize: '0.78rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              <BookOpen size={15} /> Platform Documentation
            </div>
            <h2 id="docs-heading" style={{ margin: '0.35rem 0 1rem', fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
              How Viyaan AI Works Today
            </h2>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1rem' }} role="tablist" aria-label="Documentation topics">
              {[
                { key: 'getting-started', label: 'Getting Started' },
                { key: 'onboarding', label: 'Organization Onboarding' },
                { key: 'workspace', label: 'Workspace Usage' },
                { key: 'data', label: 'Data Management' },
                { key: 'security', label: 'Security & Privacy' },
                { key: 'integrations', label: 'Integrations' },
              ].map(t => (
                <button
                  key={t.key}
                  role="tab"
                  aria-selected={activeDocTopic === t.key}
                  className={`btn btn-sm ${activeDocTopic === t.key ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setActiveDocTopic(t.key as any)}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div className="card" style={{ padding: '1.35rem', color: '#cbd5e1', fontSize: '0.88rem', lineHeight: 1.65 }}>
              {activeDocTopic === 'getting-started' && (
                <div>
                  <strong style={{ color: '#fff' }}>1. Create or Sign In to Your Workspace:</strong> Click <em>Create Company Workspace</em> to register your company and first administrator account atomically, or click <em>Sign In</em> if your administrator already invited you. Every user sees only organizations they are authorized to access.
                </div>
              )}
              {activeDocTopic === 'onboarding' && (
                <div>
                  <strong style={{ color: '#fff' }}>2. Guided Company Setup:</strong> Configure your company name, industry category, optional logo, business email, and contact number. Once created, invite team members with role-specific access (Owner, Admin, Sales, Inventory Editor, Analyst, Viewer) from <em>Team Access</em>.
                </div>
              )}
              {activeDocTopic === 'workspace' && (
                <div>
                  <strong style={{ color: '#fff' }}>3. Private Workspace Navigation:</strong> Switch between Overview, Customer Directory, Customer Insights, Business Intelligence, Data Ingestion, Record Quality, Communications Centre, Ask Your Business, and industry-enabled modules. All URLs support browser Back/Forward and deep-link refresh.
                </div>
              )}
              {activeDocTopic === 'data' && (
                <div>
                  <strong style={{ color: '#fff' }}>4. Safe Spreadsheet Ingestion &amp; Quality:</strong> Upload <code>.xlsx</code>, <code>.xls</code>, or <code>.csv</code> files, preview column mappings and validation issues before committing, resolve duplicate profiles side by side, and preserve original source values with provenance tracking.
                </div>
              )}
              {activeDocTopic === 'security' && (
                <div>
                  <strong style={{ color: '#fff' }}>5. Company Privacy &amp; Access Controls:</strong> Every request verifies the signed-in employee's active company membership and role permissions on the server. Each company's records remain strictly isolated from other companies, and private uploaded files are never served publicly.
                </div>
              )}
              {activeDocTopic === 'integrations' && (
                <div>
                  <strong style={{ color: '#fff' }}>6. Official Channel &amp; AI Adapters:</strong> Connect official Meta WhatsApp Business Platform credentials, Email/SMTP relay settings, or an optional OpenAI-compatible/local AI provider when ready. All core business intelligence works deterministically without requiring paid AI or messaging subscriptions.
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Privacy & Security */}
        <section id="security" aria-labelledby="security-heading" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem', background: 'rgba(15, 23, 42, 0.35)' }}>
          <div className="max-w-7xl">
            <h2 id="security-heading" style={{ margin: '0 0 1.25rem', fontSize: 'clamp(1.3rem, 2.3vw, 1.55rem)', fontWeight: 700, color: '#f8fafc' }}>
              Built for Company Privacy &amp; Governance
            </h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))', gap: '1.1rem' }}>
              {[
                {
                  icon: Lock,
                  title: 'Strict Company Privacy',
                  desc: 'Every company workspace is completely private. Companies never see other platform customers, logos, employees, or business records.',
                },
                {
                  icon: ShieldCheck,
                  title: 'Controlled Team Access',
                  desc: 'Invite employees with expiring private links, assign clear roles, and suspend or revoke access immediately whenever roles change.',
                },
                {
                  icon: CheckCircle2,
                  title: 'Complete Record History',
                  desc: 'Original uploaded values are always preserved alongside standardized details, with an audit trail for every review and merge.',
                },
              ].map(item => {
                const Icon = item.icon;
                return (
                  <div key={item.title} className="card" style={{ padding: '1.3rem', display: 'flex', gap: '0.85rem', alignItems: 'flex-start' }}>
                    <Icon size={20} color="#34d399" style={{ flexShrink: 0, marginTop: 2 }} />
                    <div>
                      <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 700, color: '#f8fafc' }}>{item.title}</h3>
                      <p style={{ margin: '0.4rem 0 0', fontSize: '0.85rem', color: '#94a3b8', lineHeight: 1.55 }}>{item.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Contact Section */}
        <section id="contact" aria-labelledby="contact-heading" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem' }}>
          <div className="max-w-7xl" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1.75rem', alignItems: 'start' }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#38bdf8', fontSize: '0.78rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                <Mail size={15} /> Contact Viyaan AI
              </div>
              <h2 id="contact-heading" style={{ margin: '0.35rem 0 0.75rem', fontSize: 'clamp(1.35rem, 2.5vw, 1.65rem)', fontWeight: 700, color: '#f8fafc' }}>
                Talk to Our Team About Onboarding or Pricing
              </h2>
              <p style={{ margin: 0, fontSize: '0.92rem', color: '#94a3b8', lineHeight: 1.65 }}>
                Share your company name, industry, and operational needs. We will follow up regarding workspace setup, industry modules, or commercial licensing.
              </p>
              <div style={{ marginTop: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.6rem', fontSize: '0.84rem', color: '#94a3b8' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <MessageSquare size={15} color="#34d399" /> Rate-limited, privacy-respecting enquiry form
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <ShieldCheck size={15} color="#34d399" /> Already have an invite link?{' '}
                  <button type="button" onClick={onAcceptInvite} style={{ background: 'none', border: 'none', color: '#38bdf8', cursor: 'pointer', padding: 0, textDecoration: 'underline', fontSize: 'inherit' }}>
                    Accept Team Invitation
                  </button>
                </div>
              </div>
            </div>

            <form onSubmit={handleContactSubmit} className="card" style={{ padding: '1.35rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }} aria-label="Contact Viyaan AI form">
              {contactSuccess && (
                <div role="status" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(16, 185, 129, 0.35)', color: '#6ee7b7', fontSize: '0.84rem' }}>
                  {contactSuccess}
                </div>
              )}
              {contactError && (
                <div role="alert" style={{ padding: '0.7rem 0.9rem', borderRadius: 8, background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
                  {contactError}
                </div>
              )}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
                <div>
                  <label htmlFor="contact-name" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: 4 }}>Full Name *</label>
                  <input id="contact-name" type="text" required value={contactName} onChange={e => setContactName(e.target.value)} placeholder="Your name" style={{ width: '100%' }} />
                </div>
                <div>
                  <label htmlFor="contact-email" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: 4 }}>Work Email *</label>
                  <input id="contact-email" type="email" required value={contactEmail} onChange={e => setContactEmail(e.target.value)} placeholder="you@company.com" style={{ width: '100%' }} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem' }}>
                <div>
                  <label htmlFor="contact-company" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: 4 }}>Company Name *</label>
                  <input id="contact-company" type="text" required value={contactCompany} onChange={e => setContactCompany(e.target.value)} placeholder="Company name" style={{ width: '100%' }} />
                </div>
                <div>
                  <label htmlFor="contact-industry" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: 4 }}>Industry</label>
                  <select id="contact-industry" value={contactIndustry} onChange={e => setContactIndustry(e.target.value)} style={{ width: '100%' }}>
                    <option value="Real Estate">Real Estate</option>
                    <option value="Retail & Commerce">Retail &amp; Commerce</option>
                    <option value="Education">Education</option>
                    <option value="Professional Services">Professional Services</option>
                    <option value="Other">Other</option>
                  </select>
                </div>
              </div>
              {/* Honeypot anti-spam field hidden from humans */}
              <div style={{ position: 'absolute', left: '-9999px', width: 1, height: 1, overflow: 'hidden' }} aria-hidden="true">
                <label htmlFor="contact-website">Website</label>
                <input id="contact-website" type="text" tabIndex={-1} autoComplete="off" value={contactWebsite} onChange={e => setContactWebsite(e.target.value)} />
              </div>
              <div>
                <label htmlFor="contact-message" style={{ display: 'block', fontSize: '0.78rem', color: '#cbd5e1', marginBottom: 4 }}>How can we help? *</label>
                <textarea id="contact-message" rows={3} required value={contactMessage} onChange={e => setContactMessage(e.target.value)} placeholder="Tell us about your team size, data workflows, or module requirements..." style={{ width: '100%', resize: 'vertical' }} />
              </div>
              <button type="submit" className="btn btn-primary" disabled={contactBusy} style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
                <Send size={14} /> {contactBusy ? 'Submitting...' : 'Send Enquiry'}
              </button>
            </form>
          </div>
        </section>
      </main>

      {/* Footer with Viyaan AI Attribution */}
      <footer style={{ borderTop: '1px solid rgba(148, 163, 184, 0.14)', padding: '1.5rem 1.25rem', background: '#080c13' }}>
        <div
          className="max-w-7xl"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: '1rem',
            fontSize: '0.82rem',
            color: '#64748b',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <img src="/viyaan-ai-logo.png" alt="Viyaan AI" style={{ height: 22, width: 'auto', borderRadius: 4 }} />
            <span>
              <strong style={{ color: '#cbd5e1' }}>Viyaan AI</strong> · {productName}
            </span>
          </div>
          <div>Private company workspaces · Individual team access · Verified business records</div>
        </div>
      </footer>
    </div>
  );
};
