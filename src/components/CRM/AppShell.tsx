import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Building2,
  Database,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { OrganizationSummary } from '../../types/models.ts';
import { PrimaryNavKey } from '../../utils/appRouter.ts';
import { NovaLogo } from '../NovaLogo.tsx';

export interface AppShellNavItem {
  key: PrimaryNavKey;
  label: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
  badge?: string | number | null;
}

interface AppShellProps {
  activeNav: PrimaryNavKey;
  pageTitle: string;
  pageDescription: string;
  organizationName: string;
  organizationRole?: string;
  companyLogoUrl?: string | null;
  isNovaTenant?: boolean;
  propertiesEnabled: boolean;
  propertiesLabel?: string;
  organizations: OrganizationSummary[];
  selectedOrganizationId: string;
  customerCount?: number;
  onSelectNav: (nav: PrimaryNavKey) => void;
  onSelectOrganization: (orgId: string) => void;
  onOpenWorkspaceSelector?: () => void;
  onLogout: () => void;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
}

const SIDEBAR_COLLAPSE_KEY = 'viyaan_sidebar_collapsed';

export const AppShell: React.FC<AppShellProps> = ({
  activeNav,
  pageTitle,
  pageDescription,
  organizationName,
  organizationRole,
  companyLogoUrl,
  isNovaTenant,
  propertiesEnabled,
  propertiesLabel = 'Properties',
  organizations,
  selectedOrganizationId,
  customerCount,
  onSelectNav,
  onSelectOrganization,
  onOpenWorkspaceSelector,
  onLogout,
  headerActions,
  children,
}) => {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggleCollapsed = () => {
    setCollapsed(prev => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSE_KEY, String(next));
      } catch {}
      return next;
    });
  };

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen]);

  const navItems: AppShellNavItem[] = [
    { key: 'OVERVIEW', label: 'Overview', description: 'Business pulse, priorities, and setup', icon: LayoutDashboard },
    {
      key: 'CUSTOMERS',
      label: 'Customers',
      description: 'Directory, 360° profiles, purchases, follow-ups, and segments',
      icon: Users,
      badge: typeof customerCount === 'number' && customerCount > 0 ? customerCount : null,
    },
    ...(propertiesEnabled
      ? [
          {
            key: 'PROPERTIES' as PrimaryNavKey,
            label: propertiesLabel,
            description: 'Projects, inventory, Plot Explorer, matching, and health',
            icon: Building2,
          },
        ]
      : []),
    { key: 'DATA_HUB', label: 'Data Hub', description: 'Import files, inspect quality, and review duplicates', icon: Database },
    { key: 'INSIGHTS', label: 'Insights', description: 'Unified 6-domain analytics, recommendations, and opportunities', icon: BarChart3 },
    { key: 'CAMPAIGNS', label: 'Campaigns', description: 'Plan, personalize, validate, and approve campaigns', icon: Megaphone },
    { key: 'COMMUNICATIONS', label: 'Communications', description: 'Delivery monitor, inbox replies, consent, and channels', icon: MessageSquare },
    { key: 'ASK_AI', label: 'Ask AI', description: 'Evidence-grounded AI business assistant', icon: Sparkles },
    { key: 'SETTINGS', label: 'Settings', description: 'Company profile, team, roles, AI privacy, and activity', icon: Settings },
  ];

  const handleNavClick = (key: PrimaryNavKey) => {
    onSelectNav(key);
    setMobileOpen(false);
  };

  const renderBrandBlock = (isCompact: boolean) => {
    const isWideWordmark = !companyLogoUrl && Boolean(isNovaTenant);

    if (isCompact) {
      return (
        <div
          className="viyaan-brand-compact"
          title={`${organizationName} — Powered by Viyaan AI`}
          aria-label={organizationName}
        >
          {companyLogoUrl ? (
            <img
              src={companyLogoUrl}
              alt={organizationName}
              className="viyaan-brand-logo-sq"
            />
          ) : isNovaTenant ? (
            <div className="viyaan-brand-logo-compact-pill">
              <img
                src="/nova-logo.png"
                alt={organizationName}
                className="viyaan-brand-logo-wide-mini"
              />
            </div>
          ) : (
            <img
              src="/viyaan-ai-logo.png"
              alt="Viyaan AI"
              className="viyaan-brand-logo-sq"
            />
          )}
        </div>
      );
    }

    return (
      <div
        className={`viyaan-brand-block ${isWideWordmark ? 'is-stacked' : ''}`}
        title={organizationName}
      >
        <div className="viyaan-brand-logo-wrap">
          {companyLogoUrl ? (
            <img
              src={companyLogoUrl}
              alt={organizationName}
              className="viyaan-brand-logo-sq"
            />
          ) : isNovaTenant ? (
            <NovaLogo height={26} showSubtitle={false} />
          ) : (
            <img
              src="/viyaan-ai-logo.png"
              alt="Viyaan AI"
              className="viyaan-brand-logo-sq"
            />
          )}
        </div>
        <div className="viyaan-brand-text">
          <div className="viyaan-brand-name" title={organizationName}>
            {organizationName}
          </div>
          <div className="viyaan-brand-sub">Powered by Viyaan AI</div>
        </div>
      </div>
    );
  };

  const renderNavList = (isCompact: boolean) => (
    <nav aria-label="Workspace Navigation" className="viyaan-nav-list">
      {navItems.map(item => {
        const Icon = item.icon;
        const isActive = activeNav === item.key;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => handleNavClick(item.key)}
            aria-current={isActive ? 'page' : undefined}
            title={isCompact ? item.label : undefined}
            className={`viyaan-nav-item ${isActive ? 'is-active' : ''}`}
          >
            <span className="viyaan-nav-icon">
              <Icon size={18} />
            </span>
            {!isCompact && (
              <>
                <span className="viyaan-nav-label">{item.label}</span>
                {item.badge !== null && item.badge !== undefined && (
                  <span className="viyaan-nav-badge">{item.badge}</span>
                )}
              </>
            )}
          </button>
        );
      })}
    </nav>
  );

  return (
    <div className={`viyaan-shell ${collapsed ? 'is-collapsed' : ''}`}>
      <a href="#main-workspace-content" className="viyaan-skip-link">
        Skip to main content
      </a>
      {/* Desktop Collapsible Sidebar */}
      <aside className="viyaan-sidebar" aria-label="Primary Sidebar">
        <div className="viyaan-sidebar-header">
          {renderBrandBlock(collapsed)}
          <button
            type="button"
            className="viyaan-icon-btn viyaan-sidebar-toggle"
            onClick={toggleCollapsed}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
          </button>
        </div>

        <div className="viyaan-sidebar-body">{renderNavList(collapsed)}</div>

        <div className="viyaan-sidebar-footer">
          {!collapsed && organizationRole && (
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', padding: '0 0.4rem 0.45rem' }}>
              Role: <strong style={{ color: 'var(--text-secondary)' }}>{organizationRole}</strong>
            </div>
          )}
          <button
            type="button"
            className="viyaan-nav-item"
            onClick={onLogout}
            title={collapsed ? 'Sign Out' : undefined}
            aria-label="Sign Out"
          >
            <span className="viyaan-nav-icon">
              <LogOut size={17} />
            </span>
            {!collapsed && <span className="viyaan-nav-label">Sign Out</span>}
          </button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileOpen && (
        <div
          className="viyaan-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Mobile Navigation"
          onClick={e => {
            if (e.target === e.currentTarget) setMobileOpen(false);
          }}
        >
          <div className="viyaan-drawer">
            <div className="viyaan-sidebar-header">
              {renderBrandBlock(false)}
              <button
                type="button"
                className="viyaan-icon-btn"
                onClick={() => setMobileOpen(false)}
                aria-label="Close navigation menu"
              >
                <X size={18} />
              </button>
            </div>
            <div className="viyaan-sidebar-body">{renderNavList(false)}</div>
            <div className="viyaan-sidebar-footer">
              {onOpenWorkspaceSelector && (
                <button
                  type="button"
                  className="viyaan-nav-item"
                  onClick={() => {
                    setMobileOpen(false);
                    onOpenWorkspaceSelector();
                  }}
                >
                  <span className="viyaan-nav-icon">
                    <Building2 size={17} />
                  </span>
                  <span className="viyaan-nav-label">All Workspaces</span>
                </button>
              )}
              <button
                type="button"
                className="viyaan-nav-item"
                onClick={() => {
                  setMobileOpen(false);
                  onLogout();
                }}
              >
                <span className="viyaan-nav-icon">
                  <LogOut size={17} />
                </span>
                <span className="viyaan-nav-label">Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Content Column */}
      <div className="viyaan-main">
        <header className="viyaan-topbar">
          <div className="viyaan-topbar-inner">
            <div className="viyaan-topbar-left">
              <button
                type="button"
                className="viyaan-mobile-menu-btn"
                onClick={() => setMobileOpen(true)}
                aria-label="Open navigation menu"
              >
                <Menu size={20} />
              </button>
              <div className="viyaan-workspace-controls">
                {onOpenWorkspaceSelector && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm viyaan-workspaces-btn"
                    onClick={onOpenWorkspaceSelector}
                  >
                    Workspaces
                  </button>
                )}
                {organizations.length > 0 && (
                  <select
                    aria-label="Active Organization"
                    value={selectedOrganizationId}
                    onChange={e => onSelectOrganization(e.target.value)}
                    className="viyaan-org-select"
                    title={organizationName}
                  >
                    {organizations.map(org => (
                      <option key={org.organizationId} value={org.organizationId}>
                        {org.displayName} ({org.roleKeys.join(', ') || 'MEMBER'})
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="viyaan-topbar-right">
              {headerActions}
              <button
                type="button"
                className="btn btn-secondary btn-sm viyaan-desktop-logout"
                onClick={onLogout}
              >
                <LogOut size={14} /> Sign Out
              </button>
            </div>
          </div>
        </header>

        <main id="main-workspace-content" tabIndex={-1} className="viyaan-content">
          <div className="viyaan-content-inner">
            <div className="viyaan-page-header">
              <div>
                <h1 className="viyaan-page-title">{pageTitle}</h1>
                <p className="viyaan-page-desc">{pageDescription}</p>
              </div>
            </div>
            {children}
          </div>
        </main>
      </div>
    </div>
  );
};
