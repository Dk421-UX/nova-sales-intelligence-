import { AuthFlowMode } from '../views/SaasAuthOnboardingView.tsx';

export type WorkspaceSectionKey =
  | 'OVERVIEW'
  | 'PROPERTIES'
  | 'PROJECTS'
  | 'PLOT_EXPLORER'
  | 'CAMPAIGNS'
  | 'COMMUNICATIONS'
  | 'AI_BI'
  | 'INTELLIGENCE'
  | 'CUSTOMER_INTELLIGENCE'
  | 'RETENTION'
  | 'CUSTOMERS'
  | 'QUALITY'
  | 'INGESTION'
  | 'PURCHASES'
  | 'INVENTORY'
  | 'HEALTH'
  | 'NOTIFICATIONS'
  | 'INTEGRATIONS'
  | 'DOCUMENTATION'
  | 'TEAM'
  | 'SETTINGS'
  | 'AUDIT';

export type PrimaryNavKey =
  | 'OVERVIEW'
  | 'CUSTOMERS'
  | 'PROPERTIES'
  | 'DATA_HUB'
  | 'INSIGHTS'
  | 'CAMPAIGNS'
  | 'COMMUNICATIONS'
  | 'ASK_AI'
  | 'NOTIFICATIONS'
  | 'INTEGRATIONS'
  | 'DOCUMENTATION'
  | 'SETTINGS';

export const SECTION_TO_SLUG: Record<WorkspaceSectionKey, string> = {
  OVERVIEW: 'overview',
  PROPERTIES: 'properties',
  PROJECTS: 'projects',
  PLOT_EXPLORER: 'plot-explorer',
  CAMPAIGNS: 'campaigns',
  COMMUNICATIONS: 'communications',
  AI_BI: 'ask-business',
  INTELLIGENCE: 'intelligence',
  CUSTOMER_INTELLIGENCE: 'customer-intelligence',
  RETENTION: 'insights',
  CUSTOMERS: 'customers',
  QUALITY: 'record-quality',
  INGESTION: 'data-ingestion',
  PURCHASES: 'purchases',
  INVENTORY: 'inventory',
  HEALTH: 'project-health',
  NOTIFICATIONS: 'notifications',
  INTEGRATIONS: 'integrations',
  DOCUMENTATION: 'documentation',
  TEAM: 'team',
  SETTINGS: 'settings',
  AUDIT: 'activity',
};

export function mapSectionToPrimaryNav(section: WorkspaceSectionKey): PrimaryNavKey {
  switch (section) {
    case 'OVERVIEW':
      return 'OVERVIEW';
    case 'CUSTOMERS':
    case 'PURCHASES':
    case 'RETENTION':
      return 'CUSTOMERS';
    case 'PROPERTIES':
    case 'PROJECTS':
    case 'PLOT_EXPLORER':
    case 'INVENTORY':
    case 'HEALTH':
      return 'PROPERTIES';
    case 'INGESTION':
    case 'QUALITY':
      return 'DATA_HUB';
    case 'INTELLIGENCE':
    case 'CUSTOMER_INTELLIGENCE':
      return 'INSIGHTS';
    case 'CAMPAIGNS':
      return 'CAMPAIGNS';
    case 'COMMUNICATIONS':
      return 'COMMUNICATIONS';
    case 'AI_BI':
      return 'ASK_AI';
    case 'NOTIFICATIONS':
      return 'NOTIFICATIONS';
    case 'INTEGRATIONS':
      return 'INTEGRATIONS';
    case 'DOCUMENTATION':
      return 'DOCUMENTATION';
    case 'TEAM':
    case 'SETTINGS':
    case 'AUDIT':
      return 'SETTINGS';
  }
}

