import React, { useState, useEffect } from 'react';
import { Project } from './types/models.ts';
import { api } from './services/api.ts';
import { Header, Footer } from './components/Header.tsx';
import { CustomerHomeView } from './views/CustomerHomeView.tsx';
import { CustomerProjectView } from './views/CustomerProjectView.tsx';
import { CrmDashboardView } from './views/CrmDashboardView.tsx';
import { SaasLandingView } from './views/SaasLandingView.tsx';
import { AuthFlowMode, SaasAuthOnboardingView } from './views/SaasAuthOnboardingView.tsx';
import { AskNovaAI } from './components/Customer/AskNovaAI.tsx';

type AppRouteView = 'landing' | 'auth' | 'crm' | 'home' | 'project';

export const App: React.FC = () => {
  const urlParams = new URLSearchParams(window.location.search);
  const initialInvite = urlParams.get('inviteToken') || '';
  const initialShowcase = urlParams.get('workspace') || '';

  const [currentView, setCurrentView] = useState<AppRouteView>(() => {
    if (initialInvite) return 'auth';
    if (initialShowcase) return 'home';
    if (localStorage.getItem('nova_auth_token') && api.getActiveOrganizationId()) return 'crm';
    return 'landing';
  });
  const [authMode, setAuthMode] = useState<AuthFlowMode>(initialInvite ? 'invite' : 'login');
  const [selectedProjectSlug, setSelectedProjectSlug] = useState<string>('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [isAiOpen, setIsAiOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (currentView === 'home' || currentView === 'project') {
      loadProjects();
    }
  }, [currentView]);

  const loadProjects = async () => {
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
  };

  const handleOpenTenantShowcase = (slug: string) => {
    api.setPublicWorkspaceSlug(slug);
    setCurrentView('home');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSelectProject = (slug: string) => {
    setSelectedProjectSlug(slug);
    setCurrentView('project');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleNavigateFromNovaHeader = (view: 'home' | 'crm' | 'login', slug?: string) => {
    if (view === 'login') {
      setAuthMode('login');
      setCurrentView('auth');
      return;
    }
    if (view === 'crm' && !localStorage.getItem('nova_auth_token')) {
      setAuthMode('login');
      setCurrentView('auth');
      return;
    }
    if (slug) setSelectedProjectSlug(slug);
    setCurrentView(view);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleLogout = () => {
    void api.logoutSaasSession();
    setCurrentView('landing');
  };

  if (currentView === 'landing') {
    return (
      <SaasLandingView
        onGetStarted={() => { setAuthMode('onboarding'); setCurrentView('auth'); }}
        onSignIn={() => { setAuthMode('login'); setCurrentView('auth'); }}
        onAcceptInvite={() => { setAuthMode('invite'); setCurrentView('auth'); }}
        onOpenTenantShowcase={handleOpenTenantShowcase}
      />
    );
  }

  if (currentView === 'auth') {
    return (
      <SaasAuthOnboardingView
        initialMode={authMode}
        initialInviteToken={initialInvite}
        onAuthenticatedWorkspace={() => {
          setCurrentView('crm');
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}
        onBackToLanding={() => setCurrentView('landing')}
      />
    );
  }

  if (currentView === 'crm') {
    return (
      <div className="app-container">
        <CrmDashboardView
          onLogout={handleLogout}
          onOpenPublicShowcase={slug => handleOpenTenantShowcase(slug)}
          onOpenWorkspaceSelector={() => { setAuthMode('workspace-select'); setCurrentView('auth'); }}
        />
      </div>
    );
  }

  // Layer C — Configured Tenant Public Property Explorer (e.g. NOVA Life Space)
  return (
    <div className="app-container">
      <Header
        currentView={currentView === 'project' ? 'project' : 'home'}
        onNavigate={handleNavigateFromNovaHeader}
        onOpenAi={() => setIsAiOpen(true)}
      />

      <main className="main-content">
        <div className="max-w-7xl" style={{ paddingTop: '0.75rem', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => setCurrentView('landing')}
            style={{ fontSize: '0.76rem' }}
          >
            ← Back to Universal Data Intelligence Platform
          </button>
        </div>

        {currentView === 'home' && (
          <CustomerHomeView
            projects={projects}
            isLoading={isLoading}
            error={errorMsg}
            onRetry={loadProjects}
            onSelectProject={handleSelectProject}
            onOpenAi={() => setIsAiOpen(true)}
          />
        )}

        {currentView === 'project' && selectedProjectSlug && (
          <CustomerProjectView
            projectSlug={selectedProjectSlug}
            onBack={() => setCurrentView('home')}
          />
        )}
      </main>

      <Footer />

      <AskNovaAI
        isOpen={isAiOpen}
        onClose={() => setIsAiOpen(false)}
        currentProjectSlug={selectedProjectSlug || undefined}
      />
    </div>
  );
};
