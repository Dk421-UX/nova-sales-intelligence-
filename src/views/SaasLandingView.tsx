import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Building2,
  Database,
  Layers,
  Lock,
  ShieldCheck,
  Users,
  Workflow,
} from 'lucide-react';
import { api } from '../services/api.ts';

interface SaasLandingViewProps {
  onGetStarted: () => void;
  onSignIn: () => void;
  onAcceptInvite: () => void;
  onOpenTenantShowcase: (slug: string) => void;
}

export const SaasLandingView: React.FC<SaasLandingViewProps> = ({
  onGetStarted,
  onSignIn,
  onAcceptInvite,
  onOpenTenantShowcase,
}) => {
  const [productName, setProductName] = useState('Universal Data Intelligence Platform');
  const [productTagline, setProductTagline] = useState(
    'Transform fragmented spreadsheets, customer rosters, and operational databases into connected, tenant-isolated business intelligence.'
  );
  const [showcases, setShowcases] = useState<Array<{ slug: string; displayName: string; businessCategory: string; tagline?: string }>>([]);

  useEffect(() => {
    api
      .getPlatformMeta()
      .then(meta => {
        if (meta.productName) setProductName(meta.productName);
        if (meta.productTagline) setProductTagline(meta.productTagline);
        setShowcases(meta.publicShowcases || []);
      })
      .catch(() => {
        setShowcases([
          {
            slug: 'nova',
            displayName: 'NOVA Life Space',
            businessCategory: 'real_estate',
            tagline: 'Verified Plots, Villas & Apartments',
          },
        ]);
      });
  }, []);

  return (
    <div style={{ minHeight: '100vh', background: '#0b0f17', color: '#e2e8f0', display: 'flex', flexDirection: 'column' }}>
      {/* Enterprise Public Navigation */}
      <header
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 40,
          background: 'rgba(11, 15, 23, 0.92)',
          backdropFilter: 'blur(10px)',
          borderBottom: '1px solid rgba(148, 163, 184, 0.16)',
        }}
      >
        <div
          className="max-w-7xl"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0.95rem 1.5rem',
            gap: '1rem',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                background: '#1e293b',
                border: '1px solid rgba(148, 163, 184, 0.3)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#38bdf8',
              }}
            >
              <Database size={18} />
            </div>
            <div>
              <div style={{ fontWeight: 700, fontSize: '0.98rem', color: '#f8fafc', letterSpacing: '-0.01em' }}>
                {productName}
              </div>
              <div style={{ fontSize: '0.7rem', color: '#94a3b8' }}>Multi-Tenant Enterprise SaaS</div>
            </div>
          </div>

          <nav style={{ display: 'flex', alignItems: 'center', gap: '1.25rem', flexWrap: 'wrap', fontSize: '0.88rem' }}>
            <a href="#capabilities" style={{ color: '#cbd5e1', textDecoration: 'none' }}>Capabilities</a>
            <a href="#security" style={{ color: '#cbd5e1', textDecoration: 'none' }}>Security</a>
            <a href="#showcases" style={{ color: '#cbd5e1', textDecoration: 'none' }}>Industry Implementations</a>
            <button className="btn btn-secondary btn-sm" onClick={onAcceptInvite}>
              Have an Invite?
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

      {/* Hero Section */}
      <main style={{ flex: 1 }}>
        <section
          style={{
            padding: '5rem 1.5rem 4rem',
            borderBottom: '1px solid rgba(148, 163, 184, 0.14)',
            background: '#0f1623',
          }}
        >
          <div className="max-w-7xl" style={{ maxWidth: 960, margin: '0 auto' }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '0.45rem',
                padding: '0.3rem 0.75rem',
                borderRadius: 999,
                border: '1px solid rgba(56, 189, 248, 0.35)',
                background: 'rgba(56, 189, 248, 0.08)',
                color: '#7dd3fc',
                fontSize: '0.75rem',
                fontWeight: 600,
                marginBottom: '1.25rem',
              }}
            >
              <ShieldCheck size={14} /> Row-Level Isolated Multi-Tenant Architecture
            </div>

            <h1
              style={{
                fontSize: 'clamp(2rem, 4.5vw, 3.35rem)',
                lineHeight: 1.12,
                fontWeight: 800,
                color: '#f8fafc',
                margin: '0 0 1.25rem',
                letterSpacing: '-0.025em',
              }}
            >
              One intelligence workspace for every spreadsheet, customer record, and operational dataset.
            </h1>

            <p style={{ fontSize: '1.08rem', color: '#94a3b8', lineHeight: 1.65, maxWidth: 740, margin: '0 0 2rem' }}>
              {productTagline}
            </p>

            <div style={{ display: 'flex', gap: '0.85rem', flexWrap: 'wrap' }}>
              <button
                className="btn btn-primary"
                onClick={onGetStarted}
                style={{ padding: '0.85rem 1.4rem', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '0.45rem' }}
              >
                Create Company Workspace <ArrowRight size={16} />
              </button>
              <button
                className="btn btn-secondary"
                onClick={onSignIn}
                style={{ padding: '0.85rem 1.35rem', fontWeight: 600 }}
              >
                Employee Sign In
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => onOpenTenantShowcase('nova')}
                style={{ padding: '0.85rem 1.35rem', fontWeight: 600, borderColor: 'rgba(212, 175, 55, 0.45)', color: '#f3d479' }}
              >
                Explore NOVA Life Space Storefront
              </button>
            </div>
          </div>
        </section>

        {/* Core Platform Capabilities */}
        <section id="capabilities" style={{ padding: '4rem 1.5rem', borderBottom: '1px solid rgba(148, 163, 184, 0.12)' }}>
          <div className="max-w-7xl">
            <div style={{ marginBottom: '2rem' }}>
              <div style={{ fontSize: '0.76rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#38bdf8', fontWeight: 700 }}>
                Universal Platform Core
              </div>
              <h2 style={{ fontSize: '1.85rem', color: '#f8fafc', margin: '0.35rem 0 0' }}>
                Built for Real Business Data, Not Rigid Templates
              </h2>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '1.25rem' }}>
              {[
                {
                  icon: <Workflow size={20} color="#38bdf8" />,
                  title: 'Universal Ingestion & Schema Understanding',
                  body: 'Upload .xlsx, .xls, and .csv files with automatic header detection, semantic column-role inference, organization mapping templates, and safe preservation of unfamiliar columns.',
                },
                {
                  icon: <Users size={20} color="#38bdf8" />,
                  title: 'Customer Master & Purchase Intelligence',
                  body: 'Normalized multi-contact customer profiles, verifiable purchase history, duplicate-candidate flagging without unsafe automatic merging, and row-level source provenance.',
                },
                {
                  icon: <Layers size={20} color="#38bdf8" />,
                  title: 'Cross-Dataset Relationship Discovery',
                  body: 'Analyze multiple uploaded datasets together to surface evidence-backed links between buyers, enquiries, properties, and projects for explicit human review.',
                },
                {
                  icon: <Lock size={20} color="#38bdf8" />,
                  title: 'Strict Organization Isolation & RBAC',
                  body: 'Individual employee identities, expiring invitation tokens, server-derived tenant contexts, private object storage, and forced PostgreSQL Row-Level Security.',
                },
              ].map(card => (
                <div
                  key={card.title}
                  style={{
                    background: '#111827',
                    border: '1px solid rgba(148, 163, 184, 0.16)',
                    borderRadius: 10,
                    padding: '1.5rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.65rem',
                  }}
                >
                  <div>{card.icon}</div>
                  <h3 style={{ margin: 0, fontSize: '1.05rem', color: '#f8fafc' }}>{card.title}</h3>
                  <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8', lineHeight: 1.6 }}>{card.body}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* Security & Tenant Isolation */}
        <section id="security" style={{ padding: '3.5rem 1.5rem', borderBottom: '1px solid rgba(148, 163, 184, 0.12)', background: '#0e1420' }}>
          <div className="max-w-7xl" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1.5rem', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: '0.76rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#34d399', fontWeight: 700 }}>
                Zero-Trust Multi-Tenancy
              </div>
              <h2 style={{ fontSize: '1.65rem', color: '#f8fafc', margin: '0.35rem 0 0.75rem' }}>
                Organization A can never inspect or modify Organization B&rsquo;s records.
              </h2>
              <p style={{ color: '#94a3b8', fontSize: '0.92rem', lineHeight: 1.65, margin: 0 }}>
                Every request derives tenant authority strictly from server-verified membership records and executes database queries inside transaction-local RLS scopes under least-privilege database roles.
              </p>
            </div>
            <div style={{ background: '#111827', border: '1px solid rgba(148, 163, 184, 0.18)', borderRadius: 10, padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.6rem', fontSize: '0.86rem', color: '#cbd5e1' }}>
              <div>• Individual employee accounts — zero shared company passwords</div>
              <div>• SHA-256 hashed, expiring, revocable invitation tokens bound to recipient email</div>
              <div>• Private tenant-scoped file storage with magic-byte content validation</div>
              <div>• Immediate access revocation on membership suspension or removal</div>
            </div>
          </div>
        </section>

        {/* Industry Implementations / Public Tenant Showcases */}
        <section id="showcases" style={{ padding: '4rem 1.5rem' }}>
          <div className="max-w-7xl">
            <div style={{ marginBottom: '1.75rem' }}>
              <div style={{ fontSize: '0.76rem', textTransform: 'uppercase', letterSpacing: '0.08em', color: '#d4af37', fontWeight: 700 }}>
                First Pilot Industry Implementation
              </div>
              <h2 style={{ fontSize: '1.65rem', color: '#f8fafc', margin: '0.35rem 0 0' }}>
                Live Tenant Workspaces & Public Storefronts
              </h2>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1.25rem' }}>
              {showcases.map(item => (
                <div
                  key={item.slug}
                  style={{
                    background: '#111827',
                    border: '1px solid rgba(212, 175, 55, 0.35)',
                    borderRadius: 10,
                    padding: '1.5rem',
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    gap: '1rem',
                  }}
                >
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', color: '#d4af37', fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase' }}>
                      <Building2 size={14} /> {item.businessCategory.replace('_', ' ')}
                    </div>
                    <h3 style={{ margin: '0.35rem 0 0.4rem', color: '#f8fafc' }}>{item.displayName}</h3>
                    <p style={{ margin: 0, fontSize: '0.88rem', color: '#94a3b8' }}>
                      {item.tagline || 'Configured multi-tenant workspace with interactive public discovery.'}
                    </p>
                  </div>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => onOpenTenantShowcase(item.slug)}
                    style={{ alignSelf: 'flex-start', borderColor: 'rgba(212, 175, 55, 0.4)', color: '#f3d479' }}
                  >
                    Open Public Property Explorer <ArrowRight size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer style={{ borderTop: '1px solid rgba(148, 163, 184, 0.14)', padding: '1.75rem 1.5rem', background: '#090d14', color: '#64748b', fontSize: '0.82rem' }}>
        <div className="max-w-7xl" style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '1rem' }}>
          <div>© {new Date().getFullYear()} {productName}. Configurable multi-tenant architecture.</div>
          <div>First industry pilot: NOVA Life Space (Real Estate)</div>
        </div>
      </footer>
    </div>
  );
};
