import React, { useEffect, useState } from 'react';
import { Database, ShieldCheck } from 'lucide-react';
import { Project } from '../../types/models.ts';
import { RecordQualityWorkspace } from './RecordQualityWorkspace.tsx';
import { UniversalIngestionWorkspace } from './UniversalIngestionWorkspace.tsx';

export type DataHubTab = 'IMPORT' | 'QUALITY';

interface DataHubShellWorkspaceProps {
  organizationId: string;
  projects: Project[];
  currentProjectId: string;
  initialTab?: DataHubTab;
  onDataChanged: () => void | Promise<void>;
}

export const DataHubShellWorkspace: React.FC<DataHubShellWorkspaceProps> = ({
  organizationId,
  projects,
  currentProjectId,
  initialTab = 'IMPORT',
  onDataChanged,
}) => {
  const [tab, setTab] = useState<DataHubTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Data Hub Sections">
        {[
          { key: 'IMPORT' as DataHubTab, label: 'Import Data & Sources', icon: Database },
          { key: 'QUALITY' as DataHubTab, label: 'Duplicates & Conflicts', icon: ShieldCheck },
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
        <UniversalIngestionWorkspace
          key={`dh-ing-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          currentProjectId={currentProjectId}
          onDataChanged={onDataChanged}
        />
      )}

      {tab === 'QUALITY' && (
        <RecordQualityWorkspace key={`dh-qual-${organizationId}`} />
      )}
    </div>
  );
};
