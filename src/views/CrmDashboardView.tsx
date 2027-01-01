import React, { useState, useEffect, useRef, lazy } from 'react';
import { Project, Property, Building, LayoutPlan, OrganizationSummary } from '../types/models.ts';
import { api } from '../services/api.ts';
import { AppShell } from '../components/CRM/AppShell.tsx';
import { LazyBoundary } from '../components/CRM/LazyBoundary.tsx';
import { PublishBar } from '../components/CRM/PublishBar.tsx';
import {
  mapPrimaryNavToSection,
  mapSectionToPrimaryNav,
  parseAppLocation,
  PrimaryNavKey,
  WorkspaceSectionKey,
} from '../utils/appRouter.ts';
import { Layers, FileSpreadsheet, RefreshCw, LogOut, AlertTriangle, Settings, PlusCircle, Trash2 } from 'lucide-react';
import { playNotificationChime } from '../utils/webPushClient.ts';

// Route-level code splitting for heavy CRM workspaces (Stage 6.1)
const OverviewWorkspace = lazy(() =>
  import('../components/CRM/OverviewWorkspace.tsx').then(m => ({ default: m.OverviewWorkspace }))
);
const CustomersHubWorkspace = lazy(() =>
  import('../components/CRM/CustomersHubWorkspace.tsx').then(m => ({ default: m.CustomersHubWorkspace }))
);
// Data Hub integrates UniversalIngestionWorkspace (Data Ingestion & Records) and Record Quality
const DataHubShellWorkspace = lazy(() =>
  import('../components/CRM/DataHubShellWorkspace.tsx').then(m => ({ default: m.DataHubShellWorkspace }))
);
const InsightsHubWorkspace = lazy(() =>
  import('../components/CRM/InsightsHubWorkspace.tsx').then(m => ({ default: m.InsightsHubWorkspace }))
);
const CampaignsHubWorkspace = lazy(() =>
  import('../components/CRM/CampaignsHubWorkspace.tsx').then(m => ({ default: m.CampaignsHubWorkspace }))
);
const CommunicationsWorkspace = lazy(() =>
  import('../components/CRM/CommunicationsWorkspace.tsx').then(m => ({ default: m.CommunicationsWorkspace }))
);
const AiBusinessIntelligenceWorkspace = lazy(() =>
  import('../components/CRM/AiBusinessIntelligenceWorkspace.tsx').then(m => ({ default: m.AiBusinessIntelligenceWorkspace }))
);
const SettingsHubWorkspace = lazy(() =>
  import('../components/CRM/SettingsHubWorkspace.tsx').then(m => ({ default: m.SettingsHubWorkspace }))
);
const TenantPlotExplorerWorkspace = lazy(() =>
  import('../components/CRM/TenantPlotExplorerWorkspace.tsx').then(m => ({ default: m.TenantPlotExplorerWorkspace }))
);
const InventoryTable = lazy(() =>
  import('../components/CRM/InventoryTable.tsx').then(m => ({ default: m.InventoryTable }))
);
const RealEstateMatchingPanel = lazy(() =>
  import('../components/CRM/RealEstateMatchingPanel.tsx').then(m => ({ default: m.RealEstateMatchingPanel }))
);
const PropertyDiscoveryPanel = lazy(() =>
  import('../components/CRM/PropertyDiscoveryPanel.tsx').then(m => ({ default: m.PropertyDiscoveryPanel }))
);
const PropertyAnalyticsPanel = lazy(() =>
  import('../components/CRM/PropertyAnalyticsPanel.tsx').then(m => ({ default: m.PropertyAnalyticsPanel }))
);
const PropertyEditModal = lazy(() =>
  import('../components/CRM/PropertyEditModal.tsx').then(m => ({ default: m.PropertyEditModal }))
);
const ExcelImportWizard = lazy(() =>
  import('../components/CRM/ExcelImportWizard.tsx').then(m => ({ default: m.ExcelImportWizard }))
);
const LayoutMapperTool = lazy(() =>
  import('../components/CRM/LayoutMapperTool.tsx').then(m => ({ default: m.LayoutMapperTool }))
);
const NotificationsCenterWorkspace = lazy(() =>
  import('../components/CRM/NotificationsCenterWorkspace.tsx').then(m => ({ default: m.NotificationsCenterWorkspace }))
);
const IntegrationCenterWorkspace = lazy(() =>
  import('../components/CRM/IntegrationCenterWorkspace.tsx').then(m => ({ default: m.IntegrationCenterWorkspace }))
);
const IntegrationDocsWorkspace = lazy(() =>
  import('../components/CRM/IntegrationDocsWorkspace.tsx').then(m => ({ default: m.IntegrationDocsWorkspace }))
);

interface CrmDashboardViewProps {
  routeOrganizationId?: string;
  routeSection?: WorkspaceSectionKey;
  routeProjectId?: string;
  onRouteChange?: (organizationId: string, section: WorkspaceSectionKey, projectId?: string, replace?: boolean) => void;
  onLogout: () => void;
  onOpenPublicShowcase?: (slug: string) => void;
  onOpenWorkspaceSelector?: () => void;
}

