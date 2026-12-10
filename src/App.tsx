import React, { useState, useEffect, useCallback } from 'react';
import { Project } from './types/models.ts';
import { api } from './services/api.ts';
import { Header, Footer } from './components/Header.tsx';
import { CustomerHomeView } from './views/CustomerHomeView.tsx';
import { CustomerProjectView } from './views/CustomerProjectView.tsx';
import { CrmDashboardView } from './views/CrmDashboardView.tsx';
import { SaasLandingView } from './views/SaasLandingView.tsx';
import { SaasAuthOnboardingView } from './views/SaasAuthOnboardingView.tsx';
import { AskNovaAI } from './components/Customer/AskNovaAI.tsx';
import {
  navigateToRoute,
  parseAppLocation,
  ParsedAppRoute,
  WorkspaceSectionKey,
} from './utils/appRouter.ts';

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
    return () => window.removeEventListener('popstate', handlePopState);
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

  const handleNavigateFromNovaHeader = (view: 'home' | 'crm' | 'login', projectSlug?: string) => {
    if (view === 'login') {
      go({ view: 'auth', authMode: 'login' });
      return;
    }
    if (view === 'crm') {
      const hasToken = Boolean(localStorage.getItem('nova_auth_token'));
      if (!hasToken) {
        go({ view: 'auth', authMode: 'login' });
        return;
      }
      const activeOrg = api.getActiveOrganizationId();
      if (activeOrg) {
        go({ view: 'crm', organizationId: activeOrg, section: 'OVERVIEW' });
      } else {
        go({ view: 'workspaces' });
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const showcaseSlug = route.view === 'home' || route.view === 'project' ? route.showcaseSlug : 'nova';
    if (projectSlug) {
      go({ view: 'project', showcaseSlug, projectSlug });
    } else {
      go({ view: 'home', showcaseSlug });
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleLogout = () => {
    void api.logoutSaasSession();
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
      <SaasLandingView
        onGetStarted={() => go({ view: 'auth', authMode: 'onboarding' })}
        onSignIn={() => go({ view: 'auth', authMode: 'login' })}
        onAcceptInvite={() => go({ view: 'auth', authMode: 'invite' })}
        onOpenTenantShowcase={handleOpenTenantShowcase}
      />
    );
  }

  if (route.view === 'workspaces') {
    return (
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
    );
  }

  if (route.view === 'auth') {
    return (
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
    );
  }

  if (route.view === 'crm') {
    return (
      <div className="app-container">
        <CrmDashboardView
          routeOrganizationId={route.organizationId}
          routeSection={route.section}
          routeProjectId={route.projectId}
          onRouteChange={handleWorkspaceRouteChange}
          onLogout={handleLogout}
          onOpenPublicShowcase={slug => handleOpenTenantShowcase(slug)}
          onOpenWorkspaceSelector={() => go({ view: 'workspaces' })}
        />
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
        onNavigate={handleNavigateFromNovaHeader}
        onOpenAi={() => setIsAiOpen(true)}
      />

      <main className="main-content">
        <div className="max-w-7xl" style={{ paddingTop: '0.75rem', display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
          {isSignedIn ? (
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
              ← Back to Company Workspace
            </button>
          ) : (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => go({ view: 'landing' })}
              style={{ fontSize: '0.76rem' }}
            >
              ← Back to Viyaan AI Platform
            </button>
          )}
        </div>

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
      </main>

      <Footer />

      <AskNovaAI
        isOpen={isAiOpen}
        onClose={() => setIsAiOpen(false)}
        currentProjectSlug={route.view === 'project' ? route.projectSlug : undefined}
      />
    </div>
  );
};
