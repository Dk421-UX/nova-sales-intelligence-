import React, { useEffect, useState } from 'react';
import { Database, History, ShieldCheck, UploadCloud, Wand2 } from 'lucide-react';
import { Project } from '../../types/models.ts';
import { GuidedDataHubWizard } from './GuidedDataHubWizard.tsx';
import { DataTransformStudioPanel } from './DataTransformStudioPanel.tsx';
import { DataHubHistoryPanel } from './DataHubHistoryPanel.tsx';
import { RecordQualityWorkspace } from './RecordQualityWorkspace.tsx';
import { UniversalIngestionWorkspace } from './UniversalIngestionWorkspace.tsx';

export type DataHubTab = 'IMPORT' | 'TRANSFORM' | 'QUALITY' | 'HISTORY' | 'ADVANCED';

interface DataHubShellWorkspaceProps {
  organizationId: string;
  projects: Project[];
  currentProjectId: string;
  initialTab?: DataHubTab;
  propertiesEnabled?: boolean;
  isAdmin?: boolean;
  onDataChanged: () => void | Promise<void>;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }
  ) => void;
}

export const DataHubShellWorkspace: React.FC<DataHubShellWorkspaceProps> = ({
  organizationId,
  projects,
  currentProjectId,
  initialTab = 'IMPORT',
  propertiesEnabled = false,
  isAdmin = true,
  onDataChanged,
  onAskAi,
}) => {
  const [tab, setTab] = useState<DataHubTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Data Hub Sections">
        {[
          { key: 'IMPORT' as DataHubTab, label: 'Guided Import', icon: UploadCloud },
          { key: 'TRANSFORM' as DataHubTab, label: 'Transform Studio', icon: Wand2 },
          { key: 'QUALITY' as DataHubTab, label: 'Duplicates & Conflicts', icon: ShieldCheck },
          { key: 'HISTORY' as DataHubTab, label: 'Import Manager & History', icon: History },
          ...(isAdmin ? [{ key: 'ADVANCED' as DataHubTab, label: 'Advanced Catalog', icon: Database }] : []),
        ].map(t => {
          const Icon = t.icon;
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              className={`btn btn-sm ${active ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setTab(t.key)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
            >
              <Icon size={14} /> {t.label}
            </button>
          );
        })}
      </div>

      {tab === 'IMPORT' && (
        <GuidedDataHubWizard
          key={`dh-wiz-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          currentProjectId={currentProjectId}
          propertiesEnabled={propertiesEnabled}
          onDataChanged={onDataChanged}
          onOpenDuplicatesReview={() => setTab('QUALITY')}
          onOpenHistoryTab={() => setTab('HISTORY')}
          onAskAi={onAskAi}
        />
      )}

      {tab === 'TRANSFORM' && <DataTransformStudioPanel key={`dh-tr-${organizationId}`} organizationId={organizationId} />}

      {tab === 'QUALITY' && <RecordQualityWorkspace key={`dh-qual-${organizationId}`} />}

      {tab === 'HISTORY' && (
        <DataHubHistoryPanel
          key={`dh-hist-${organizationId}`}
          organizationId={organizationId}
          isAdmin={isAdmin}
          onDataChanged={onDataChanged}
        />
      )}

      {tab === 'ADVANCED' && isAdmin && (
        <UniversalIngestionWorkspace
          key={`dh-adv-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          currentProjectId={currentProjectId}
          onDataChanged={onDataChanged}
        />
      )}
    </div>
  );
};
