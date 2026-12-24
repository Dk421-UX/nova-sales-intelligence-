import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api.ts';
import {
  Sparkles,
  Send,
  FileText,
  History,
  Settings,
  BarChart3,
  ShieldCheck,
  AlertTriangle,
  Trash2,
  Plus,
  RefreshCw,
  CheckCircle2,
  BookOpen,
} from 'lucide-react';

interface EvidenceReference {
  sourceType: string;
  sourceId: string;
  label: string;
  timestamp?: string | null;
  excerpt?: string;
}

interface GroundedAnswer {
  answer: string;
  answerType: 'VERIFIED_FACT' | 'DERIVED_CALCULATION' | 'INFERENCE' | 'RECOMMENDATION' | 'INSUFFICIENT_DATA';
  evidenceReferences: EvidenceReference[];
  calculationExplanation: string;
  evidenceStrength: 'STRONG' | 'MODERATE' | 'LIMITED' | 'INSUFFICIENT';
  limitations: string[];
  suggestedNextAction: string | null;
  executedOperations: string[];
  providerUsed: string;
  blockedBySafetyGuard?: boolean;
}

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  answer?: GroundedAnswer | null;
  createdAt?: string;
}

const UNIVERSAL_QUICK_PROMPTS = [
  'Which customers need my attention today?',
  'What should management focus on today?',
  'How much did we sell this month?',
  'Compare this quarter with the previous quarter',
  'Which project performs best?',
  'Who has stopped responding?',
  'Who is likely to purchase again?',
  'Which employees need management attention?',
  'Generate a sales report for this quarter',
];

const REAL_ESTATE_QUICK_PROMPTS = [
  'Show available plots below 30 lakh',
  'Which plots have missing facing information?',
  'Find the best available plots for this customer',
  'Why is the first one better?',
];

const ANSWER_TYPE_LABELS: Record<string, { label: string; color: string; bg: string }> = {
  VERIFIED_FACT: { label: 'From Your Records', color: '#34d399', bg: 'rgba(16, 185, 129, 0.14)' },
  DERIVED_CALCULATION: { label: 'Business Summary', color: '#60a5fa', bg: 'rgba(59, 130, 246, 0.14)' },
  INFERENCE: { label: 'Guided Insight', color: '#c084fc', bg: 'rgba(168, 85, 247, 0.14)' },
  RECOMMENDATION: { label: 'Suggested Action', color: '#fbbf24', bg: 'rgba(245, 158, 11, 0.14)' },
  INSUFFICIENT_DATA: { label: 'Not enough information yet', color: '#f87171', bg: 'rgba(239, 68, 68, 0.14)' },
};

const STRENGTH_LABELS: Record<string, { label: string; color: string }> = {
  HIGH_VERIFIED: { label: 'How certain we are: High', color: '#34d399' },
  STRONG: { label: 'How certain we are: High', color: '#34d399' },
  MODERATE_PARTIAL: { label: 'How certain we are: Moderate', color: '#60a5fa' },
  MODERATE: { label: 'How certain we are: Moderate', color: '#60a5fa' },
  LOW_LIMITED: { label: 'How certain we are: Low', color: '#fbbf24' },
  LIMITED: { label: 'How certain we are: Low', color: '#fbbf24' },
  INSUFFICIENT: { label: 'No matching records found', color: '#f87171' },
};

interface AiBusinessIntelligenceWorkspaceProps {
  organizationId?: string;
  projects?: Array<{ id: string; name: string; city?: string }>;
  propertiesEnabled?: boolean;
  streamlined?: boolean;
  initialQuestion?: string | null;
  onInitialQuestionConsumed?: () => void;
  initialContext?: {
    customerId?: string | null;
    projectId?: string | null;
    propertyIds?: string[];
    contextLabel?: string | null;
  } | null;
  onInitialContextConsumed?: () => void;
}

