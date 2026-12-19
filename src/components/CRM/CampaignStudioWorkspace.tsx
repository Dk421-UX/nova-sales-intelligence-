import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Eye,
  FileText,
  History,
  Info,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

interface CampaignStudioWorkspaceProps {
  organizationId?: string;
  projects: Project[];
  initialSection?: StudioSection;
  propertiesEnabled?: boolean;
  onGoToDelivery?: () => void;
}

type StudioSection = 'OVERVIEW' | 'CAMPAIGNS' | 'TEMPLATES' | 'APPROVALS';

const STATUS_STYLE: Record<string, { color: string; bg: string }> = {
  DRAFT: { color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' },
  AUDIENCE_CONFIGURED: { color: '#38bdf8', bg: 'rgba(56,189,248,0.15)' },
  CONTENT_READY: { color: '#c084fc', bg: 'rgba(192,132,252,0.15)' },
  VALIDATION_REQUIRED: { color: '#fbbf24', bg: 'rgba(251,191,36,0.15)' },
  PENDING_APPROVAL: { color: '#f59e0b', bg: 'rgba(245,158,11,0.18)' },
  APPROVED: { color: '#34d399', bg: 'rgba(16,185,129,0.16)' },
  READY_FOR_EXECUTION: { color: '#10b981', bg: 'rgba(16,185,129,0.24)' },
  ARCHIVED: { color: '#64748b', bg: 'rgba(100,116,139,0.16)' },
};

export const CampaignStudioWorkspace: React.FC<CampaignStudioWorkspaceProps> = ({
  organizationId,
  projects,
  initialSection = 'OVERVIEW',
  propertiesEnabled = true,
  onGoToDelivery,
}) => {
  const loadEpochRef = useRef(0);
  const [section, setSection] = useState<StudioSection>(initialSection);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [overview, setOverview] = useState<any | null>(null);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [segments, setSegments] = useState<any[]>([]);

  // Active Campaign Detail
  const [selectedDetail, setSelectedDetail] = useState<any | null>(null);

  // Create Campaign form
  const [newName, setNewName] = useState('');
  const [newObjective, setNewObjective] = useState('');
  const [newType, setNewType] = useState('NEW_PROJECT_ANNOUNCEMENT');
  const [newChannel, setNewChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [newProjectId, setNewProjectId] = useState('');
  const [newLang, setNewLang] = useState<'en' | 'ta'>('en');
  const [newTone, setNewTone] = useState('PROFESSIONAL');
  const [creating, setCreating] = useState(false);

  // Audience Builder controls for active campaign
  const [audSegmentId, setAudSegmentId] = useState('');
  const [audCities, setAudCities] = useState('');
  const [audRequirePurchase, setAudRequirePurchase] = useState(false);
  const [audUseMatching, setAudUseMatching] = useState(false);
  const [audiencePreview, setAudiencePreview] = useState<any | null>(null);
  const [previewingAud, setPreviewingAud] = useState(false);
  const [savingSnap, setSavingSnap] = useState(false);

  // Content Studio controls
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editLang, setEditLang] = useState<'en' | 'ta'>('en');
  const [editTone, setEditTone] = useState('PROFESSIONAL');
  const [savingContent, setSavingContent] = useState(false);
  const [groqBusy, setGroqBusy] = useState(false);
  const [groqResult, setGroqResult] = useState<any | null>(null);

  // Personalization & Validation
  const [persPreviews, setPersPreviews] = useState<any[]>([]);
  const [validating, setValidating] = useState(false);
  const [validationReport, setValidationReport] = useState<any | null>(null);
  const [approvalReason, setApprovalReason] = useState('');

  // Template Library create form
  const [tplName, setTplName] = useState('');
  const [tplChannel, setTplChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [tplLang, setTplLang] = useState<'en' | 'ta'>('en');
  const [tplSubject, setTplSubject] = useState('');
  const [tplBody, setTplBody] = useState(
    'Hello {{customer_name}}, we wanted to share a verified update about {{project_name}} from {{organization_name}}. Please contact {{relationship_owner}} for details. Reply STOP to opt out.'
  );
  const [savingTpl, setSavingTpl] = useState(false);

  useEffect(() => {
    const epoch = ++loadEpochRef.current;
    setSelectedDetail(null);
    setAudiencePreview(null);
    setGroqResult(null);
    setPersPreviews([]);
    setValidationReport(null);
    setNotice(null);
    setError(null);
    void loadAll(epoch);
  }, [organizationId]);

  const loadAll = async (epoch = loadEpochRef.current) => {
    setLoading(true);
    try {
      const [ov, cmp, tpl, seg] = await Promise.all([
        api.getCampaignStudioOverview(),
        api.listStudioCampaigns(),
        api.listStudioTemplates(false),
        api.listCustomerSegments().catch(() => ({ segments: [] })),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setOverview(ov);
      setCampaigns(cmp.campaigns || []);
      setTemplates(tpl.templates || []);
      setSegments((seg as any).segments || []);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setError(err?.message || 'Unable to load Campaign Studio.');
    } finally {
      if (epoch === loadEpochRef.current) setLoading(false);
    }
  };

  const openCampaign = async (campaignId: string) => {
    setError(null);
    setNotice(null);
    setAudiencePreview(null);
    setGroqResult(null);
    setPersPreviews([]);
    try {
      const det = await api.getStudioCampaignDetail(campaignId);
      setSelectedDetail(det);
      setEditSubject(det.campaign.subject_template || '');
      setEditBody(det.campaign.body_template || '');
      setEditNotes(det.campaign.approved_factual_notes || '');
      setEditLang(det.campaign.language_code === 'ta' ? 'ta' : 'en');
      setEditTone(det.campaign.tone_style || 'PROFESSIONAL');
      setAudSegmentId(det.campaign.audience_config?.segmentId || '');
      setAudCities((det.campaign.audience_config?.cities || []).join(', '));
      setAudRequirePurchase(Boolean(det.campaign.audience_config?.requirePurchaseHistory));
      setAudUseMatching(Boolean(det.campaign.audience_config?.usePropertyMatching));
      setValidationReport(det.campaign.validation_summary?.status ? det.campaign.validation_summary : null);
      setSection('CAMPAIGNS');
    } catch (err: any) {
      setError(err?.message || 'Unable to load campaign detail.');
    }
  };

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newObjective.trim()) return;
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createStudioCampaign({
        name: newName.trim(),
        objective: newObjective.trim(),
        campaignType: newType,
        primaryChannel: newChannel,
        targetProjectId: newProjectId || null,
        languageCode: newLang,
        toneStyle: newTone,
      });
      setNewName('');
      setNewObjective('');
      setNotice(`Campaign "${res.campaign.name}" created in DRAFT status.`);
      await loadAll();
      await openCampaign(res.campaign.id);
    } catch (err: any) {
      setError(err?.message || 'Failed to create campaign.');
    } finally {
      setCreating(false);
    }
  };

  const buildAudienceCriteria = () => ({
    segmentId: audSegmentId || null,
    cities: audCities
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
    targetProjectId: selectedDetail?.campaign?.target_project_id || null,
    requirePurchaseHistory: audRequirePurchase,
    usePropertyMatching: audUseMatching,
  });

  const handlePreviewAudience = async () => {
    if (!selectedDetail) return;
    setPreviewingAud(true);
    setError(null);
    try {
      const res = await api.previewStudioAudience({
        channelType: selectedDetail.campaign.primary_channel,
        criteria: buildAudienceCriteria(),
      });
      setAudiencePreview(res.evaluation);
    } catch (err: any) {
      setError(err?.message || 'Audience preview failed.');
    } finally {
      setPreviewingAud(false);
    }
  };

  const handleSaveAudienceSnapshot = async () => {
    if (!selectedDetail) return;
    setSavingSnap(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.saveStudioAudienceSnapshot(selectedDetail.campaign.id, buildAudienceCriteria());
      setAudiencePreview(res.evaluation);
      setNotice(
        `Immutable audience snapshot saved (${res.snapshot.eligible_count} eligible, ${res.snapshot.excluded_count} excluded).`
      );
      await loadAll();
      await openCampaign(selectedDetail.campaign.id);
    } catch (err: any) {
      setError(err?.message || 'Failed to save audience snapshot.');
    } finally {
      setSavingSnap(false);
    }
  };

  const handleSaveContent = async () => {
    if (!selectedDetail) return;
    setSavingContent(true);
    setError(null);
    setNotice(null);
    try {
      await api.updateStudioCampaign(selectedDetail.campaign.id, {
        subjectTemplate: editSubject.trim() || null,
        bodyTemplate: editBody,
        approvedFactualNotes: editNotes.trim() || null,
        languageCode: editLang,
        toneStyle: editTone,
      });
      setNotice('Campaign content draft saved.');
      await loadAll();
      await openCampaign(selectedDetail.campaign.id);
    } catch (err: any) {
      setError(err?.message || 'Failed to save content.');
    } finally {
      setSavingContent(false);
    }
  };

  const handleGroqGenerate = async (action: string) => {
    if (!selectedDetail) return;
    setGroqBusy(true);
    setError(null);
    setGroqResult(null);
    try {
      const res = await api.generateStudioContentWithGroq({
        campaignId: selectedDetail.campaign.id,
        action,
        toneStyle: editTone,
        languageCode: editLang,
        existingSubject: editSubject || null,
        existingBody: editBody || null,
        approvedFactualNotes: editNotes || null,
      });
      setGroqResult(res);
      if (!res.generated && res.errorMessage) {
        setError(res.errorMessage);
      }
    } catch (err: any) {
      setError(err?.message || 'Groq content generation failed. Existing draft preserved.');
    } finally {
      setGroqBusy(false);
    }
  };

  const handlePreviewPersonalization = async () => {
    if (!selectedDetail) return;
    setError(null);
    try {
      const res = await api.previewStudioPersonalization({
        campaignId: selectedDetail.campaign.id,
        subjectTemplate: editSubject || null,
        bodyTemplate: editBody,
      });
      setPersPreviews(res.previews || []);
      if ((res.previews || []).length === 0) {
        setNotice('No eligible customers in the latest snapshot to preview yet.');
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to generate customer personalization preview.');
    }
  };

  const handleValidateCampaign = async () => {
    if (!selectedDetail) return;
    setValidating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.validateStudioCampaign(selectedDetail.campaign.id);
      setValidationReport(res.report);
      setNotice(`Deterministic validation completed: ${res.report.status}.`);
      await loadAll();
      await openCampaign(selectedDetail.campaign.id);
    } catch (err: any) {
      setError(err?.message || 'Campaign validation failed.');
    } finally {
      setValidating(false);
    }
  };

  const handleApprovalAction = async (
    action: 'SUBMIT' | 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES' | 'WITHDRAW' | 'MARK_READY' | 'ARCHIVE'
  ) => {
    if (!selectedDetail) return;
    setError(null);
    setNotice(null);
    try {
      const det = await api.executeStudioApprovalAction(selectedDetail.campaign.id, {
        action,
        reason: approvalReason.trim() || null,
      });
      setSelectedDetail(det);
      setApprovalReason('');
      setNotice(`Campaign action ${action} recorded (status is now ${det.campaign.status}).`);
      await loadAll();
    } catch (err: any) {
      setError(err?.message || `Approval action ${action} failed.`);
    }
  };

  const handleToggleSelfApproval = async () => {
    if (!overview?.policy) return;
    setError(null);
    try {
      await api.updateCampaignStudioPolicy({ allowSelfApproval: !overview.policy.allowSelfApproval });
      setNotice('Organization campaign approval policy updated.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Unable to update policy.');
    }
  };

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim() || !tplBody.trim()) return;
    setSavingTpl(true);
    setError(null);
    setNotice(null);
    try {
      await api.createStudioTemplate({
        name: tplName.trim(),
        channelType: tplChannel,
        languageCode: tplLang,
        subjectTemplate: tplSubject.trim() || null,
        bodyTemplate: tplBody.trim(),
      });
      setTplName('');
      setTplSubject('');
      setNotice('Versioned template created (v1).');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to create template.');
    } finally {
      setSavingTpl(false);
    }
  };

  const handleDuplicateTemplate = async (templateId: string) => {
    setError(null);
    try {
      await api.duplicateStudioTemplate(templateId);
      setNotice('Template duplicated cleanly.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to duplicate template.');
    }
  };

  const handleArchiveTemplate = async (templateId: string) => {
    setError(null);
    try {
      await api.updateStudioTemplate(templateId, { isArchived: true, changeNote: 'Archived from Campaign Studio' });
      setNotice('Template archived.');
      await loadAll();
    } catch (err: any) {
      setError(err?.message || 'Failed to archive template.');
    }
  };

  const metrics = overview?.planningMetrics;
  const catalogs = overview?.catalogs;
  const pendingApprovalCampaigns = campaigns.filter(c => c.status === 'PENDING_APPROVAL');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem', width: '100%' }}>
      {/* Studio Sub-navigation */}
      <div
        style={{
          background: 'var(--bg-surface)',
          border: '1px solid var(--border-medium)',
          borderRadius: 'var(--radius-md)',
          padding: '1rem 1.15rem',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.75rem',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
            <Sparkles size={16} color="#d4af37" />
            <strong style={{ color: '#fff', fontSize: '1rem' }}>Campaign Studio</strong>
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.2rem' }}>
            Plan, personalize, validate, and approve consent-verified campaigns before delivery.
          </div>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          {[
            { key: 'OVERVIEW', label: 'Overview', icon: Info },
            { key: 'CAMPAIGNS', label: `Campaign Builder (${campaigns.length})`, icon: Users },
            { key: 'TEMPLATES', label: `Template Library (${templates.length})`, icon: FileText },
            { key: 'APPROVALS', label: `Approval Center (${pendingApprovalCampaigns.length})`, icon: ClipboardCheck },
          ].map(t => {
            const Icon = t.icon;
            return (
              <button
                key={t.key}
                className={`btn btn-sm ${section === t.key ? 'btn-primary' : 'btn-secondary'}`}
                onClick={() => setSection(t.key as StudioSection)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <Icon size={13} /> {t.label}
              </button>
            );
          })}
          <button className="btn btn-secondary btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {error && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {error}
        </div>
      )}
      {notice && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {notice}
        </div>
      )}

      {/* SECTION 1: OVERVIEW & POLICY */}
      {section === 'OVERVIEW' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {loading ? (
            <div className="card" style={{ padding: '1.5rem', textAlign: 'center', color: '#94a3b8' }}>Loading Campaign Studio overview...</div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>
                {[
                  { label: 'Total Planned Campaigns', value: metrics?.totalCampaigns ?? 0 },
                  { label: 'Pending Approval', value: metrics?.pendingApprovalCount ?? 0 },
                  { label: 'Ready to Send', value: metrics?.readyForExecutionCount ?? 0 },
                  { label: 'Eligible Audience Snapshots', value: metrics?.totalEligibleAudience ?? 0 },
                  { label: 'Excluded (Consent/Contact)', value: metrics?.totalExcludedAudience ?? 0 },
                  {
                    label: 'Personalization Coverage',
                    value:
                      metrics?.averagePersonalizationCoveragePct !== null && metrics?.averagePersonalizationCoveragePct !== undefined
                        ? `${metrics.averagePersonalizationCoveragePct}%`
                        : '—',
                  },
                ].map(kpi => (
                  <div key={kpi.label} className="card" style={{ padding: '0.9rem 1rem' }}>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', textTransform: 'uppercase' }}>{kpi.label}</div>
                    <div style={{ fontSize: '1.45rem', fontWeight: 700, color: '#fff', marginTop: '0.2rem' }}>{kpi.value}</div>
                  </div>
                ))}
              </div>

              {metrics?.metricsNotice && (
                <div style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.24)', fontSize: '0.8rem', color: '#cbd5e1' }}>
                  <Info size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                  {metrics.metricsNotice}
                </div>
              )}

              {overview?.policy && (
                <div className="card" style={{ padding: '1rem 1.2rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
                  <div>
                    <strong style={{ color: '#fff', fontSize: '0.92rem' }}>Organization Governance Policy</strong>
                    <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                      Self-approval: <strong>{overview.policy.allowSelfApproval ? 'Permitted' : 'Blocked (Two-Person Control)'}</strong> · Max audience cap: <strong>{overview.policy.maxAudienceSize}</strong> · Opt-out notice check: <strong>{overview.policy.requireOptOutNotice ? 'Enabled' : 'Optional'}</strong>
                    </div>
                  </div>
                  <button className="btn btn-secondary btn-sm" onClick={handleToggleSelfApproval}>
                    <ShieldCheck size={14} /> Toggle Self-Approval Policy
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* SECTION 2: CAMPAIGN LIST + CREATE + GUIDED WORKFLOW */}
      {section === 'CAMPAIGNS' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1rem' }}>
            {/* Create Campaign Form */}
            <form onSubmit={handleCreateCampaign} className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.95rem' }}>+ Create Planned Campaign</strong>
              <input placeholder="Campaign name (e.g. Festive Greetings 2026)" value={newName} onChange={e => setNewName(e.target.value)} required />
              <input placeholder="Campaign objective (required for validation)" value={newObjective} onChange={e => setNewObjective(e.target.value)} required />
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                <select value={newType} onChange={e => setNewType(e.target.value)}>
                  {(catalogs?.campaignTypes || ['NEW_PROJECT_ANNOUNCEMENT', 'CUSTOMER_FOLLOW_UP', 'FESTIVAL_GREETING']).map((ct: string) => (
                    <option key={ct} value={ct}>{ct.replace(/_/g, ' ')}</option>
                  ))}
                </select>
                <select value={newChannel} onChange={e => setNewChannel(e.target.value as any)}>
                  <option value="WHATSAPP_OFFICIAL">WhatsApp Official</option>
                  <option value="EMAIL_SMTP">Email Channel</option>
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                <select value={newLang} onChange={e => setNewLang(e.target.value as any)}>
                  <option value="en">English</option>
                  <option value="ta">Tamil (தமிழ்)</option>
                </select>
                <select value={newTone} onChange={e => setNewTone(e.target.value)}>
                  {(catalogs?.tonePresets || ['PROFESSIONAL', 'FRIENDLY', 'PREMIUM', 'CONCISE']).map((tp: string) => (
                    <option key={tp} value={tp}>{tp}</option>
                  ))}
                </select>
              </div>
              <select value={newProjectId} onChange={e => setNewProjectId(e.target.value)}>
                <option value="">Target Project (Optional)</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name} ({p.city})</option>
                ))}
              </select>
              <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
                <Plus size={14} /> {creating ? 'Creating...' : 'Create Campaign Draft'}
              </button>
            </form>

            {/* Campaign List */}
            <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
              <strong style={{ color: '#fff', fontSize: '0.95rem' }}>Planned Campaigns ({campaigns.length})</strong>
              {campaigns.length === 0 ? (
                <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No campaigns planned yet. Create your first campaign draft on the left.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', maxHeight: 280, overflowY: 'auto' }}>
                  {campaigns.map(c => {
                    const st = STATUS_STYLE[c.status] || STATUS_STYLE.DRAFT;
                    const active = selectedDetail?.campaign?.id === c.id;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => void openCampaign(c.id)}
                        style={{
                          textAlign: 'left',
                          padding: '0.65rem 0.75rem',
                          borderRadius: 8,
                          background: active ? 'rgba(212,175,55,0.14)' : 'rgba(15,23,42,0.5)',
                          border: `1px solid ${active ? 'rgba(212,175,55,0.55)' : 'rgba(148,163,184,0.18)'}`,
                          cursor: 'pointer',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                          <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{c.name}</strong>
                          <span style={{ fontSize: '0.68rem', fontWeight: 700, padding: '0.15rem 0.48rem', borderRadius: 999, color: st.color, background: st.bg }}>
                            {c.status}
                          </span>
                        </div>
                        <div style={{ fontSize: '0.75rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                          {c.campaign_type.replace(/_/g, ' ')} · {c.primary_channel} · {String(c.language_code || 'en').toUpperCase()}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Active Campaign Guided Workflow */}
          {selectedDetail && (
            <div className="card" style={{ padding: '1.2rem', display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', borderBottom: '1px solid rgba(148,163,184,0.2)', paddingBottom: '0.75rem' }}>
                <div>
                  <h3 style={{ margin: 0, color: '#fff', fontSize: '1.05rem' }}>{selectedDetail.campaign.name}</h3>
                  <div style={{ fontSize: '0.8rem', color: '#94a3b8', marginTop: '0.15rem' }}>
                    Objective: {selectedDetail.campaign.objective} · Status: <strong style={{ color: '#d4af37' }}>{selectedDetail.campaign.status}</strong>
                  </div>
                </div>
                <span style={{ fontSize: '0.75rem', color: '#94a3b8' }}>
                  No messages are sent in Stage 5.5
                </span>
              </div>

              {/* Step 3-5: Intelligent Audience Builder */}
              <div style={{ padding: '0.9rem', borderRadius: 10, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                <strong style={{ color: '#fff', fontSize: '0.9rem' }}>1. Intelligent Audience Builder &amp; Eligibility Snapshot</strong>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.55rem' }}>
                  <select value={audSegmentId} onChange={e => setAudSegmentId(e.target.value)}>
                    <option value="">All Organization Customers</option>
                    {segments.map(s => (
                      <option key={s.id} value={s.id}>{s.name} ({s.last_member_count || 0})</option>
                    ))}
                  </select>
                  <input placeholder="Cities (comma separated, optional)" value={audCities} onChange={e => setAudCities(e.target.value)} />
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <input type="checkbox" checked={audRequirePurchase} onChange={e => setAudRequirePurchase(e.target.checked)} />
                    Only customers with purchase history
                  </label>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                    <input type="checkbox" checked={audUseMatching} onChange={e => setAudUseMatching(e.target.checked)} />
                    Filter by Stage 5.4 Property Matching
                  </label>
                </div>
                <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handlePreviewAudience} disabled={previewingAud}>
                    <Eye size={13} /> {previewingAud ? 'Evaluating...' : 'Preview Eligibility'}
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSaveAudienceSnapshot} disabled={savingSnap}>
                    <ShieldCheck size={13} /> {savingSnap ? 'Snapshotting...' : 'Save Immutable Snapshot'}
                  </button>
                </div>

                {(audiencePreview || selectedDetail.latestSnapshot) && (() => {
                  const ev = audiencePreview || {
                    totalMatchedCrm: selectedDetail.latestSnapshot.total_matched_crm,
                    eligibleCount: selectedDetail.latestSnapshot.eligible_count,
                    excludedCount: selectedDetail.latestSnapshot.excluded_count,
                    optedOutCount: selectedDetail.latestSnapshot.opted_out_count,
                    unspecifiedConsentCount: selectedDetail.latestSnapshot.unspecified_consent_count,
                    invalidContactCount: selectedDetail.latestSnapshot.invalid_contact_count,
                    duplicateContactCount: selectedDetail.latestSnapshot.duplicate_contact_count,
                    members: selectedDetail.latestSnapshot.members_snapshot || [],
                  };
                  const excludedList = (ev.members || []).filter((m: any) => !m.eligible);
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem', fontSize: '0.8rem', color: '#cbd5e1' }}>
                      <div>
                        Matched CRM: <strong>{ev.totalMatchedCrm}</strong> · Eligible: <strong style={{ color: '#34d399' }}>{ev.eligibleCount}</strong> · Excluded: <strong style={{ color: '#fca5a5' }}>{ev.excludedCount}</strong> (Opted-out: {ev.optedOutCount}, Unspecified consent: {ev.unspecifiedConsentCount}, Invalid contact: {ev.invalidContactCount}, Duplicate: {ev.duplicateContactCount})
                      </div>
                      {excludedList.length > 0 && (
                        <div style={{ maxHeight: 140, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                          {excludedList.slice(0, 15).map((ex: any) => (
                            <div key={ex.customerId} style={{ padding: '0.35rem 0.55rem', borderRadius: 6, background: 'rgba(239,68,68,0.08)', fontSize: '0.76rem' }}>
                              <strong>{ex.customerName}</strong> — {(ex.exclusionReasons || []).join('; ')}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>

              {/* Step 6: Content Studio + Groq Assist */}
              <div style={{ padding: '0.9rem', borderRadius: 10, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem' }}>2. Content Studio &amp; Groq AI Assist</strong>
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    <select value={editLang} onChange={e => setEditLang(e.target.value as any)}>
                      <option value="en">English</option>
                      <option value="ta">Tamil (தமிழ்)</option>
                    </select>
                    <select value={editTone} onChange={e => setEditTone(e.target.value)}>
                      {(catalogs?.tonePresets || ['PROFESSIONAL', 'FRIENDLY', 'PREMIUM', 'CONCISE']).map((tp: string) => (
                        <option key={tp} value={tp}>{tp}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <input placeholder="Subject line (required for Email)" value={editSubject} onChange={e => setEditSubject(e.target.value)} />
                <textarea rows={4} placeholder="Write or generate message body using verified {{variables}}..." value={editBody} onChange={e => setEditBody(e.target.value)} />
                <input placeholder="Approved factual campaign notes (grounds any specific offers/details)" value={editNotes} onChange={e => setEditNotes(e.target.value)} />

                {/* Safe Variable Inserter */}
                <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                  {['customer_name', 'organization_name', 'project_name', 'matched_property', 'verified_price', 'relationship_owner'].map(v => (
                    <button
                      key={v}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ fontSize: '0.72rem', padding: '0.2rem 0.45rem' }}
                      onClick={() => setEditBody(prev => `${prev}${prev ? ' ' : ''}{{${v}}}`)}
                    >
                      + {`{{${v}}}`}
                    </button>
                  ))}
                </div>

                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSaveContent} disabled={savingContent}>
                    {savingContent ? 'Saving...' : 'Save Content Draft'}
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleGroqGenerate('DRAFT')} disabled={groqBusy}>
                    <Sparkles size={13} /> {groqBusy ? 'Groq Working...' : 'Groq Draft'}
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleGroqGenerate('REWRITE')} disabled={groqBusy}>
                    Groq Rewrite
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleGroqGenerate('TRANSLATE_TAMIL_ENGLISH')} disabled={groqBusy}>
                    Groq Tamil/English Variant
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handlePreviewPersonalization}>
                    <Eye size={13} /> Preview Customer Messages
                  </button>
                </div>

                {groqResult?.generated && (
                  <div style={{ padding: '0.75rem', borderRadius: 8, background: 'rgba(212,175,55,0.1)', border: '1px solid rgba(212,175,55,0.35)', fontSize: '0.8rem', color: '#e2e8f0' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.35rem', flexWrap: 'wrap', gap: '0.4rem' }}>
                      <strong>Groq Suggestion ({groqResult.providerUsed}) — Human Review Required</strong>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => {
                          if (groqResult.subjectSuggestion) setEditSubject(groqResult.subjectSuggestion);
                          if (groqResult.bodySuggestion) setEditBody(groqResult.bodySuggestion);
                          setNotice('Applied Groq suggestion into draft editor — review and save before validating.');
                        }}
                      >
                        Apply to Draft
                      </button>
                    </div>
                    {groqResult.subjectSuggestion && <div><strong>Subject:</strong> {groqResult.subjectSuggestion}</div>}
                    <div style={{ whiteSpace: 'pre-wrap', marginTop: '0.25rem' }}>{groqResult.bodySuggestion}</div>
                    {groqResult.languageReviewNotice && <div style={{ color: '#fde68a', marginTop: '0.3rem' }}>{groqResult.languageReviewNotice}</div>}
                  </div>
                )}

                {persPreviews.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                    <strong style={{ fontSize: '0.82rem', color: '#f8fafc' }}>Customer-Specific Verified Previews ({persPreviews.length})</strong>
                    {persPreviews.map(pp => (
                      <div key={pp.customerId} style={{ padding: '0.65rem 0.8rem', borderRadius: 8, background: 'rgba(30,41,59,0.75)', fontSize: '0.8rem', color: '#e2e8f0' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem' }}>
                          <strong>{pp.customerName}</strong>
                          {pp.preview.requiresHumanReview && (
                            <span style={{ color: '#fbbf24', fontSize: '0.72rem' }}>
                              <AlertTriangle size={11} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                              Missing fields: {pp.preview.missingVariables.join(', ')}
                            </span>
                          )}
                        </div>
                        {pp.preview.renderedSubject && <div style={{ color: '#94a3b8', marginTop: '0.2rem' }}>Subject: {pp.preview.renderedSubject}</div>}
                        <div style={{ whiteSpace: 'pre-wrap', marginTop: '0.25rem' }}>{pp.preview.renderedBody}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Step 8-10: Deterministic Validation & Approval Workflow */}
              <div style={{ padding: '0.9rem', borderRadius: 10, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.9rem' }}>3. Deterministic Validation &amp; Approval Workflow</strong>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleValidateCampaign} disabled={validating}>
                    <ClipboardCheck size={13} /> {validating ? 'Validating...' : 'Run Deterministic Validation'}
                  </button>
                </div>

                {validationReport && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.8rem' }}>
                    <div>
                      Validation Status:{' '}
                      <strong
                        style={{
                          color:
                            validationReport.status === 'PASS'
                              ? '#34d399'
                              : validationReport.status === 'WARNING'
                                ? '#fbbf24'
                                : '#f87171',
                        }}
                      >
                        {validationReport.status}
                      </strong>{' '}
                      · Personalization Coverage: {validationReport.personalizationCoveragePct}%
                    </div>
                    {(validationReport.blockingIssues || []).map((b: any) => (
                      <div key={b.code} style={{ color: '#fca5a5' }}>• [BLOCKING] {b.message}</div>
                    ))}
                    {(validationReport.warnings || []).map((w: any) => (
                      <div key={w.code} style={{ color: '#fde68a' }}>• [WARNING] {w.message}</div>
                    ))}
                    {(validationReport.passedChecks || []).length > 0 && (
                      <div style={{ color: '#6ee7b7' }}>
                        <CheckCircle2 size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                        Passed {validationReport.passedChecks.length} deterministic check(s).
                      </div>
                    )}
                  </div>
                )}

                <input
                  placeholder="Approval / review reason or change notes (recorded in audit history)"
                  value={approvalReason}
                  onChange={e => setApprovalReason(e.target.value)}
                />

                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {['AUDIENCE_CONFIGURED', 'CONTENT_READY', 'VALIDATION_REQUIRED'].includes(selectedDetail.campaign.status) && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleApprovalAction('SUBMIT')}>
                      Submit for Approval
                    </button>
                  )}
                  {selectedDetail.campaign.status === 'PENDING_APPROVAL' && (
                    <>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleApprovalAction('APPROVE')}>
                        Approve Campaign
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleApprovalAction('REQUEST_CHANGES')}>
                        Request Changes
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleApprovalAction('REJECT')}>
                        Reject
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleApprovalAction('WITHDRAW')}>
                        Withdraw
                      </button>
                    </>
                  )}
                  {selectedDetail.campaign.status === 'APPROVED' && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleApprovalAction('MARK_READY')}>
                      Mark Ready to Send
                    </button>
                  )}
                  {selectedDetail.campaign.status === 'READY_FOR_EXECUTION' && onGoToDelivery && (
                    <button type="button" className="btn btn-primary btn-sm" onClick={onGoToDelivery}>
                      Proceed to Delivery &amp; Activity →
                    </button>
                  )}
                  {selectedDetail.campaign.status !== 'ARCHIVED' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleApprovalAction('ARCHIVE')}>
                      <Archive size={13} /> Archive
                    </button>
                  )}
                </div>

                {(selectedDetail.approvalHistory || []).length > 0 && (
                  <div style={{ borderTop: '1px solid rgba(148,163,184,0.16)', paddingTop: '0.55rem' }}>
                    <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#94a3b8', marginBottom: '0.35rem' }}>
                      <History size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                      Approval Audit History
                    </div>
                    {selectedDetail.approvalHistory.map((h: any) => (
                      <div key={h.id} style={{ fontSize: '0.76rem', color: '#cbd5e1', marginBottom: '0.2rem' }}>
                        <strong>{h.action}</strong> ({h.previous_status} → {h.new_status}) {h.reason ? `— "${h.reason}"` : ''} · {new Date(h.created_at).toLocaleString()}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SECTION 3: VERSIONED TEMPLATE LIBRARY */}
      {section === 'TEMPLATES' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          <form onSubmit={handleCreateTemplate} className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.95rem' }}>+ New Versioned Message Template</strong>
            <input placeholder="Template name" value={tplName} onChange={e => setTplName(e.target.value)} required />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <select value={tplChannel} onChange={e => setTplChannel(e.target.value as any)}>
                <option value="WHATSAPP_OFFICIAL">WhatsApp Official</option>
                <option value="EMAIL_SMTP">Email Channel</option>
              </select>
              <select value={tplLang} onChange={e => setTplLang(e.target.value as any)}>
                <option value="en">English</option>
                <option value="ta">Tamil (தமிழ்)</option>
              </select>
            </div>
            <input placeholder="Subject template (optional for WhatsApp)" value={tplSubject} onChange={e => setTplSubject(e.target.value)} />
            <textarea rows={4} value={tplBody} onChange={e => setTplBody(e.target.value)} required />
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingTpl}>
              <Plus size={14} /> {savingTpl ? 'Saving...' : 'Create Template (v1)'}
            </button>
          </form>

          <div className="card" style={{ padding: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <strong style={{ color: '#fff', fontSize: '0.95rem' }}>Template Library ({templates.length})</strong>
            {templates.length === 0 ? (
              <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>No active templates yet.</div>
            ) : (
              templates.map(t => (
                <div key={t.id} style={{ padding: '0.7rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem' }}>
                    <strong style={{ color: '#fff', fontSize: '0.85rem' }}>
                      {t.name} <span style={{ color: '#d4af37' }}>v{t.currentVersion}</span>
                    </strong>
                    <div style={{ display: 'flex', gap: '0.35rem' }}>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleDuplicateTemplate(t.id)}>
                        <Copy size={12} /> Copy
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleArchiveTemplate(t.id)}>
                        <Archive size={12} />
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: '0.2rem' }}>
                    {t.channel_type} · {String(t.language_code || 'en').toUpperCase()} · Variables: {(t.variablesUsed || []).join(', ') || 'None'}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#cbd5e1', marginTop: '0.3rem', whiteSpace: 'pre-wrap' }}>{t.body_template}</div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SECTION 4: APPROVAL CENTER */}
      {section === 'APPROVALS' && (
        <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <strong style={{ color: '#fff', fontSize: '0.95rem' }}>Approval Center — Pending Review ({pendingApprovalCampaigns.length})</strong>
          {pendingApprovalCampaigns.length === 0 ? (
            <div style={{ fontSize: '0.84rem', color: '#94a3b8' }}>No campaigns are currently awaiting approval.</div>
          ) : (
            pendingApprovalCampaigns.map(c => (
              <div key={c.id} style={{ padding: '0.8rem', borderRadius: 8, background: 'rgba(245,158,11,0.09)', border: '1px solid rgba(245,158,11,0.3)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
                <div>
                  <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{c.name}</strong>
                  <div style={{ fontSize: '0.78rem', color: '#cbd5e1' }}>{c.objective}</div>
                </div>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void openCampaign(c.id)}>
                  Review &amp; Decide
                </button>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
