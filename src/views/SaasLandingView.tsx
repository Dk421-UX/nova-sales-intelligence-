import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Building2,
  CheckCircle2,
  FileSpreadsheet,
  Lock,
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
    'Bring scattered spreadsheets, customer records, and sales history into one private company workspace—so your team can trust every profile and make confident decisions.'
  );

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

          <nav className="saas-nav-actions">
            <a href="#capabilities" className="saas-nav-link">Capabilities</a>
            <a href="#security" className="saas-nav-link">Privacy &amp; Access</a>
            <button className="btn btn-secondary btn-sm" onClick={onAcceptInvite}>
              Accept Invitation
            </button>
            <button className="btn btn-secondary btn-sm" onClick={onSignIn}>
              Sign In
            </button>
            <button className="btn btn-primary btn-sm" onClick={onGetStarted}>
              Get Started <ArrowRight size={14} />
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
              Turn scattered business records into one trustworthy customer directory.
            </h1>
            <p style={{ margin: '1.15rem 0 1.8rem', fontSize: '1.02rem', lineHeight: 1.65, color: '#94a3b8', maxWidth: 620 }}>
              {productTagline}
            </p>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <button className="btn btn-primary" onClick={onGetStarted}>
                Create Company Workspace <ArrowRight size={16} />
              </button>
              <button className="btn btn-secondary" onClick={onSignIn}>
                Sign In to Your Company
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

        {/* Privacy & Security */}
        <section id="security" style={{ borderTop: '1px solid rgba(148, 163, 184, 0.12)', padding: '3rem 1.25rem', background: 'rgba(15, 23, 42, 0.35)' }}>
          <div className="max-w-7xl">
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