export const CrmDashboardView: React.FC<CrmDashboardViewProps> = ({
  routeOrganizationId,
  routeSection,
  routeProjectId,
  onRouteChange,
  onLogout,
  onOpenPublicShowcase,
  onOpenWorkspaceSelector,
}) => {
  const [organizations, setOrganizations] = useState<OrganizationSummary[]>([]);
  const [selectedOrganizationId, setSelectedOrganizationId] = useState<string>(
    routeOrganizationId || api.getActiveOrganizationId() || ''
  );
  const [companyLogoUrl, setCompanyLogoUrl] = useState<string | null>(null);
  const [workspaceConfig, setWorkspaceConfig] = useState<any | null>(null);
  const [workspaceAnalytics, setWorkspaceAnalytics] = useState<any | null>(null);
  // Incremented only after a committed Data Hub change has been reconciled
  // against the server. Mounted customer workspaces use this to discard their
  // local directory/intelligence snapshots without trusting client counts.
  const [workspaceDataVersion, setWorkspaceDataVersion] = useState(0);
  const [permissionError, setPermissionError] = useState<string | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(routeProjectId || '');
  const [properties, setProperties] = useState<Property[]>([]);
  const [layout, setLayout] = useState<LayoutPlan | null>(null);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [draftCount, setDraftCount] = useState<number>(0);
  const [activeTab, setActiveTab] = useState<WorkspaceSectionKey>(routeSection || 'OVERVIEW');
  const [projectHealth, setProjectHealth] = useState<any>(null);
  const [layoutAnalysis, setLayoutAnalysis] = useState<any>(null);

  // Modals
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editingProperty, setEditingProperty] = useState<Property | null>(null);
  const [isImportWizardOpen, setIsImportWizardOpen] = useState(false);
  const [isMapperOpen, setIsMapperOpen] = useState(false);
  const [mappingProperty, setMappingProperty] = useState<Property | null>(null);
  const [isReconfigOpen, setIsReconfigOpen] = useState(false);
  const [reconfigType, setReconfigType] = useState<'PLOT' | 'APARTMENT'>('APARTMENT');
  const [reconfigReason, setReconfigReason] = useState('');
  const [isLayoutModalOpen, setIsLayoutModalOpen] = useState(false);
  const [layoutUploadFile, setLayoutUploadFile] = useState<File | null>(null);
  const [layoutUploadName, setLayoutUploadName] = useState('');
  const [layoutUploadType, setLayoutUploadType] = useState<'MASTER_PLAN' | 'SUBDIVISION_PLAN' | 'FLOOR_PLAN' | 'SCHEME_PLAN'>('MASTER_PLAN');
  const [isUploadingLayout, setIsUploadingLayout] = useState(false);
  const [allLayouts, setAllLayouts] = useState<any[]>([]);
  const [layoutPreviewUrl, setLayoutPreviewUrl] = useState<string | null>(null);
  const [isDraftUpload, setIsDraftUpload] = useState(false);

  // Project Creation Modal State
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectType, setNewProjectType] = useState<'PLOT' | 'APARTMENT' | 'COMMERCIAL'>('PLOT');
  const [newProjectLocation, setNewProjectLocation] = useState('');
  const [newProjectCity, setNewProjectCity] = useState('');
  const [newProjectDescription, setNewProjectDescription] = useState('');
  const [newProjectStatus, setNewProjectStatus] = useState('ACTIVE');
  const [isCreatingProject, setIsCreatingProject] = useState(false);

  // Project Deletion Modal State
  const [isDeleteProjectOpen, setIsDeleteProjectOpen] = useState(false);
  const [isDeletingProject, setIsDeletingProject] = useState(false);

  // Project-Scoped Inventory Clear Modal State (Phase 10 & 11)
  const [isClearInventoryOpen, setIsClearInventoryOpen] = useState(false);
  const [clearInventoryInput, setClearInventoryInput] = useState('');
  const [isClearingInventory, setIsClearingInventory] = useState(false);

  const [workspaceStatus, setWorkspaceStatus] = useState<'initializing' | 'ready' | 'error'>('initializing');
  const [isSwitchingOrg, setIsSwitchingOrg] = useState(false);
  const [analyticsWarning, setAnalyticsWarning] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingQuickAsk, setPendingQuickAsk] = useState<string | null>(null);
  const [pendingAiContext, setPendingAiContext] = useState<{
    customerId?: string | null;
    projectId?: string | null;
    propertyIds?: string[];
    contextLabel?: string | null;
  } | null>(null);
  const [pendingMatchCustomerId, setPendingMatchCustomerId] = useState<string | null>(null);
  const [pendingCampaignSegment, setPendingCampaignSegment] = useState<string | null>(null);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  const [commInitialSubTab, setCommInitialSubTab] = useState<'INBOX' | 'EXECUTION' | 'CONSENTS' | 'TEMPLATES' | 'CHANNELS'>('INBOX');
  const [propertiesSubTab, setPropertiesSubTab] = useState<
    'DISCOVERY' | 'PROJECTS' | 'EXPLORER' | 'INVENTORY' | 'IMPORT' | 'MATCHING' | 'ANALYTICS'
  >('DISCOVERY');
  const loadEpochRef = useRef(0);
  const loadedInventoryKeyRef = useRef<string | null>(null);
  // Multiple analytics reads can overlap (for example an initial load and an
  // import cleanup). Only the newest response may update sidebar/overview
  // counts, so an earlier request cannot restore deleted totals.
  const analyticsRequestRef = useRef(0);

  useEffect(() => {
    void initializeWorkspace();
  }, []);

  // Keyboard accessibility: allow Escape to dismiss open inline workspace modals when not mid-submission
  useEffect(() => {
    const anyModalOpen =
      isLayoutModalOpen || isReconfigOpen || isCreateProjectOpen || isDeleteProjectOpen || isClearInventoryOpen;
    if (!anyModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (isClearInventoryOpen && !isClearingInventory) setIsClearInventoryOpen(false);
      else if (isDeleteProjectOpen && !isDeletingProject) setIsDeleteProjectOpen(false);
      else if (isCreateProjectOpen && !isCreatingProject) setIsCreateProjectOpen(false);
      else if (isReconfigOpen) setIsReconfigOpen(false);
      else if (isLayoutModalOpen && !isUploadingLayout) setIsLayoutModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isLayoutModalOpen,
    isUploadingLayout,
    isReconfigOpen,
    isCreateProjectOpen,
    isCreatingProject,
    isDeleteProjectOpen,
    isDeletingProject,
    isClearInventoryOpen,
    isClearingInventory,
  ]);

  // Sync URL route changes (Browser Back / Forward / deep link) into workspace state
  useEffect(() => {
    if (routeSection && routeSection !== activeTab) {
      setActiveTab(routeSection);
    }
  }, [routeSection]);

  useEffect(() => {
    if (routeProjectId !== undefined && routeProjectId !== selectedProjectId) {
      setSelectedProjectId(routeProjectId);
    }
  }, [routeProjectId]);

  useEffect(() => {
    if (routeOrganizationId && routeOrganizationId !== selectedOrganizationId && organizations.length > 0) {
      const allowed = organizations.some(o => o.organizationId === routeOrganizationId);
      if (allowed) {
        void handleOrganizationChange(routeOrganizationId, false);
      } else {
        setPermissionError('You do not have access to the requested company workspace.');
        onOpenWorkspaceSelector?.();
      }
    }
  }, [routeOrganizationId, organizations]);

  useEffect(() => {
    let active = true;
    if (!selectedOrganizationId) {
      setUnreadNotificationsCount(0);
      return;
    }
    api
      .getStaffUnreadNotificationCount()
      .then(r => {
        if (active) setUnreadNotificationsCount(Number(r.unreadCount || 0));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [selectedOrganizationId]);

  // Fetch company logo ONLY when workspaceConfig confirms a custom logo exists
  // (avoids guaranteed 404 requests on every workspace load for companies without a logo).
  useEffect(() => {
    let active = true;
    const hasLogo = Boolean(workspaceConfig?.settings?.hasLogo);
    if (!selectedOrganizationId || !hasLogo) {
      setCompanyLogoUrl(prev => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      return;
    }
    api.fetchWorkspaceLogoBlobUrl(selectedOrganizationId).then(url => {
      if (!active) {
        if (url) URL.revokeObjectURL(url);
        return;
      }
      setCompanyLogoUrl(prev => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
    });
    return () => {
      active = false;
    };
  }, [selectedOrganizationId, workspaceConfig?.settings?.hasLogo]);

  // Listen for Service Worker Web Push events (sound coordination + badge refresh + subscription renewal)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'VIYAAN_PUSH_RECEIVED') {
        if (msg.payload?.playSound) {
          playNotificationChime();
        }
        api
          .getStaffUnreadNotificationCount()
          .then(r => setUnreadNotificationsCount(Number(r.unreadCount || 0)))
          .catch(() => {});
      } else if (msg.type === 'VIYAAN_NOTIFICATION_CLICKED' && typeof msg.url === 'string') {
        try {
          const parsedUrl = new URL(msg.url, window.location.origin);
          if (parsedUrl.origin === window.location.origin) {
            const parsedRoute = parseAppLocation({
              pathname: parsedUrl.pathname,
              search: parsedUrl.search,
              hash: parsedUrl.hash,
            });
            if (parsedRoute.view === 'crm' && parsedRoute.organizationId === selectedOrganizationId) {
              setActiveTab(parsedRoute.section);
              if (parsedRoute.projectId) setSelectedProjectId(parsedRoute.projectId);
              onRouteChange?.(parsedRoute.organizationId, parsedRoute.section, parsedRoute.projectId);
            }
          }
        } catch {}
      } else if (msg.type === 'VIYAAN_PUSH_SUBSCRIPTION_CHANGED' && msg.subscription?.endpoint) {
        api
          .subscribeStaffPush({
            endpoint: msg.subscription.endpoint,
            p256dh: msg.subscription.p256dh,
            authSecret: msg.subscription.authSecret,
          })
          .catch(() => {});
      }
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onSwMessage);
  }, [selectedOrganizationId, onRouteChange]);

  // Lazy-load the 7-endpoint project inventory bundle ONLY when viewing the Properties workspace
  // (prevents 7 unnecessary API calls during initial Overview / Customers dashboard login).
  useEffect(() => {
    const isPropertiesSection =
      activeTab === 'PROPERTIES' ||
      activeTab === 'PROJECTS' ||
      activeTab === 'PLOT_EXPLORER' ||
      activeTab === 'INVENTORY' ||
      activeTab === 'HEALTH';
    if (!isPropertiesSection) return;
    if (!selectedProjectId || !projects.some(p => p.id === selectedProjectId)) return;
    const invKey = `${selectedOrganizationId}:${selectedProjectId}:${workspaceDataVersion}`;
    if (loadedInventoryKeyRef.current === invKey) return;
    loadedInventoryKeyRef.current = invKey;
    void loadProjectInventory(selectedProjectId, loadEpochRef.current);
  }, [activeTab, selectedOrganizationId, selectedProjectId, projects, workspaceDataVersion]);

  // Sync sub-tab inside unified Properties workspace when navigating via sidebar or deep link (/properties, /projects, /plot-explorer, /inventory, /project-health)
  useEffect(() => {
    if (activeTab === 'PLOT_EXPLORER') setPropertiesSubTab('EXPLORER');
    else if (activeTab === 'PROJECTS') setPropertiesSubTab('PROJECTS');
    else if (activeTab === 'INVENTORY') setPropertiesSubTab('INVENTORY');
    else if (activeTab === 'HEALTH') setPropertiesSubTab('ANALYTICS');
    else if (activeTab === 'PROPERTIES') {
      setPropertiesSubTab(prev =>
        prev === 'MATCHING' || prev === 'IMPORT' || prev === 'ANALYTICS' ? prev : 'DISCOVERY'
      );
    }
  }, [activeTab]);

  const loadWorkspaceConfig = async (orgId: string, epoch = loadEpochRef.current) => {
    if (!orgId) {
      setWorkspaceConfig(null);
      return;
    }
    try {
      const cfg = await api.getWorkspaceConfig(orgId);
      if (epoch !== loadEpochRef.current) return;
      setWorkspaceConfig(cfg || null);
    } catch {
      if (epoch !== loadEpochRef.current) return;
      setWorkspaceConfig(null);
    }
  };

  const loadAnalytics = async (epoch = loadEpochRef.current) => {
    const requestVersion = ++analyticsRequestRef.current;
    try {
      const res = await api.getWorkspaceAnalytics();
      if (epoch !== loadEpochRef.current || requestVersion !== analyticsRequestRef.current) return;
      setWorkspaceAnalytics(res.analytics || null);
      setAnalyticsWarning(null);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current || requestVersion !== analyticsRequestRef.current) return;
      setWorkspaceAnalytics(null);
      setAnalyticsWarning(err?.message || 'Optional workspace analytics are temporarily unavailable.');
    }
  };

  const initializeWorkspace = async () => {
    const epoch = ++loadEpochRef.current;
    setWorkspaceStatus('initializing');
    setIsLoading(true);
    setLoadError(null);
    setPermissionError(null);
    setAnalyticsWarning(null);

    try {
      let orgs: OrganizationSummary[] = [];
      try {
        orgs = await api.getSaasWorkspaces();
      } catch (err: any) {
        if (err?.status === 401) {
          api.clearWorkspaceState();
          onLogout();
          return;
        }
        orgs = await api.getOrganizations().catch(() => []);
      }

      if (epoch !== loadEpochRef.current) return;
      setOrganizations(orgs);

      if (orgs.length > 0) {
        const requested = routeOrganizationId || api.getActiveOrganizationId();
        if (routeOrganizationId && !orgs.some(o => o.organizationId === routeOrganizationId)) {
          setPermissionError('You do not have access to the requested company workspace.');
          setLoadError('You do not have permission to open this organization workspace.');
          setWorkspaceStatus('error');
          onOpenWorkspaceSelector?.();
          return;
        }
        const activeOrg = orgs.find(o => o.organizationId === requested) || orgs[0];
        api.setActiveOrganizationId(activeOrg.organizationId);
        setSelectedOrganizationId(activeOrg.organizationId);
        onRouteChange?.(activeOrg.organizationId, routeSection || activeTab, routeProjectId || undefined, true);
      }

      const resolvedOrgId = orgs.length > 0 ? (orgs.find(o => o.organizationId === (routeOrganizationId || api.getActiveOrganizationId())) || orgs[0]).organizationId : selectedOrganizationId;
      const [projectsOk] = await Promise.all([
        loadProjects(epoch),
        loadAnalytics(epoch),
        loadWorkspaceConfig(resolvedOrgId, epoch),
      ]);

      if (epoch !== loadEpochRef.current) return;
      setWorkspaceStatus(projectsOk ? 'ready' : 'error');
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setLoadError(err?.message || 'Unable to initialize company workspace.');
      setWorkspaceStatus('error');
    } finally {
      if (epoch === loadEpochRef.current) {
        setIsLoading(false);
      }
    }
  };

  const handleTabChange = (nextTab: WorkspaceSectionKey) => {
    setActiveTab(nextTab);
    if (selectedOrganizationId) {
      onRouteChange?.(selectedOrganizationId, nextTab, selectedProjectId || undefined, false);
    }
  };

  const handleProjectSelect = (nextProjectId: string) => {
    setSelectedProjectId(nextProjectId);
    if (selectedOrganizationId) {
      onRouteChange?.(selectedOrganizationId, activeTab, nextProjectId || undefined, false);
    }
  };

  const handleOrganizationChange = async (orgId: string, pushUrl = true) => {
    const epoch = ++loadEpochRef.current;
    loadedInventoryKeyRef.current = null;
    setIsSwitchingOrg(true);
    setProjects([]);
    setSelectedProjectId('');
    setProperties([]);
    setLayout(null);
    setBuildings([]);
    setDraftCount(0);
    setProjectHealth(null);
    setLayoutAnalysis(null);
    setAllLayouts([]);
    setWorkspaceConfig(null);
    setWorkspaceAnalytics(null);
    setAnalyticsWarning(null);
    setLoadError(null);
    setPermissionError(null);
    setPendingQuickAsk(null);
    setPendingAiContext(null);
    setPendingMatchCustomerId(null);
    setSelectedOrganizationId(orgId);
    api.setActiveOrganizationId(orgId || null);
    if (pushUrl && orgId) {
      onRouteChange?.(orgId, 'OVERVIEW', undefined, false);
      setActiveTab('OVERVIEW');
    }
    try {
      const [projectsOk] = await Promise.all([
        loadProjects(epoch),
        loadAnalytics(epoch),
        loadWorkspaceConfig(orgId, epoch),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setWorkspaceStatus(projectsOk ? 'ready' : 'error');
    } finally {
      if (epoch === loadEpochRef.current) {
        setIsSwitchingOrg(false);
        setIsLoading(false);
      }
    }
  };

  const loadProjects = async (epoch = loadEpochRef.current): Promise<boolean> => {
    setLoadError(null);
    setPermissionError(null);
    try {
      const projList = await api.getCrmProjects();
      if (epoch !== loadEpochRef.current) return false;
      const safeList = projList || [];
      setProjects(safeList);
      if (safeList.length > 0) {
        setSelectedProjectId(prev => {
          if (routeProjectId && safeList.some(p => p.id === routeProjectId)) return routeProjectId;
          if (prev && safeList.some(p => p.id === prev)) return prev;
          return safeList[0].id;
        });
      } else {
        setSelectedProjectId('');
        setProperties([]);
        setLayout(null);
        setBuildings([]);
        setDraftCount(0);
        setProjectHealth(null);
        setLayoutAnalysis(null);
        setAllLayouts([]);
      }
      return true;
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return false;
      console.error('Failed to load CRM projects:', err);
      const msg = err.message || 'Failed to load projects';
      if (err?.status === 401 || msg.includes('401') || msg.toLowerCase().includes('unauthorized') || msg.toLowerCase().includes('token')) {
        api.clearWorkspaceState();
        onLogout();
        return false;
      }
      if (err?.status === 403) {
        setPermissionError(msg);
      }
      setLoadError(msg);
      return false;
    }
  };

  const loadProjectInventory = async (projId: string, epoch = loadEpochRef.current) => {
    setIsLoading(true);
    try {
      const selectedProj = projects.find(p => p.id === projId);
      const [propsData, draftsData, buildingsData, layoutData, layoutsList, healthData, analysisData] = await Promise.all([
        api.getCrmProperties({ projectId: projId, includeSuperseded: true, includeArchived: true }).catch(err => {
          console.warn('[CRM] Failed to fetch properties:', err);
          return { properties: [], total: 0 };
        }),
        api.getPendingDrafts(projId).catch(err => {
          console.warn('[CRM] Failed to fetch drafts:', err);
          return { count: 0, drafts: [] };
        }),
        selectedProj ? api.getProjectBuildings(selectedProj.slug).catch(() => []) : Promise.resolve([]),
        selectedProj ? api.getProjectLayout(selectedProj.slug).catch(() => null) : Promise.resolve(null),
        api.getProjectLayouts(projId).catch(() => []),
        api.getProjectHealth(projId).catch(() => null),
        selectedProj ? api.getProjectLayoutAnalysis(selectedProj.slug).catch(() => null) : Promise.resolve(null)
      ]);

      if (epoch !== loadEpochRef.current) return;
      setProperties(propsData.properties || []);
      setDraftCount(draftsData?.count ?? draftsData?.totalDrafts ?? draftsData?.drafts?.length ?? 0);
      setBuildings(buildingsData || []);
      setLayout(layoutData);
      setAllLayouts(layoutsList || []);
      setProjectHealth(healthData);
      setLayoutAnalysis(analysisData);
    } catch (err: any) {
      console.error('Failed to load inventory for project:', err);
    } finally {
      if (epoch === loadEpochRef.current) {
        setIsLoading(false);
      }
    }
  };

  const currentProject = projects.find(p => p.id === selectedProjectId) || projects[0];

  const handleStageStatus = async (propertyId: string, status: string) => {
    try {
      await api.stageStatusUpdate(propertyId, status);
      await loadProjectInventory(selectedProjectId);
    } catch (err: any) {
      alert(err.message || 'Failed to update status.');
    }
  };

  const refreshAfterPropertyMutation = async () => {
    await Promise.all([loadProjects(), loadAnalytics()]);
    if (selectedProjectId) {
      await loadProjectInventory(selectedProjectId);
    }
    setWorkspaceDataVersion(v => v + 1);
  };

  const handleSaveProperty = async (data: any, isDraft: boolean) => {
    if (editingProperty) {
      await api.updateProperty(editingProperty.id, data, isDraft);
    } else {
      await api.createProperty(data);
    }
    await refreshAfterPropertyMutation();
  };

  const handleArchiveProperty = async (propertyId: string) => {
    try {
      await api.archiveProperty(propertyId, 'Archived by CRM staff');
      await refreshAfterPropertyMutation();
    } catch (err: any) {
      alert(err.message || 'Failed to archive property.');
    }
  };

  const handleRestoreProperty = async (propertyId: string) => {
    try {
      await api.restoreProperty(propertyId, 'Restored by CRM staff');
      await refreshAfterPropertyMutation();
    } catch (err: any) {
      alert(err.message || 'Failed to restore property.');
    }
  };

  const handlePublishAllDrafts = async () => {
    try {
      await api.publishDrafts(selectedProjectId);
      await loadProjectInventory(selectedProjectId);
      await loadProjects();
    } catch (err: any) {
      alert(err.message || 'Failed to publish drafts.');
    }
  };

  const handleDiscardAllDrafts = async () => {
    try {
      await api.discardDrafts(selectedProjectId);
      await loadProjectInventory(selectedProjectId);
    } catch (err: any) {
      alert(err.message || 'Failed to discard drafts.');
    }
  };

  const handleReconfigureProject = async () => {
    if (!reconfigReason.trim()) {
      alert('Please provide a business justification reason for reconfiguring the project model.');
      return;
    }
    try {
      await api.reconfigureProjectType(currentProject.id, reconfigType, reconfigReason.trim());
      setIsReconfigOpen(false);
      await loadProjects();
      await loadProjectInventory(selectedProjectId);
    } catch (err: any) {
      alert(err.message || 'Failed to reconfigure project.');
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProjectName.trim()) {
      alert('Project name is required.');
      return;
    }
    if (!newProjectLocation.trim()) {
      alert('Project location is required.');
      return;
    }
    setIsCreatingProject(true);
    try {
      const created = await api.createProject({
        name: newProjectName.trim(),
        project_type: newProjectType,
        location: newProjectLocation.trim(),
        city: newProjectCity.trim() || newProjectLocation.trim(),
        description: newProjectDescription.trim() || undefined,
        status: newProjectStatus
      });
      setIsCreateProjectOpen(false);
      setNewProjectName('');
      setNewProjectLocation('');
      setNewProjectCity('');
      setNewProjectDescription('');
      await loadProjects();
      setSelectedProjectId(created.id);
      alert(`Project '${created.name}' created successfully.`);
    } catch (err: any) {
      alert(err.message || 'Failed to create project.');
    } finally {
      setIsCreatingProject(false);
    }
  };

  const handleDeleteProject = async () => {
    setIsDeletingProject(true);
    try {
      await api.deleteProject(currentProject.id);
      setIsDeleteProjectOpen(false);
      const updatedList = await api.getCrmProjects();
      setProjects(updatedList);
      if (updatedList.length > 0) {
        setSelectedProjectId(updatedList[0].id);
      } else {
        setSelectedProjectId('');
      }
      alert(`Project '${currentProject.name}' and its associated data were deleted successfully.`);
    } catch (err: any) {
      alert(err.message || 'Failed to delete project.');
    } finally {
      setIsDeletingProject(false);
    }
  };

  const handleClearProjectInventory = async () => {
    if (!currentProject) return;
    const expectedConfirm = `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY`;
    if (clearInventoryInput.trim().toUpperCase() !== expectedConfirm) {
      alert(`You must enter the exact confirmation phrase: ${expectedConfirm}`);
      return;
    }

    setIsClearingInventory(true);
    try {
      const res = await api.clearProjectInventory(currentProject.id, expectedConfirm);
      setIsClearInventoryOpen(false);
      setClearInventoryInput('');
      alert(res.message || `Inventory cleared for ${currentProject.name}.`);
      await Promise.all([loadProjects(), loadAnalytics()]);
      await loadProjectInventory(currentProject.id);
      setWorkspaceDataVersion(v => v + 1);
    } catch (err: any) {
      alert(err.message || 'Failed to clear project inventory.');
    } finally {
      setIsClearingInventory(false);
    }
  };

  if (workspaceStatus === 'initializing') {
    return (
      <div className="max-w-7xl" style={{ padding: '4rem 1.5rem', textAlign: 'center' }}>
        <RefreshCw size={28} className="animate-spin" style={{ margin: '0 auto 1rem', color: 'var(--brand-gold)' }} />
        <p style={{ color: 'var(--text-secondary)', margin: 0 }}>Loading Company Workspace...</p>
      </div>
    );
  }

  if (workspaceStatus === 'error' && loadError) {
    return (
      <div className="max-w-7xl" style={{ padding: '4rem 1.5rem', textAlign: 'center' }}>
        <div style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', padding: '2rem 1.5rem', borderRadius: 'var(--radius-lg)', maxWidth: '520px', margin: '0 auto', border: '1px solid rgba(239, 68, 68, 0.25)' }}>
          <AlertTriangle size={36} style={{ margin: '0 auto 1rem', color: '#ef4444' }} />
          <h3 style={{ fontSize: '1.2rem', marginBottom: '0.5rem', color: '#fff', fontWeight: 600 }}>
            {permissionError ? 'Workspace Permission Required' : 'Workspace Loading Error'}
          </h3>
          <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)', marginBottom: '1.25rem', lineHeight: 1.5 }}>{loadError}</p>
          {organizations.length > 0 && (
            <div style={{ marginBottom: '1.25rem' }}>
              <select
                aria-label="Workspace Organization"
                value={selectedOrganizationId}
                onChange={e => handleOrganizationChange(e.target.value)}
                style={{
                  padding: '0.55rem 1rem',
                  fontSize: '0.88rem',
                  fontWeight: 600,
                  background: 'var(--bg-surface-raised)',
                  borderColor: 'var(--border-medium)',
                  color: '#fff',
                  width: '100%',
                }}
              >
                {organizations.map(org => (
                  <option key={org.organizationId} value={org.organizationId}>
                    {org.displayName} ({org.roleKeys.join(', ') || 'MEMBER'})
                  </option>
                ))}
              </select>
            </div>
          )}
          <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'center', flexWrap: 'wrap' }}>
            <button onClick={() => void initializeWorkspace()} className="btn btn-primary btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <RefreshCw size={14} /> Retry Loading
            </button>
            {onOpenWorkspaceSelector && (
              <button onClick={onOpenWorkspaceSelector} className="btn btn-secondary btn-sm">
                Workspaces
              </button>
            )}
            <button onClick={onLogout} className="btn btn-secondary btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <LogOut size={14} /> Re-login
            </button>
          </div>
        </div>
      </div>
    );
  }

  const handleUploadLayout = async () => {
    if (!layoutUploadFile) {
      alert('Please select a layout file (.pdf, .jpg, .jpeg, .png, or .svg)');
      return;
    }
    setIsUploadingLayout(true);
    try {
      await api.uploadProjectLayout(
        currentProject.id,
        layoutUploadFile,
        layoutUploadName.trim() || `${currentProject.name} Official Layout`,
        layoutUploadType,
        isDraftUpload
      );
      setIsLayoutModalOpen(false);
      setLayoutUploadFile(null);
      setLayoutPreviewUrl(null);
      await loadProjectInventory(selectedProjectId);
      alert(isDraftUpload
        ? 'Layout saved as DRAFT successfully. It is saved in CRM drafts and not yet visible to customers.'
        : 'Official project layout uploaded and published successfully.');
    } catch (err: any) {
      alert(err.message || 'Failed to upload layout.');
    } finally {
      setIsUploadingLayout(false);
    }
  };

  const handlePublishLayoutVersion = async (layoutId: string, versionName: string) => {
    if (!confirm(`Are you sure you want to publish Layout "${versionName}"? It will become the active layout seen by customers.`)) {
      return;
    }
    try {
      await api.publishProjectLayout(currentProject.id, layoutId);
      await loadProjectInventory(selectedProjectId);
      alert(`Layout "${versionName}" is now published and active.`);
    } catch (err: any) {
      alert(err.message || 'Failed to publish layout version.');
    }
  };

  const handleDeleteLayoutVersion = async (layoutId: string, versionName: string) => {
    if (!confirm(`Are you sure you want to permanently delete Layout "${versionName}"? This will also remove the underlying storage file.`)) {
      return;
    }
    try {
      await api.deleteProjectLayout(currentProject.id, layoutId);
      await loadProjectInventory(selectedProjectId);
      alert(`Layout "${versionName}" was permanently deleted.`);
    } catch (err: any) {
      alert(err.message || 'Failed to delete layout version.');
    }
  };

  const handleDeleteCurrentLayout = async () => {
    if (!confirm(`Are you sure you want to delete the active layout for "${currentProject.name}"? Customers will immediately see layout unavailable until a new layout is published.`)) {
      return;
    }
    try {
      await api.deactivateProjectLayout(currentProject.id);
      await loadProjectInventory(selectedProjectId);
      alert(`Active layout for "${currentProject.name}" deleted successfully.`);
    } catch (err: any) {
      alert(err.message || 'Failed to delete active layout.');
    }
  };

  const activeOrgSummary = organizations.find(o => o.organizationId === selectedOrganizationId);
  const organizationDisplayName = activeOrgSummary?.displayName || 'Company Workspace';
  const activeRoleKeys = activeOrgSummary?.roleKeys || [];
  const activePermissions = (activeOrgSummary?.permissions || workspaceConfig?.tenantContext?.permissions || []) as string[];
  const isAdmin = activeRoleKeys.length === 0 || activeRoleKeys.includes('OWNER') || activeRoleKeys.includes('ADMIN');
  const canViewAudit = isAdmin || activeRoleKeys.includes('ANALYST') || activePermissions.includes('audit:read');
  const canReadProperties =
    activePermissions.length === 0 ||
    activeRoleKeys.includes('OWNER') ||
    activePermissions.includes('properties:read') ||
    activePermissions.includes('projects:read');
  const isNovaTenant = Boolean(workspaceConfig?.applicationProfile?.isNovaTenant || activeOrgSummary?.slug === 'nova');
  const resolvedBusinessCategory = String(
    workspaceConfig?.settings?.businessCategory ||
      workspaceConfig?.organization?.businessCategory ||
      ''
  ).toLowerCase();
  const plotExplorerEnabled = Boolean(
    workspaceConfig?.applicationProfile?.plotExplorerEnabled ||
      workspaceConfig?.applicationProfile?.isRealEstateTenant ||
      resolvedBusinessCategory === 'real_estate' ||
      isNovaTenant
  );
  const propertiesEnabled =
    canReadProperties &&
    Boolean(
      workspaceConfig?.applicationProfile?.propertiesEnabled ||
        plotExplorerEnabled ||
        projects.length > 0
    );
  const activePrimaryNav: PrimaryNavKey = mapSectionToPrimaryNav(activeTab);

  const PAGE_META: Record<PrimaryNavKey, { title: string; description: string }> = {
    OVERVIEW: {
      title: 'Overview',
      description: `Business pulse, setup progress, and recommended priorities for ${organizationDisplayName}.`,
    },
    CUSTOMERS: {
      title: 'Customers',
      description: 'Customer directory, 360° relationship profiles, purchase records, follow-ups, and segments.',
    },
    PROPERTIES: {
      title: isNovaTenant ? 'NOVA Properties & Plot Explorer' : 'Properties & Projects',
      description: 'Projects, live inventory availability, interactive layouts, property matching, and readiness health.',
    },
    DATA_HUB: {
      title: 'Data Hub',
      description: 'Import Excel and CSV files, inspect data quality, and review potential duplicates or conflicts.',
    },
    INSIGHTS: {
      title: 'Insights',
      description: 'Unified 6-domain business analytics, evidence-backed next best actions, and open opportunities.',
    },
    CAMPAIGNS: {
      title: 'Campaigns',
      description: 'Plan consent-filtered audiences, manage templates, validate compliance, and approve campaigns.',
    },
    COMMUNICATIONS: {
      title: 'Communications',
      description: 'Monitor deliveries, inspect inbound customer replies, manage opt-outs, and configure channels.',
    },
    ASK_AI: {
      title: 'Ask AI',
      description: 'Ask natural-language business questions grounded in your authorized company records.',
    },
    NOTIFICATIONS: {
      title: 'Notifications Center',
      description: 'Manage encrypted browser Web Push subscriptions, sound preferences, alert categories, and history.',
    },
    INTEGRATIONS: {
      title: 'Integration Center',
      description: 'Connect WhatsApp Business Cloud API, Email (Resend/Brevo/SendGrid/SES/SMTP), SMS (Twilio/MSG91/DLT), and Telegram.',
    },
    DOCUMENTATION: {
      title: 'Integration Documentation',
      description: 'Step-by-step company setup manuals, API key checklists, webhook URLs, and troubleshooting guides.',
    },
    SETTINGS: {
      title: 'Settings',
      description: 'Company profile, 7-step onboarding wizard, branding, team roles, AI privacy policies, and activity logs.',
    },
  };

  const currentMeta =
    activeTab === 'CUSTOMER_INTELLIGENCE'
      ? {
          title: 'Customer Intelligence & Segments',
          description: 'Actionable customer segments, retention trajectory, delivery funnel, and 1-click targeted campaigns.',
        }
      : activeTab === 'PROJECTS'
      ? {
          title: 'Projects & Layouts',
          description: `Manage real estate projects, master layouts, and readiness across ${organizationDisplayName}.`,
        }
      : activeTab === 'INVENTORY' || activeTab === 'PLOT_EXPLORER'
        ? {
            title: isNovaTenant ? 'NOVA Plot Inventory & Explorer' : 'Plot Inventory & Explorer',
            description: 'Interactive plot layouts, unit availability, pricing, Excel imports, and coordinate mapping.',
          }
        : activeTab === 'PURCHASES'
          ? {
              title: 'Purchases & Bookings',
              description: 'Track plot bookings, registrations, customer purchase history, and assignments.',
            }
          : activeTab === 'RETENTION'
            ? {
                title: 'Follow-ups & Retention',
                description: 'Manage site visit follow-ups, customer engagement tasks, and retention segments.',
              }
            : activeTab === 'TEAM'
              ? {
                  title: 'Team & Permissions',
                  description: 'Invite team members, manage roles, and govern workspace access permissions.',
                }
              : PAGE_META[activePrimaryNav];

  return (
    <>
      <PublishBar
        draftCount={draftCount}
        onPublish={handlePublishAllDrafts}
        onDiscard={handleDiscardAllDrafts}
      />

      <AppShell
        activeNav={activePrimaryNav}
        activeSection={activeTab}
        pageTitle={currentMeta.title}
        pageDescription={currentMeta.description}
        organizationName={organizationDisplayName}
        organizationRole={activeRoleKeys.join(', ') || undefined}
        companyLogoUrl={companyLogoUrl}
        isNovaTenant={isNovaTenant}
        propertiesEnabled={propertiesEnabled}
        propertiesLabel="Properties"
        canManageTeam={isAdmin}
        projectCount={projects.length}
        unreadNotificationsCount={unreadNotificationsCount}
        organizations={organizations}
        selectedOrganizationId={selectedOrganizationId}
        onSelectNav={nav => {
          setCommInitialSubTab('INBOX');
          handleTabChange(mapPrimaryNavToSection(nav));
        }}
        onSelectSection={section => {
          setCommInitialSubTab('INBOX');
          handleTabChange(section);
        }}
        onSelectOrganization={orgId => void handleOrganizationChange(orgId)}
        onOpenWorkspaceSelector={onOpenWorkspaceSelector}
        onOpenNotifications={() => handleTabChange('NOTIFICATIONS')}
        onLogout={onLogout}
        headerActions={
          onOpenPublicShowcase && workspaceConfig?.settings?.publicCatalogEnabled !== false && propertiesEnabled ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onOpenPublicShowcase(activeOrgSummary?.slug || 'nova')}
            >
              Public Storefront
            </button>
          ) : null
        }
      >
        {permissionError && (
          <div role="alert" style={{ padding: '0.65rem 0.95rem', marginBottom: '1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.3)', color: '#fca5a5', fontSize: '0.84rem', fontWeight: 600 }}>
            {permissionError}
          </div>
        )}

        {isSwitchingOrg && (
          <div style={{ padding: '0.65rem 1rem', marginBottom: '1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(212, 175, 55, 0.12)', border: '1px solid rgba(212, 175, 55, 0.3)', color: 'var(--brand-gold)', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <RefreshCw size={14} className="animate-spin" /> Switching organization workspace…
          </div>
        )}

        {activePrimaryNav === 'OVERVIEW' && (
          <LazyBoundary label="Overview">
            <OverviewWorkspace
              key={`ov-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              organizationName={organizationDisplayName}
              workspaceConfig={workspaceConfig}
              workspaceAnalytics={workspaceAnalytics}
              analyticsWarning={analyticsWarning}
              projects={projects}
              propertiesCount={properties.length}
              propertiesEnabled={propertiesEnabled}
              isAdmin={isAdmin}
              onNavigate={section => handleTabChange(section)}
              onQuickAsk={q => {
                setPendingQuickAsk(q);
                handleTabChange('AI_BI');
              }}
              onCreateProject={() => setIsCreateProjectOpen(true)}
              onRetryAnalytics={() => void loadAnalytics()}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'CUSTOMERS' && (
          <LazyBoundary label="Customers">
            <CustomersHubWorkspace
              key={`custhub-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              dataVersion={workspaceDataVersion}
              projects={projects}
              propertiesEnabled={propertiesEnabled}
              isAdmin={isAdmin}
              onDataMutated={() => {
                setWorkspaceDataVersion(v => v + 1);
                void loadAnalytics();
              }}
              initialTab={
                activeTab === 'PURCHASES'
                  ? 'PURCHASES'
                  : activeTab === 'RETENTION'
                    ? 'FOLLOWUPS'
                    : 'DIRECTORY'
              }
              onFindMatchingProperties={customerId => {
                setPendingMatchCustomerId(customerId);
                setPropertiesSubTab('MATCHING');
                handleTabChange('PROPERTIES');
              }}
              onOpenCampaigns={() => handleTabChange('CAMPAIGNS')}
              onAskAi={(prompt, ctx) => {
                setPendingQuickAsk(prompt);
                setPendingAiContext(ctx || null);
                handleTabChange('AI_BI');
              }}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'DATA_HUB' && (
          <LazyBoundary label="Data Hub">
            <DataHubShellWorkspace
              key={`datahub-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              projects={projects}
              currentProjectId={currentProject?.id || ''}
              initialTab={activeTab === 'QUALITY' ? 'QUALITY' : 'IMPORT'}
              propertiesEnabled={propertiesEnabled}
              isAdmin={isAdmin}
              onDataChanged={async () => {
                await Promise.all([loadProjects(), loadAnalytics()]);
                if (selectedProjectId) {
                  await loadProjectInventory(selectedProjectId);
                }
                // Customer, follow-up, and retention modules retain their own
                // local response state. Signal them only after the cleanup API
                // has confirmed a committed deletion and the shell analytics
                // have been requested again from the authoritative database.
                setWorkspaceDataVersion(version => version + 1);
              }}
              onAskAi={(prompt, ctx) => {
                setPendingQuickAsk(prompt);
                setPendingAiContext(ctx || null);
                handleTabChange('AI_BI');
              }}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'INSIGHTS' && (
          <LazyBoundary label="Insights">
            <InsightsHubWorkspace
              key={`inshub-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              projects={projects}
              propertiesEnabled={propertiesEnabled}
              initialTab={activeTab === 'CUSTOMER_INTELLIGENCE' ? 'CHARTS' : 'OVERVIEW'}
              onNavigate={section => handleTabChange(section)}
              onLaunchSegmentCampaign={segmentPreset => {
                setPendingCampaignSegment(segmentPreset);
                handleTabChange('CAMPAIGNS');
              }}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'CAMPAIGNS' && (
          <LazyBoundary label="Campaigns">
            <CampaignsHubWorkspace
              key={`camp-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              projects={projects}
              propertiesEnabled={propertiesEnabled}
              isAdmin={isAdmin}
              initialSegmentPreset={pendingCampaignSegment}
              onOpenChannelSettings={() => handleTabChange('INTEGRATIONS')}
              onAskAi={(prompt, ctx) => {
                setPendingQuickAsk(prompt);
                setPendingAiContext(ctx || null);
                handleTabChange('AI_BI');
              }}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'NOTIFICATIONS' && (
          <LazyBoundary label="Notifications Center">
            <NotificationsCenterWorkspace
              key={`notif-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              onUnreadCountChanged={count => setUnreadNotificationsCount(count)}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'INTEGRATIONS' && (
          <LazyBoundary label="Integration Center">
            <IntegrationCenterWorkspace
              key={`intg-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              isAdmin={isAdmin}
              onOpenDocs={() => handleTabChange('DOCUMENTATION')}
              onOpenCampaigns={() => handleTabChange('CAMPAIGNS')}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'DOCUMENTATION' && (
          <LazyBoundary label="Integration Documentation">
            <IntegrationDocsWorkspace
              onOpenIntegrations={() => handleTabChange('INTEGRATIONS')}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'COMMUNICATIONS' && (
          <LazyBoundary label="Communications">
            <CommunicationsWorkspace
              key={`comm-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              projects={projects}
              initialSubTab={commInitialSubTab}
              isAdmin={isAdmin}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'ASK_AI' && (
          <LazyBoundary label="Ask AI">
            <AiBusinessIntelligenceWorkspace
              key={`aibi-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              projects={projects}
              propertiesEnabled={propertiesEnabled}
              streamlined
              initialQuestion={pendingQuickAsk}
              onInitialQuestionConsumed={() => setPendingQuickAsk(null)}
              initialContext={pendingAiContext}
              onInitialContextConsumed={() => setPendingAiContext(null)}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'SETTINGS' && (
          <LazyBoundary label="Settings">
            <SettingsHubWorkspace
              key={`sethub-${selectedOrganizationId}`}
              organizationId={selectedOrganizationId}
              initialTab={
                activeTab === 'TEAM'
                  ? 'TEAM'
                  : activeTab === 'AUDIT'
                    ? 'ACTIVITY'
                    : 'PROFILE'
              }
              isAdmin={isAdmin}
              canViewAudit={canViewAudit}
              onConfigUpdated={initializeWorkspace}
              onNavigate={section => handleTabChange(section)}
              onOpenCommunicationsChannels={() => handleTabChange('INTEGRATIONS')}
            />
          </LazyBoundary>
        )}

        {activePrimaryNav === 'PROPERTIES' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            {/* Project Switcher & Contextual Property Actions */}
            <div
              style={{
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-medium)',
                borderRadius: 'var(--radius-md)',
                padding: '0.9rem 1rem',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: '0.75rem',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                {projects.length > 0 ? (
                  <select
                    aria-label="Active Project"
                    value={selectedProjectId}
                    onChange={e => handleProjectSelect(e.target.value)}
                    style={{
                      padding: '0.5rem 0.9rem',
                      fontSize: '0.88rem',
                      fontWeight: 600,
                      background: 'var(--bg-surface-raised)',
                      border: '1px solid var(--border-medium)',
                      borderRadius: 'var(--radius-sm)',
                      color: '#fff',
                    }}
                  >
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.project_type}) • {p.city}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                    No projects yet in this workspace
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-outline-gold btn-sm"
                  onClick={() => setIsCreateProjectOpen(true)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <PlusCircle size={14} /> Create Project
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    if (currentProject) {
                      setIsImportWizardOpen(true);
                    } else {
                      setIsCreateProjectOpen(true);
                    }
                  }}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontWeight: 700, letterSpacing: '0.02em' }}
                >
                  <FileSpreadsheet size={15} /> IMPORT PROPERTIES FROM EXCEL
                </button>
                {currentProject && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setLayoutUploadName(`${currentProject.name} Official Layout`);
                        setIsLayoutModalOpen(true);
                      }}
                    >
                      <Layers size={14} /> Upload Layout
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setReconfigType(currentProject.project_type === 'PLOT' ? 'APARTMENT' : 'PLOT');
                        setIsReconfigOpen(true);
                      }}
                    >
                      <Settings size={14} /> Project Settings
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setClearInventoryInput('');
                        setIsClearInventoryOpen(true);
                      }}
                      style={{ color: '#f59e0b' }}
                    >
                      <Trash2 size={14} /> Clear Inventory
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setIsDeleteProjectOpen(true)}
                      style={{ color: '#ef4444' }}
                    >
                      <Trash2 size={14} /> Delete Project
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Unified Properties Workspace 7-Section Internal Navigation */}
            <div className="viyaan-subtabs" role="tablist" aria-label="Properties Workspace Sections">
              {[
                { key: 'DISCOVERY' as const, label: 'Property Directory' },
                { key: 'PROJECTS' as const, label: `Projects & Layouts (${projects.length})` },
                { key: 'EXPLORER' as const, label: isNovaTenant ? 'Plot Explorer' : 'Plot Explorer' },
                { key: 'INVENTORY' as const, label: `Plot Inventory (${properties.filter(p => p.is_archived === 0 && p.is_superseded === 0).length})` },
                { key: 'IMPORT' as const, label: 'Excel Import' },
                { key: 'MATCHING' as const, label: 'Property Matching' },
                { key: 'ANALYTICS' as const, label: 'Property Analytics' },
              ].map(t => (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={propertiesSubTab === t.key}
                  className={`btn btn-sm ${propertiesSubTab === t.key ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => {
                    setPropertiesSubTab(t.key);
                    if (t.key === 'DISCOVERY') handleTabChange('PROPERTIES');
                    else if (t.key === 'PROJECTS') handleTabChange('PROJECTS');
                    else if (t.key === 'EXPLORER') handleTabChange('PLOT_EXPLORER');
                    else if (t.key === 'INVENTORY') handleTabChange('INVENTORY');
                    else if (t.key === 'ANALYTICS') handleTabChange('HEALTH');
                    else handleTabChange('PROPERTIES');
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {propertiesSubTab === 'PROJECTS' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                {projects.length === 0 ? (
                  <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '2.25rem 1.5rem', textAlign: 'center' }}>
                    <h4 style={{ margin: '0 0 0.4rem', color: '#fff' }}>No Projects Created Yet</h4>
                    <p style={{ margin: '0 auto 1rem', maxWidth: 460, fontSize: '0.86rem', color: 'var(--text-muted)' }}>
                      Register your first plotted layout, apartment, or commercial project in {organizationDisplayName} to manage layouts, plot inventory, and availability.
                    </p>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setIsCreateProjectOpen(true)}>
                      <PlusCircle size={14} /> Create First Project
                    </button>
                  </div>
                ) : (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '0.95rem' }}>
                    {projects.map(p => {
                      const isSelected = currentProject?.id === p.id;
                      const avail = p.stats?.available ?? 0;
                      const booked = p.stats?.booked ?? 0;
                      const sold = (p.stats?.sold ?? 0) + (p.stats?.registered ?? 0);
                      const total = p.stats?.total_inventory ?? 0;
                      return (
                        <div
                          key={p.id}
                          style={{
                            background: 'var(--bg-surface)',
                            border: `1px solid ${isSelected ? 'var(--brand-gold)' : 'var(--border-medium)'}`,
                            borderRadius: 'var(--radius-md)',
                            padding: '1.15rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.75rem',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '0.5rem' }}>
                            <div>
                              <h4 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>{p.name}</h4>
                              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.18rem' }}>
                                {p.location}{p.city ? `, ${p.city}` : ''}
                              </div>
                            </div>
                            <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.16rem 0.5rem', borderRadius: 999, background: 'rgba(212,175,55,0.14)', color: 'var(--brand-gold)' }}>
                              {p.project_type}
                            </span>
                          </div>

                          {p.description && (
                            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                              {p.description}
                            </p>
                          )}

                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '0.4rem', background: 'var(--bg-surface-raised)', padding: '0.65rem', borderRadius: 'var(--radius-sm)', textAlign: 'center' }}>
                            <div>
                              <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#fff' }}>{total}</div>
                              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Total</div>
                            </div>
                            <div>
                              <div style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--status-available)' }}>{avail}</div>
                              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Available</div>
                            </div>
                            <div>
                              <div style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--status-booked)' }}>{booked}</div>
                              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Booked</div>
                            </div>
                            <div>
                              <div style={{ fontSize: '0.95rem', fontWeight: 700, color: '#94a3b8' }}>{sold}</div>
                              <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Sold</div>
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginTop: 'auto' }}>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => {
                                handleProjectSelect(p.id);
                                setPropertiesSubTab('INVENTORY');
                                handleTabChange('INVENTORY');
                              }}
                            >
                              Plot Inventory
                            </button>
                            {plotExplorerEnabled && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => {
                                  handleProjectSelect(p.id);
                                  setPropertiesSubTab('EXPLORER');
                                  handleTabChange('PLOT_EXPLORER');
                                }}
                              >
                                Plot Explorer
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => {
                                handleProjectSelect(p.id);
                                setLayoutUploadName(`${p.name} Official Layout`);
                                setIsLayoutModalOpen(true);
                              }}
                            >
                              Layouts
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {propertiesSubTab === 'DISCOVERY' && (
              <LazyBoundary label="Property Directory">
                <PropertyDiscoveryPanel
                  key={`propdisc-${selectedOrganizationId}`}
                  organizationId={selectedOrganizationId}
                  projects={projects}
                  dataVersion={workspaceDataVersion}
                  plotExplorerEnabled={plotExplorerEnabled}
                  onOpenProjectInExplorer={projectId => {
                    handleProjectSelect(projectId);
                    setPropertiesSubTab('EXPLORER');
                    handleTabChange('PLOT_EXPLORER');
                  }}
                  onAskAi={(prompt, ctx) => {
                    setPendingQuickAsk(prompt);
                    setPendingAiContext(ctx || null);
                    handleTabChange('AI_BI');
                  }}
                />
              </LazyBoundary>
            )}

            {propertiesSubTab === 'EXPLORER' && (
              <LazyBoundary label="Plot Explorer">
                <TenantPlotExplorerWorkspace
                  key={`explorer-${selectedOrganizationId}`}
                  applicationName={workspaceConfig?.applicationProfile?.applicationName || 'Plot Explorer'}
                  organizationDisplayName={organizationDisplayName}
                  projects={projects}
                  currentProject={currentProject}
                  properties={properties}
                  layout={layout}
                  buildings={buildings}
                  layoutAnalysis={layoutAnalysis}
                  publicStorefrontSlug={activeOrgSummary?.slug}
                  publicStorefrontEnabled={workspaceConfig?.settings?.publicCatalogEnabled !== false}
                  onSelectProject={handleProjectSelect}
                  onOpenCreateProject={() => setIsCreateProjectOpen(true)}
                  onOpenInventoryManagement={() => {
                    setPropertiesSubTab('INVENTORY');
                    handleTabChange('INVENTORY');
                  }}
                  onOpenLayoutManager={() => {
                    if (currentProject) {
                      setLayoutUploadName(`${currentProject.name} Official Layout`);
                      setIsLayoutModalOpen(true);
                    }
                  }}
                  onOpenExcelImport={() => {
                    if (currentProject) {
                      setPropertiesSubTab('IMPORT');
                    } else {
                      setIsCreateProjectOpen(true);
                    }
                  }}
                  onEditProperty={p => {
                    setEditingProperty(p);
                    setIsEditModalOpen(true);
                  }}
                  onOpenMapper={p => {
                    setMappingProperty(p);
                    setIsMapperOpen(true);
                  }}
                  onOpenPublicStorefront={onOpenPublicShowcase}
                />
              </LazyBoundary>
            )}

            {propertiesSubTab === 'INVENTORY' && (
              <LazyBoundary label="Inventory">
                {currentProject ? (
                  <InventoryTable
                    properties={properties}
                    project={currentProject}
                    onAddProperty={() => {
                      setEditingProperty(null);
                      setIsEditModalOpen(true);
                    }}
                    onEditProperty={p => {
                      setEditingProperty(p);
                      setIsEditModalOpen(true);
                    }}
                    onStageStatus={handleStageStatus}
                    onArchiveProperty={handleArchiveProperty}
                    onRestoreProperty={handleRestoreProperty}
                    onOpenMapper={p => {
                      setMappingProperty(p);
                      setIsMapperOpen(true);
                    }}
                  />
                ) : (
                  <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.5rem', color: 'var(--text-muted)' }}>
                    No projects created in this organization yet. Create a project above or use the Excel Import tab.
                  </div>
                )}
              </LazyBoundary>
            )}

            {propertiesSubTab === 'IMPORT' && (
              <LazyBoundary label="Excel Property Import">
                {currentProject ? (
                  <ExcelImportWizard
                    key={`inline-import-${currentProject.id}`}
                    project={currentProject}
                    embedded
                    onClose={() => {
                      setPropertiesSubTab('DISCOVERY');
                      handleTabChange('PROPERTIES');
                    }}
                    onImportComplete={refreshAfterPropertyMutation}
                  />
                ) : (
                  <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '2rem 1.5rem', textAlign: 'center' }}>
                    <h4 style={{ margin: '0 0 0.45rem', color: '#fff' }}>Create a Project Before Importing Plots</h4>
                    <p style={{ margin: '0 auto 1rem', maxWidth: 480, fontSize: '0.86rem', color: 'var(--text-muted)' }}>
                      Property Excel &amp; CSV imports attach plots directly to a tenant-scoped project. Create your first project to start importing.
                    </p>
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => setIsCreateProjectOpen(true)}>
                      <PlusCircle size={14} /> Create First Project
                    </button>
                  </div>
                )}
              </LazyBoundary>
            )}

            {propertiesSubTab === 'MATCHING' && (
              <LazyBoundary label="Property Matching">
                <RealEstateMatchingPanel
                  key={`match-${selectedOrganizationId}`}
                  projectSummaries={projects.map(p => ({ projectId: p.id, name: p.name, city: p.city }))}
                  initialCustomerId={pendingMatchCustomerId}
                  onInitialCustomerConsumed={() => setPendingMatchCustomerId(null)}
                  onAskAi={(prompt, ctx) => {
                    setPendingQuickAsk(prompt);
                    setPendingAiContext(ctx || null);
                    handleTabChange('AI_BI');
                  }}
                />
              </LazyBoundary>
            )}

            {propertiesSubTab === 'ANALYTICS' && (
              <LazyBoundary label="Property Analytics">
                <PropertyAnalyticsPanel
                  organizationDisplayName={organizationDisplayName}
                  projects={projects}
                  currentProject={currentProject}
                  properties={properties}
                  projectHealth={projectHealth}
                  layoutAnalysis={layoutAnalysis}
                  onSelectProject={handleProjectSelect}
                  onOpenExplorer={() => {
                    setPropertiesSubTab('EXPLORER');
                    handleTabChange('PLOT_EXPLORER');
                  }}
                  onOpenImport={() => setPropertiesSubTab('IMPORT')}
                />
              </LazyBoundary>
            )}
          </div>
        )}
      </AppShell>

      {/* Edit Property Modal */}
      {isEditModalOpen && currentProject && (
        <LazyBoundary label="Property Editor">
          <PropertyEditModal
            property={editingProperty}
            project={currentProject}
            buildings={buildings}
            onClose={() => setIsEditModalOpen(false)}
            onSave={handleSaveProperty}
          />
        </LazyBoundary>
      )}

      {/* Excel Import Wizard */}
      {isImportWizardOpen && currentProject && (
        <LazyBoundary label="Excel Import Wizard">
          <ExcelImportWizard
            project={currentProject}
            onClose={() => setIsImportWizardOpen(false)}
            onImportComplete={refreshAfterPropertyMutation}
          />
        </LazyBoundary>
      )}

      {/* Layout Upload & Lifecycle Management Modal */}
      {isLayoutModalOpen && currentProject && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-layout-manager-title"
          onClick={() => !isUploadingLayout && setIsLayoutModalOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '640px', maxHeight: '90vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 id="modal-layout-manager-title" style={{ fontSize: '1.2rem', color: '#fff', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <Layers size={18} color="var(--brand-gold)" /> Official Layout Lifecycle Manager
              </h3>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
                Manage CAD / architectural drawings for <strong>{currentProject.name}</strong>. Upload new revisions, save as draft, publish active versions, or remove outdated plans.
              </p>

              {/* Version History List */}
              {allLayouts.length > 0 && (
                <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.65rem' }}>
                    <span style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      Registered Layout Versions ({allLayouts.length})
                    </span>
                    {layout && (
                      <button
                        className="btn btn-secondary btn-sm"
                        style={{ color: '#ef4444', fontSize: '0.75rem', padding: '0.2rem 0.5rem' }}
                        onClick={handleDeleteCurrentLayout}
                        title="Remove current active layout"
                      >
                        <Trash2 size={12} /> Remove Active Layout
                      </button>
                    )}
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '180px', overflowY: 'auto' }}>
                    {allLayouts.map((l: any) => {
                      const isPub = l.status === 'PUBLISHED' || Boolean(l.is_active);
                      const isDraft = l.status === 'DRAFT';
                      return (
                        <div
                          key={l.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '0.5rem 0.75rem',
                            background: isPub ? 'rgba(16, 185, 129, 0.08)' : 'rgba(255, 255, 255, 0.03)',
                            border: `1px solid ${isPub ? 'rgba(16, 185, 129, 0.25)' : 'var(--border-subtle)'}`,
                            borderRadius: 'var(--radius-xs)',
                            fontSize: '0.82rem'
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: 600, color: '#fff' }}>
                              {l.name} <span style={{ color: 'var(--brand-gold)', fontSize: '0.75rem' }}>(v{l.version})</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              Type: {l.layout_type} • Uploaded: {new Date(l.created_at).toLocaleDateString()}
                            </div>
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                            <span
                              className="badge"
                              style={{
                                fontSize: '0.68rem',
                                padding: '0.1rem 0.45rem',
                                background: isPub ? 'rgba(16, 185, 129, 0.15)' : isDraft ? 'rgba(245, 158, 11, 0.15)' : 'rgba(100, 116, 139, 0.15)',
                                color: isPub ? 'var(--status-available)' : isDraft ? 'var(--status-booked)' : 'var(--status-sold)',
                                border: `1px solid ${isPub ? 'rgba(16, 185, 129, 0.3)' : isDraft ? 'rgba(245, 158, 11, 0.3)' : 'rgba(100, 116, 139, 0.3)'}`
                              }}
                            >
                              {isPub ? 'PUBLISHED' : isDraft ? 'DRAFT' : 'ARCHIVED'}
                            </span>

                            {!isPub && (
                              <button
                                className="btn btn-primary btn-sm"
                                style={{ fontSize: '0.72rem', padding: '0.2rem 0.5rem' }}
                                onClick={() => handlePublishLayoutVersion(l.id, l.name)}
                                title="Publish this version to customers"
                              >
                                Publish
                              </button>
                            )}

                            <button
                              className="btn btn-secondary btn-sm"
                              style={{ color: '#ef4444', fontSize: '0.72rem', padding: '0.2rem 0.4rem' }}
                              onClick={() => handleDeleteLayoutVersion(l.id, l.name)}
                              title="Delete layout version"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Upload New Layout Form */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                <span style={{ fontSize: '0.78rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Upload New Layout Version
                </span>

                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                    Layout Name *
                  </label>
                  <input
                    type="text"
                    value={layoutUploadName}
                    onChange={e => setLayoutUploadName(e.target.value)}
                    style={{ width: '100%' }}
                    placeholder="e.g. Master Layout Scheme Option 03"
                  />
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                    Layout Classification *
                  </label>
                  <select
                    value={layoutUploadType}
                    onChange={e => setLayoutUploadType(e.target.value as any)}
                    style={{ width: '100%' }}
                  >
                    <option value="MASTER_PLAN">Master Plan</option>
                    <option value="SCHEME_PLAN">Scheme Plan</option>
                    <option value="SUBDIVISION_PLAN">Sub-division Plan</option>
                    <option value="FLOOR_PLAN">Floor Plan</option>
                  </select>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                    Select File (.pdf, .jpg, .jpeg, .png, .svg) *
                  </label>
                  <input
                    type="file"
                    accept=".pdf,.jpg,.jpeg,.png,.svg"
                    onChange={e => {
                      const file = e.target.files?.[0] || null;
                      setLayoutUploadFile(file);
                      if (file && (file.type.startsWith('image/') || file.name.endsWith('.svg'))) {
                        setLayoutPreviewUrl(URL.createObjectURL(file));
                      } else {
                        setLayoutPreviewUrl(null);
                      }
                    }}
                    style={{ width: '100%', padding: '0.5rem', background: 'var(--bg-surface-raised)' }}
                  />
                </div>

                {/* Preview Thumbnail */}
                {layoutPreviewUrl && (
                  <div style={{ padding: '0.5rem', background: 'var(--bg-surface-raised)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', textAlign: 'center' }}>
                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', display: 'block', marginBottom: '0.35rem' }}>File Preview</span>
                    <img
                      src={layoutPreviewUrl}
                      alt="Layout Preview"
                      style={{ maxHeight: '140px', maxWidth: '100%', objectFit: 'contain', borderRadius: '4px' }}
                    />
                  </div>
                )}

                {/* Draft vs Publish Option */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', padding: '0.65rem', background: 'var(--bg-surface-raised)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
                  <input
                    type="checkbox"
                    id="save-as-draft"
                    checked={isDraftUpload}
                    onChange={e => setIsDraftUpload(e.target.checked)}
                    style={{ width: 'auto', margin: 0, cursor: 'pointer' }}
                  />
                  <label htmlFor="save-as-draft" style={{ fontSize: '0.82rem', color: '#fff', cursor: 'pointer' }}>
                    Save as <strong>DRAFT</strong> (Saved in CRM, not visible to customers until published)
                  </label>
                </div>
              </div>
            </div>
            <div className="modal-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <button className="btn btn-secondary" onClick={() => setIsLayoutModalOpen(false)} disabled={isUploadingLayout}>
                Close
              </button>
              <button className="btn btn-primary" onClick={handleUploadLayout} disabled={isUploadingLayout || !layoutUploadFile}>
                {isUploadingLayout ? 'Uploading...' : isDraftUpload ? 'Save as Draft' : 'Publish Layout Version'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Layout Coordinate Mapper Tool */}
      {isMapperOpen && mappingProperty && (
        <LazyBoundary label="Layout Mapper">
          <LayoutMapperTool
            property={mappingProperty}
            layout={layout}
            onClose={() => setIsMapperOpen(false)}
            onSaved={async () => {
              await loadProjectInventory(selectedProjectId);
            }}
          />
        </LazyBoundary>
      )}

      {/* Project Reconfiguration Modal (e.g. PLOT -> APARTMENT) */}
      {isReconfigOpen && currentProject && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-reconfig-project-title"
          onClick={() => setIsReconfigOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '520px' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 id="modal-reconfig-project-title" style={{ fontSize: '1.2rem', color: '#fff', margin: 0 }}>
                Reconfigure Project Classification
              </h3>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <p style={{ fontSize: '0.88rem', color: 'var(--text-secondary)' }}>
                Change authoritative property model for <strong>{currentProject.name}</strong>. Existing plot data will be safely archived/superseded with a permanent audit trail.
              </p>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                  Target Project Type *
                </label>
                <select
                  value={reconfigType}
                  onChange={e => setReconfigType(e.target.value as any)}
                  style={{ width: '100%' }}
                >
                  <option value="APARTMENT">APARTMENT (Multi-Storey Residences)</option>
                  <option value="PLOT">PLOT (Plotted Residential Development)</option>
                  <option value="COMMERCIAL">COMMERCIAL (Commercial Real Estate)</option>
                </select>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>
                  Business Decision Reason *
                </label>
                <textarea
                  rows={3}
                  required
                  placeholder="e.g. Board decision to transition project into multi-storey residences..."
                  value={reconfigReason}
                  onChange={e => setReconfigReason(e.target.value)}
                  style={{ width: '100%', resize: 'none' }}
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setIsReconfigOpen(false)}>
                Cancel
              </button>
              <button className="btn btn-primary" onClick={handleReconfigureProject}>
                Confirm Reconfiguration
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Create Project Modal */}
      {isCreateProjectOpen && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-create-project-title"
          onClick={() => !isCreatingProject && setIsCreateProjectOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '540px' }} onClick={e => e.stopPropagation()}>
            <form onSubmit={handleCreateProject}>
              <div className="modal-header">
                <h3 id="modal-create-project-title" style={{ fontSize: '1.2rem', color: '#fff', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <PlusCircle size={18} color="var(--brand-gold)" /> Create New Project
                </h3>
              </div>
              <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                    Project Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Silver Springs Phase 1"
                    value={newProjectName}
                    onChange={e => setNewProjectName(e.target.value)}
                    style={{ width: '100%' }}
                  />
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                      Project Type *
                    </label>
                    <select
                      value={newProjectType}
                      onChange={e => setNewProjectType(e.target.value as any)}
                      style={{ width: '100%' }}
                    >
                      <option value="PLOT">PLOT (Plotted Land)</option>
                      <option value="APARTMENT">APARTMENT (Residences)</option>
                      <option value="COMMERCIAL">COMMERCIAL</option>
                    </select>
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                      Status
                    </label>
                    <select
                      value={newProjectStatus}
                      onChange={e => setNewProjectStatus(e.target.value)}
                      style={{ width: '100%' }}
                    >
                      <option value="ACTIVE">ACTIVE</option>
                      <option value="COMING_SOON">COMING_SOON</option>
                      <option value="INVENTORY_PENDING">INVENTORY_PENDING</option>
                    </select>
                  </div>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                      Location / Neighborhood *
                    </label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. Mogappair West"
                      value={newProjectLocation}
                      onChange={e => setNewProjectLocation(e.target.value)}
                      style={{ width: '100%' }}
                    />
                  </div>

                  <div>
                    <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                      City
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Chennai"
                      value={newProjectCity}
                      onChange={e => setNewProjectCity(e.target.value)}
                      style={{ width: '100%' }}
                    />
                  </div>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.35rem', fontWeight: 600 }}>
                    Description
                  </label>
                  <textarea
                    rows={2}
                    placeholder="Short description of the community..."
                    value={newProjectDescription}
                    onChange={e => setNewProjectDescription(e.target.value)}
                    style={{ width: '100%', resize: 'none' }}
                  />
                </div>
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={() => setIsCreateProjectOpen(false)} disabled={isCreatingProject}>
                  Cancel
                </button>
                <button type="submit" className="btn btn-primary" disabled={isCreatingProject}>
                  {isCreatingProject ? 'Creating...' : 'Save & Register Project'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Project Confirmation Modal */}
      {isDeleteProjectOpen && currentProject && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-delete-project-title"
          onClick={() => !isDeletingProject && setIsDeleteProjectOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '480px' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 id="modal-delete-project-title" style={{ fontSize: '1.15rem', color: '#ef4444', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                <AlertTriangle size={20} /> Delete Project Confirmation
              </h3>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <p style={{ color: '#fff', fontSize: '1rem', fontWeight: 600, margin: 0 }}>
                Are you sure you want to delete "{currentProject.name}"?
              </p>

              <div style={{ background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.4rem', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                <div>• <strong>Inventory:</strong> {currentProject.stats.total_inventory} properties</div>
                <div>• <strong>Layouts:</strong> {layout ? 1 : 0} published layout</div>
                <div>• <strong>Location:</strong> {currentProject.location}, {currentProject.city}</div>
              </div>

              <p style={{ color: '#ef4444', fontSize: '0.82rem', lineHeight: 1.5, margin: 0 }}>
                ⚠️ This action cannot be undone. All associated inventory, layout mappings, and change logs for this project will be permanently removed.
              </p>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setIsDeleteProjectOpen(false)} disabled={isDeletingProject}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                style={{ background: '#dc2626', borderColor: '#b91c1c' }}
                onClick={handleDeleteProject}
                disabled={isDeletingProject}
              >
                {isDeletingProject ? 'Deleting...' : 'Permanently Delete Project'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clear Project Inventory Modal (Phase 10 & 11) */}
      {isClearInventoryOpen && currentProject && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-clear-inventory-title"
          onClick={() => !isClearingInventory && setIsClearInventoryOpen(false)}
        >
          <div className="modal-content" style={{ maxWidth: '520px', border: '1px solid rgba(245, 158, 11, 0.4)' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header" style={{ background: 'rgba(245, 158, 11, 0.1)', borderBottom: '1px solid rgba(245, 158, 11, 0.25)' }}>
              <h3 id="modal-clear-inventory-title" style={{ fontSize: '1.15rem', color: '#f59e0b', margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700 }}>
                <AlertTriangle size={20} /> Clear Project Inventory: {currentProject.name}
              </h3>
            </div>
            <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
              <p style={{ color: '#fff', fontSize: '0.95rem', fontWeight: 600, margin: 0, lineHeight: 1.5 }}>
                This will remove all property inventory units for <strong>{currentProject.name}</strong> to allow a fresh Excel import or inventory replacement.
              </p>

              <div style={{ background: 'rgba(245, 158, 11, 0.08)', padding: '1rem', borderRadius: 'var(--radius-sm)', border: '1px solid rgba(245, 158, 11, 0.25)', fontSize: '0.85rem', color: '#fde68a', lineHeight: 1.6 }}>
                <div>• <strong>{currentProject.stats.total_inventory} inventory units</strong> will be cleared from this project.</div>
                <div>• <strong>Project record and CAD layouts will remain intact.</strong></div>
                <div>• All <strong>other {projects.length - 1} projects</strong> will remain completely untouched.</div>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '0.5rem', fontWeight: 600 }}>
                  To confirm, type <span style={{ color: '#f59e0b', fontWeight: 800, userSelect: 'all' }}>CLEAR {currentProject.name.toUpperCase().trim()} INVENTORY</span> below:
                </label>
                <input
                  type="text"
                  value={clearInventoryInput}
                  onChange={e => setClearInventoryInput(e.target.value)}
                  placeholder={`Type CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY`}
                  style={{
                    width: '100%',
                    padding: '0.75rem 1rem',
                    background: 'var(--bg-surface-raised)',
                    border: '1px solid ' + (clearInventoryInput.trim().toUpperCase() === `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY` ? '#f59e0b' : 'var(--border-medium)'),
                    borderRadius: 'var(--radius-sm)',
                    color: '#fff',
                    fontWeight: 700,
                    letterSpacing: '0.04em'
                  }}
                  autoFocus
                />
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setIsClearInventoryOpen(false)} disabled={isClearingInventory}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                style={{
                  background: clearInventoryInput.trim().toUpperCase() === `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY` ? '#d97706' : 'rgba(217, 119, 6, 0.4)',
                  borderColor: clearInventoryInput.trim().toUpperCase() === `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY` ? '#b45309' : 'transparent',
                  cursor: clearInventoryInput.trim().toUpperCase() === `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY` && !isClearingInventory ? 'pointer' : 'not-allowed'
                }}
                onClick={handleClearProjectInventory}
                disabled={clearInventoryInput.trim().toUpperCase() !== `CLEAR ${currentProject.name.toUpperCase().trim()} INVENTORY` || isClearingInventory}
              >
                {isClearingInventory ? 'Clearing Inventory...' : 'Confirm Clear Project Inventory'}
              </button>
            </div>
          </div>
        </div>
      )}

    </>
  );
};