export const AiBusinessIntelligenceWorkspace: React.FC<AiBusinessIntelligenceWorkspaceProps> = ({
  organizationId,
  projects = [],
  propertiesEnabled = true,
  streamlined = true,
  initialQuestion,
  onInitialQuestionConsumed,
  initialContext,
  onInitialContextConsumed,
}) => {
  const [subTab, setSubTab] = useState<'ASK' | 'ANALYTICS' | 'RECOMMENDATIONS' | 'INSIGHTS' | 'DOCUMENTS' | 'HISTORY' | 'SETTINGS'>('ASK');
  const loadEpochRef = useRef(0);

  // Stage 5.7: Unified Analytics & Next Best Actions state
  const [unifiedAnalytics, setUnifiedAnalytics] = useState<any | null>(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [nbaData, setNbaData] = useState<any | null>(null);
  const [loadingNba, setLoadingNba] = useState(false);
  const [nbaError, setNbaError] = useState<string | null>(null);

  // Ask state
  const [question, setQuestion] = useState(initialQuestion || '');
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);

  useEffect(() => {
    if (initialQuestion && initialQuestion.trim()) {
      setSubTab('ASK');
      setQuestion(initialQuestion);
      onInitialQuestionConsumed?.();
    }
  }, [initialQuestion]);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [isAsking, setIsAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);

  // Stage 5.4 + 6.2: Validated context pickers & contextual Ask AI state
  const [customers, setCustomers] = useState<any[]>([]);
  const [contextCustomerId, setContextCustomerId] = useState<string>(initialContext?.customerId || '');
  const [contextProjectId, setContextProjectId] = useState<string>(initialContext?.projectId || '');
  const [contextPropertyIds, setContextPropertyIds] = useState<string[]>(initialContext?.propertyIds || []);
  const [contextBannerLabel, setContextBannerLabel] = useState<string | null>(initialContext?.contextLabel || null);

  useEffect(() => {
    if (!initialContext) return;
    setSubTab('ASK');
    if (initialContext.customerId !== undefined) setContextCustomerId(initialContext.customerId || '');
    if (initialContext.projectId !== undefined) setContextProjectId(initialContext.projectId || '');
    setContextPropertyIds(Array.isArray(initialContext.propertyIds) ? initialContext.propertyIds : []);
    setContextBannerLabel(initialContext.contextLabel || null);
    onInitialContextConsumed?.();
  }, [initialContext]);

  // Insights state
  const [insights, setInsights] = useState<any | null>(null);
  const [loadingInsights, setLoadingInsights] = useState(false);

  // Documents state
  const [documents, setDocuments] = useState<any[]>([]);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [docTitle, setDocTitle] = useState('');
  const [docCategory, setDocCategory] = useState('POLICY');
  const [docContent, setDocContent] = useState('');
  const [savingDoc, setSavingDoc] = useState(false);
  const [docMessage, setDocMessage] = useState<string | null>(null);

  // History state
  const [conversations, setConversations] = useState<any[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Settings state
  const [config, setConfig] = useState<any | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configMessage, setConfigMessage] = useState<string | null>(null);

  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    setActiveConversationId(null);
    setTurns([]);
    setAskError(null);
    setContextCustomerId(initialContext?.customerId || '');
    setContextProjectId(initialContext?.projectId || '');
    setContextPropertyIds(Array.isArray(initialContext?.propertyIds) ? initialContext.propertyIds : []);
    setContextBannerLabel(initialContext?.contextLabel || null);
    setCustomers([]);

    loadInsights();
    loadConversations();
    loadDocuments();
    loadConfig();
    api
      .listCustomers()
      .then(res => {
        if (loadEpochRef.current === epoch) setCustomers(res.customers || []);
      })
      .catch(() => {
        if (loadEpochRef.current === epoch) setCustomers([]);
      });
  }, [organizationId]);

  const loadInsights = async () => {
    setLoadingInsights(true);
    try {
      const res = await api.getAiBiInsights();
      setInsights(res.insights || null);
    } catch {
      setInsights(null);
    } finally {
      setLoadingInsights(false);
    }
  };

  const loadConversations = async () => {
    setLoadingHistory(true);
    try {
      const res = await api.listAiBiConversations();
      setConversations(res.conversations || []);
    } catch {
      setConversations([]);
    } finally {
      setLoadingHistory(false);
    }
  };

  const loadDocuments = async () => {
    setLoadingDocs(true);
    try {
      const res = await api.listAiBiDocuments();
      setDocuments(res.documents || []);
    } catch {
      setDocuments([]);
    } finally {
      setLoadingDocs(false);
    }
  };

  const loadConfig = async () => {
    try {
      const res = await api.getAiBiConfig();
      const cfg = res.config || null;
      setConfig(cfg);
      if (!streamlined) {
        const defTab = cfg?.defaultDashboardConfig?.defaultSubTab;
        if (defTab && defTab !== 'ASK') {
          setSubTab(defTab);
          if (defTab === 'ANALYTICS') void loadUnifiedAnalytics();
          if (defTab === 'RECOMMENDATIONS') void loadNextBestActions();
        }
      }
    } catch {
      setConfig(null);
    }
  };

  const handleAsk = async (promptText?: string) => {
    const q = (promptText ?? question).trim();
    if (!q || isAsking) return;
    setAskError(null);
    setIsAsking(true);

    const optimisticUserTurn: ChatTurn = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: q,
      createdAt: new Date().toISOString(),
    };
    setTurns(prev => [...prev, optimisticUserTurn]);
    if (!promptText) setQuestion('');

    try {
      const ctxPayload =
        contextCustomerId || contextProjectId || contextPropertyIds.length > 0
          ? {
              customerId: contextCustomerId || null,
              projectId: contextProjectId || null,
              propertyIds: contextPropertyIds.length > 0 ? contextPropertyIds : undefined,
            }
          : undefined;
      const res = await api.askAiBi({
        question: q,
        conversationId: activeConversationId || undefined,
        context: ctxPayload,
      });
      setActiveConversationId(res.conversationId);
      setTurns(prev => [
        ...prev,
        {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          content: res.answer,
          answer: {
            answer: res.answer,
            answerType: (res.answerType as any) || 'DERIVED_CALCULATION',
            evidenceReferences: Array.isArray(res.evidenceReferences) ? res.evidenceReferences : [],
            calculationExplanation: res.calculationExplanation || '',
            evidenceStrength: (res.evidenceStrength as any) || 'MODERATE_PARTIAL',
            limitations: Array.isArray(res.limitations) ? res.limitations : [],
            suggestedNextAction: res.suggestedNextAction || null,
            executedOperations: Array.isArray(res.executedOperations) ? res.executedOperations : [],
            providerUsed: res.providerUsed || 'deterministic_engine',
          },
          createdAt: new Date().toISOString(),
        },
      ]);
      loadConversations();
    } catch (err: any) {
      setAskError(err?.message || 'Unable to process your question right now. Please try again.');
    } finally {
      setIsAsking(false);
    }
  };

  const handleOpenConversation = async (conversationId: string) => {
    try {
      const res = await api.getAiBiConversation(conversationId);
      setActiveConversationId(conversationId);
      const mapped: ChatTurn[] = (res.messages || []).map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        answer:
          m.role === 'assistant'
            ? {
                answer: m.content,
                answerType: m.answer_type || 'DERIVED_CALCULATION',
                evidenceReferences: Array.isArray(m.evidence_references)
                  ? m.evidence_references
                  : Array.isArray(m.evidence_json)
                    ? m.evidence_json
                    : [],
                calculationExplanation: m.calculation_explanation || '',
                evidenceStrength: m.evidence_strength || 'MODERATE',
                limitations: Array.isArray(m.limitations)
                  ? m.limitations
                  : Array.isArray(m.limitations_json)
                    ? m.limitations_json
                    : [],
                suggestedNextAction: m.suggested_action || m.suggested_next_action || null,
                executedOperations: Array.isArray(m.executed_operations)
                  ? m.executed_operations
                  : Array.isArray(m.executed_operations_json)
                    ? m.executed_operations_json
                    : [],
                providerUsed: m.provider_used || 'deterministic_engine',
              }
            : null,
        createdAt: m.created_at,
      }));
      setTurns(mapped);
      setSubTab('ASK');
    } catch (err: any) {
      setAskError(err?.message || 'Failed to open conversation');
    }
  };

  const handleDeleteConversation = async (conversationId: string) => {
    try {
      await api.deleteAiBiConversation(conversationId);
      if (activeConversationId === conversationId) {
        setActiveConversationId(null);
        setTurns([]);
      }
      loadConversations();
    } catch {
      // Ignore transient errors
    }
  };

  const handleCreateDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docTitle.trim() || !docContent.trim()) return;
    setSavingDoc(true);
    setDocMessage(null);
    try {
      await api.createAiBiDocument({
        title: docTitle.trim(),
        sourceType: (docCategory === 'GUIDE' || docCategory === 'GENERAL' ? 'COMPANY_DOC' : docCategory) as any,
        contentText: docContent.trim(),
      });
      setDocTitle('');
      setDocContent('');
      setDocMessage('Company knowledge document saved and indexed for evidence-backed answers.');
      loadDocuments();
    } catch (err: any) {
      setDocMessage(err?.message || 'Could not save knowledge document.');
    } finally {
      setSavingDoc(false);
    }
  };

  const handleDeleteDocument = async (docId: string) => {
    try {
      await api.deleteAiBiDocument(docId);
      loadDocuments();
    } catch {
      // Ignore
    }
  };

  const loadUnifiedAnalytics = async () => {
    setLoadingAnalytics(true);
    setAnalyticsError(null);
    try {
      const res = await api.getUnifiedBusinessAnalytics();
      setUnifiedAnalytics(res.analytics || null);
    } catch (err: any) {
      setAnalyticsError(err?.message || 'Unable to load unified analytics.');
      setUnifiedAnalytics(null);
    } finally {
      setLoadingAnalytics(false);
    }
  };

  const loadNextBestActions = async () => {
    setLoadingNba(true);
    setNbaError(null);
    try {
      const res = await api.getNextBestActions();
      setNbaData(res);
    } catch (err: any) {
      setNbaError(err?.message || 'Unable to load recommendations.');
      setNbaData(null);
    } finally {
      setLoadingNba(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!config) return;
    setSavingConfig(true);
    setConfigMessage(null);
    try {
      const res = await api.updateAiBiConfig({
        providerType: config.providerType || config.provider_type || 'deterministic_only',
        modelName: config.modelName ?? config.model_name ?? null,
        endpointUrl: config.endpointUrl ?? config.endpoint_url ?? null,
        externalAiEnabled: Boolean(config.externalAiEnabled ?? config.external_ai_enabled),
        timeoutMs: Number(config.timeoutMs ?? config.timeout_ms) || 12000,
        piiPolicy: config.piiPolicy || 'MASK_BEFORE_EXTERNAL_AI',
        enabledModules: config.enabledModules,
        aiDataPolicy: config.aiDataPolicy,
        recommendationPolicy: config.recommendationPolicy,
        defaultDashboardConfig: config.defaultDashboardConfig,
      });
      setConfig(res.config);
      setConfigMessage('Organization intelligence preferences saved.');
    } catch (err: any) {
      setConfigMessage(err?.message || 'Could not save settings.');
    } finally {
      setSavingConfig(false);
    }
  };

  return (
    <div className="viyaan-ask-root">
      {/* Header Banner */}
      <div
        className="viyaan-ask-panel"
        style={{
          border: '1px solid var(--border-medium)',
          display: 'flex',
          flexWrap: 'wrap',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: '1rem',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.35rem' }}>
            <Sparkles size={18} style={{ color: 'var(--brand-gold)' }} />
            <h3 style={{ margin: 0, fontSize: '1.15rem', color: '#fff' }}>Ask Your Business</h3>
          </div>
          <p style={{ margin: 0, fontSize: '0.86rem', color: 'var(--text-muted)', maxWidth: '680px' }}>
            Ask business questions about your customers, inventory, opportunities, record quality, and company documents. Every answer cites supporting company records and stays strictly read-only.
          </p>
        </div>

        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {(streamlined
            ? [
                { key: 'ASK', label: 'AI Assistant', icon: Sparkles },
                { key: 'DOCUMENTS', label: `Knowledge Docs (${documents.length})`, icon: BookOpen },
                { key: 'HISTORY', label: `My History (${conversations.length})`, icon: History },
              ]
            : [
                { key: 'ASK', label: 'AI Assistant', icon: Sparkles },
                { key: 'ANALYTICS', label: 'Business Analytics', icon: BarChart3 },
                { key: 'RECOMMENDATIONS', label: 'Next Best Actions', icon: CheckCircle2 },
                { key: 'INSIGHTS', label: 'Executive Summary', icon: ShieldCheck },
                { key: 'DOCUMENTS', label: `Knowledge Docs (${documents.length})`, icon: BookOpen },
                { key: 'HISTORY', label: `My History (${conversations.length})`, icon: History },
                { key: 'SETTINGS', label: 'Intelligence Config', icon: Settings },
              ]
          ).map(tab => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.key}
                type="button"
                className={`btn btn-sm ${subTab === tab.key ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => {
                  setSubTab(tab.key as any);
                  if (tab.key === 'ANALYTICS' && !unifiedAnalytics) void loadUnifiedAnalytics();
                  if (tab.key === 'RECOMMENDATIONS' && !nbaData) void loadNextBestActions();
                }}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <Icon size={14} /> {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* STAGE 5.7 SUB-TAB: UNIFIED BUSINESS ANALYTICS (6 DOMAINS) */}
      {subTab === 'ANALYTICS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff' }}>Unified Business Analytics</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                {unifiedAnalytics?.honestMetricsPolicy || 'All metrics derive from authorized organization records. Zero (0) is distinct from Unavailable.'}
              </div>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => void loadUnifiedAnalytics()} disabled={loadingAnalytics}>
              <RefreshCw size={14} /> {loadingAnalytics ? 'Refreshing…' : 'Refresh Analytics'}
            </button>
          </div>
          {analyticsError && (
            <div style={{ padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.84rem' }}>
              {analyticsError}
            </div>
          )}
          {loadingAnalytics && !unifiedAnalytics ? (
            <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading 6-domain analytics…</div>
          ) : unifiedAnalytics ? (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '0.9rem' }}>
              {[
                {
                  title: 'Customer Analytics',
                  d: unifiedAnalytics.customerAnalytics,
                  rows: [
                    ['Total Customers', unifiedAnalytics.customerAnalytics?.totalCustomers],
                    ['New (30d)', unifiedAnalytics.customerAnalytics?.newCustomers30d],
                    ['Active', unifiedAnalytics.customerAnalytics?.activeCustomers],
                    ['Repeat Buyers', unifiedAnalytics.customerAnalytics?.repeatCustomers],
                    ['Avg Profile Completeness', unifiedAnalytics.customerAnalytics?.averageProfileCompleteness, '%'],
                    ['Avg Quality Score', unifiedAnalytics.customerAnalytics?.dataQualityIndicators?.averageQualityScore, '%'],
                  ],
                },
                {
                  title: `${unifiedAnalytics.realEstateAnalytics?.labels?.inventoryLabel || 'Real-Estate'} Analytics`,
                  d: unifiedAnalytics.realEstateAnalytics,
                  rows: [
                    ['Projects', unifiedAnalytics.realEstateAnalytics?.totalProjects],
                    ['Total Inventory', unifiedAnalytics.realEstateAnalytics?.totalInventory],
                    ['Available', unifiedAnalytics.realEstateAnalytics?.availableInventory],
                    ['Booked', unifiedAnalytics.realEstateAnalytics?.bookedInventory],
                    ['Sold / Registered', unifiedAnalytics.realEstateAnalytics?.soldInventory],
                    ['Recent Inventory Changes', unifiedAnalytics.realEstateAnalytics?.recentInventoryChangesCount],
                    ['Matching Runs', unifiedAnalytics.realEstateAnalytics?.matchingActivityCount],
                  ],
                },
                {
                  title: 'Relationship Analytics',
                  d: unifiedAnalytics.relationshipAnalytics,
                  rows: [
                    ['Recorded Interactions', unifiedAnalytics.relationshipAnalytics?.totalInteractions],
                    ['Pending Follow-ups', unifiedAnalytics.relationshipAnalytics?.pendingFollowups],
                    ['Overdue Follow-ups', unifiedAnalytics.relationshipAnalytics?.overdueFollowups],
                    ['Customers w/ Interactions', unifiedAnalytics.relationshipAnalytics?.engagementIndicators?.customersWithRecordedInteractions],
                    ['No Recorded Interaction', unifiedAnalytics.relationshipAnalytics?.engagementIndicators?.customersWithNoRecordedInteraction],
                  ],
                },
                {
                  title: 'Campaign Analytics',
                  d: unifiedAnalytics.campaignAnalytics,
                  rows: [
                    ['Total Campaigns', unifiedAnalytics.campaignAnalytics?.totalCampaigns],
                    ['Pending Approval', unifiedAnalytics.campaignAnalytics?.approvalStatus?.pendingApproval],
                    ['Approved', unifiedAnalytics.campaignAnalytics?.approvalStatus?.approved],
                    ['Ready for Execution', unifiedAnalytics.campaignAnalytics?.approvalStatus?.readyForExecution],
                    ['Audience Matched', unifiedAnalytics.campaignAnalytics?.audienceSizeTotal],
                    ['Eligible Audience', unifiedAnalytics.campaignAnalytics?.eligibleAudienceTotal],
                  ],
                },
                {
                  title: 'Communication Execution Analytics',
                  d: unifiedAnalytics.communicationAnalytics,
                  rows: [
                    ['Executions', unifiedAnalytics.communicationAnalytics?.totalExecutions],
                    ['Queued / Pending', unifiedAnalytics.communicationAnalytics?.queuedMessages],
                    ['Delivered', unifiedAnalytics.communicationAnalytics?.deliveredMessages],
                    ['Failed / Dead-Letter', unifiedAnalytics.communicationAnalytics?.failedMessages],
                    ['Unknown Outcomes', unifiedAnalytics.communicationAnalytics?.unknownDeliveryOutcomes],
                    ['Active Suppressions', unifiedAnalytics.communicationAnalytics?.suppressionIndicators?.activeSuppressions],
                    ['Opted-In Consents', unifiedAnalytics.communicationAnalytics?.suppressionIndicators?.optedInConsents],
                  ],
                },
                {
                  title: 'Data Intelligence Analytics',
                  d: unifiedAnalytics.dataIntelligenceAnalytics,
                  rows: [
                    ['Connected Sources', unifiedAnalytics.dataIntelligenceAnalytics?.connectedSources],
                    ['Cataloged Datasets', unifiedAnalytics.dataIntelligenceAnalytics?.catalogedDatasets],
                    ['Cataloged Rows', unifiedAnalytics.dataIntelligenceAnalytics?.importedRecords],
                    ['Avg Dataset Completeness', unifiedAnalytics.dataIntelligenceAnalytics?.averageCompletenessScore, '%'],
                    ['Pending Schema Changes', unifiedAnalytics.dataIntelligenceAnalytics?.pendingSchemaChanges],
                    ['Missing / Quality Issues', unifiedAnalytics.dataIntelligenceAnalytics?.missingValuesAndQualityIssues],
                  ],
                },
              ].map((card, idx) => (
                <div
                  key={idx}
                  style={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-medium)',
                    borderRadius: 'var(--radius-md)',
                    padding: '1rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.55rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ color: '#fff', fontSize: '0.92rem' }}>{card.title}</strong>
                    {card.d?.permissionRestricted && (
                      <span style={{ fontSize: '0.7rem', color: '#fbbf24' }}>Restricted</span>
                    )}
                  </div>
                  {card.rows.map(([label, pt, suffix]: any, rIdx: number) => (
                    <div key={rIdx} style={{ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', fontSize: '0.82rem', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '0.28rem' }}>
                      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
                      <span style={{ color: pt?.status === 'AVAILABLE' ? '#fff' : '#94a3b8', fontWeight: 600 }}>
                        {pt?.status === 'AVAILABLE'
                          ? `${pt.value}${suffix || ''}`
                          : pt?.status === 'PERMISSION_RESTRICTED'
                            ? 'Restricted'
                            : 'Unavailable'}
                      </span>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {/* STAGE 5.7 SUB-TAB: EVIDENCE-BACKED NEXT BEST ACTIONS */}
      {subTab === 'RECOMMENDATIONS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff' }}>Evidence-Backed Next Best Actions</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                {nbaData?.humanApprovalNotice || 'Advisory recommendations grounded in verified company records. Human approval is always required.'}
              </div>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => void loadNextBestActions()} disabled={loadingNba}>
              <RefreshCw size={14} /> {loadingNba ? 'Refreshing…' : 'Refresh Recommendations'}
            </button>
          </div>
          {nbaError && (
            <div style={{ padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.84rem' }}>
              {nbaError}
            </div>
          )}
          {loadingNba && !nbaData ? (
            <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Evaluating organization records…</div>
          ) : (nbaData?.recommendations || []).length === 0 ? (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', padding: '1rem', color: 'var(--text-muted)', fontSize: '0.86rem' }}>
              No urgent next-best-action recommendations triggered from current company records.
            </div>
          ) : (
            (nbaData.recommendations || []).map((rec: any) => (
              <div
                key={rec.id}
                style={{
                  background: 'var(--bg-surface)',
                  border: '1px solid var(--border-medium)',
                  borderRadius: 'var(--radius-md)',
                  padding: '1rem',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '0.45rem',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.94rem' }}>{rec.recommendation}</strong>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: rec.priority === 'HIGH' ? 'rgba(239,68,68,0.18)' : 'rgba(245,158,11,0.18)', color: rec.priority === 'HIGH' ? '#f87171' : '#fbbf24' }}>
                      {rec.priority}
                    </span>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: 'rgba(59,130,246,0.16)', color: '#60a5fa' }}>
                      {rec.evidenceQuality}
                    </span>
                    <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: 'rgba(148,163,184,0.16)', color: '#cbd5e1' }}>
                      Permission: {rec.requiredPermission}
                    </span>
                  </div>
                </div>
                <div style={{ fontSize: '0.83rem', color: '#cbd5e1' }}>{rec.reason}</div>
                {Array.isArray(rec.supportingEvidence) && rec.supportingEvidence.length > 0 && (
                  <ul style={{ margin: '0.2rem 0 0 1.1rem', padding: 0, fontSize: '0.79rem', color: 'var(--text-muted)' }}>
                    {rec.supportingEvidence.map((ev: string, i: number) => (
                      <li key={i}>{ev}</li>
                    ))}
                  </ul>
                )}
                <div style={{ fontSize: '0.79rem', color: 'var(--brand-gold)', marginTop: '0.2rem' }}>
                  Suggested Next Step (Human Approval Required): {rec.suggestedNextStep}
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* SUB-TAB 1: ASK YOUR BUSINESS */}
      {subTab === 'ASK' && (
        <div className="viyaan-ask-root" style={{ gap: '1rem' }}>
          {/* Quick business prompts */}
          <div className="viyaan-ask-panel">
            <div className="viyaan-ask-conv-header">
              <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                Suggested Business Questions
              </span>
              {turns.length > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm viyaan-ask-new-conv-btn"
                  onClick={() => {
                    setActiveConversationId(null);
                    setTurns([]);
                    setAskError(null);
                  }}
                >
                  + New Conversation
                </button>
              )}
            </div>
            {/* Active Contextual Ask AI Banner (Stage 6.2) */}
            {(contextBannerLabel || contextPropertyIds.length > 0) && (
              <div
                style={{
                  marginBottom: '0.75rem',
                  padding: '0.55rem 0.75rem',
                  borderRadius: 8,
                  background: 'rgba(212, 175, 55, 0.12)',
                  border: '1px solid rgba(212, 175, 55, 0.32)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '0.5rem',
                  fontSize: '0.8rem',
                  color: '#fde68a',
                }}
              >
                <span>
                  <strong style={{ color: '#fff' }}>Active Context:</strong>{' '}
                  {contextBannerLabel || `${contextPropertyIds.length} selected property record(s)`}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    setContextBannerLabel(null);
                    setContextPropertyIds([]);
                    setContextCustomerId('');
                    setContextProjectId('');
                  }}
                >
                  Clear Context
                </button>
              </div>
            )}

            {/* Optional Context Pickers (server-revalidated) */}
            <div className="viyaan-ask-context-grid">
              <div className="viyaan-ask-context-field">
                <label style={{ display: 'block', fontSize: '0.74rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>
                  Customer Context (Optional)
                </label>
                <select
                  aria-label="Assistant Customer Context"
                  value={contextCustomerId}
                  onChange={e => setContextCustomerId(e.target.value)}
                  className="viyaan-ask-context-select"
                >
                  <option value="">All Customers (Workspace-Wide)</option>
                  {customers.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.customer_name} {c.city ? `(${c.city})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              {(propertiesEnabled || projects.length > 0) && (
                <div className="viyaan-ask-context-field">
                  <label style={{ display: 'block', fontSize: '0.74rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>
                    Project Context (Optional)
                  </label>
                  <select
                    aria-label="Assistant Project Context"
                    value={contextProjectId}
                    onChange={e => setContextProjectId(e.target.value)}
                    className="viyaan-ask-context-select"
                  >
                    <option value="">All Projects</option>
                    {projects.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.name} {p.city ? `(${p.city})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            <div className="viyaan-ask-prompts">
              {(propertiesEnabled ? [...UNIVERSAL_QUICK_PROMPTS, ...REAL_ESTATE_QUICK_PROMPTS] : UNIVERSAL_QUICK_PROMPTS).map(prompt => (
                <button
                  key={prompt}
                  type="button"
                  className="btn btn-secondary btn-sm viyaan-ask-prompt-btn"
                  disabled={isAsking}
                  onClick={() => handleAsk(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
            {activeConversationId && turns.length > 0 && (
              <div style={{ marginTop: '0.65rem', fontSize: '0.74rem', color: '#7dd3fc' }}>
                Follow-up conversation active — your next question will build on this thread&apos;s validated context.
              </div>
            )}
          </div>

          {/* Conversation Stream */}
          <div
            className="viyaan-ask-panel"
            style={{
              border: '1px solid var(--border-medium)',
              minHeight: '260px',
              display: 'flex',
              flexDirection: 'column',
              gap: '1rem',
            }}
          >
            {turns.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '2.5rem 1rem', color: 'var(--text-muted)' }}>
                <ShieldCheck size={32} style={{ color: 'var(--brand-gold)', marginBottom: '0.5rem' }} />
                <div style={{ fontSize: '0.98rem', fontWeight: 600, color: '#fff', marginBottom: '0.35rem' }}>
                  Evidence-Backed Business Answers
                </div>
                <div style={{ fontSize: '0.84rem', maxWidth: '520px', margin: '0 auto' }}>
                  Choose a suggested question above or type your own below. Answers are calculated from your private company records with clear sources and limitations.
                </div>
              </div>
            ) : (
              turns.map(turn => (
                <div
                  key={turn.id}
                  className="viyaan-ask-turn"
                  style={{
                    alignSelf: turn.role === 'user' ? 'flex-end' : 'stretch',
                    maxWidth: turn.role === 'user' ? '92%' : '100%',
                    background: turn.role === 'user' ? 'rgba(212, 175, 55, 0.14)' : 'var(--bg-surface-raised)',
                    border: `1px solid ${turn.role === 'user' ? 'rgba(212, 175, 55, 0.35)' : 'var(--border-subtle)'}`,
                    borderRadius: 'var(--radius-md)',
                    padding: '0.95rem 1.05rem',
                  }}
                >
                  <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '0.35rem' }}>
                    {turn.role === 'user' ? 'You' : 'Business Assistant'}
                  </div>
                  <div style={{ fontSize: '0.92rem', color: '#fff', whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>
                    {turn.content}
                  </div>

                  {turn.answer && (
                    <div style={{ marginTop: '0.85rem', display: 'flex', flexDirection: 'column', gap: '0.75rem', borderTop: '1px solid var(--border-subtle)', paddingTop: '0.75rem' }}>
                      {/* Badges */}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                        {(() => {
                          const meta = ANSWER_TYPE_LABELS[turn.answer.answerType] || ANSWER_TYPE_LABELS.DERIVED_CALCULATION;
                          return (
                            <span style={{ fontSize: '0.74rem', fontWeight: 700, padding: '0.2rem 0.55rem', borderRadius: '999px', color: meta.color, background: meta.bg }}>
                              {meta.label}
                            </span>
                          );
                        })()}
                        {(() => {
                          const str = STRENGTH_LABELS[turn.answer.evidenceStrength] || STRENGTH_LABELS.MODERATE;
                          return (
                            <span style={{ fontSize: '0.74rem', fontWeight: 600, color: str.color }}>
                              • {str.label}
                            </span>
                          );
                        })()}
                        {turn.answer.providerUsed && (
                          <span style={{ fontSize: '0.7rem', padding: '0.15rem 0.5rem', borderRadius: 999, background: 'rgba(148,163,184,0.14)', color: '#cbd5e1' }}>
                            {turn.answer.providerUsed.toLowerCase().includes('groq')
                              ? 'Based on your company records + AI summary'
                              : 'Based on your company records'}
                          </span>
                        )}
                      </div>

                      {/* How we know */}
                      {turn.answer.calculationExplanation && (
                        <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
                          <strong style={{ color: '#fff' }}>How we know:</strong> {turn.answer.calculationExplanation}
                        </div>
                      )}

                      {/* Evidence references */}
                      {turn.answer.evidenceReferences.length > 0 && (
                        <div>
                          <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', marginBottom: '0.4rem' }}>
                            Supporting Company Records ({turn.answer.evidenceReferences.length})
                          </div>
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.5rem' }}>
                            {turn.answer.evidenceReferences.map((ev, idx) => (
                              <div
                                key={`${ev.sourceId}-${idx}`}
                                style={{
                                  background: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  borderRadius: 'var(--radius-sm)',
                                  padding: '0.55rem 0.7rem',
                                  fontSize: '0.78rem',
                                }}
                              >
                                <div style={{ fontWeight: 600, color: '#fff' }}>{ev.label}</div>
                                {ev.excerpt && (
                                  <div style={{ color: 'var(--text-muted)', marginTop: '0.2rem', lineHeight: 1.35 }}>
                                    {ev.excerpt}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Limitations */}
                      {turn.answer.limitations.length > 0 && (
                        <div style={{ fontSize: '0.8rem', color: '#fbbf24', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                          {turn.answer.limitations.map((lim, i) => (
                            <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: '0.4rem' }}>
                              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                              <span>{lim}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Suggested Next Action */}
                      {turn.answer.suggestedNextAction && (
                        <div style={{ fontSize: '0.82rem', color: '#34d399', display: 'flex', alignItems: 'flex-start', gap: '0.4rem' }}>
                          <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <span>
                            <strong>Suggested next step:</strong> {turn.answer.suggestedNextAction}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}

            {isAsking && (
              <div style={{ fontSize: '0.86rem', color: 'var(--brand-gold)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <RefreshCw size={14} className="spin" /> Reviewing your company records and preparing an evidence-backed answer…
              </div>
            )}

            {askError && (
              <div style={{ padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.85rem' }}>
                {askError}
              </div>
            )}
          </div>

          {/* Question Form */}
          <form
            onSubmit={e => {
              e.preventDefault();
              handleAsk();
            }}
            className="viyaan-ask-form"
          >
            <input
              type="text"
              aria-label="Ask a business question"
              value={question}
              onChange={e => setQuestion(e.target.value)}
              placeholder="Ask about customers, inventory availability, opportunities, record quality, or company policies..."
              className="viyaan-ask-input"
            />
            <button
              type="submit"
              className="btn btn-primary viyaan-ask-submit"
              disabled={isAsking || !question.trim()}
            >
              <Send size={15} /> Ask AI
            </button>
          </form>
        </div>
      )}

      {/* SUB-TAB 2: BUSINESS INSIGHTS */}
      {subTab === 'INSIGHTS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>Executive Business Snapshot</h4>
            <button className="btn btn-secondary btn-sm" onClick={loadInsights} disabled={loadingInsights}>
              <RefreshCw size={14} /> Refresh
            </button>
          </div>
          {loadingInsights || !insights ? (
            <div style={{ color: 'var(--text-muted)', padding: '2rem', textAlign: 'center' }}>
              {loadingInsights ? 'Loading verified business insights…' : 'No insights available yet.'}
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.9rem' }}>
              {(Array.isArray(insights) ? insights : []).map((card: any) => (
                <div
                  key={card.id}
                  style={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border-medium)',
                    borderRadius: 'var(--radius-md)',
                    padding: '1.1rem',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.45rem',
                  }}
                >
                  <div style={{ fontSize: '0.74rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
                    {card.category}
                  </div>
                  <div style={{ fontSize: '1.05rem', fontWeight: 700, color: '#fff' }}>{card.title}</div>
                  <div style={{ fontSize: '0.84rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>{card.summary}</div>
                  {card.calculation && (
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>{card.calculation}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: KNOWLEDGE DOCUMENTS */}
      {subTab === 'DOCUMENTS' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1.1rem' }}>
          <form
            onSubmit={handleCreateDocument}
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-medium)',
              borderRadius: 'var(--radius-md)',
              padding: '1.15rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.75rem',
            }}
          >
            <h4 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <Plus size={16} /> Add Company Reference Document
            </h4>
            <p style={{ margin: 0, fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Add company policies, pricing guidelines, FAQs, or project notes so the assistant can cite them when answering team questions.
            </p>
            <input
              type="text"
              required
              value={docTitle}
              onChange={e => setDocTitle(e.target.value)}
              placeholder="Document title (e.g., Booking & Cancellation Policy)"
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            />
            <select
              value={docCategory}
              onChange={e => setDocCategory(e.target.value)}
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            >
              <option value="POLICY">Company Policy</option>
              <option value="PROJECT_NOTE">Project Note</option>
              <option value="FAQ">Frequently Asked Questions</option>
              <option value="GUIDE">Sales & Operations Guide</option>
              <option value="GENERAL">General Reference</option>
            </select>
            <textarea
              required
              rows={6}
              value={docContent}
              onChange={e => setDocContent(e.target.value)}
              placeholder="Paste the document text here..."
              style={{ padding: '0.65rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff', resize: 'vertical' }}
            />
            {docMessage && <div style={{ fontSize: '0.82rem', color: 'var(--brand-gold)' }}>{docMessage}</div>}
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingDoc}>
              {savingDoc ? 'Saving…' : 'Save Knowledge Document'}
            </button>
          </form>

          <div
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border-medium)',
              borderRadius: 'var(--radius-md)',
              padding: '1.15rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.75rem',
            }}
          >
            <h4 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <FileText size={16} /> Active Company Documents ({documents.length})
            </h4>
            {loadingDocs ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading documents…</div>
            ) : documents.length === 0 ? (
              <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>
                No company reference documents added yet.
              </div>
            ) : (
              documents.map(doc => (
                <div
                  key={doc.id}
                  style={{
                    background: 'var(--bg-surface-raised)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                    padding: '0.75rem',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: '0.75rem',
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.9rem' }}>{doc.title}</div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
                      {doc.source_type || doc.category || 'COMPANY_DOC'} • Version {doc.version} • {Array.isArray(doc.chunks) ? doc.chunks.length : 1} searchable sections
                    </div>
                  </div>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleDeleteDocument(doc.id)}
                    title="Remove document"
                    style={{ color: '#f87171' }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 4: CONVERSATION HISTORY */}
      {subTab === 'HISTORY' && (
        <div
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            padding: '1.15rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.75rem',
          }}
        >
          <h4 style={{ margin: 0, color: '#fff' }}>Your Private Conversation History</h4>
          <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Only you can view or delete your assistant conversations within this company workspace.
          </p>
          {loadingHistory ? (
            <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>Loading conversations…</div>
          ) : conversations.length === 0 ? (
            <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>No saved conversations yet. Ask a question to start one.</div>
          ) : (
            conversations.map(conv => (
              <div
                key={conv.id}
                style={{
                  background: 'var(--bg-surface-raised)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  padding: '0.75rem 0.9rem',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '0.75rem',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ flex: '1 1 200px' }}>
                  <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.9rem' }}>{conv.title}</div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                    Updated {conv.updated_at ? new Date(conv.updated_at).toLocaleString() : 'recently'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: '0.45rem' }}>
                  <button className="btn btn-primary btn-sm" onClick={() => handleOpenConversation(conv.id)}>
                    Open
                  </button>
                  <button
                    className="btn btn-secondary btn-sm"
                    onClick={() => handleDeleteConversation(conv.id)}
                    style={{ color: '#f87171' }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* SUB-TAB 5: ASSISTANT SETTINGS */}
      {subTab === 'SETTINGS' && (
        <form
          onSubmit={handleSaveConfig}
          style={{
            background: 'var(--bg-surface)',
            border: '1px solid var(--border-medium)',
            borderRadius: 'var(--radius-md)',
            padding: '1.25rem',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.9rem',
            maxWidth: '640px',
          }}
        >
          <h4 style={{ margin: 0, color: '#fff' }}>Business Assistant Configuration</h4>
          <p style={{ margin: 0, fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            By default, all business answers are calculated privately using the built-in verified engine without sending company records to any external AI provider.
          </p>

          {config ? (
            <>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#fff' }}>
                Assistant Engine Mode
                <select
                  value={config.providerType || config.provider_type || 'deterministic_only'}
                  onChange={e => setConfig({ ...config, providerType: e.target.value })}
                  style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                >
                  <option value="deterministic_only">Built-in Verified Engine (No External AI)</option>
                  <option value="openai_compatible">OpenAI-Compatible Cloud Model</option>
                  <option value="ollama">Local Model Server (Ollama)</option>
                  <option value="lm_studio">Local Model Server (LM Studio)</option>
                  <option value="groq">Groq Language Model</option>
                </select>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', color: '#fff' }}>
                <input
                  type="checkbox"
                  checked={Boolean(config.externalAiEnabled ?? config.external_ai_enabled)}
                  onChange={e => setConfig({ ...config, externalAiEnabled: e.target.checked })}
                />
                Allow sending summarized, verified business facts to the selected language model for polished narrative phrasing
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.75rem' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  Model Name (optional)
                  <input
                    type="text"
                    value={config.modelName ?? config.model_name ?? ''}
                    onChange={e => setConfig({ ...config, modelName: e.target.value })}
                    placeholder="e.g., llama3.1 or gpt-4o-mini"
                    style={{ padding: '0.55rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                  Custom Endpoint URL (optional)
                  <input
                    type="text"
                    value={config.endpointUrl ?? config.endpoint_url ?? ''}
                    onChange={e => setConfig({ ...config, endpointUrl: e.target.value })}
                    placeholder="e.g., http://localhost:11434/v1/chat/completions"
                    style={{ padding: '0.55rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                  />
                </label>
              </div>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#fff' }}>
                Customer PII Handling Policy (Before External AI Synthesis)
                <select
                  value={config.piiPolicy || 'MASK_BEFORE_EXTERNAL_AI'}
                  onChange={e => setConfig({ ...config, piiPolicy: e.target.value })}
                  style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
                >
                  <option value="MASK_BEFORE_EXTERNAL_AI">Mask Emails &amp; Phones Before External AI (Recommended)</option>
                  <option value="BLOCK_EXTERNAL_IF_PII">Block External AI When PII Detected (Deterministic Fallback)</option>
                  <option value="ALLOW_STANDARD_REDACTION">Standard Summary Mode</option>
                </select>
              </label>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', padding: '0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                <strong style={{ fontSize: '0.82rem', color: '#fff' }}>Enabled Intelligence Modules</strong>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.4rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                  {[
                    ['dataIntelligence', 'Data Intelligence'],
                    ['customerIntelligence', 'Customer Intelligence'],
                    ['realEstateIntelligence', 'Real-Estate Intelligence'],
                    ['campaignStudio', 'Campaign Studio'],
                    ['communicationExecution', 'Communication Execution'],
                    ['businessAnalytics', 'Unified Analytics'],
                    ['nextBestActions', 'Next Best Actions'],
                  ].map(([k, lbl]) => (
                    <label key={k} style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      <input
                        type="checkbox"
                        checked={config.enabledModules?.[k] !== false}
                        onChange={e =>
                          setConfig({
                            ...config,
                            enabledModules: { ...(config.enabledModules || {}), [k]: e.target.checked },
                          })
                        }
                      />
                      {lbl}
                    </label>
                  ))}
                </div>
              </div>

              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Note: Provider access keys are managed securely on the server and are never exposed in the browser. If an external model is unavailable or times out, the assistant automatically returns the verified built-in answer.
              </div>

              {configMessage && <div style={{ fontSize: '0.84rem', color: 'var(--brand-gold)' }}>{configMessage}</div>}

              <div>
                <button type="submit" className="btn btn-primary btn-sm" disabled={savingConfig}>
                  {savingConfig ? 'Saving…' : 'Save Assistant Settings'}
                </button>
              </div>
            </>
          ) : (
            <div style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>Loading settings…</div>
          )}
        </form>
      )}
    </div>
  );
};
