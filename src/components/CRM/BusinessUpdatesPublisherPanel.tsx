import React, { useEffect, useState } from 'react';
import { Archive, Bell, Eye, RefreshCw, Send, Users, XCircle } from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

interface BusinessUpdatesPublisherPanelProps {
  organizationId: string;
  projects: Project[];
}

export const BusinessUpdatesPublisherPanel: React.FC<BusinessUpdatesPublisherPanelProps> = ({
  organizationId,
  projects,
}) => {
  const [updates, setUpdates] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('Hello {{customer_name}},\n\nWe have an important update from {{company_name}}. View full details in your personal space:\n{{relationship_space_url}}');
  const [category, setCategory] = useState('PROJECT_UPDATE');
  const [audienceRule, setAudienceRule] = useState('ALL_ELIGIBLE');
  const [targetProjectId, setTargetProjectId] = useState('');
  const [targetLocation, setTargetLocation] = useState('');
  const [sendWebPush, setSendWebPush] = useState(true);
  const [sendWhatsApp, setSendWhatsApp] = useState(false);
  const [preview, setPreview] = useState<any | null>(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadUpdates = async () => {
    setLoading(true);
    try {
      const res = await api.listBusinessUpdates();
      setUpdates(res.updates || []);
    } catch (err: any) {
      setError(err?.message || 'Unable to load business updates.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadUpdates();
  }, [organizationId]);

  const buildPayload = () => {
    const channels: string[] = ['PERSONAL_SPACE'];
    if (sendWebPush) channels.push('WEB_PUSH');
    if (sendWhatsApp) channels.push('WHATSAPP');
    return {
      title: title.trim(),
      message: message.trim(),
      category,
      audienceRule,
      targetProjectId: audienceRule === 'PROJECT_INTEREST' ? targetProjectId || null : null,
      targetLocation: audienceRule === 'LOCATION' ? targetLocation.trim() || null : null,
      channels,
    };
  };

  const handlePreview = async () => {
    if (!title.trim() || !message.trim()) return;
    setWorking(true);
    setError(null);
    try {
      const res = await api.previewBusinessUpdate(buildPayload());
      setPreview(res.preview);
    } catch (err: any) {
      setError(err?.message || 'Unable to preview update audience.');
    } finally {
      setWorking(false);
    }
  };

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !message.trim()) return;
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api.createBusinessUpdate(buildPayload());
      const pub = await api.publishBusinessUpdate(created.update.id);
      setNotice(
        `Published to ${pub.personalSpaceDelivered} Personal Space(s) · Queued ${pub.webPushQueued} browser push and ${pub.whatsappQueued} WhatsApp message(s).`
      );
      setTitle('');
      setPreview(null);
      await loadUpdates();
    } catch (err: any) {
      setError(err?.message || 'Unable to publish business update.');
    } finally {
      setWorking(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <form onSubmit={handlePublish} className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '1.02rem', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
              <Bell size={16} color="#38bdf8" /> Publish Customer Update &amp; Bulk Notifications
            </h3>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>
              Every recipient receives their own personalized update and their own permanent Personal Space link in the background.
            </div>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadUpdates()}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {error && <div role="alert" style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', color: '#fca5a5', fontSize: '0.82rem' }}>{error}</div>}
        {notice && <div style={{ padding: '0.6rem 0.8rem', borderRadius: 8, background: 'rgba(16,185,129,0.12)', color: '#6ee7b7', fontSize: '0.82rem' }}>{notice}</div>}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.6rem' }}>
          <input type="text" required value={title} onChange={e => setTitle(e.target.value)} placeholder="Update title *" />
          <select value={category} onChange={e => setCategory(e.target.value)}>
            <option value="PROJECT_UPDATE">Project Update</option>
            <option value="BOOKING_UPDATE">Booking Update</option>
            <option value="ANNOUNCEMENT">Company Announcement</option>
            <option value="APPOINTMENT_REMINDER">Appointment Reminder</option>
            <option value="COMPANY_NEWS">Company News</option>
            <option value="PROMOTIONAL_APPROVED">Approved Offer</option>
          </select>
          <select value={audienceRule} onChange={e => setAudienceRule(e.target.value)}>
            <option value="ALL_ELIGIBLE">All Customers</option>
            <option value="PUSH_SUBSCRIBED">Customers with Browser Notifications Enabled</option>
            <option value="PROJECT_INTEREST">Customers Interested in a Project</option>
            <option value="ACTIVE_BOOKINGS">Customers with Active Bookings</option>
            <option value="EXISTING_BUYERS">Existing Buyers</option>
            <option value="REPEAT_BUYERS">Repeat Buyers</option>
            <option value="LOCATION">Customers in a Location</option>
            <option value="OVERDUE_FOLLOWUPS">Customers with Overdue Follow-ups</option>
          </select>
          {audienceRule === 'PROJECT_INTEREST' && (
            <select value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}>
              <option value="">Select Project…</option>
              {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          )}
          {audienceRule === 'LOCATION' && (
            <input type="text" value={targetLocation} onChange={e => setTargetLocation(e.target.value)} placeholder="City or location…" />
          )}
        </div>

        <textarea
          rows={4}
          required
          value={message}
          onChange={e => setMessage(e.target.value)}
          placeholder="Supports {{customer_name}}, {{company_name}}, {{project_name}}, {{relationship_space_url}}, {{booking_reference}}"
          style={{ width: '100%', padding: '0.6rem', borderRadius: 8, background: '#0f172a', color: '#fff', border: '1px solid var(--border-medium)', fontSize: '0.84rem' }}
        />

        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.82rem', color: '#cbd5e1' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
            <input type="checkbox" checked readOnly /> Personal Customer Space (always included)
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendWebPush} onChange={e => setSendWebPush(e.target.checked)} /> Browser Push Notifications
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', cursor: 'pointer' }}>
            <input type="checkbox" checked={sendWhatsApp} onChange={e => setSendWhatsApp(e.target.checked)} /> Official WhatsApp Business API (opt-in only)
          </label>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={working} onClick={() => void handlePreview()}>
            <Eye size={13} /> Preview Audience &amp; Personalization
          </button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={working}>
            <Send size={13} /> {working ? 'Publishing…' : 'Confirm & Publish Update'}
          </button>
        </div>

        {preview && (
          <div style={{ padding: '0.85rem', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(56,189,248,0.3)', display: 'flex', flexDirection: 'column', gap: '0.5rem', fontSize: '0.8rem' }}>
            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', color: '#e2e8f0' }}>
              <span><Users size={13} style={{ verticalAlign: 'middle' }} /> Matched: <strong>{preview.totalMatched}</strong></span>
              <span>Browser Push Ready: <strong style={{ color: '#34d399' }}>{preview.pushEligibleCount}</strong></span>
              <span>WhatsApp Eligible: <strong style={{ color: '#38bdf8' }}>{preview.whatsappEligibleCount}</strong></span>
              <span>Excluded: <strong style={{ color: '#fbbf24' }}>{preview.excludedCount}</strong></span>
            </div>
            {Array.isArray(preview.samplePreviews) && preview.samplePreviews.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
                <strong style={{ color: '#7dd3fc', fontSize: '0.76rem' }}>Sample Personalized Previews:</strong>
                {preview.samplePreviews.map((sp: any) => (
                  <div key={sp.customerId} style={{ padding: '0.5rem 0.65rem', borderRadius: 6, background: '#070b14', color: '#cbd5e1' }}>
                    <strong style={{ color: '#fff' }}>{sp.customerName}</strong> — {sp.renderedTitle}
                    <div style={{ color: '#94a3b8', fontSize: '0.75rem', marginTop: 2 }}>{sp.renderedBody}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </form>

      <div className="card" style={{ padding: '1.15rem', display: 'flex', flexDirection: 'column', gap: '0.7rem' }}>
        <h4 style={{ margin: 0, color: '#fff', fontSize: '0.96rem' }}>Published &amp; Draft Updates ({updates.length})</h4>
        {loading ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>Loading updates…</div>
        ) : updates.length === 0 ? (
          <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>No business updates published yet.</div>
        ) : (
          updates.map(u => (
            <div key={u.id} style={{ padding: '0.8rem 0.95rem', borderRadius: 8, background: '#0f172a', border: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.9rem' }}>{u.title}</strong>
                <div style={{ fontSize: '0.76rem', color: '#94a3b8', marginTop: 2 }}>
                  {u.category.replace(/_/g, ' ')} · Audience: {u.audienceRule.replace(/_/g, ' ')} · Status: <strong style={{ color: '#34d399' }}>{u.status}</strong>
                </div>
                {u.deliverySummary && Object.keys(u.deliverySummary).length > 0 && (
                  <div style={{ fontSize: '0.74rem', color: '#cbd5e1', marginTop: 4 }}>
                    {Object.entries(u.deliverySummary).map(([k, v]) => `${k}: ${v}`).join(' · ')}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: '0.4rem' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void api.cancelPendingBusinessUpdate(u.id).then(() => loadUpdates())}
                >
                  <XCircle size={12} /> Cancel Pending
                </button>
                {u.status !== 'ARCHIVED' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void api.archiveBusinessUpdate(u.id).then(() => loadUpdates())}
                  >
                    <Archive size={12} /> Archive
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
};
