import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  BookOpen,
  Building2,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Compass,
  Database,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  ReceiptText,
  Settings,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { OrganizationSummary } from '../../types/models.ts';
import { PrimaryNavKey, WorkspaceSectionKey } from '../../utils/appRouter.ts';
import { NovaLogo } from '../NovaLogo.tsx';

export interface AppShellNavItem {
  key: WorkspaceSectionKey;
  legacyNavKey?: PrimaryNavKey;
  label: string;
  description: string;
  icon: React.ComponentType<{ size?: number }>;
  badge?: string | number | null;
}

export interface AppShellNavGroup {
  id: string;
  label: string;
  items: AppShellNavItem[];
}

interface AppShellProps {
  activeNav: PrimaryNavKey;
  activeSection?: WorkspaceSectionKey;
  pageTitle: string;
  pageDescription: string;
  organizationName: string;
  organizationRole?: string;
  companyLogoUrl?: string | null;
  isNovaTenant?: boolean;
  propertiesEnabled: boolean;
  propertiesLabel?: string;
  canManageTeam?: boolean;
  organizations: OrganizationSummary[];
  selectedOrganizationId: string;
  customerCount?: number;
  projectCount?: number;
  unreadNotificationsCount?: number;
  onSelectNav: (nav: PrimaryNavKey) => void;
  onSelectSection?: (section: WorkspaceSectionKey) => void;
  onSelectOrganization: (orgId: string) => void;
  onOpenWorkspaceSelector?: () => void;
  onOpenNotifications?: () => void;
  onLogout: () => void;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
}

const SIDEBAR_COLLAPSE_KEY = 'viyaan_sidebar_collapsed';

export function buildPrimaryNavItems(opts: {
  propertiesEnabled: boolean;
  canManageTeam?: boolean;
  projectCount?: number;
  unreadNotificationsCount?: number;
}): AppShellNavItem[] {
  const {
    propertiesEnabled,
    projectCount,
    unreadNotificationsCount = 0,
  } = opts;

  return [
    {
      key: 'OVERVIEW',
      legacyNavKey: 'OVERVIEW',
      label: 'Overview',
      description: 'Daily summary, business health, and priorities',
      icon: LayoutDashboard,
    },
    {
      key: 'CUSTOMERS',
      legacyNavKey: 'CUSTOMERS',
      label: 'Customers',
      description: 'Customer directory, profiles, purchases, and follow-ups',
      icon: Users,
    },
    ...(propertiesEnabled
      ? [
          {
            key: 'PROPERTIES' as WorkspaceSectionKey,
            legacyNavKey: 'PROPERTIES' as PrimaryNavKey,
            label: 'Projects',
            description: 'Projects, properties, layouts, availability, and matching',
            icon: Building2,
            badge: typeof projectCount === 'number' && projectCount > 0 ? projectCount : null,
          },
        ]
      : []),
    {
      key: 'COMMUNICATIONS',
      legacyNavKey: 'COMMUNICATIONS',
      label: 'Communications',
      description: 'WhatsApp campaigns, customer updates, messages, and notifications',
      icon: MessageSquare,
      badge: unreadNotificationsCount > 0 ? unreadNotificationsCount : null,
    },
    {
      key: 'INTELLIGENCE',
      legacyNavKey: 'INSIGHTS',
      label: 'Reports',
      description: 'Sales reports, customer insights, data imports, and AI assistant',
      icon: BarChart3,
    },
    {
      key: 'SETTINGS',
      legacyNavKey: 'SETTINGS',
      label: 'Settings',
      description: 'Company profile, WhatsApp & channels, branding, and team',
      icon: Settings,
    },
  ];
}

