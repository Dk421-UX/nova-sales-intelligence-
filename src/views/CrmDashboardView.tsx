import React, { useState, useEffect, useRef } from 'react';
import { Project, Property, Building, LayoutPlan, OrganizationSummary } from '../types/models.ts';
import { api } from '../services/api.ts';
import { InventoryTable } from '../components/CRM/InventoryTable.tsx';
import { PropertyEditModal } from '../components/CRM/PropertyEditModal.tsx';
import { ExcelImportWizard } from '../components/CRM/ExcelImportWizard.tsx';
import { UniversalIngestionWorkspace } from '../components/CRM/UniversalIngestionWorkspace.tsx';
import { CustomerMasterWorkspace } from '../components/CRM/CustomerMasterWorkspace.tsx';
import { CustomerRetentionWorkspace } from '../components/CRM/CustomerRetentionWorkspace.tsx';
import { BusinessIntelligenceWorkspace } from '../components/CRM/BusinessIntelligenceWorkspace.tsx';
import { AiBusinessIntelligenceWorkspace } from '../components/CRM/AiBusinessIntelligenceWorkspace.tsx';
import { TenantPlotExplorerWorkspace } from '../components/CRM/TenantPlotExplorerWorkspace.tsx';
import { CommunicationsWorkspace } from '../components/CRM/CommunicationsWorkspace.tsx';
import { RecordQualityWorkspace } from '../components/CRM/RecordQualityWorkspace.tsx';
import { TeamSettingsWorkspace } from '../components/CRM/TeamSettingsWorkspace.tsx';
import { LayoutMapperTool } from '../components/CRM/LayoutMapperTool.tsx';
import { PublishBar } from '../components/CRM/PublishBar.tsx';
import { AuditLogViewer } from '../components/CRM/AuditLogViewer.tsx';
import { NovaLogo } from '../components/NovaLogo.tsx';
import { WorkspaceSectionKey } from '../utils/appRouter.ts';
import { Layers, Building as BuildingIcon, FileSpreadsheet, RefreshCw, LogOut, CheckCircle2, AlertTriangle, ShieldCheck, Settings, PlusCircle, Trash2, ArrowLeft, ChevronRight } from 'lucide-react';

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
  const loadEpochRef = useRef(0);

  useEffect(() => {
    void initializeWorkspace();
  }, []);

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
      setCompanyLogoUrl(null);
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
    return () => { active = false; };
  }, [selectedOrganizationId]);

  useEffect(() => {
    if (selectedProjectId && projects.some(p => p.id === selectedProjectId)) {
      void loadProjectInventory(selectedProjectId, loadEpochRef.current);
    }
  }, [selectedProjectId, projects]);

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
    try {
      const res = await api.getWorkspaceAnalytics();
      if (epoch !== loadEpochRef.current) return;
      setWorkspaceAnalytics(res.analytics || null);
      setAnalyticsWarning(null);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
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
        api.getCrmProperties({ projectId: projId, includeSuperseded: true }).catch(err => {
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

  const handleSaveProperty = async (data: any, isDraft: boolean) => {
    if (editingProperty) {
      await api.updateProperty(editingProperty.id, data, isDraft);
    } else {
      await api.createProperty(data);
    }
    await loadProjectInventory(selectedProjectId);
  };

  const handleArchiveProperty = async (propertyId: string) => {
    try {
      await api.archiveProperty(propertyId, 'Archived by CRM staff');
      await loadProjectInventory(selectedProjectId);
    } catch (err: any) {
      alert(err.message || 'Failed to archive property.');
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
      await loadProjects();
      await loadProjectInventory(currentProject.id);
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2rem', paddingBottom: '4rem' }}>
      {/* Draft Publishing Sticky Bar */}
      <PublishBar
        draftCount={draftCount}
        onPublish={handlePublishAllDrafts}
        onDiscard={handleDiscardAllDrafts}
      />

      {/* CRM Navigation & Project Switcher Bar */}
      <div style={{ background: 'var(--bg-surface)', borderBottom: '1px solid var(--border-subtle)', padding: '1.5rem 0' }}>
        <div className="max-w-7xl">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '1.25rem', flexWrap: 'wrap' }}>
              {companyLogoUrl ? (
                <img
                  src={companyLogoUrl}
                  alt={organizations.find(o => o.organizationId === selectedOrganizationId)?.displayName || 'Company Logo'}
                  style={{ height: 38, width: 38, objectFit: 'contain', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(148,163,184,0.25)', padding: 3 }}
                />
              ) : (organizations.find(o => o.organizationId === selectedOrganizationId)?.slug === 'nova' || organizations.length === 0) ? (
                <NovaLogo height={34} showSubtitle={false} />
              ) : (
                <div style={{ padding: '0.45rem 0.75rem', borderRadius: 8, background: '#1e293b', border: '1px solid rgba(56,189,248,0.35)', color: '#7dd3fc', fontWeight: 700, fontSize: '0.85rem' }}>
                  {(organizations.find(o => o.organizationId === selectedOrganizationId)?.displayName || 'C').slice(0, 2).toUpperCase()}
                </div>
              )}

              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    {workspaceConfig?.applicationProfile?.plotExplorerEnabled
                      ? workspaceConfig.applicationProfile.applicationName
                      : 'Company Workspace'}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem', fontSize: '0.7rem', color: '#94a3b8', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.1)' }}>
                    <img src="/viyaan-ai-logo.png" alt="Viyaan AI" style={{ height: 13, width: 'auto', borderRadius: 2 }} />
                    Powered by Viyaan AI
                  </span>
                </div>
                <h1 style={{ fontSize: '1.45rem', color: '#fff', margin: 0 }}>
                  {organizations.find(o => o.organizationId === selectedOrganizationId)?.displayName || 'Company Workspace'}
                </h1>
              </div>

              {onOpenWorkspaceSelector && (
                <button className="btn btn-secondary btn-sm" onClick={onOpenWorkspaceSelector}>
                  Workspaces
                </button>
              )}
              {onOpenPublicShowcase && workspaceConfig?.settings?.publicCatalogEnabled !== false && (
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => onOpenPublicShowcase(organizations.find(o => o.organizationId === selectedOrganizationId)?.slug || 'nova')}
                >
                  Public Storefront
                </button>
              )}

              {organizations.length > 0 && (
                <select
                  aria-label="Workspace Organization"
                  value={selectedOrganizationId}
                  onChange={e => handleOrganizationChange(e.target.value)}
                  style={{
                    padding: '0.65rem 1rem',
                    fontSize: '0.88rem',
                    fontWeight: 600,
                    background: 'var(--bg-surface-raised)',
                    borderColor: 'var(--border-medium)',
                    color: '#fff'
                  }}
                >
                  {organizations.map(org => (
                    <option key={org.organizationId} value={org.organizationId}>
                      {org.displayName} ({org.roleKeys.join(', ') || 'MEMBER'})
                    </option>
                  ))}
                </select>
              )}

              {permissionError && (
                <div style={{ color: '#f87171', fontSize: '0.85rem', fontWeight: 600 }}>
                  {permissionError}
                </div>
              )}

              {/* Project Switcher Dropdown & Add Button */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                {projects.length > 0 ? (
                  <select
                    aria-label="Active Project"
                    value={selectedProjectId}
                    onChange={e => handleProjectSelect(e.target.value)}
                    style={{
                      padding: '0.65rem 1.25rem',
                      fontSize: '0.95rem',
                      fontWeight: 600,
                      background: 'var(--bg-surface-raised)',
                      borderColor: 'var(--border-medium)',
                      color: '#fff'
                    }}
                  >
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.project_type}) • {p.city}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: '0.84rem', color: 'var(--text-muted)', padding: '0.45rem 0.75rem', background: 'var(--bg-surface-raised)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
                    No projects yet in this workspace
                  </span>
                )}

                <button
                  className="btn btn-outline-gold btn-sm"
                  onClick={() => setIsCreateProjectOpen(true)}
                  style={{ display: 'flex', alignItems: 'center', gap: '0.35rem', whiteSpace: 'nowrap' }}
                  title="Create New Project"
                >
                  <PlusCircle size={15} /> + Create Project
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
              {currentProject && (
                <>
                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => setIsImportWizardOpen(true)}
                  >
                    <FileSpreadsheet size={15} /> Import Excel
                  </button>

                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setLayoutUploadName(`${currentProject.name} Official Layout`);
                      setIsLayoutModalOpen(true);
                    }}
                  >
                    <Layers size={15} /> Upload Layout
                  </button>

                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setReconfigType(currentProject.project_type === 'PLOT' ? 'APARTMENT' : 'PLOT');
                      setIsReconfigOpen(true);
                    }}
                    title="Reconfigure Project Type (e.g. PLOT -> APARTMENT)"
                  >
                    <Settings size={15} /> Project Settings
                  </button>

                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      setClearInventoryInput('');
                      setIsClearInventoryOpen(true);
                    }}
                    style={{ color: '#f59e0b', borderColor: 'rgba(245, 158, 11, 0.35)' }}
                    title={`Clear/Replace Inventory for ${currentProject.name}`}
                  >
                    <Trash2 size={15} /> Clear Inventory
                  </button>

                  <button 
                    className="btn btn-secondary btn-sm"
                    onClick={() => setIsDeleteProjectOpen(true)}
                    style={{ color: '#ef4444' }}
                    title="Delete Current Project"
                  >
                    <Trash2 size={15} /> Delete Project
                  </button>
                </>
              )}

              <button 
                className="btn btn-secondary btn-sm"
                onClick={onLogout}
                style={{ color: 'var(--text-secondary)' }}
              >
                <LogOut size={15} /> Logout
              </button>
            </div>
          </div>

          {/* Quick Metrics Bar */}
          {currentProject && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '1rem', marginTop: '1.5rem' }}>
            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Project Type</div>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--brand-gold)' }}>{currentProject.project_type}</div>
            </div>

            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Available Units</div>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--status-available)' }}>{currentProject.stats.available}</div>
            </div>

            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Booked / Registered</div>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--status-booked)' }}>{currentProject.stats.booked + currentProject.stats.registered}</div>
            </div>

            <div style={{ background: 'var(--bg-surface-raised)', padding: '0.85rem 1rem', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', textTransform: 'uppercase' }}>Total Inventory Records</div>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#fff' }}>{currentProject.stats.total_inventory}</div>
            </div>
          </div>
          )}
        </div>
      </div>

      {/* Main CRM Content Area */}
      <div className="max-w-7xl" style={{ width: '100%' }}>
        {/* Breadcrumb & Back Navigation Bar */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.85rem', padding: '0.55rem 0.85rem', background: 'var(--bg-surface)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            {onOpenWorkspaceSelector && (
              <>
                <button
                  type="button"
                  onClick={onOpenWorkspaceSelector}
                  style={{ background: 'none', border: 'none', padding: 0, color: 'var(--brand-gold)', cursor: 'pointer', fontWeight: 600, fontSize: '0.82rem' }}
                >
                  Workspaces
                </button>
                <ChevronRight size={14} />
              </>
            )}
            <button
              type="button"
              onClick={() => handleTabChange('OVERVIEW')}
              style={{ background: 'none', border: 'none', padding: 0, color: '#fff', cursor: 'pointer', fontWeight: 600, fontSize: '0.82rem' }}
            >
              {organizations.find(o => o.organizationId === selectedOrganizationId)?.displayName || 'Company Workspace'}
            </button>
            {activeTab !== 'OVERVIEW' && (
              <>
                <ChevronRight size={14} />
                <span style={{ color: 'var(--brand-gold)', fontWeight: 600 }}>
                  {activeTab.replace('_', ' ')}
                </span>
              </>
            )}
            {(activeTab === 'INVENTORY' || activeTab === 'HEALTH') && currentProject && (
              <>
                <ChevronRight size={14} />
                <span style={{ color: 'var(--text-secondary)' }}>{currentProject.name}</span>
              </>
            )}
          </div>

          {activeTab !== 'OVERVIEW' && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (window.history.length > 1) {
                  window.history.back();
                } else {
                  handleTabChange('OVERVIEW');
                }
              }}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem' }}
            >
              <ArrowLeft size={14} /> Back
            </button>
          )}
        </div>

        {/* Navigation Tabs */}
        <div style={{ display: 'flex', gap: '0.45rem', marginBottom: '1.5rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.6rem', flexWrap: 'wrap' }}>
          {[
            { key: 'OVERVIEW', label: 'Overview' },
            ...(workspaceConfig?.applicationProfile?.plotExplorerEnabled
              ? [{ key: 'PLOT_EXPLORER', label: workspaceConfig.applicationProfile.isNovaTenant ? 'NOVA Plot Explorer' : 'Plot Explorer' }]
              : []),
            { key: 'COMMUNICATIONS', label: 'Communications' },
            { key: 'AI_BI', label: 'Ask Your Business' },
            { key: 'INTELLIGENCE', label: 'Business Intelligence' },
            { key: 'RETENTION', label: 'Customer Insights' },
            { key: 'CUSTOMERS', label: `Customer Directory (${workspaceAnalytics?.total_customers ?? 0})` },
            { key: 'QUALITY', label: 'Record Quality' },
            { key: 'INGESTION', label: 'Data Ingestion & Records' },
            { key: 'PURCHASES', label: `Purchases (${workspaceAnalytics?.total_purchases ?? 0})` },
            { key: 'INVENTORY', label: `Inventory (${properties.length})` },
            { key: 'HEALTH', label: `Project Health (${projectHealth ? `${projectHealth.readinessScore}%` : '—'})` },
            { key: 'TEAM', label: 'Team Access' },
            { key: 'SETTINGS', label: 'Company Settings' },
            { key: 'AUDIT', label: 'Activity History' },
          ].map(t => (
            <button
              key={t.key}
              className={`btn btn-sm ${activeTab === t.key ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => handleTabChange(t.key as WorkspaceSectionKey)}
            >
              {t.label}
            </button>
          ))}
        </div>

        {isSwitchingOrg && (
          <div style={{ padding: '0.65rem 1rem', marginBottom: '1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(212, 175, 55, 0.12)', border: '1px solid rgba(212, 175, 55, 0.3)', color: 'var(--brand-gold)', fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <RefreshCw size={14} className="animate-spin" /> Switching organization workspace...
          </div>
        )}

        {analyticsWarning && (
          <div style={{ padding: '0.6rem 0.9rem', marginBottom: '1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.3)', color: '#fbbf24', fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
            <span>{analyticsWarning}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadAnalytics()}>Retry Analytics</button>
          </div>
        )}

        {activeTab === 'OVERVIEW' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
            {projects.length === 0 && (
              <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(212, 175, 55, 0.35)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
                  <div>
                    <h4 style={{ margin: '0 0 0.3rem', color: '#fff' }}>Welcome to your private company workspace</h4>
                    <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                      No projects have been created in this organization yet. Follow these steps to configure your workspace and load real business data.
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <button className="btn btn-primary btn-sm" onClick={() => setIsCreateProjectOpen(true)}>
                      + Create First Project
                    </button>
                    <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('INGESTION')}>
                      Import Business Records
                    </button>
                  </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.75rem' }}>
                  <button type="button" onClick={() => handleTabChange('SETTINGS')} style={{ textAlign: 'left', padding: '0.75rem 0.9rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', color: '#e2e8f0', cursor: 'pointer' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-gold)' }}>STEP 1 · BRANDING &amp; MODULES</div>
                    <div style={{ fontSize: '0.84rem', fontWeight: 600, marginTop: 2 }}>Review Company Settings</div>
                  </button>
                  <button type="button" onClick={() => handleTabChange('INGESTION')} style={{ textAlign: 'left', padding: '0.75rem 0.9rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', color: '#e2e8f0', cursor: 'pointer' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-gold)' }}>STEP 2 · BUSINESS DATA</div>
                    <div style={{ fontSize: '0.84rem', fontWeight: 600, marginTop: 2 }}>Import Excel / CSV Spreadsheets</div>
                  </button>
                  <button type="button" onClick={() => handleTabChange('TEAM')} style={{ textAlign: 'left', padding: '0.75rem 0.9rem', borderRadius: 8, background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', color: '#e2e8f0', cursor: 'pointer' }}>
                    <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--brand-gold)' }}>STEP 3 · TEAM ACCESS</div>
                    <div style={{ fontSize: '0.84rem', fontWeight: 600, marginTop: 2 }}>Invite Employees &amp; Assign Roles</div>
                  </button>
                </div>
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(185px, 1fr))', gap: '0.85rem' }}>
              {[
                { label: 'Total Customers', value: workspaceAnalytics?.total_customers ?? 0 },
                { label: 'Customer Contacts', value: workspaceAnalytics?.total_contacts ?? 0 },
                { label: 'Purchase Records', value: workspaceAnalytics?.total_purchases ?? 0 },
                { label: 'Recorded Purchase Value', value: workspaceAnalytics?.total_purchase_value ? `₹${Number(workspaceAnalytics.total_purchase_value).toLocaleString()}` : '₹0' },
                { label: 'Projects', value: workspaceAnalytics?.total_projects ?? projects.length },
                { label: 'Active Inventory', value: workspaceAnalytics?.total_properties ?? properties.length },
                { label: 'Completed Imports', value: workspaceAnalytics?.completed_imports ?? 0 },
                { label: 'Connected Record Suggestions', value: workspaceAnalytics?.suggested_relationships ?? 0 },
              ].map(card => (
                <div key={card.label} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem 1.15rem' }}>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginBottom: '0.3rem' }}>{card.label}</div>
                  <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#fff' }}>{card.value}</div>
                </div>
              ))}
            </div>

            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
              <div>
                <h4 style={{ margin: '0 0 0.25rem', color: '#fff' }}>Quick Actions</h4>
                <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>
                  Import business spreadsheets, review duplicate customers, inspect customer profiles, or invite team members to this company workspace.
                </div>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {workspaceConfig?.applicationProfile?.plotExplorerEnabled && (
                  <button className="btn btn-outline-gold btn-sm" onClick={() => handleTabChange('PLOT_EXPLORER')}>
                    {workspaceConfig.applicationProfile.isNovaTenant ? 'Open NOVA Plot Explorer' : 'Open Plot Explorer'}
                  </button>
                )}
                <button className="btn btn-primary btn-sm" onClick={() => handleTabChange('AI_BI')}>Ask Your Business</button>
                <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('COMMUNICATIONS')}>Communications Centre</button>
                <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('INTELLIGENCE')}>Open Opportunity Centre</button>
                <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('RETENTION')}>Open Customer Insights</button>
                <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('QUALITY')}>Review Record Quality</button>
                <button className="btn btn-secondary btn-sm" onClick={() => handleTabChange('CUSTOMERS')}>Open Customer Directory</button>
              </div>
            </div>
          </div>
        ) : activeTab === 'PLOT_EXPLORER' ? (
          <TenantPlotExplorerWorkspace
            key={`explorer-${selectedOrganizationId}`}
            applicationName={workspaceConfig?.applicationProfile?.applicationName || 'Plot Explorer'}
            organizationDisplayName={organizations.find(o => o.organizationId === selectedOrganizationId)?.displayName || 'Company Workspace'}
            projects={projects}
            currentProject={currentProject}
            properties={properties}
            layout={layout}
            buildings={buildings}
            publicStorefrontSlug={organizations.find(o => o.organizationId === selectedOrganizationId)?.slug}
            publicStorefrontEnabled={workspaceConfig?.settings?.publicCatalogEnabled !== false}
            onSelectProject={handleProjectSelect}
            onOpenCreateProject={() => setIsCreateProjectOpen(true)}
            onOpenInventoryManagement={() => handleTabChange('INVENTORY')}
            onOpenLayoutManager={() => {
              if (currentProject) {
                setLayoutUploadName(`${currentProject.name} Official Layout`);
                setIsLayoutModalOpen(true);
              }
            }}
            onOpenPublicStorefront={onOpenPublicShowcase}
          />
        ) : activeTab === 'COMMUNICATIONS' ? (
          <CommunicationsWorkspace key={`comm-${selectedOrganizationId}`} organizationId={selectedOrganizationId} projects={projects} />
        ) : activeTab === 'AI_BI' ? (
          <AiBusinessIntelligenceWorkspace
            key={`aibi-${selectedOrganizationId}`}
            organizationId={selectedOrganizationId}
            projects={projects}
          />
        ) : activeTab === 'INTELLIGENCE' ? (
          <BusinessIntelligenceWorkspace key={`intel-${selectedOrganizationId}`} />
        ) : activeTab === 'RETENTION' ? (
          <CustomerRetentionWorkspace key={`ret-${selectedOrganizationId}`} organizationId={selectedOrganizationId} />
        ) : activeTab === 'QUALITY' ? (
          <RecordQualityWorkspace key={`qual-${selectedOrganizationId}`} />
        ) : activeTab === 'CUSTOMERS' ? (
          <CustomerMasterWorkspace key={`cust-${selectedOrganizationId}`} organizationId={selectedOrganizationId} projects={projects} initialSubTab="CUSTOMERS" />
        ) : activeTab === 'PURCHASES' ? (
          <CustomerMasterWorkspace key={`purch-${selectedOrganizationId}`} organizationId={selectedOrganizationId} projects={projects} initialSubTab="PURCHASES" />
        ) : activeTab === 'TEAM' ? (
          <TeamSettingsWorkspace key={`team-${selectedOrganizationId}`} organizationId={selectedOrganizationId} initialView="TEAM" onConfigUpdated={initializeWorkspace} />
        ) : activeTab === 'SETTINGS' ? (
          <TeamSettingsWorkspace key={`set-${selectedOrganizationId}`} organizationId={selectedOrganizationId} initialView="SETTINGS" onConfigUpdated={initializeWorkspace} />
        ) : activeTab === 'INVENTORY' ? (
          currentProject ? (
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
              onOpenMapper={p => {
                setMappingProperty(p);
                setIsMapperOpen(true);
              }}
            />
          ) : (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.5rem', color: 'var(--text-muted)' }}>
              No projects created in this organization yet. Create a project above or import a Projects / Properties dataset in Data Intelligence.
            </div>
          )
        ) : activeTab === 'INGESTION' ? (
          <UniversalIngestionWorkspace
            key={`ing-${selectedOrganizationId}`}
            organizationId={selectedOrganizationId}
            projects={projects}
            currentProjectId={currentProject?.id || ''}
            onDataChanged={async () => {
              await Promise.all([loadProjects(), loadAnalytics()]);
              if (selectedProjectId) {
                await loadProjectInventory(selectedProjectId);
              }
            }}
          />
        ) : activeTab === 'HEALTH' ? (
          currentProject ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
            {/* Deterministic Readiness Gauge Card */}
            <div style={{ background: 'var(--bg-surface)', padding: '1.75rem', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-medium)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.5rem' }}>
                <div>
                  <span style={{ fontSize: '0.75rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    Deterministic Quality Standard
                  </span>
                  <h3 style={{ fontSize: '1.4rem', color: '#fff', margin: '0.25rem 0 0' }}>
                    {currentProject.name} • Readiness Assessment
                  </h3>
                </div>

                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '2rem', fontWeight: 800, color: projectHealth?.readinessScore >= 90 ? 'var(--status-available)' : (projectHealth?.readinessScore >= 60 ? 'var(--brand-gold)' : '#ef4444') }}>
                    {projectHealth?.readinessScore ?? 100}%
                  </div>
                  <span className={`badge ${projectHealth?.readinessStatus === 'READY' ? 'badge-available' : (projectHealth?.readinessStatus === 'NEEDS_ATTENTION' ? 'badge-draft' : 'badge-sold')}`}>
                    {projectHealth?.readinessStatus ?? 'READY'}
                  </span>
                </div>
              </div>

              {/* Checklist */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem', background: 'var(--bg-surface-raised)', padding: '1.25rem', borderRadius: 'var(--radius-sm)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                  <CheckCircle2 size={18} color={projectHealth?.checklist?.projectInfo ? 'var(--status-available)' : '#ef4444'} />
                  <div>
                    <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fff' }}>Master Metadata</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Name, Location, Highlights</div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                  <CheckCircle2 size={18} color={projectHealth?.checklist?.layoutPublished ? 'var(--status-available)' : '#ef4444'} />
                  <div>
                    <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fff' }}>Official CAD Layout</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{projectHealth?.layoutStatus}</div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                  <CheckCircle2 size={18} color={projectHealth?.checklist?.layoutAnalysisVerified ? 'var(--status-available)' : 'var(--brand-gold)' } />
                  <div>
                    <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fff' }}>Layout Intelligence</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{projectHealth?.layoutAnalysisStatus}</div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                  <CheckCircle2 size={18} color={projectHealth?.checklist?.cleanDataQuality ? 'var(--status-available)' : '#ef4444'} />
                  <div>
                    <div style={{ fontSize: '0.85rem', fontWeight: 600, color: '#fff' }}>Clean Data Quality</div>
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>0 Duplicates • 0 Missing Extents</div>
                  </div>
                </div>
              </div>
            </div>

            {/* Layout Intelligence Observations Card */}
            {layoutAnalysis && (
              <div style={{ background: 'var(--bg-surface)', padding: '1.75rem', borderRadius: 'var(--radius-md)', border: '1px solid var(--border-subtle)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
                  <div>
                    <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
                      Official Visual Grounding
                    </span>
                    <h4 style={{ fontSize: '1.15rem', color: '#fff', margin: 0 }}>
                      Layout Intelligence Observations ({layoutAnalysis.projectName})
                    </h4>
                  </div>
                  <span className="badge badge-available" style={{ fontSize: '0.72rem' }}>
                    Confidence: {(layoutAnalysis.confidence?.overall * 100).toFixed(0)}%
                  </span>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '1.25rem' }}>
                  <div style={{ background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.5rem' }}>
                      Roads & Corridors ({layoutAnalysis.roads?.length || 0})
                    </div>
                    <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                      {layoutAnalysis.roads?.map((r: string, idx: number) => <li key={idx}>{r}</li>)}
                    </ul>
                  </div>

                  <div style={{ background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.5rem' }}>
                      Parks & OSR Reserves ({layoutAnalysis.parks?.length || 0})
                    </div>
                    <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                      {layoutAnalysis.parks?.map((p: string, idx: number) => <li key={idx}>{p}</li>)}
                    </ul>
                  </div>

                  <div style={{ background: 'var(--bg-surface-raised)', padding: '1rem', borderRadius: 'var(--radius-sm)' }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--brand-gold)', marginBottom: '0.5rem' }}>
                      Approved Utilities & Infrastructure
                    </div>
                    <ul style={{ margin: 0, paddingLeft: '1.2rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                      {layoutAnalysis.amenities?.map((a: string, idx: number) => <li key={idx}>{a}</li>)}
                    </ul>
                  </div>
                </div>
              </div>
            )}
          </div>
          ) : (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.5rem', color: 'var(--text-muted)' }}>
              No projects exist in this organization yet. Create a project to inspect Project Health readiness metrics.
            </div>
          )
        ) : (
          <AuditLogViewer key={`audit-${selectedOrganizationId}`} projectId={currentProject?.id} />
        )}
      </div>

      {/* Edit Property Modal */}
      {isEditModalOpen && currentProject && (
        <PropertyEditModal
          property={editingProperty}
          project={currentProject}
          buildings={buildings}
          onClose={() => setIsEditModalOpen(false)}
          onSave={handleSaveProperty}
        />
      )}

      {/* Excel Import Wizard */}
      {isImportWizardOpen && currentProject && (
        <ExcelImportWizard
          project={currentProject}
          onClose={() => setIsImportWizardOpen(false)}
          onImportComplete={async () => {
            await loadProjects();
            await loadProjectInventory(selectedProjectId);
          }}
        />
      )}

      {/* Layout Upload & Lifecycle Management Modal */}
      {isLayoutModalOpen && currentProject && (
        <div className="modal-overlay" onClick={() => setIsLayoutModalOpen(false)}>
          <div className="modal-content" style={{ maxWidth: '640px', maxHeight: '90vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ fontSize: '1.2rem', color: '#fff', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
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
        <LayoutMapperTool
          property={mappingProperty}
          layout={layout}
          onClose={() => setIsMapperOpen(false)}
          onSaved={async () => {
            await loadProjectInventory(selectedProjectId);
          }}
        />
      )}

      {/* Project Reconfiguration Modal (e.g. PLOT -> APARTMENT) */}
      {isReconfigOpen && currentProject && (
        <div className="modal-overlay" onClick={() => setIsReconfigOpen(false)}>
          <div className="modal-content" style={{ maxWidth: '520px' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ fontSize: '1.2rem', color: '#fff', margin: 0 }}>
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
                  placeholder="e.g. Nova company board decision to construct multi-storey apartments..."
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
        <div className="modal-overlay" onClick={() => setIsCreateProjectOpen(false)}>
          <div className="modal-content" style={{ maxWidth: '540px' }} onClick={e => e.stopPropagation()}>
            <form onSubmit={handleCreateProject}>
              <div className="modal-header">
                <h3 style={{ fontSize: '1.2rem', color: '#fff', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
                  <PlusCircle size={18} color="var(--brand-gold)" /> + Create New Project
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
                    placeholder="e.g. Nova Silver Springs"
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
        <div className="modal-overlay" onClick={() => setIsDeleteProjectOpen(false)}>
          <div className="modal-content" style={{ maxWidth: '480px' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3 style={{ fontSize: '1.15rem', color: '#ef4444', margin: 0, display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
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
        <div className="modal-overlay" onClick={() => setIsClearInventoryOpen(false)}>
          <div className="modal-content" style={{ maxWidth: '520px', border: '1px solid rgba(245, 158, 11, 0.4)' }} onClick={e => e.stopPropagation()}>
            <div className="modal-header" style={{ background: 'rgba(245, 158, 11, 0.1)', borderBottom: '1px solid rgba(245, 158, 11, 0.25)' }}>
              <h3 style={{ fontSize: '1.15rem', color: '#f59e0b', margin: 0, display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 700 }}>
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

    </div>
  );
};
