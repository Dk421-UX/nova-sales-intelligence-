import React, { useEffect, useState } from 'react';
import { Receipt, TrendingUp, Users } from 'lucide-react';
import { Project } from '../../types/models.ts';
import { CustomerMasterWorkspace } from './CustomerMasterWorkspace.tsx';
import { CustomerRetentionWorkspace } from './CustomerRetentionWorkspace.tsx';

export type CustomersHubTab = 'DIRECTORY' | 'PURCHASES' | 'FOLLOWUPS';

interface CustomersHubWorkspaceProps {
  organizationId: string;
  projects: Project[];
  initialTab?: CustomersHubTab;
}

export const CustomersHubWorkspace: React.FC<CustomersHubWorkspaceProps> = ({
  organizationId,
  projects,
  initialTab = 'DIRECTORY',
}) => {
  const [tab, setTab] = useState<CustomersHubTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Customers Workspace Sections">
        {[
          { key: 'DIRECTORY' as CustomersHubTab, label: 'Directory & 360°', icon: Users },
          { key: 'PURCHASES' as CustomersHubTab, label: 'Purchases', icon: Receipt },
          { key: 'FOLLOWUPS' as CustomersHubTab, label: 'Follow-ups & Segments', icon: TrendingUp },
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

      {tab === 'DIRECTORY' && (
        <CustomerMasterWorkspace
          key={`cust-dir-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          initialSubTab="CUSTOMERS"
        />
      )}

      {tab === 'PURCHASES' && (
        <CustomerMasterWorkspace
          key={`cust-purch-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          initialSubTab="PURCHASES"
        />
      )}

      {tab === 'FOLLOWUPS' && (
        <CustomerRetentionWorkspace
          key={`cust-ret-${organizationId}`}
          organizationId={organizationId}
        />
      )}
    </div>
  );
};
