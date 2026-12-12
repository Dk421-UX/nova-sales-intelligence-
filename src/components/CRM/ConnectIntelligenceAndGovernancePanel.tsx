// VIYAAN CONNECT Phase 5 — AI Conversation Intelligence, Bounded Workflows, Real Analytics & Privacy Governance
// Every AI reply requires explicit human review & approval before sending to any customer.

import React, { useEffect, useState } from 'react';
import { Sparkles, Workflow, BarChart3, Shield, CheckCircle2, Play, Download, RefreshCw } from 'lucide-react';
import { connectApi } from '../../services/connectApi.ts';
import { api } from '../../services/api.ts';

interface Props {
  organizationId?: string;
  isAdmin?: boolean;
}

export const ConnectIntelligenceAndGovernancePanel: React.FC<Props> = ({ organizationId, isAdmin = false }) => {
  const [analytics, setAnalytics] = useState<any | null>(null);
  const [conversations, setConversations] = useState<any[]>([]);
  const [selectedConvId, setSelectedConvId] = useState('');
  const [suggestions, setSuggestions] = useState<any[]>([]);
  const [editedDraft, setEditedDraft] = useState('');
  const [workflows, setWorkflows] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [wfName, setWfName] = useState('');
  const [wfTrigger, setWfTrigger] = useState('CUSTOMER_REPLY');
  const [wfAction, setWfAction] = useState('CREATE_NOTIFICATION');
  const [customers, setCustomers] = useState<any[]>([]);
  const [privacyCustomerId, setPrivacyCustomerId] = useState('');
  const [exportPreview, setExportPreview] = useState<any | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadAll = async () => {
    try {
      const [anRes, inbRes, wfRes, runRes, custRes] = await Promise.all([
        connectApi.getAnalytics(),
        connectApi.listInbox({}),
        connectApi.listWorkflows(),
        connectApi.listWorkflowRuns(),
        api.listCustomers({}).catch(() => ({ customers: [] })),
      ]);
      setAnalytics(anRes.analytics || null);
      const convList = inbRes.conversations || [];
      setConversations(convList);
      if (convList.length > 0) setSelectedConvId(cur => cur || convList[0].id);
      setWorkflows(wfRes.workflows || []);
      setRuns(runRes.runs || []);
      setCustomers(custRes.customers || []);
      setErrorMsg(null);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to load Connect Intelligence & Analytics.');
    }
  };

  useEffect(() => {
    setAnalytics(null);
    setSuggestions([]);
    setExportPreview(null);
    void loadAll();
  }, [organizationId]);

  useEffect(() => {
    if (!selectedConvId) return;
    connectApi.listAiSuggestions(selectedConvId).then(r => setSuggestions(r.suggestions || [])).catch(() => setSuggestions([]));
  }, [selectedConvId]);

  const handleAnalyze = async () => {
    if (!selectedConvId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await connectApi.analyzeConversation(selectedConvId);
      setEditedDraft(res.suggestion?.draftReplyText || '');
      setNotice('AI summary & reply draft generated. Review evidence carefully before approving.');
      const list = await connectApi.listAiSuggestions(selectedConvId);
      setSuggestions(list.suggestions || []);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'AI analysis failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleApproveSend = async (suggId: string) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      await connectApi.approveAndSendAiDraft(suggId, editedDraft.trim() || undefined);
      setNotice('Human-approved reply sent to customer and recorded in immutable audit log.');
      const list = await connectApi.listAiSuggestions(selectedConvId);
      setSuggestions(list.suggestions || []);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to send approved draft.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wfName.trim()) return;
    setErrorMsg(null);
    try {
      await connectApi.createWorkflow({
        name: wfName.trim(),
        triggerEvent: wfTrigger,
        actions: [{ type: wfAction, params: { title: `Automated alert: ${wfName.trim()}` } }],
      });
      setWfName('');
      setNotice('Bounded automation workflow saved.');
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not create workflow.');
    }
  };

  const handleRunWorkflow = async (wf: any) => {
    try {
      const res = await connectApi.executeWorkflow(wf.id, {
        conversationId: selectedConvId || null,
        triggerEvent: wf.triggerEvent,
        idempotencyKey: `manual_${Date.now()}`,
      });
      setNotice(`Workflow "${wf.name}" finished with status: ${res.status}.`);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Workflow execution failed.');
    }
  };

  const handleExportPrivacy = async () => {
    if (!privacyCustomerId) return;
    setErrorMsg(null);
    try {
      const res = await connectApi.exportCustomerData(privacyCustomerId, 'Staff-authorized customer data subject export');
      setExportPreview(res.exportData);
      setNotice('Customer data export generated (internal staff notes & credentials strictly excluded).');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Customer export failed.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      {notice && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.83rem' }}>
          {notice}
        </div>
      )}
      {errorMsg && (
        <div style={{ padding: '0.65rem 0.9rem', borderRadius: 'var(--radius-sm)', background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.83rem' }}>
          {errorMsg}
        </div>
      )}

      {/* Real Database-Backed Communication Analytics */}
      <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff' }}>
            <BarChart3 size={16} style={{ color: 'var(--brand-gold)' }} /> Live Communication Analytics (Database-Backed)
          </strong>
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadAll}><RefreshCw size={13} /></button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.6rem' }}>
          {[
            { label: 'Total Threads', value: analytics?.totalConversations ?? 0 },
            { label: 'Open', value: analytics?.openCount ?? 0 },
            { label: 'Unanswered', value: analytics?.unansweredCount ?? 0 },
            { label: 'Resolved', value: analytics?.resolvedCount ?? 0 },
            { label: 'Avg First Response', value: analytics?.avgFirstResponseMinutes !== null && analytics?.avgFirstResponseMinutes !== undefined ? `${analytics.avgFirstResponseMinutes}m` : 'Unavailable' },
            { label: 'Avg Resolution', value: analytics?.avgResolutionMinutes !== null && analytics?.avgResolutionMinutes !== undefined ? `${analytics.avgResolutionMinutes}m` : 'Unavailable' },
            { label: 'AI Drafts Approved', value: analytics?.aiAssistance?.approvedAndSent ?? 0 },
          ].map(kpi => (
            <div key={kpi.label} style={{ background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-sm)', padding: '0.65rem 0.8rem' }}>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{kpi.label}</div>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: '#fff', marginTop: 2 }}>{kpi.value}</div>
            </div>
          ))}
        </div>
        {analytics?.dataCompletenessNote && (
          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.55rem' }}>{analytics.dataCompletenessNote}</div>
        )}
      </section>

      {/* AI Conversation Assistant (Human Approval Required) */}
      <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem', marginBottom: '0.75rem' }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff' }}>
            <Sparkles size={16} style={{ color: 'var(--brand-gold)' }} /> AI Conversation Intelligence & Reply Assistant
          </strong>
          <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <select className="input" value={selectedConvId} onChange={e => setSelectedConvId(e.target.value)} style={{ minWidth: 220 }}>
              <option value="">Select conversation...</option>
              {conversations.map(c => (
                <option key={c.id} value={c.id}>{c.subject || c.customer_name || c.id}</option>
              ))}
            </select>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy || !selectedConvId} onClick={handleAnalyze}>
              Generate Summary & Draft
            </button>
          </div>
        </div>

        {suggestions.length === 0 ? (
          <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', margin: 0 }}>
            Select a conversation and click <strong>Generate Summary & Draft</strong>. All AI replies require explicit staff approval before sending.
          </p>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
            {suggestions.slice(0, 3).map(s => (
              <div key={s.id} style={{ padding: '0.85rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.45rem', fontSize: '0.76rem' }}>
                  <span style={{ color: 'var(--brand-gold)', fontWeight: 700 }}>{s.aiGeneratedLabel}</span>
                  <span style={{ color: '#cbd5e1' }}>Intent: <strong>{s.intent}</strong> · Sentiment: <strong>{s.sentiment}</strong> · Urgency: <strong>{s.urgency}</strong> · Status: <strong>{s.status}</strong></span>
                </div>
                <p style={{ margin: '0 0 0.5rem 0', fontSize: '0.83rem', color: '#e2e8f0' }}>{s.summaryText}</p>
                {s.status === 'PENDING_REVIEW' ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                    <textarea
                      className="input"
                      rows={3}
                      value={editedDraft || s.draftReplyText}
                      onChange={e => setEditedDraft(e.target.value)}
                      style={{ width: '100%' }}
                    />
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => handleApproveSend(s.id)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                        <CheckCircle2 size={13} /> Approve & Send to Customer
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" onClick={async () => { await connectApi.dismissAiSuggestion(s.id); setSuggestions((await connectApi.listAiSuggestions(selectedConvId)).suggestions || []); }}>
                        Dismiss Draft
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', whiteSpace: 'pre-wrap' }}>{s.draftReplyText}</div>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Bounded Automation Workflows & Privacy Governance */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '1rem' }}>
        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff', marginBottom: '0.7rem' }}>
            <Workflow size={15} style={{ color: 'var(--brand-gold)' }} /> Bounded Automation Workflows
          </strong>
          {isAdmin && (
            <form onSubmit={handleCreateWorkflow} style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', marginBottom: '0.8rem' }}>
              <input className="input" value={wfName} onChange={e => setWfName(e.target.value)} placeholder="Workflow name (e.g., Alert manager on customer reply)" />
              <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                <select className="input" value={wfTrigger} onChange={e => setWfTrigger(e.target.value)} style={{ flex: 1 }}>
                  <option value="CONVERSATION_CREATED">New Conversation</option>
                  <option value="CUSTOMER_REPLY">Customer Reply</option>
                  <option value="CONVERSATION_ASSIGNED">Conversation Assigned</option>
                  <option value="STATUS_CHANGED">Status Changed</option>
                </select>
                <select className="input" value={wfAction} onChange={e => setWfAction(e.target.value)} style={{ flex: 1 }}>
                  <option value="CREATE_NOTIFICATION">Create Notification</option>
                  <option value="GENERATE_AI_SUMMARY">Generate AI Summary</option>
                  <option value="REQUEST_STAFF_APPROVAL">Request Staff Approval</option>
                </select>
              </div>
              <button type="submit" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}>Add Allowlisted Workflow</button>
            </form>
          )}
          {workflows.map(w => (
            <div key={w.id} style={{ padding: '0.6rem', borderRadius: 'var(--radius-sm)', background: 'var(--bg-surface-raised)', border: '1px solid var(--border-subtle)', marginBottom: '0.45rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: '0.83rem', color: '#fff' }}>{w.name}</div>
                <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)' }}>Trigger: {w.triggerEvent} · Cap: {w.maxExecutionsPerConversation}/thread</div>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleRunWorkflow(w)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem', flexShrink: 0 }}>
                <Play size={12} /> Run
              </button>
            </div>
          ))}
          {runs.length > 0 && (
            <div style={{ marginTop: '0.6rem', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
              Recent runs: {runs.slice(0, 3).map(r => `${r.workflow_name || r.workflow_id} (${r.status})`).join(' · ')}
            </div>
          )}
        </section>

        <section style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1rem', minWidth: 0 }}>
          <strong style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: '#fff', marginBottom: '0.7rem' }}>
            <Shield size={15} style={{ color: 'var(--brand-gold)' }} /> Privacy & Data Governance
          </strong>
          {!isAdmin ? (
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Organization administrator permission (`org:manage`) is required for customer data exports and anonymization.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              <select className="input" value={privacyCustomerId} onChange={e => setPrivacyCustomerId(e.target.value)}>
                <option value="">Select customer for privacy export...</option>
                {customers.map(c => (
                  <option key={c.id} value={c.id}>{c.customer_name || c.id}</option>
                ))}
              </select>
              <button type="button" className="btn btn-secondary btn-sm" disabled={!privacyCustomerId} onClick={handleExportPrivacy} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', alignSelf: 'flex-start' }}>
                <Download size={13} /> Export Customer Connect Data (JSON)
              </button>
              {exportPreview && (
                <pre style={{ maxHeight: 160, overflow: 'auto', fontSize: '0.72rem', background: 'rgba(0,0,0,0.35)', padding: '0.6rem', borderRadius: 'var(--radius-sm)', color: '#cbd5e1', margin: 0 }}>
                  {JSON.stringify({ requestId: exportPreview.requestId, conversations: exportPreview.conversations?.length, publicMessages: exportPreview.publicMessages?.length, privacyNotice: exportPreview.privacyNotice }, null, 2)}
                </pre>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
