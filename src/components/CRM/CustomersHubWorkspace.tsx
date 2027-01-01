import React, { lazy, useEffect, useState } from 'react';
import { Bell, CalendarClock, Receipt, Send, TrendingUp, Users } from 'lucide-react';
import { Project } from '../../types/models.ts';
import { api } from '../../services/api.ts';
import { LazyBoundary } from './LazyBoundary.tsx';
import { CustomerMasterWorkspace } from './CustomerMasterWorkspace.tsx';
import { InstantSendUpdateInitialTarget, InstantSendUpdateModal } from './InstantSendUpdateModal.tsx';

const CustomerFollowupsPanel = lazy(() =>
  import('./CustomerFollowupsPanel.tsx').then(m => ({ default: m.CustomerFollowupsPanel }))
);
const CustomerRetentionWorkspace = lazy(() =>
  import('./CustomerRetentionWorkspace.tsx').then(m => ({ default: m.CustomerRetentionWorkspace }))
);
const UniversalCommunicationCenter = lazy(() =>
  import('./UniversalCommunicationCenter.tsx').then(m => ({ default: m.UniversalCommunicationCenter }))
);

export type CustomersHubTab = 'DIRECTORY' | 'COMMUNICATION_CENTER' | 'FOLLOWUPS' | 'PURCHASES' | 'SEGMENTS';

interface CustomersHubWorkspaceProps {
  organizationId: string;
  /** Bumped by the shell after a committed import/data cleanup. */
  dataVersion?: number;
  projects: Project[];
  initialTab?: CustomersHubTab;
  propertiesEnabled?: boolean;
  isAdmin?: boolean;
  onDataMutated?: () => void;
  onFindMatchingProperties?: (customerId: string) => void;
  onOpenCampaigns?: () => void;
  onAskAi?: (
    prompt: string,
    context?: { customerId?: string | null; projectId?: string | null; contextLabel?: string | null }
  ) => void;
}