export function buildMoreToolsNavItems(opts: {
  canManageTeam?: boolean;
  unreadNotificationsCount?: number;
}): AppShellNavItem[] {
  const { canManageTeam = true, unreadNotificationsCount = 0 } = opts;
  return [
    {
      key: 'CAMPAIGNS',
      legacyNavKey: 'CAMPAIGNS',
      label: 'Campaign Studio',
      description: 'Plan and review targeted customer campaigns',
      icon: Megaphone,
    },
    {
      key: 'PURCHASES',
      legacyNavKey: 'CUSTOMERS',
      label: 'Bookings & Purchases',
      description: 'Customer bookings, purchases, and unit assignments',
      icon: ReceiptText,
    },
    {
      key: 'RETENTION',
      legacyNavKey: 'CUSTOMERS',
      label: 'Follow-ups',
      description: 'Upcoming follow-ups, site visits, and reminders',
      icon: CalendarClock,
    },
    {
      key: 'NOTIFICATIONS',
      legacyNavKey: 'NOTIFICATIONS',
      label: 'Notifications',
      description: 'Team alerts, sound preferences, and alert history',
      icon: Bell,
      badge: unreadNotificationsCount > 0 ? unreadNotificationsCount : null,
    },
    {
      key: 'CUSTOMER_INTELLIGENCE',
      legacyNavKey: 'INSIGHTS',
      label: 'Customer Insights',
      description: 'Customer groups, retention trends, and engagement',
      icon: Compass,
    },
    {
      key: 'INGESTION',
      legacyNavKey: 'DATA_HUB',
      label: 'Import Data',
      description: 'Import Excel or CSV files and clean duplicate records',
      icon: Database,
    },
    {
      key: 'AI_BI',
      legacyNavKey: 'ASK_AI',
      label: 'Ask Assistant',
      description: 'Ask plain-English questions about your business data',
      icon: Sparkles,
    },
    {
      key: 'INTEGRATIONS',
      legacyNavKey: 'INTEGRATIONS',
      label: 'Connect Channels',
      description: 'Connect WhatsApp, Email, SMS, and Telegram',
      icon: Plug,
    },
    {
      key: 'DOCUMENTATION',
      legacyNavKey: 'DOCUMENTATION',
      label: 'Setup Guides',
      description: 'Step-by-step setup guides for WhatsApp, Email, and SMS',
      icon: BookOpen,
    },
    ...(canManageTeam
      ? [
          {
            key: 'TEAM' as WorkspaceSectionKey,
            legacyNavKey: 'SETTINGS' as PrimaryNavKey,
            label: 'Team & Permissions',
            description: 'Invite team members and manage access roles',
            icon: ShieldCheck,
          },
        ]
      : []),
  ];
}

export function buildSidebarNavGroups(opts: {
  propertiesEnabled: boolean;
  propertiesLabel?: string;
  canManageTeam?: boolean;
  projectCount?: number;
  unreadNotificationsCount?: number;
}): AppShellNavGroup[] {
  return [
    {
      id: 'primary',
      label: 'Main Navigation',
      items: buildPrimaryNavItems(opts),
    },
    {
      id: 'more',
      label: 'More Tools',
      items: buildMoreToolsNavItems({
        canManageTeam: opts.canManageTeam,
        unreadNotificationsCount: opts.unreadNotificationsCount,
      }),
    },
  ];
}

