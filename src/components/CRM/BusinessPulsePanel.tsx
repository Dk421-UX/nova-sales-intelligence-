import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Calendar, CheckCircle2, RefreshCw, Sparkles } from 'lucide-react';
import { api } from '../../services/api.ts';
import { WorkspaceSectionKey } from '../../utils/appRouter.ts';

interface BusinessPulsePanelProps {
  organizationId: string;
  onNavigate?: (section: WorkspaceSectionKey) => void;
}

export const BusinessPulsePanel: React.FC<BusinessPulsePanelProps> = ({ organizationId, onNavigate }) => {
  const epochRef = useRef(0);
  const [pulse, setPulse] = useState<any | null>(null);
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [loading, setLoading] = useState(true);

  const loadPulse = async () => {
    if (!organizationId) return;
    const epoch = ++epochRef.current;
    setLoading(true);
    try {
      const res = await api.getBusinessPulse({
        from: fromDate || undefined,
        to: toDate || undefined,
      });
      if (epoch !== epochRef.current) return;
      setPulse(res.pulse || null);
    } catch {
      if (epoch !== epochRef.current) return;
      setPulse(null);
    } finally {
      if (epoch === epochRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!organizationId) return;
    void loadPulse();
    return () => {
      epochRef.current += 1;
    };
  }, [organizationId]);

  const renderSection = (title: string, items: any[], accent: string) => (
    <div className="card" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
      <h4 style={{ margin: 0, fontSize: '0.92rem', color: accent }}>{title} ({items.length})</h4>
      {items.length === 0 ? (
        <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>Nothing urgent right now.</div>
      ) : (
        items.map(card => (
          <div key={card.id} style={{ padding: '0.75rem 0.85rem', borderRadius: 8, background: 'rgba(15,23,42,0.5)', border: '1px solid rgba(148,163,184,0.16)', display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.8rem' }}>
            <strong style={{ color: '#fff' }}>{card.whatHappened}</strong>
            <div style={{ color: '#cbd5e1' }}>{card.whyItMatters}</div>
            <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>How we know: {card.supportingInfo}</div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.4rem', marginTop: 4 }}>
              <span style={{ color: '#7dd3fc', fontSize: '0.77rem' }}>Next step: {card.suggestedNextStep}</span>
              {onNavigate && card.actionTarget && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onNavigate(card.actionTarget)}>
                  Open
                </button>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <div className="card" style={{ padding: '1rem 1.15rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.65rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Sparkles size={16} color="#d4af37" />
          <div>
            <h3 style={{ margin: 0, color: '#fff', fontSize: '1.02rem' }}>What Needs Your Attention</h3>
            <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>Plain-English summary based strictly on your company records.</div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
          <Calendar size={14} color="#94a3b8" />
          <input type="date" aria-label="From date" value={fromDate} onChange={e => setFromDate(e.target.value)} />
          <input type="date" aria-label="To date" value={toDate} onChange={e => setToDate(e.target.value)} />
          <button type="button" className="btn btn-secondary btn-sm" onClick={loadPulse} disabled={loading}>
            <RefreshCw size={13} /> Apply
          </button>
        </div>
      </div>

      {loading || !pulse ? (
        <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>Checking your company records...</div>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.65rem' }}>
            {[
              { label: 'Total Customers', val: pulse.measurements.customers.total },
              { label: 'Returning Buyers', val: pulse.measurements.customers.returningBuyers },
              { label: 'Waiting Follow-Ups', val: pulse.measurements.customers.pendingFollowups },
              { label: 'Relationship Space Visits', val: pulse.measurements.engagement.relationshipSpaceVisits },
              { label: 'Messages Sent', val: pulse.measurements.campaigns.messagesSent },
              { label: 'Confirmed Delivered', val: pulse.measurements.campaigns.messagesDelivered },
            ].map(k => (
              <div key={k.label} className="card" style={{ padding: '0.85rem' }}>
                <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>{k.label}</div>
                <div style={{ fontSize: '1.28rem', fontWeight: 700, color: '#fff' }}>{k.val}</div>
              </div>
            ))}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '0.85rem' }}>
            {renderSection('Today', pulse.attentionBoard.today || [], '#7dd3fc')}
            {renderSection('Needs Attention', pulse.attentionBoard.needsAttention || [], '#fbbf24')}
            {renderSection('Opportunities', pulse.attentionBoard.opportunities || [], '#34d399')}
          </div>

          {Array.isArray(pulse.missingDataNotes) && pulse.missingDataNotes.length > 0 && (
            <div style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', fontSize: '0.79rem', color: '#cbd5e1', display: 'flex', alignItems: 'flex-start', gap: '0.5rem' }}>
              <AlertTriangle size={15} color="#7dd3fc" style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                <strong style={{ color: '#fff' }}>Information still needed: </strong>
                {pulse.missingDataNotes.join(' ')}
              </div>
            </div>
          )}

          {pulse.hasCustomerData && pulse.missingDataNotes.length === 0 && (
            <div style={{ fontSize: '0.76rem', color: '#6ee7b7', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <CheckCircle2 size={13} /> All insights above are grounded directly in your recorded company activity.
            </div>
          )}
        </>
      )}
    </div>
  );
};