export const CustomersHubWorkspace: React.FC<CustomersHubWorkspaceProps> = ({
  organizationId,
  dataVersion = 0,
  projects,
  initialTab = 'DIRECTORY',
  propertiesEnabled = false,
  isAdmin = false,
  onDataMutated,
  onFindMatchingProperties,
  onOpenCampaigns,
  onAskAi,
}) => {
  const [tab, setTab] = useState<CustomersHubTab>(initialTab);
  const [pendingCustomerId, setPendingCustomerId] = useState<string | null>(null);
  const [commCustomerIds, setCommCustomerIds] = useState<string[]>([]);
  const [commChannel, setCommChannel] = useState<'WHATSAPP_MESSENGER' | 'WHATSAPP_CLOUD_API' | 'SMS' | 'EMAIL'>('WHATSAPP_MESSENGER');
  const [hubMutationVersion, setHubMutationVersion] = useState(0);
  const [intelMetrics, setIntelMetrics] = useState<any | null>(null);
  const [hubSavedSegments, setHubSavedSegments] = useState<any[]>([]);
  const [cohortInstantModal, setCohortInstantModal] = useState<{
    open: boolean;
    target: InstantSendUpdateInitialTarget;
  }>({ open: false, target: { mode: 'ALL_ELIGIBLE' } });

  const handleWorkspaceMutated = () => {
    setHubMutationVersion(v => v + 1);
    onDataMutated?.();
  };

  useEffect(() => {
    api
      .listCustomerSegments()
      .then(r => setHubSavedSegments(r.segments || []))
      .catch(() => setHubSavedSegments([]));
  }, [organizationId, dataVersion, hubMutationVersion]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    let active = true;
    api
      .getCustomerIntelligenceSummary()
      .then(res => {
        if (active && res?.metrics) setIntelMetrics(res.metrics);
      })
      .catch(() => {
        if (active) setIntelMetrics(null);
      });
    return () => {
      active = false;
    };
  }, [organizationId, dataVersion, hubMutationVersion]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minWidth: 0, width: '100%' }}>
      {intelMetrics && (
        <section aria-label="Customer Intelligence Cohorts & Relationship Priority Summary">
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))',
              gap: '0.55rem',
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-md)',
              padding: '0.7rem 0.85rem',
            }}
          >
          {[
            { label: 'Total Customers', value: intelMetrics.totalCustomers, segmentRule: 'ALL_ELIGIBLE' as string | null },
            { label: 'Recent Buyers', value: intelMetrics.recentBuyers, segmentRule: 'EXISTING_BUYERS' as string | null },
            { label: 'Existing Buyers', value: intelMetrics.existingBuyers, segmentRule: 'EXISTING_BUYERS' as string | null },
            { label: 'Long-Term Buyers', value: intelMetrics.longTermBuyers, segmentRule: 'LONG_TERM_BUYERS' as string | null },
            { label: 'Repeat Buyers', value: intelMetrics.repeatBuyers, segmentRule: 'REPEAT_BUYERS' as string | null },
            { label: 'Important Relations', value: intelMetrics.importantRelationships, segmentRule: 'IMPORTANT_RELATIONS' as string | null },
            { label: 'Follow-ups Due', value: intelMetrics.requiringFollowup, segmentRule: 'FOLLOWUPS_DUE' as string | null },
            { label: 'No Interaction', value: intelMetrics.noRecordedInteraction, segmentRule: 'NO_INTERACTION' as string | null },
            ].map(card => (
            <div
              key={card.label}
              style={{
                background: 'var(--bg-surface-raised)',
                border: '1px solid var(--border-subtle)',
                borderRadius: 'var(--radius-sm)',
                padding: '0.45rem 0.6rem',
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: '0.25rem',
              }}
            >
              <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {card.label}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.35rem' }}>
                <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>
                  {card.value}
                </div>
                {card.segmentRule && Number(card.value || 0) > 0 && (
                  <button
                    type="button"
                    title={`Send instant update to ${card.label}`}
                    onClick={() =>
                      setCohortInstantModal({
                        open: true,
                        target:
                          card.segmentRule === 'ALL_ELIGIBLE'
                            ? { mode: 'ALL_ELIGIBLE' }
                            : { mode: 'SEGMENT', dynamicSegmentRule: card.segmentRule, segmentLabel: card.label },
                      })
                    }
                    style={{
                      background: 'rgba(56,189,248,0.12)',
                      border: '1px solid rgba(56,189,248,0.32)',
                      color: '#7dd3fc',
                      borderRadius: 6,
                      padding: '0.14rem 0.35rem',
                      fontSize: '0.66rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '0.2rem',
                      flexShrink: 0,
                    }}
                  >
                    <Bell size={10} /> Notify
                  </button>
                )}
              </div>
            </div>
            ))}
          </div>
          <p style={{ margin: '0.45rem 0 0', color: 'var(--text-muted)', fontSize: '0.72rem' }}>
            Customer totals and intelligence metrics are calculated across this workspace. The directory itself stays paginated for performance.
          </p>
        </section>
      )}

      <div className="viyaan-subtabs" role="tablist" aria-label="Customers Workspace Sections">
        {[
          { key: 'DIRECTORY' as CustomersHubTab, label: 'Directory & 360°', icon: Users },
          { key: 'COMMUNICATION_CENTER' as CustomersHubTab, label: `Communication Center${commCustomerIds.length > 0 ? ` (${commCustomerIds.length})` : ''}`, icon: Send },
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
          dataVersion={dataVersion}
          projects={projects}
          initialSubTab="CUSTOMERS"
          embeddedInHub
          propertiesEnabled={propertiesEnabled}
          isAdmin={isAdmin}
          initialCustomerId={pendingCustomerId}
          onInitialCustomerConsumed={() => setPendingCustomerId(null)}
          onFindMatchingProperties={onFindMatchingProperties}
          onOpenCampaigns={onOpenCampaigns}
          onOpenCommunicationCenter={(customerIds, ch) => {
            setCommCustomerIds(customerIds);
            if (ch) setCommChannel(ch);
            setTab('COMMUNICATION_CENTER');
          }}
          onCustomersMutated={handleWorkspaceMutated}
          onAskAi={onAskAi}
        />
      )}

      {tab === 'COMMUNICATION_CENTER' && (
        <LazyBoundary label="Communication Center">
          <UniversalCommunicationCenter
            key={`cust-comm-${organizationId}`}
            organizationId={organizationId}
            projects={projects}
            preselectedCustomerIds={commCustomerIds}
            preselectedChannel={commChannel}
            onClearPreselection={() => setCommCustomerIds([])}
          />
        </LazyBoundary>
      )}

      {tab === 'FOLLOWUPS' && (
        <LazyBoundary label="Follow-ups">
          <CustomerFollowupsPanel
            key={`cust-fup-${organizationId}`}
            organizationId={organizationId}
            dataVersion={dataVersion}
            onOpenCustomer360={cid => {
              setPendingCustomerId(cid);
              setTab('DIRECTORY');
            }}
            onAskAi={onAskAi}
          />
        </LazyBoundary>
      )}

      {tab === 'PURCHASES' && (
        <CustomerMasterWorkspace
          key={`cust-purch-${organizationId}`}
          organizationId={organizationId}
          dataVersion={dataVersion}
          projects={projects}
          initialSubTab="PURCHASES"
          embeddedInHub
          propertiesEnabled={propertiesEnabled}
          isAdmin={isAdmin}
          onCustomersMutated={handleWorkspaceMutated}
        />
      )}

      {tab === 'SEGMENTS' && (
        <LazyBoundary label="Segments & Retention">
          <CustomerRetentionWorkspace
            key={`cust-ret-${organizationId}`}
            organizationId={organizationId}
            dataVersion={dataVersion}
            isAdmin={isAdmin}
          />
        </LazyBoundary>
      )}

      <InstantSendUpdateModal
        open={cohortInstantModal.open}
        onClose={() => setCohortInstantModal(prev => ({ ...prev, open: false }))}
        initialTarget={cohortInstantModal.target}
        savedSegments={hubSavedSegments}
        isAdmin={isAdmin}
      />
    </div>
  );
};
