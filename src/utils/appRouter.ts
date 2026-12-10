import { AuthFlowMode } from '../views/SaasAuthOnboardingView.tsx';

export type WorkspaceSectionKey =
  | 'OVERVIEW'
  | 'PLOT_EXPLORER'
  | 'COMMUNICATIONS'
  | 'AI_BI'
  | 'INTELLIGENCE'
  | 'RETENTION'
  | 'CUSTOMERS'
  | 'QUALITY'
  | 'INGESTION'
  | 'PURCHASES'
  | 'INVENTORY'
  | 'HEALTH'
  | 'TEAM'
  | 'SETTINGS'
  | 'AUDIT';

export const SECTION_TO_SLUG: Record<WorkspaceSectionKey, string> = {
  OVERVIEW: 'overview',
  PLOT_EXPLORER: 'plot-explorer',
  COMMUNICATIONS: 'communications',
  AI_BI: 'ask-business',
  INTELLIGENCE: 'intelligence',
  RETENTION: 'insights',
  CUSTOMERS: 'customers',
  QUALITY: 'record-quality',
  INGESTION: 'data-ingestion',
  PURCHASES: 'purchases',
  INVENTORY: 'inventory',
  HEALTH: 'project-health',
  TEAM: 'team',
  SETTINGS: 'settings',
  AUDIT: 'activity',
};

export const SLUG_TO_SECTION: Record<string, WorkspaceSectionKey> = Object.fromEntries(
  Object.entries(SECTION_TO_SLUG).map(([k, v]) => [v, k as WorkspaceSectionKey])
) as Record<string, WorkspaceSectionKey>;

export type ParsedAppRoute =
  | { view: 'landing' }
  | { view: 'auth'; authMode: AuthFlowMode; inviteToken?: string }
  | { view: 'workspaces' }
  | { view: 'crm'; organizationId: string; section: WorkspaceSectionKey; projectId?: string }
  | { view: 'home'; showcaseSlug: string }
  | { view: 'project'; showcaseSlug: string; projectSlug: string };

export function parseAppLocation(loc: { pathname: string; search: string } = window.location): ParsedAppRoute {
  const pathname = (loc.pathname || '/').replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(loc.search || '');

  // Backward-compatible query params
  const inviteToken = params.get('inviteToken') || '';
  if (inviteToken) {
    return { view: 'auth', authMode: 'invite', inviteToken };
  }
  const legacyShowcase = params.get('workspace') || '';
  if (legacyShowcase && pathname === '/') {
    return { view: 'home', showcaseSlug: legacyShowcase };
  }

  // /workspaces (Universal Workspace Dashboard / Selector)
  if (pathname === '/workspaces') {
    return { view: 'workspaces' };
  }

  // /workspaces/:orgId or /workspaces/:orgId/:sectionSlug
  const wsMatch = pathname.match(/^\/workspaces\/([^/]+)(?:\/([^/]+))?$/);
  if (wsMatch) {
    const organizationId = decodeURIComponent(wsMatch[1]);
    const sectionSlug = wsMatch[2] ? decodeURIComponent(wsMatch[2]).toLowerCase() : 'overview';
    const section = SLUG_TO_SECTION[sectionSlug] || 'OVERVIEW';
    const projectId = params.get('project') || undefined;
    return { view: 'crm', organizationId, section, projectId };
  }

  // /auth/:mode
  const authMatch = pathname.match(/^\/auth\/([^/]+)$/);
  if (authMatch) {
    const raw = authMatch[1].toLowerCase();
    const map: Record<string, AuthFlowMode> = {
      login: 'login',
      signin: 'login',
      'get-started': 'onboarding',
      onboarding: 'onboarding',
      register: 'register',
      invite: 'invite',
      forgot: 'forgot',
      'forgot-password': 'forgot',
      'change-password': 'force-change-password',
    };
    return { view: 'auth', authMode: map[raw] || 'login' };
  }

  // /showcase/:slug/projects/:projectSlug
  const projMatch = pathname.match(/^\/showcase\/([^/]+)\/projects\/([^/]+)$/);
  if (projMatch) {
    return {
      view: 'project',
      showcaseSlug: decodeURIComponent(projMatch[1]),
      projectSlug: decodeURIComponent(projMatch[2]),
    };
  }

  // /showcase/:slug
  const showMatch = pathname.match(/^\/showcase\/([^/]+)$/);
  if (showMatch) {
    return { view: 'home', showcaseSlug: decodeURIComponent(showMatch[1]) };
  }

  return { view: 'landing' };
}

export function buildAppPath(route: ParsedAppRoute): string {
  switch (route.view) {
    case 'landing':
      return '/';
    case 'workspaces':
      return '/workspaces';
    case 'auth': {
      const slugMap: Record<AuthFlowMode, string> = {
        login: 'login',
        register: 'register',
        onboarding: 'get-started',
        invite: 'invite',
        forgot: 'forgot-password',
        'force-change-password': 'change-password',
        'workspace-select': 'login',
      };
      const base = `/auth/${slugMap[route.authMode] || 'login'}`;
      return route.inviteToken ? `${base}?inviteToken=${encodeURIComponent(route.inviteToken)}` : base;
    }
    case 'crm': {
      const sectionSlug = SECTION_TO_SLUG[route.section] || 'overview';
      const base = `/workspaces/${encodeURIComponent(route.organizationId)}/${sectionSlug}`;
      return route.projectId ? `${base}?project=${encodeURIComponent(route.projectId)}` : base;
    }
    case 'home':
      return `/showcase/${encodeURIComponent(route.showcaseSlug)}`;
    case 'project':
      return `/showcase/${encodeURIComponent(route.showcaseSlug)}/projects/${encodeURIComponent(route.projectSlug)}`;
  }
}

export function navigateToRoute(route: ParsedAppRoute, replace = false): string {
  const nextUrl = buildAppPath(route);
  const currentUrl = `${window.location.pathname}${window.location.search}`;
  if (nextUrl === currentUrl) return nextUrl;
  if (replace) {
    window.history.replaceState({ appRoute: route }, '', nextUrl);
  } else {
    window.history.pushState({ appRoute: route }, '', nextUrl);
  }
  return nextUrl;
}
