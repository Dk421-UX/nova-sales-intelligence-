import React, { useState, useEffect, useCallback, lazy } from 'react';
import { Project } from './types/models.ts';
import { api } from './services/api.ts';
import { AUTH_SESSION_EXPIRED_EVENT } from './services/authRefresh.ts';
import { Header, Footer } from './components/Header.tsx';
import { LazyBoundary } from './components/CRM/LazyBoundary.tsx';
import {
  navigateToRoute,
  parseAppLocation,
  ParsedAppRoute,
  WorkspaceSectionKey,
} from './utils/appRouter.ts';

const SaasLandingView = lazy(() =>
  import('./views/SaasLandingView.tsx').then(m => ({ default: m.SaasLandingView }))
);

const CustomerHomeView = lazy(() =>
  import('./views/CustomerHomeView.tsx').then(m => ({ default: m.CustomerHomeView }))
);
const CustomerProjectView = lazy(() =>
  import('./views/CustomerProjectView.tsx').then(m => ({ default: m.CustomerProjectView }))
);
const CrmDashboardView = lazy(() =>
  import('./views/CrmDashboardView.tsx').then(m => ({ default: m.CrmDashboardView }))
);
const SaasAuthOnboardingView = lazy(() =>
  import('./views/SaasAuthOnboardingView.tsx').then(m => ({ default: m.SaasAuthOnboardingView }))
);
const AskNovaAI = lazy(() =>
  import('./components/Customer/AskNovaAI.tsx').then(m => ({ default: m.AskNovaAI }))
);
const CustomerPortalView = lazy(() =>
  import('./components/Portal/CustomerPortalView.tsx').then(m => ({ default: m.CustomerPortalView }))
);
const CustomerRelationshipSpaceView = lazy(() =>
  import('./components/Portal/CustomerRelationshipSpaceView.tsx').then(m => ({ default: m.CustomerRelationshipSpaceView }))
);

function resolveInitialRoute(): ParsedAppRoute {
  const parsed = parseAppLocation(window.location);
  const hasToken = Boolean(localStorage.getItem('nova_auth_token'));
  const activeOrg = api.getActiveOrganizationId();

  // Protect authenticated routes when signed out
  if ((parsed.view === 'crm' || parsed.view === 'workspaces') && !hasToken) {
    const loginRoute: ParsedAppRoute = { view: 'auth', authMode: 'login' };
    navigateToRoute(loginRoute, true);
    return loginRoute;
  }

  // If landing at `/` while already signed in with an active workspace, keep `/` if explicitly opened,
  // or resume `/workspaces/:org/overview` cleanly.
  if (parsed.view === 'landing' && hasToken && activeOrg) {
    const wsRoute: ParsedAppRoute = { view: 'crm', organizationId: activeOrg, section: 'OVERVIEW' };
    navigateToRoute(wsRoute, true);
    return wsRoute;
  }

  // Sync query-based legacy links to clean canonical URLs
  navigateToRoute(parsed, true);
  return parsed;
}