export const AppShell: React.FC<AppShellProps> = ({
  activeNav,
  activeSection,
  pageTitle,
  pageDescription,
  organizationName,
  organizationRole,
  companyLogoUrl,
  isNovaTenant,
  propertiesEnabled,
  propertiesLabel = 'Properties',
  canManageTeam = true,
  organizations,
  selectedOrganizationId,
  projectCount,
  unreadNotificationsCount = 0,
  onSelectNav,
  onSelectSection,
  onSelectOrganization,
  onOpenWorkspaceSelector,
  onOpenNotifications,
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
  const [moreToolsOpen, setMoreToolsOpen] = useState<boolean>(false);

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

  const primaryItems = buildPrimaryNavItems({
    propertiesEnabled,
    canManageTeam,
    projectCount,
    unreadNotificationsCount,
  });
  const moreToolsItems = buildMoreToolsNavItems({
    canManageTeam,
    unreadNotificationsCount,
  });

  const isMoreToolSectionActive = Boolean(
    activeSection && moreToolsItems.some(item => item.key === activeSection)
  );

  const isNavItemActive = (item: AppShellNavItem, isPrimary = false): boolean => {
    if (activeSection) {
      if (item.key === activeSection) return true;
      if (
        item.key === 'PROPERTIES' &&
        (activeSection === 'PROJECTS' ||
          activeSection === 'PLOT_EXPLORER' ||
          activeSection === 'INVENTORY' ||
          activeSection === 'HEALTH')
      ) {
        return true;
      }
      if (item.key === 'INGESTION' && activeSection === 'QUALITY') return true;
      if (item.key === 'SETTINGS' && activeSection === 'AUDIT') return true;
      if (isPrimary && !moreToolsOpen) {
        if (item.key === 'CUSTOMERS' && (activeSection === 'PURCHASES' || activeSection === 'RETENTION')) return true;
        if (item.key === 'COMMUNICATIONS' && (activeSection === 'CAMPAIGNS' || activeSection === 'NOTIFICATIONS')) return true;
        if (item.key === 'INTELLIGENCE' && (activeSection === 'CUSTOMER_INTELLIGENCE' || activeSection === 'INGESTION' || activeSection === 'QUALITY' || activeSection === 'AI_BI')) return true;
        if (item.key === 'SETTINGS' && (activeSection === 'INTEGRATIONS' || activeSection === 'DOCUMENTATION' || activeSection === 'TEAM')) return true;
      }
      return false;
    }
    return Boolean(item.legacyNavKey && item.legacyNavKey === activeNav);
  };

  const handleNavClick = (item: AppShellNavItem) => {
    if (onSelectSection) {
      onSelectSection(item.key);
    } else if (item.legacyNavKey) {
      onSelectNav(item.legacyNavKey);
    }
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

  const renderNavList = (isCompact: boolean) => {
    const expandedMore = moreToolsOpen || isMoreToolSectionActive;
    return (
      <nav aria-label="Workspace Navigation" className="viyaan-nav-list">
        <div className="viyaan-nav-group">
          {primaryItems.map(item => {
            const Icon = item.icon;
            const isActive = isNavItemActive(item, true);
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => handleNavClick(item)}
                aria-current={isActive ? 'page' : undefined}
                title={isCompact ? item.label : item.description}
                className={`viyaan-nav-item ${isActive ? 'is-active' : ''}`}
              >
                <span className="viyaan-nav-icon">
                  <Icon size={17} />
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
        </div>

        {!isCompact && (
          <div className="viyaan-nav-group" style={{ marginTop: '0.5rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.55rem' }}>
            <button
              type="button"
              onClick={() => setMoreToolsOpen(prev => !prev)}
              aria-expanded={expandedMore}
              className="viyaan-nav-item"
              style={{ opacity: 0.85, fontSize: '0.8rem' }}
            >
              <span className="viyaan-nav-icon">
                {expandedMore ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </span>
              <span className="viyaan-nav-label">More Tools</span>
            </button>
            {expandedMore &&
              moreToolsItems.map(item => {
                const Icon = item.icon;
                const isActive = isNavItemActive(item, false);
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => handleNavClick(item)}
                    aria-current={isActive ? 'page' : undefined}
                    title={item.description}
                    className={`viyaan-nav-item ${isActive ? 'is-active' : ''}`}
                    style={{ paddingLeft: '1.15rem', fontSize: '0.83rem' }}
                  >
                    <span className="viyaan-nav-icon">
                      <Icon size={15} />
                    </span>
                    <span className="viyaan-nav-label">{item.label}</span>
                    {item.badge !== null && item.badge !== undefined && (
                      <span className="viyaan-nav-badge">{item.badge}</span>
                    )}
                  </button>
                );
              })}
          </div>
        )}
      </nav>
    );
  };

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
              {onOpenNotifications && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onOpenNotifications}
                  aria-label={`Notifications${unreadNotificationsCount > 0 ? ` (${unreadNotificationsCount} unread)` : ''}`}
                  title="Notifications Center & Browser Push"
                  style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <Bell size={15} />
                  {unreadNotificationsCount > 0 && (
                    <span
                      style={{
                        background: '#ef4444',
                        color: '#fff',
                        fontSize: '0.68rem',
                        fontWeight: 700,
                        borderRadius: 999,
                        padding: '0.05rem 0.42rem',
                        lineHeight: 1.3,
                      }}
                    >
                      {unreadNotificationsCount > 99 ? '99+' : unreadNotificationsCount}
                    </span>
                  )}
                </button>
              )}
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
