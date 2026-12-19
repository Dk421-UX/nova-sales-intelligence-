import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import {
  MessageSquare,
  Send,
  ShieldCheck,
  FileText,
  Settings,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Plus,
  RefreshCw,
  Sparkles,
  Zap,
  Inbox,
} from 'lucide-react';
import { CampaignStudioWorkspace } from './CampaignStudioWorkspace.tsx';
import { CommunicationExecutionWorkspace } from './CommunicationExecutionWorkspace.tsx';
import { SharedInboxWorkspace } from './SharedInboxWorkspace.tsx';
import { TeamChatAndNotificationsPanel } from './TeamChatAndNotificationsPanel.tsx';
import { ConnectIntelligenceAndGovernancePanel } from './ConnectIntelligenceAndGovernancePanel.tsx';

interface CommunicationsWorkspaceProps {
  organizationId?: string;
  projects: Project[];
  initialSubTab?: 'INBOX' | 'TEAM_CHAT' | 'INTELLIGENCE' | 'EXECUTION' | 'CONSENTS' | 'TEMPLATES' | 'CHANNELS';
  isAdmin?: boolean;
}

const PURPOSES = [
  { value: 'RELATIONSHIP_MAINTENANCE', label: 'Relationship Check-In' },
  { value: 'NEW_PROJECT_ANNOUNCEMENT', label: 'New Project Announcement' },
  { value: 'PROJECT_UPDATE', label: 'Project Update' },
  { value: 'ENQUIRY_FOLLOWUP', label: 'Enquiry Follow-Up' },
  { value: 'SERVICE_UPDATE', label: 'Customer Service Update' },
  { value: 'EVENT_INVITATION', label: 'Event / Site Visit Invitation' },
  { value: 'FEEDBACK_REQUEST', label: 'Customer Feedback Request' },
];

