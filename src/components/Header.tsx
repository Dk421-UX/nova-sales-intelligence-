import React, { useState } from 'react';
import { Compass, Sparkles, MapPin, ExternalLink, Menu, X } from 'lucide-react';
import { NovaLogo } from './NovaLogo.tsx';

interface HeaderProps {
  currentView: 'home' | 'project';
  tenantSlug?: string;
  tenantDisplayName?: string;
  officialSiteUrl?: string | null;
  onNavigate: (view: 'home', projectSlug?: string) => void;
  onOpenAi: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  currentView,
  tenantSlug = 'nova',
  tenantDisplayName,
  officialSiteUrl,
  onNavigate,
  onOpenAi,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const isNova = tenantSlug.toLowerCase() === 'nova';
  const resolvedBrandName = tenantDisplayName || (isNova ? 'NOVA Life Space' : tenantSlug.toUpperCase());
  const resolvedOfficialUrl = officialSiteUrl !== undefined ? officialSiteUrl : (isNova ? 'https://novalifespace.in' : null);

  return (
    <header className="site-header">
      <div className="max-w-7xl header-inner">
        <div className="header-brand-group">
          <div
            className="brand-logo-wrap"
            style={{ cursor: 'pointer', minWidth: 0, display: 'flex', alignItems: 'center', gap: '0.65rem' }}
            onClick={() => {
              onNavigate('home');
              setMobileMenuOpen(false);
            }}
          >
            {isNova ? (
              <NovaLogo height={32} />
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                <div style={{ padding: '0.35rem 0.6rem', borderRadius: 8, background: '#1e293b', border: '1px solid rgba(56,189,248,0.35)', color: '#7dd3fc', fontWeight: 700, fontSize: '0.85rem' }}>
                  {resolvedBrandName.slice(0, 2).toUpperCase()}
                </div>
                <span style={{ fontWeight: 700, color: '#fff', fontSize: '1.05rem' }}>{resolvedBrandName}</span>
              </div>
            )}
          </div>

          <div className="header-separator desktop-only" aria-hidden="true" />
        </div>

        {/* Public Storefront Navigation ONLY — zero employee/staff CRM entries */}
        <div className="header-nav-group desktop-only">
          <nav className="nav-links" aria-label="Public Storefront Navigation">
            <button
              className={`nav-link ${currentView === 'home' ? 'active' : ''}`}
              onClick={() => onNavigate('home')}
              style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}
            >
              <Compass size={17} /> Explore Projects
            </button>

            {resolvedOfficialUrl && (
              <a
                href={resolvedOfficialUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="nav-link"
                style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', color: 'var(--text-secondary)' }}
                title={`Visit ${resolvedBrandName} Official Website`}
              >
                <span>Official Site</span>
                <ExternalLink size={13} />
              </a>
            )}

            <button
              className="btn btn-outline-gold btn-sm"
              onClick={onOpenAi}
              style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', padding: '0.45rem 0.9rem' }}
            >
              <Sparkles size={16} /> {isNova ? 'Ask Nova AI' : 'Ask Property AI'}
            </button>
          </nav>

          {/* Subtle Platform Attribution */}
          <div className="viyaan-header-badge" title="Powered by Viyaan AI">
            <img
              src="/viyaan-ai-logo.png"
              alt="Viyaan AI"
              className="viyaan-header-logo"
            />
            <span className="viyaan-header-text">Powered by Viyaan AI</span>
          </div>
        </div>

        {/* Mobile Header Actions */}
        <div className="mobile-header-actions">
          <button
            className="btn btn-outline-gold btn-sm"
            onClick={onOpenAi}
            style={{ padding: '0.35rem 0.65rem', fontSize: '0.8rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
            aria-label={isNova ? 'Ask Nova AI' : 'Ask Property AI'}
          >
            <Sparkles size={14} />
            <span>AI</span>
          </button>

          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            style={{
              background: 'var(--bg-surface-raised)',
              border: '1px solid var(--border-medium)',
              color: 'var(--text-primary)',
              borderRadius: 'var(--radius-sm)',
              padding: '0.4rem',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              minWidth: '36px',
              minHeight: '36px'
            }}
            aria-label="Toggle Navigation Menu"
          >
            {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>
      </div>

      {/* Mobile Drawer Menu — Public Storefront Only */}
      {mobileMenuOpen && (
        <div
          className="mobile-nav-drawer"
          style={{
            background: 'var(--bg-surface-raised)',
            borderTop: '1px solid var(--border-subtle)',
            borderBottom: '1px solid var(--border-subtle)',
            padding: '1rem 1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem'
          }}
        >
          <button
            className={`nav-link ${currentView === 'home' ? 'active' : ''}`}
            onClick={() => {
              onNavigate('home');
              setMobileMenuOpen(false);
            }}
            style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', textAlign: 'left', padding: '0.6rem 0.5rem', width: '100%' }}
          >
            <Compass size={18} color="var(--brand-gold)" /> Explore Projects
          </button>

          {resolvedOfficialUrl && (
            <a
              href={resolvedOfficialUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="nav-link"
              style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', padding: '0.6rem 0.5rem', color: 'var(--text-secondary)' }}
            >
              <ExternalLink size={18} color="var(--brand-gold)" /> Official Website
            </a>
          )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '0.45rem',
              paddingTop: '0.5rem',
              borderTop: '1px solid var(--border-subtle)',
              fontSize: '0.74rem',
              color: 'var(--text-muted)'
            }}
          >
            <img src="/viyaan-ai-logo.png" alt="Viyaan AI" style={{ height: 18, width: 'auto' }} />
            <span>Powered by Viyaan AI</span>
          </div>
        </div>
      )}
    </header>
  );
};

export const Footer: React.FC<{ tenantDisplayName?: string; tenantSlug?: string }> = ({
  tenantDisplayName,
  tenantSlug = 'nova',
}) => {
  const isNova = tenantSlug.toLowerCase() === 'nova';
  const brandName = tenantDisplayName || (isNova ? 'Nova Lifespace' : tenantSlug.toUpperCase());

  return (
    <footer className="site-footer">
      <div className="max-w-7xl footer-inner">
        <div className="footer-brand">
          <div style={{ marginBottom: '0.75rem' }}>
            {isNova ? <NovaLogo height={28} /> : <strong style={{ color: '#fff', fontSize: '1rem' }}>{brandName}</strong>}
          </div>
          <p className="footer-desc">
            {isNova
              ? 'Official interactive property inventory and availability showcase for DTCP/RERA approved plotted layouts and premium apartments.'
              : `Public property catalog and availability showcase for ${brandName}.`}
          </p>
        </div>

        <div className="footer-links-col">
          <h4>Verified Portfolio</h4>
          <p className="footer-info-item"><MapPin size={14} /> Verified Published Projects</p>
          <p className="footer-info-item">Real-Time Availability Status</p>
          <p className="footer-info-item">Interactive Plot &amp; Unit Discovery</p>
        </div>

        <div className="footer-links-col">
          <h4>Platform</h4>
          <p className="footer-info-item">Powered by Viyaan AI</p>
          <p className="footer-info-item">Public Customer Storefront</p>
        </div>
      </div>
      <div className="footer-bottom">
        <p>&copy; {new Date().getFullYear()} {brandName}. All verified property details are subject to final allotment confirmation.</p>
      </div>
    </footer>
  );
};