export function mapPrimaryNavToSection(nav: PrimaryNavKey): WorkspaceSectionKey {
  switch (nav) {
    case 'OVERVIEW':
      return 'OVERVIEW';
    case 'CUSTOMERS':
      return 'CUSTOMERS';
    case 'PROPERTIES':
      return 'PROPERTIES';
    case 'DATA_HUB':
      return 'INGESTION';
    case 'INSIGHTS':
      return 'INTELLIGENCE';
    case 'CAMPAIGNS':
      return 'CAMPAIGNS';
    case 'COMMUNICATIONS':
      return 'COMMUNICATIONS';
    case 'ASK_AI':
      return 'AI_BI';
    case 'NOTIFICATIONS':
      return 'NOTIFICATIONS';
    case 'INTEGRATIONS':
      return 'INTEGRATIONS';
    case 'DOCUMENTATION':
      return 'DOCUMENTATION';
    case 'SETTINGS':
      return 'SETTINGS';
  }
}

export const SLUG_TO_SECTION: Record<string, WorkspaceSectionKey> = {
  ...(Object.fromEntries(
    Object.entries(SECTION_TO_SLUG).map(([k, v]) => [v, k as WorkspaceSectionKey])
  ) as Record<string, WorkspaceSectionKey>),
  'data-hub': 'INGESTION',
  'ask-ai': 'AI_BI',
  analytics: 'INTELLIGENCE',
  docs: 'DOCUMENTATION',
};

export type ParsedAppRoute =
  | { view: 'landing' }
  | { view: 'auth'; authMode: AuthFlowMode; inviteToken?: string }
  | { view: 'workspaces' }
  | { view: 'crm'; organizationId: string; section: WorkspaceSectionKey; projectId?: string }
  | { view: 'home'; showcaseSlug: string }
  | { view: 'project'; showcaseSlug: string; projectSlug: string }
  | { view: 'portal'; orgSlug: string }
  | { view: 'relationship'; token: string; search?: string; hash?: string }
  | { view: 'tenant_space'; orgSlug: string; search?: string; hash?: string };

export function parseAppLocation(loc: { pathname: string; search: string; hash?: string } = window.location): ParsedAppRoute {
  const pathname = (loc.pathname || '/').replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(loc.search || '');
  const preservedSearch = loc.search || '';
  const preservedHash = loc.hash || '';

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

  // /portal/:orgSlug (VIYAAN CONNECT Customer Portal)
  const portalMatch = pathname.match(/^\/portal\/([^/]+)$/);
  if (portalMatch) {
    return { view: 'portal', orgSlug: decodeURIComponent(portalMatch[1]) };
  }

  // /r/:token (Phase 4 Permanent Customer Relationship Space — preserve ?update= and #section)
  const relMatch = pathname.match(/^\/r\/([^/]+)$/);
  if (relMatch) {
    return { view: 'relationship', token: decodeURIComponent(relMatch[1]), search: preservedSearch, hash: preservedHash };
  }

  // /s/:orgSlug (Multi-Tenant Company-Branded Installable Customer Space PWA)
  const tenantSpaceMatch = pathname.match(/^\/s\/([^/]+)(?:\/.*)?$/);
  if (tenantSpaceMatch) {
    return { view: 'tenant_space', orgSlug: decodeURIComponent(tenantSpaceMatch[1]), search: preservedSearch, hash: preservedHash };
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
    case 'portal':
      return `/portal/${encodeURIComponent(route.orgSlug)}`;
    case 'relationship':
      return `/r/${encodeURIComponent(route.token)}${route.search || ''}${route.hash || ''}`;
    case 'tenant_space':
      return `/s/${encodeURIComponent(route.orgSlug)}${route.search || ''}${route.hash || ''}`;
  }
}

export function navigateToRoute(route: ParsedAppRoute, replace = false): string {
  const nextUrl = buildAppPath(route);
  const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash || ''}`;
  if (nextUrl === currentUrl) return nextUrl;
  if (replace) {
    window.history.replaceState({ appRoute: route }, '', nextUrl);
  } else {
    window.history.pushState({ appRoute: route }, '', nextUrl);
  }
  return nextUrl;
}
