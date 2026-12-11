import React, { useEffect, useState } from 'react';
import { CalendarClock, Receipt, TrendingUp, Users } from 'lucide-react';
import { Project } from '../../types/models.ts';
import { CustomerMasterWorkspace } from './CustomerMasterWorkspace.tsx';
import { CustomerFollowupsPanel } from './CustomerFollowupsPanel.tsx';
import { CustomerRetentionWorkspace } from './CustomerRetentionWorkspace.tsx';

export type CustomersHubTab = 'DIRECTORY' | 'FOLLOWUPS' | 'PURCHASES' | 'SEGMENTS';

interface CustomersHubWorkspaceProps {
  organizationId: string;
  projects: Project[];
  initialTab?: CustomersHubTab;
  propertiesEnabled?: boolean;
  onFindMatchingProperties?: (customerId: string) => void;
  onOpenCampaigns?: () => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }
  ) => void;
}

export const CustomersHubWorkspace: React.FC<CustomersHubWorkspaceProps> = ({
  organizationId,
  projects,
  initialTab = 'DIRECTORY',
  propertiesEnabled = false,
  onFindMatchingProperties,
  onOpenCampaigns,
  onAskAi,
}) => {
  const [tab, setTab] = useState<CustomersHubTab>(initialTab);
  const [pendingCustomerId, setPendingCustomerId] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      <div className="viyaan-subtabs" role="tablist" aria-label="Customers Workspace Sections">
        {[
          { key: 'DIRECTORY' as CustomersHubTab, label: 'Directory & 360°', icon: Users },
          { key: 'FOLLOWUPS' as CustomersHubTab, label: 'Follow-ups', icon: CalendarClock },
          { key: 'PURCHASES' as CustomersHubTab, label: 'Purchases', icon: Receipt },
          { key: 'SEGMENTS' as CustomersHubTab, label: 'Segments & Retention', icon: TrendingUp },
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
          embeddedInHub
          propertiesEnabled={propertiesEnabled}
          initialCustomerId={pendingCustomerId}
          onInitialCustomerConsumed={() => setPendingCustomerId(null)}
          onFindMatchingProperties={onFindMatchingProperties}
          onOpenCampaigns={onOpenCampaigns}
          onAskAi={onAskAi}
        />
      )}

      {tab === 'FOLLOWUPS' && (
        <CustomerFollowupsPanel
          key={`cust-fup-${organizationId}`}
          organizationId={organizationId}
          onOpenCustomer360={cid => {
            setPendingCustomerId(cid);
            setTab('DIRECTORY');
          }}
          onAskAi={onAskAi}
        />
      )}

      {tab === 'PURCHASES' && (
        <CustomerMasterWorkspace
          key={`cust-purch-${organizationId}`}
          organizationId={organizationId}
          projects={projects}
          initialSubTab="PURCHASES"
          embeddedInHub
          propertiesEnabled={propertiesEnabled}
        />
      )}

      {tab === 'SEGMENTS' && (
        <CustomerRetentionWorkspace
          key={`cust-ret-${organizationId}`}
          organizationId={organizationId}
        />
      )}
    </div>
  );
};