export const CommunicationsWorkspace: React.FC<CommunicationsWorkspaceProps> = ({
  organizationId,
  projects,
  initialSubTab = 'INBOX',
  isAdmin = true,
}) => {
  const loadEpochRef = useRef(0);
  const [subTab, setSubTab] = useState<'INBOX' | 'TEAM_CHAT' | 'INTELLIGENCE' | 'STUDIO' | 'EXECUTION' | 'CAMPAIGNS' | 'CONSENTS' | 'TEMPLATES' | 'CHANNELS'>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);
  const [overview, setOverview] = useState<any | null>(null);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [selectedCampaign, setSelectedCampaign] = useState<{ campaign: any; messages: any[] } | null>(null);
  const [consents, setConsents] = useState<any[]>([]);
  const [consentChannelFilter, setConsentChannelFilter] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [templates, setTemplates] = useState<any[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Campaign Builder form
  const [campName, setCampName] = useState('');
  const [campChannel, setCampChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [campPurpose, setCampPurpose] = useState('RELATIONSHIP_MAINTENANCE');
  const [campTargetProjectId, setCampTargetProjectId] = useState('');
  const [campTemplateId, setCampTemplateId] = useState('');
  const [creatingCamp, setCreatingCamp] = useState(false);

  // Template Builder form
  const [tplName, setTplName] = useState('');
  const [tplChannel, setTplChannel] = useState<'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP'>('WHATSAPP_OFFICIAL');
  const [tplPurpose, setTplPurpose] = useState('NEW_PROJECT_ANNOUNCEMENT');
  const [tplProviderName, setTplProviderName] = useState('');
  const [tplBody, setTplBody] = useState('Hello {{first_name}}, thank you for your association with {{company_name}}. We would love to share verified updates about {{target_project}}. Reply STOP to opt out.');
  const [savingTpl, setSavingTpl] = useState(false);

  // Draft editing
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');

  useEffect(() => {
    // Stage 5.1A: Immediately clear previous organization state on workspace switch and invalidate stale responses
    loadEpochRef.current += 1;
    setOverview(null);
    setCampaigns([]);
    setSelectedCampaign(null);
    setConsents([]);
    setTemplates([]);
    setEditingMsgId(null);
    setEditingBody('');
    setNotice(null);
    setErrorMsg(null);
    setCampTargetProjectId('');
    setCampTemplateId('');
    void loadAll(loadEpochRef.current);
    void loadConsents(consentChannelFilter, loadEpochRef.current);
  }, [organizationId]);

  useEffect(() => {
    void loadConsents(consentChannelFilter, loadEpochRef.current);
  }, [consentChannelFilter]);

  const loadAll = async (epoch = loadEpochRef.current) => {
    try {
      const [ov, cmp, tpl] = await Promise.all([
        api.getCommunicationsOverview(),
        api.listCommunicationCampaigns(),
        api.listCommunicationTemplates(),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setOverview(ov.overview || null);
      setCampaigns(cmp.campaigns || []);
      setTemplates(tpl.templates || []);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setErrorMsg(err?.message || 'Unable to load communications data.');
    }
  };

  const loadConsents = async (channel: 'WHATSAPP_OFFICIAL' | 'EMAIL_SMTP', epoch = loadEpochRef.current) => {
    try {
      const res = await api.listCommunicationConsents(channel);
      if (epoch !== loadEpochRef.current) return;
      setConsents(res.consents || []);
    } catch {
      if (epoch !== loadEpochRef.current) return;
      setConsents([]);
    }
  };

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!campName.trim()) return;
    setCreatingCamp(true);
    setNotice(null);
    setErrorMsg(null);
    try {
      const res = await api.createCommunicationCampaign({
        name: campName.trim(),
        channelType: campChannel,
        purpose: campPurpose,
        targetProjectId: campTargetProjectId || null,
        templateId: campTemplateId || null,
      });
      setCampName('');
      setNotice(`Campaign "${res.campaign.name}" created with ${res.campaign.eligible_count} eligible draft(s) and ${res.campaign.blocked_consent_count} blocked by consent/address rules.`);
      await loadAll();
      const det = await api.getCommunicationCampaignDetail(res.campaign.id);
      setSelectedCampaign(det);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not create campaign.');
    } finally {
      setCreatingCamp(false);
    }
  };

  const handleOpenCampaign = async (campaignId: string) => {
    setErrorMsg(null);
    try {
      const det = await api.getCommunicationCampaignDetail(campaignId);
      setSelectedCampaign(det);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not open campaign.');
    }
  };

  const handleSaveDraft = async (messageId: string) => {
    if (!selectedCampaign) return;
    try {
      await api.updateCommunicationMessageDraft(messageId, { personalizedBody: editingBody });
      setEditingMsgId(null);
      const det = await api.getCommunicationCampaignDetail(selectedCampaign.campaign.id);
      setSelectedCampaign(det);
      setNotice('Personalized message draft updated.');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save draft.');
    }
  };

  const handleApproveCampaign = async (campaignId: string) => {
    try {
      await api.approveCommunicationCampaign(campaignId);
      setNotice('Campaign approved. Review recipients and confirm before sending.');
      await loadAll();
      await handleOpenCampaign(campaignId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to approve campaign.');
    }
  };

  const handleExecuteCampaign = async (campaignId: string) => {
    if (!window.confirm('Confirm sending this approved campaign to all consented, eligible recipients?')) return;
    try {
      const res = await api.executeCommunicationCampaign(campaignId, true);
      setNotice(`Execution finished: ${res.sentCount} sent, ${res.failedCount} failed, ${res.blockedCount} blocked by consent.`);
      await loadAll();
      await handleOpenCampaign(campaignId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to execute campaign.');
    }
  };

  const handleCancelCampaign = async (campaignId: string) => {
    try {
      await api.cancelCommunicationCampaign(campaignId);
      setNotice('Campaign cancelled.');
      await loadAll();
      await handleOpenCampaign(campaignId);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to cancel campaign.');
    }
  };

  const handleUpdateConsent = async (customerId: string, status: 'OPTED_IN' | 'OPTED_OUT' | 'UNSPECIFIED') => {
    try {
      await api.setCustomerConsent(customerId, { channelType: consentChannelFilter, consentStatus: status });
      setNotice('Customer consent preference saved.');
      await Promise.all([loadConsents(consentChannelFilter), loadAll()]);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update consent.');
    }
  };

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim() || !tplBody.trim()) return;
    setSavingTpl(true);
    try {
      await api.createCommunicationTemplate({
        name: tplName.trim(),
        channelType: tplChannel,
        purpose: tplPurpose,
        providerTemplateName: tplProviderName.trim() || null,
        bodyTemplate: tplBody.trim(),
      });
      setTplName('');
      setTplProviderName('');
      setNotice('Message template saved as Draft. Approve it before using in WhatsApp campaigns.');
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save template.');
    } finally {
      setSavingTpl(false);
    }
  };

  const handleApproveTemplate = async (templateId: string, status: 'APPROVED' | 'REJECTED') => {
    try {
      await api.updateCommunicationTemplateStatus(templateId, status);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update template status.');
    }
  };

  const handleSaveChannel = async (ch: any) => {
    try {
      await api.updateCommunicationChannel({
        channelType: ch.channelType,
        displayLabel: ch.displayLabel,
        senderIdentifier: ch.senderIdentifier || null,
        businessAccountId: ch.businessAccountId || null,
        isEnabled: Boolean(ch.isEnabled),
      });
      setNotice(`${ch.displayLabel} configuration updated.`);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update channel configuration.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', width: '100%' }}>
      {/* Header & KPI Bar */}
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem', marginBottom: '1rem' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.25rem' }}>
              <MessageSquare size={18} style={{ color: 'var(--brand-gold)' }} />
              <h3 style={{ margin: 0, fontSize: '1.15rem', color: '#fff' }}>Customer Communications Centre</h3>
            </div>
            <p style={{ margin: 0, fontSize: '0.84rem', color: 'var(--text-muted)' }}>
              Consent-enforced personalized customer outreach over Official WhatsApp Business Platform and Email. Opted-out or unconsented contacts are always blocked.
            </p>
          </div>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
            {[
              { key: 'INBOX', label: 'Shared Inbox', icon: Inbox, visible: true },
              { key: 'TEAM_CHAT', label: 'Team Chat & Alerts', icon: MessageSquare, visible: true },
              { key: 'INTELLIGENCE', label: 'AI, Workflows & Analytics', icon: Sparkles, visible: true },
              { key: 'EXECUTION', label: 'Delivery Monitor', icon: Zap, visible: true },
              { key: 'CONSENTS', label: 'Consent & Opt-Outs', icon: ShieldCheck, visible: true },
              { key: 'TEMPLATES', label: `Templates (${templates.length})`, icon: FileText, visible: true },
              { key: 'CHANNELS', label: 'Channel Setup', icon: Settings, visible: isAdmin },
            ]
              .filter(tab => tab.visible)
              .map(tab => {
              const Icon = tab.icon;
              return (
                <button
                  key={tab.key}
                  className={`btn btn-sm ${subTab === tab.key ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setSubTab(tab.key as any)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <Icon size={14} /> {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Metrics Strip */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.65rem' }}>
          {[
            { label: 'Opted-In Consents', value: overview?.stats?.opted_in_consents ?? 0 },
            { label: 'Opted-Out Blocked', value: overview?.stats?.opted_out_consents ?? 0 },
            { label: 'Approved Templates', value: overview?.stats?.approved_templates ?? 0 },
            { label: 'Messages Sent', value: overview?.stats?.total_sent ?? 0 },
            { label: 'Delivered', value: overview?.stats?.total_delivered ?? 0 },
            { label: 'Customer Replies', value: overview?.stats?.total_replies ?? 0 },
          ].map(card => (
            <div key={card.label} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.7rem 0.85rem' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{card.label}</div>
              <div style={{ fontSize: '1.2rem', fontWeight: 700, color: '#fff' }}>{card.value}</div>
            </div>
          ))}
        </div>
      </div>

      {notice && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(16, 185, 129, 0.14)', border: '1px solid rgba(16, 185, 129, 0.35)', color: '#6ee7b7', fontSize: '0.84rem' }}>
          {notice}
        </div>
      )}
      {errorMsg && (
        <div style={{ padding: '0.75rem 1rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.84rem' }}>
          {errorMsg}
        </div>
      )}

      {/* SUB-TAB: VIYAAN CONNECT SHARED BUSINESS INBOX (Phase 2) */}
      {subTab === 'INBOX' && (
        <SharedInboxWorkspace organizationId={organizationId} isAdmin={isAdmin} />
      )}

      {/* SUB-TAB: VIYAAN CONNECT INTERNAL TEAM CHAT & NOTIFICATIONS (Phase 4) */}
      {subTab === 'TEAM_CHAT' && (
        <TeamChatAndNotificationsPanel organizationId={organizationId} isAdmin={isAdmin} />
      )}

      {/* SUB-TAB: VIYAAN CONNECT AI, WORKFLOWS, ANALYTICS & PRIVACY (Phase 5) */}
      {subTab === 'INTELLIGENCE' && (
        <ConnectIntelligenceAndGovernancePanel organizationId={organizationId} isAdmin={isAdmin} />
      )}

      {/* SUB-TAB 0: STAGE 5.5 INTELLIGENT CAMPAIGN STUDIO */}
      {subTab === 'STUDIO' && (
        <CampaignStudioWorkspace organizationId={organizationId} projects={projects} />
      )}

      {/* SUB-TAB 0B: STAGE 5.6 MULTI-CHANNEL EXECUTION ENGINE */}
      {subTab === 'EXECUTION' && (
        <CommunicationExecutionWorkspace organizationId={organizationId} />
      )}

      {/* SUB-TAB 1: CAMPAIGNS */}
      {subTab === 'CAMPAIGNS' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(310px, 1fr))', gap: '1rem' }}>
          <form
            onSubmit={handleCreateCampaign}
            style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}
          >
            <h4 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
              <Plus size={16} /> Create Personalized Campaign
            </h4>
            <input
              type="text"
              required
              value={campName}
              onChange={e => setCampName(e.target.value)}
              placeholder="Campaign name (e.g., Q4 Existing Customer Check-In)"
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            />
            <select
              value={campChannel}
              onChange={e => setCampChannel(e.target.value as any)}
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            >
              <option value="WHATSAPP_OFFICIAL">Official WhatsApp Business Platform</option>
              <option value="EMAIL_SMTP">Company Email</option>
            </select>
            <select
              value={campPurpose}
              onChange={e => setCampPurpose(e.target.value)}
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            >
              {PURPOSES.map(p => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>
            {projects.length > 0 && (
              <select
                value={campTargetProjectId}
                onChange={e => setCampTargetProjectId(e.target.value)}
                style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
              >
                <option value="">No specific target project (optional)</option>
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name} ({p.city})</option>
                ))}
              </select>
            )}
            <select
              value={campTemplateId}
              onChange={e => setCampTemplateId(e.target.value)}
              style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            >
              <option value="">Auto-generate grounded personalized drafts</option>
              {templates
                .filter(t => t.channel_type === campChannel && t.approval_status === 'APPROVED')
                .map(t => (
                  <option key={t.id} value={t.id}>{t.name} (Approved)</option>
                ))}
            </select>
            <button type="submit" className="btn btn-primary btn-sm" disabled={creatingCamp}>
              {creatingCamp ? 'Generating Drafts…' : 'Generate Personalized Drafts'}
            </button>
          </form>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>Recent Campaigns ({campaigns.length})</h4>
            {campaigns.length === 0 ? (
              <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>No campaigns created yet.</div>
            ) : (
              campaigns.map(c => (
                <div key={c.id} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.75rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.65rem', flexWrap: 'wrap' }}>
                  <div>
                    <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.9rem' }}>{c.name}</div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                      {c.status} • Eligible: {c.eligible_count} • Blocked: {c.blocked_consent_count} • Sent: {c.sent_count} • Replies: {c.replied_count}
                    </div>
                  </div>
                  <button className="btn btn-secondary btn-sm" onClick={() => handleOpenCampaign(c.id)}>Review</button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Campaign Detail & Human Approval Drawer */}
      {subTab === 'CAMPAIGNS' && selectedCampaign && (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(212, 175, 55, 0.35)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
            <div>
              <h4 style={{ margin: 0, color: '#fff' }}>{selectedCampaign.campaign.name} ({selectedCampaign.campaign.status})</h4>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Channel: {selectedCampaign.campaign.channel_type} • Eligible: {selectedCampaign.campaign.eligible_count} • Blocked by Consent: {selectedCampaign.campaign.blocked_consent_count}
              </div>
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              {selectedCampaign.campaign.status === 'DRAFT' && (
                <button className="btn btn-primary btn-sm" onClick={() => handleApproveCampaign(selectedCampaign.campaign.id)}>
                  <CheckCircle2 size={14} /> Approve Campaign
                </button>
              )}
              {selectedCampaign.campaign.status === 'APPROVED' && (
                <button className="btn btn-primary btn-sm" onClick={() => handleExecuteCampaign(selectedCampaign.campaign.id)}>
                  <Send size={14} /> Confirm &amp; Execute Send
                </button>
              )}
              {['DRAFT', 'APPROVED'].includes(selectedCampaign.campaign.status) && (
                <button className="btn btn-secondary btn-sm" style={{ color: '#f87171' }} onClick={() => handleCancelCampaign(selectedCampaign.campaign.id)}>
                  <XCircle size={14} /> Cancel
                </button>
              )}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            {selectedCampaign.messages.map((m: any) => (
              <div key={m.id} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.8rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.35rem' }}>
                  <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{m.customer_name} ({m.recipient_address || 'No contact'})</strong>
                  <span style={{ fontSize: '0.72rem', fontWeight: 700, color: m.delivery_status === 'BLOCKED_CONSENT' || m.delivery_status === 'FAILED' ? '#f87171' : '#34d399' }}>
                    {m.delivery_status} • Consent: {m.consent_snapshot}
                  </span>
                </div>
                {editingMsgId === m.id ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                    <textarea rows={3} value={editingBody} onChange={e => setEditingBody(e.target.value)} style={{ width: '100%', padding: '0.5rem', background: 'var(--bg-surface)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-sm)' }} />
                    <div style={{ display: 'flex', gap: '0.45rem' }}>
                      <button className="btn btn-primary btn-sm" onClick={() => handleSaveDraft(m.id)}>Save Edit</button>
                      <button className="btn btn-secondary btn-sm" onClick={() => setEditingMsgId(null)}>Cancel</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: '0.83rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>{m.personalized_body}</div>
                    {m.error_message && <div style={{ fontSize: '0.76rem', color: '#fbbf24', marginTop: '0.3rem' }}>{m.error_message}</div>}
                    {m.reply_text && <div style={{ fontSize: '0.78rem', color: '#34d399', marginTop: '0.3rem' }}>Customer Reply: “{m.reply_text}”</div>}
                    {m.delivery_status === 'DRAFT' && (
                      <button className="btn btn-secondary btn-sm" style={{ marginTop: '0.45rem' }} onClick={() => { setEditingMsgId(m.id); setEditingBody(m.personalized_body); }}>
                        Edit Message
                      </button>
                    )}
                  </>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SUB-TAB 2: CONSENT & OPT-OUTS */}
      {subTab === 'CONSENTS' && (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>Channel-Specific Customer Consent</h4>
            <select
              value={consentChannelFilter}
              onChange={e => setConsentChannelFilter(e.target.value as any)}
              style={{ padding: '0.5rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
            >
              <option value="WHATSAPP_OFFICIAL">Official WhatsApp</option>
              <option value="EMAIL_SMTP">Company Email</option>
            </select>
          </div>
          {consents.length === 0 ? (
            <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>No active customers found in this workspace yet.</div>
          ) : (
            consents.map(c => (
              <div key={c.customer_id} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.75rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
                <div>
                  <div style={{ fontWeight: 600, color: '#fff', fontSize: '0.9rem' }}>{c.customer_name}</div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>Status: {c.consent_status} {c.city ? `• ${c.city}` : ''}</div>
                </div>
                <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <button className={`btn btn-sm ${c.consent_status === 'OPTED_IN' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => handleUpdateConsent(c.customer_id, 'OPTED_IN')}>Opt In</button>
                  <button className={`btn btn-sm ${c.consent_status === 'OPTED_OUT' ? 'btn-primary' : 'btn-secondary'}`} style={{ color: '#fca5a5' }} onClick={() => handleUpdateConsent(c.customer_id, 'OPTED_OUT')}>Opt Out</button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* SUB-TAB 3: TEMPLATES */}
      {subTab === 'TEMPLATES' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          <form onSubmit={handleCreateTemplate} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>New Message Template</h4>
            <input type="text" required value={tplName} onChange={e => setTplName(e.target.value)} placeholder="Template name" style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }} />
            <select value={tplChannel} onChange={e => setTplChannel(e.target.value as any)} style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}>
              <option value="WHATSAPP_OFFICIAL">Official WhatsApp</option>
              <option value="EMAIL_SMTP">Company Email</option>
            </select>
            <select value={tplPurpose} onChange={e => setTplPurpose(e.target.value)} style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}>
              {PURPOSES.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
            <input type="text" value={tplProviderName} onChange={e => setTplProviderName(e.target.value)} placeholder="Official WhatsApp template slug (optional)" style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }} />
            <textarea required rows={4} value={tplBody} onChange={e => setTplBody(e.target.value)} style={{ padding: '0.6rem 0.8rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }} />
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingTpl}>{savingTpl ? 'Saving…' : 'Save Template'}</button>
          </form>

          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            <h4 style={{ margin: 0, color: '#fff' }}>Company Templates ({templates.length})</h4>
            {templates.length === 0 ? (
              <div style={{ fontSize: '0.84rem', color: 'var(--text-muted)' }}>No templates added yet.</div>
            ) : (
              templates.map(t => (
                <div key={t.id} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.75rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                    <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{t.name}</strong>
                    <span style={{ fontSize: '0.72rem', fontWeight: 700, color: t.approval_status === 'APPROVED' ? '#34d399' : '#fbbf24' }}>{t.approval_status}</span>
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '0.35rem' }}>{t.body_template}</div>
                  {t.approval_status !== 'APPROVED' && (
                    <button className="btn btn-primary btn-sm" style={{ marginTop: '0.45rem' }} onClick={() => handleApproveTemplate(t.id, 'APPROVED')}>Mark Approved</button>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUB-TAB 4: CHANNELS */}
      {subTab === 'CHANNELS' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '1rem' }}>
          {(overview?.channels || []).map((ch: any, idx: number) => (
            <div key={ch.channelType} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <strong style={{ color: '#fff' }}>{ch.displayLabel}</strong>
                <span style={{ fontSize: '0.72rem', fontWeight: 700, color: ch.liveConfigured ? '#34d399' : '#fbbf24' }}>{ch.statusLabel}</span>
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.84rem', color: '#fff' }}>
                <input
                  type="checkbox"
                  checked={Boolean(ch.isEnabled)}
                  onChange={e => {
                    const next = [...overview.channels];
                    next[idx] = { ...ch, isEnabled: e.target.checked };
                    setOverview({ ...overview, channels: next });
                  }}
                />
                Enable this communication channel
              </label>
              <input
                type="text"
                value={ch.senderIdentifier || ''}
                onChange={e => {
                  const next = [...overview.channels];
                  next[idx] = { ...ch, senderIdentifier: e.target.value };
                  setOverview({ ...overview, channels: next });
                }}
                placeholder={ch.channelType === 'WHATSAPP_OFFICIAL' ? 'Official WhatsApp Phone Number ID' : 'Verified Sender Email Address'}
                style={{ padding: '0.55rem 0.75rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-medium)', color: '#fff' }}
              />
              <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                API access tokens and SMTP credentials are configured strictly on the server and are never exposed in the browser.
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => handleSaveChannel(ch)}>Save Channel Settings</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