export const App: React.FC = () => {
  const [route, setRoute] = useState<ParsedAppRoute>(() => resolveInitialRoute());
  const [projects, setProjects] = useState<Project[]>([]);
  const [isAiOpen, setIsAiOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const go = useCallback((next: ParsedAppRoute, replace = false) => {
    navigateToRoute(next, replace);
    setRoute(next);
  }, []);

  // Listen to Browser Back / Forward buttons
  useEffect(() => {
    const handlePopState = () => {
      const parsed = parseAppLocation(window.location);
      const hasToken = Boolean(localStorage.getItem('nova_auth_token'));
      if ((parsed.view === 'crm' || parsed.view === 'workspaces') && !hasToken) {
        const loginRoute: ParsedAppRoute = { view: 'auth', authMode: 'login' };
        navigateToRoute(loginRoute, true);
        setRoute(loginRoute);
        return;
      }
      if (parsed.view === 'crm') {
        api.setActiveOrganizationId(parsed.organizationId);
      }
      if (parsed.view === 'home' || parsed.view === 'project') {
        api.setPublicWorkspaceSlug(parsed.showcaseSlug);
      }
      setRoute(parsed);
    };
    window.addEventListener('popstate', handlePopState);
    const handleSessionExpired = () => {
      api.clearWorkspaceState();
      setRoute(prev => {
        if (prev.view === 'crm' || prev.view === 'workspaces') {
          const loginRoute: ParsedAppRoute = { view: 'auth', authMode: 'login' };
          navigateToRoute(loginRoute, true);
          return loginRoute;
        }
        return prev;
      });
    };
    window.addEventListener(AUTH_SESSION_EXPIRED_EVENT, handleSessionExpired);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener(AUTH_SESSION_EXPIRED_EVENT, handleSessionExpired);
    };
  }, []);

  const loadPublicProjects = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const data = await api.getPublicProjects();
      setProjects(data || []);
    } catch (err: any) {
      console.error('Failed to load public projects:', err);
      setErrorMsg(err.message || 'Current property availability could not be loaded. Please check database connection.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (route.view === 'home' || route.view === 'project') {
      api.setPublicWorkspaceSlug(route.showcaseSlug);
      loadPublicProjects();
    }
  }, [route, loadPublicProjects]);

  const handleOpenTenantShowcase = (slug: string) => {
    api.setPublicWorkspaceSlug(slug);
    go({ view: 'home', showcaseSlug: slug });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectProject = (projectSlug: string) => {
    const showcaseSlug = route.view === 'home' || route.view === 'project' ? route.showcaseSlug : 'nova';
    go({ view: 'project', showcaseSlug, projectSlug });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleNavigateFromPublicHeader = (view: 'home', projectSlug?: string) => {
    const showcaseSlug = route.view === 'home' || route.view === 'project' ? route.showcaseSlug : 'nova';
    if (projectSlug) {
      go({ view: 'project', showcaseSlug, projectSlug });
    } else {
      go({ view: 'home', showcaseSlug });
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleLogout = async () => {
    await api.logoutSaasSession();
    go({ view: 'landing' }, true);
  };

  const handleWorkspaceRouteChange = useCallback(
    (organizationId: string, section: WorkspaceSectionKey, projectId?: string, replace = false) => {
      api.setActiveOrganizationId(organizationId);
      go({ view: 'crm', organizationId, section, projectId }, replace);
    },
    [go]
  );

  if (route.view === 'landing') {
    return (
      <LazyBoundary label="VIYAAN AI" resetKey="landing">
        <SaasLandingView
          onGetStarted={() => go({ view: 'auth', authMode: 'onboarding' })}
          onSignIn={() => go({ view: 'auth', authMode: 'login' })}
          onAcceptInvite={() => go({ view: 'auth', authMode: 'invite' })}
          onOpenTenantShowcase={handleOpenTenantShowcase}
        />
      </LazyBoundary>
    );
  }

  if (route.view === 'workspaces') {
    return (
      <LazyBoundary label="Workspace Selector" resetKey="workspaces">
        <SaasAuthOnboardingView
          initialMode="workspace-select"
          onAuthenticatedWorkspace={organizationId => {
            api.setActiveOrganizationId(organizationId);
            go({ view: 'crm', organizationId, section: 'OVERVIEW' });
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          onBackToLanding={() => {
            // Authenticated users returning from Universal Workspace Dashboard stay in workspace if one is active,
            // or explicitly visit the public overview without dropping their session.
            const activeOrg = api.getActiveOrganizationId();
            if (activeOrg && localStorage.getItem('nova_auth_token')) {
              go({ view: 'crm', organizationId: activeOrg, section: 'OVERVIEW' });
            } else {
              go({ view: 'landing' });
            }
          }}
        />
      </LazyBoundary>
    );
  }

  if (route.view === 'auth') {
    return (
      <LazyBoundary label="Sign In" resetKey={`auth:${route.authMode}`}>
        <SaasAuthOnboardingView
          initialMode={route.authMode}
          initialInviteToken={route.inviteToken || ''}
          onAuthenticatedWorkspace={organizationId => {
            api.setActiveOrganizationId(organizationId);
            go({ view: 'crm', organizationId, section: 'OVERVIEW' });
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          onBackToLanding={() => go({ view: 'landing' })}
        />
      </LazyBoundary>
    );
  }

  if (route.view === 'crm') {
    return (
      <div className="app-container">
        <LazyBoundary label="Company Workspace" resetKey={`crm:${route.organizationId}`}>
          <CrmDashboardView
            routeOrganizationId={route.organizationId}
            routeSection={route.section}
            routeProjectId={route.projectId}
            onRouteChange={handleWorkspaceRouteChange}
            onLogout={handleLogout}
            onOpenPublicShowcase={slug => handleOpenTenantShowcase(slug)}
            onOpenWorkspaceSelector={() => go({ view: 'workspaces' })}
          />
        </LazyBoundary>
      </div>
    );
  }

  // Layer C — Customer Communication Portal (/portal/:orgSlug)
  if (route.view === 'portal') {
    return (
      <div className="app-container">
        <LazyBoundary label="Customer Portal" resetKey={`portal:${route.orgSlug}`}>
          <CustomerPortalView
            orgSlug={route.orgSlug}
            onReturnHome={() => go({ view: 'landing' })}
          />
        </LazyBoundary>
      </div>
    );
  }

  // Layer C — Phase 4 Permanent Customer Relationship Space (/r/:token)
  if (route.view === 'relationship') {
    return (
      <div className="app-container">
        <LazyBoundary label="Customer Relationship Space" resetKey={`relationship:${route.token}`}>
          <CustomerRelationshipSpaceView
            token={route.token}
            onOpenPortal={orgSlug => go({ view: 'portal', orgSlug })}
            onReturnHome={() => go({ view: 'landing' })}
          />
        </LazyBoundary>
      </div>
    );
  }

  // Layer C — Company-Branded Installable Customer Space PWA (/s/:orgSlug)
  if (route.view === 'tenant_space') {
    return (
      <div className="app-container">
        <LazyBoundary label="Customer Space" resetKey={`tenant_space:${route.orgSlug}`}>
          <CustomerRelationshipSpaceView
            orgSlug={route.orgSlug}
            onOpenPortal={orgSlug => go({ view: 'portal', orgSlug })}
            onReturnHome={() => go({ view: 'landing' })}
          />
        </LazyBoundary>
      </div>
    );
  }

  // Layer C — Configured Tenant Public Property Explorer (e.g. NOVA Life Space)
  const isSignedIn = Boolean(localStorage.getItem('nova_auth_token'));
  const activeOrg = api.getActiveOrganizationId();

  return (
    <div className="app-container">
      <Header
        currentView={route.view === 'project' ? 'project' : 'home'}
        tenantSlug={route.showcaseSlug}
        onNavigate={handleNavigateFromPublicHeader}
        onOpenAi={() => setIsAiOpen(true)}
      />

      <main className="main-content">
        {isSignedIn && (
          <div className="max-w-7xl" style={{ paddingTop: '0.75rem', display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (activeOrg) {
                  go({ view: 'crm', organizationId: activeOrg, section: 'OVERVIEW' });
                } else {
                  go({ view: 'workspaces' });
                }
              }}
              style={{ fontSize: '0.76rem' }}
            >
              ← Return to Company Workspace
            </button>
          </div>
        )}

        <LazyBoundary label="Property Showcase">
          {route.view === 'home' && (
            <CustomerHomeView
              projects={projects}
              isLoading={isLoading}
              error={errorMsg}
              onRetry={loadPublicProjects}
              onSelectProject={handleSelectProject}
              onOpenAi={() => setIsAiOpen(true)}
            />
          )}

          {route.view === 'project' && route.projectSlug && (
            <CustomerProjectView
              projectSlug={route.projectSlug}
              onBack={() => go({ view: 'home', showcaseSlug: route.showcaseSlug })}
            />
          )}
        </LazyBoundary>
      </main>

      <Footer tenantSlug={route.showcaseSlug} />

      {isAiOpen && (
        <LazyBoundary label="Assistant">
          <AskNovaAI
            isOpen={isAiOpen}
            onClose={() => setIsAiOpen(false)}
            currentProjectSlug={route.view === 'project' ? route.projectSlug : undefined}
          />
        </LazyBoundary>
      )}
    </div>
  );
};
