import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileText,
  FolderKanban,
  Printer,
  QrCode,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  Upload,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

interface CustomerSpace2ManagerPanelProps {
  customerId: string;
  customerName: string;
  mode: 'DOCUMENTS' | 'PROJECTS' | 'BOOKINGS' | 'QR';
  catalogProjects: Project[];
  onRefreshCustomer?: () => void;
  onRotateSpaceToken?: () => Promise<void>;
  onRevokeSpaceToken?: () => Promise<void>;
}

const DOC_CATEGORIES = [
  { value: 'AGREEMENTS', label: 'Agreements' },
  { value: 'INVOICES', label: 'Invoices' },
  { value: 'RECEIPTS', label: 'Receipts' },
  { value: 'PROPERTY_DOCUMENTS', label: 'Property Documents' },
  { value: 'PROJECT_DOCUMENTS', label: 'Project Documents' },
  { value: 'IDENTITY_VERIFICATION', label: 'Identity & Verification' },
  { value: 'OTHER', label: 'Other' },
];

const PROJECT_STATUSES = [
  'PLANNING',
  'UPCOMING',
  'IN_PROGRESS',
  'ON_HOLD',
  'COMPLETED',
  'CANCELLED',
] as const;

const BOOKING_STATUSES = [
  'INITIATED',
  'PENDING_CONFIRMATION',
  'CONFIRMED',
  'PROCESSING',
  'COMPLETED',
  'CANCELLED',
  'BOOKED',
  'AGREEMENT_SIGNED',
  'RECORDED',
] as const;

const PAYMENT_STATUSES = ['PENDING', 'PARTIAL', 'PAID', 'UNPAID', 'REFUNDED', 'NA'] as const;

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const CustomerSpace2ManagerPanel: React.FC<CustomerSpace2ManagerPanelProps> = ({
  customerId,
  customerName,
  mode,
  catalogProjects,
  onRefreshCustomer,
  onRotateSpaceToken,
  onRevokeSpaceToken,
}) => {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Documents state
  const [documents, setDocuments] = useState<any[]>([]);
  const [docFiles, setDocFiles] = useState<File[]>([]);
  const [docTitle, setDocTitle] = useState('');
  const [docDesc, setDocDesc] = useState('');
  const [docCategory, setDocCategory] = useState('AGREEMENTS');
  const [docExpiry, setDocExpiry] = useState('');
  const [docNotify, setDocNotify] = useState(true);
  const [replacingDocId, setReplacingDocId] = useState<string | null>(null);
  const [docEventsMap, setDocEventsMap] = useState<Record<string, any[]>>({});

  // Projects state
  const [projects, setProjects] = useState<any[]>([]);
  const [projCatalogId, setProjCatalogId] = useState('');
  const [projTitle, setProjTitle] = useState('');
  const [projDesc, setProjDesc] = useState('');
  const [projStatus, setProjStatus] = useState<string>('IN_PROGRESS');
  const [projProgress, setProjProgress] = useState<number>(25);
  const [projStart, setProjStart] = useState('');
  const [projExpected, setProjExpected] = useState('');
  const [projNotes, setProjNotes] = useState('');
  const [projInternalNotes, setProjInternalNotes] = useState('');
  const [projMilestoneTitle, setProjMilestoneTitle] = useState('');
  const [projMilestones, setProjMilestones] = useState<Array<{ title: string; status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED'; targetDate?: string }>>([]);
  const [editingProjId, setEditingProjId] = useState<string | null>(null);

  // Bookings state
  const [bookings, setBookings] = useState<any[]>([]);
  const [bkRef, setBkRef] = useState('');
  const [bkProjectName, setBkProjectName] = useState('');
  const [bkUnit, setBkUnit] = useState('');
  const [bkDate, setBkDate] = useState('');
  const [bkStatus, setBkStatus] = useState<string>('CONFIRMED');
  const [bkPaymentStatus, setBkPaymentStatus] = useState<string>('PENDING');
  const [bkRegStatus, setBkRegStatus] = useState('');
  const [bkAmount, setBkAmount] = useState('');
  const [bkShowAmount, setBkShowAmount] = useState(false);
  const [bkCustomerNotes, setBkCustomerNotes] = useState('');
  const [bkInternalNotes, setBkInternalNotes] = useState('');
  const [editingBookingId, setEditingBookingId] = useState<string | null>(null);

  // QR state
  const [qrMeta, setQrMeta] = useState<any | null>(null);
  const [qrPreviewUrl, setQrPreviewUrl] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setNotice(null);
    try {
      if (mode === 'DOCUMENTS') {
        const res = await api.listCustomerDocuments(customerId);
        setDocuments(res.documents || []);
      } else if (mode === 'PROJECTS') {
        const res = await api.listCustomerProjects(customerId);
        setProjects(res.projects || []);
      } else if (mode === 'BOOKINGS') {
        const res = await api.listCustomerBookings(customerId);
        setBookings(res.bookings || []);
      } else if (mode === 'QR') {
        const res = await api.getStaffCustomerQrMeta(customerId);
        setQrMeta(res.qr || null);
        if (res.qr?.canDownload) {
          const img = await api.fetchStaffCustomerQrBlob(customerId, 'qr', false);
          setQrPreviewUrl(prev => {
            if (prev) URL.revokeObjectURL(prev);
            return URL.createObjectURL(img.blob);
          });
        } else {
          setQrPreviewUrl(prev => {
            if (prev) URL.revokeObjectURL(prev);
            return null;
          });
        }
      }
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Unable to load section data.' });
    } finally {
      setLoading(false);
    }
  }, [customerId, mode]);

  useEffect(() => {
    void loadData();
    return () => {
      setQrPreviewUrl(prev => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
    };
  }, [loadData]);

  // ---------- DOCUMENT HANDLERS ----------
  const handleUploadDocuments = async (e: React.FormEvent) => {
    e.preventDefault();
    if (docFiles.length === 0) {
      setNotice({ tone: 'error', text: 'Select at least one PDF, DOCX, XLSX, PNG, JPEG, or WebP file.' });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      let uploaded = 0;
      for (const file of docFiles) {
        const title = docFiles.length === 1 && docTitle.trim() ? docTitle.trim() : file.name.replace(/\.[^.]+$/, '');
        await api.uploadCustomerDocument(customerId, {
          file,
          title,
          description: docDesc.trim() || undefined,
          category: docCategory,
          expiresAt: docExpiry || undefined,
          notifyCustomer: docNotify,
        });
        uploaded++;
      }
      setDocFiles([]);
      setDocTitle('');
      setDocDesc('');
      setDocExpiry('');
      setNotice({ tone: 'success', text: `Shared ${uploaded} private document${uploaded === 1 ? '' : 's'} with ${customerName}.` });
      await loadData();
      onRefreshCustomer?.();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Document upload failed.' });
    } finally {
      setBusy(false);
    }
  };

  const handleReplaceFile = async (documentId: string, file: File) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.replaceCustomerDocument(customerId, documentId, { file, notifyCustomer: true });
      setReplacingDocId(null);
      setNotice({ tone: 'success', text: 'Document replaced with a new version.' });
      await loadData();
      onRefreshCustomer?.();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Document replacement failed. Original document preserved.' });
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeDocument = async (documentId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      await api.revokeCustomerDocument(customerId, documentId, 'Revoked from Customer 360');
      setNotice({ tone: 'info', text: 'Document access revoked immediately.' });
      await loadData();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Failed to revoke document.' });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDocEvents = async (documentId: string) => {
    if (docEventsMap[documentId]) {
      setDocEventsMap(prev => {
        const next = { ...prev };
        delete next[documentId];
        return next;
      });
      return;
    }
    try {
      const res = await api.listCustomerDocumentEvents(customerId, documentId);
      setDocEventsMap(prev => ({ ...prev, [documentId]: res.events || [] }));
    } catch {}
  };

  // ---------- PROJECT HANDLERS ----------
  const resetProjectForm = () => {
    setEditingProjId(null);
    setProjCatalogId('');
    setProjTitle('');
    setProjDesc('');
    setProjStatus('IN_PROGRESS');
    setProjProgress(25);
    setProjStart('');
    setProjExpected('');
    setProjNotes('');
    setProjInternalNotes('');
    setProjMilestones([]);
    setProjMilestoneTitle('');
  };

  const handleSaveProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = {
        catalogProjectId: projCatalogId || null,
        title: projTitle.trim(),
        description: projDesc.trim() || null,
        status: projStatus,
        progressPercent: projProgress,
        startDate: projStart || null,
        expectedCompletionDate: projExpected || null,
        customerNotes: projNotes.trim() || null,
        internalNotes: projInternalNotes.trim() || null,
        milestones: projMilestones,
        notifyCustomer: true,
      };
      if (editingProjId) {
        await api.updateCustomerProject(customerId, editingProjId, payload);
        setNotice({ tone: 'success', text: 'Project updated and published to customer Relationship Space.' });
      } else {
        await api.createCustomerProject(customerId, payload);
        setNotice({ tone: 'success', text: 'Project assigned to customer Relationship Space.' });
      }
      resetProjectForm();
      await loadData();
      onRefreshCustomer?.();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Failed to save customer project.' });
    } finally {
      setBusy(false);
    }
  };

  // ---------- BOOKING HANDLERS ----------
  const resetBookingForm = () => {
    setEditingBookingId(null);
    setBkRef('');
    setBkProjectName('');
    setBkUnit('');
    setBkDate('');
    setBkStatus('CONFIRMED');
    setBkPaymentStatus('PENDING');
    setBkRegStatus('');
    setBkAmount('');
    setBkShowAmount(false);
    setBkCustomerNotes('');
    setBkInternalNotes('');
  };

  const handleSaveBooking = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const payload = {
        purchaseReference: bkRef.trim() || null,
        projectName: bkProjectName.trim() || null,
        unitLabel: bkUnit.trim() || null,
        purchaseDate: bkDate || null,
        transactionStatus: bkStatus,
        paymentStatus: bkPaymentStatus,
        registrationStatus: bkRegStatus.trim() || null,
        amount: bkAmount.trim() !== '' ? Number(bkAmount) : null,
        showAmountToCustomer: bkShowAmount,
        customerNotes: bkCustomerNotes.trim() || null,
        internalNotes: bkInternalNotes.trim() || null,
        notifyCustomer: true,
      };
      if (editingBookingId) {
        await api.updateCustomerBooking(customerId, editingBookingId, payload);
        setNotice({ tone: 'success', text: 'Booking record updated.' });
      } else {
        await api.createCustomerBooking(customerId, payload);
        setNotice({ tone: 'success', text: 'Booking / purchase record created.' });
      }
      resetBookingForm();
      await loadData();
      onRefreshCustomer?.();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Failed to save booking record.' });
    } finally {
      setBusy(false);
    }
  };

  // ---------- QR HANDLERS ----------
  const handleDownloadQr = async (variant: 'qr' | 'card') => {
    setBusy(true);
    setNotice(null);
    try {
      const { blob, filename } = await api.fetchStaffCustomerQrBlob(customerId, variant, true);
      triggerBlobDownload(blob, filename);
      setNotice({ tone: 'success', text: `Downloaded ${filename}.` });
      await loadData();
    } catch (err: any) {
      setNotice({ tone: 'error', text: err?.message || 'Failed to download customer QR.' });
    } finally {
      setBusy(false);
    }
  };

  const handlePrintQrCard = () => {
    if (!qrPreviewUrl || !qrMeta) return;
    const win = window.open('', '_blank', 'width=720,height=900');
    if (!win) return;
    const safeCompany = String(qrMeta.companyName || '').replace(/[<>&"]/g, '');
    const safeCustomer = String(qrMeta.customerDisplayName || '').replace(/[<>&"]/g, '');
    const safeLogo = qrMeta.companyLogoUrl ? `<img src="${qrMeta.companyLogoUrl}" alt="${safeCompany}" style="max-height:64px;max-width:200px;object-fit:contain;margin-bottom:12px;" />` : '';
    win.document.write(`<!doctype html><html><head><title>${safeCompany} — Personal QR</title>
      <style>body{font-family:system-ui,-apple-system,sans-serif;display:flex;justify-content:center;padding:32px;background:#fff;color:#0f172a}
      .card{border:2px solid ${qrMeta.primaryColor || '#d4af37'};border-radius:18px;padding:32px;max-width:440px;text-align:center}
      .qr{width:280px;height:280px;margin:18px auto;display:block;border:1px solid #e2e8f0;padding:8px;border-radius:12px}
      .note{font-size:12px;color:#475569;margin-top:12px}</style></head><body>
      <div class="card">${safeLogo}<h2 style="margin:4px 0">${safeCompany}</h2>
      <div style="font-size:14px;color:#334155">Personal Relationship Space for <strong>${safeCustomer}</strong></div>
      <img class="qr" src="${qrPreviewUrl}" alt="Personal QR Code" />
      <p style="font-size:13px;font-weight:600;margin:8px 0">Save your personal QR code. Scan it anytime to access your Customer Relationship Space.</p>
      <p class="note">Private access credential — anyone with an active QR code can view this Relationship Space until rotated or revoked.</p>
      </div><script>window.onload=function(){setTimeout(function(){window.print()},300)}</script></body></html>`);
    win.document.close();
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
      {notice && (
        <div
          style={{
            padding: '0.65rem 0.85rem',
            borderRadius: 10,
            fontSize: '0.8rem',
            background:
              notice.tone === 'error'
                ? 'rgba(239,68,68,0.12)'
                : notice.tone === 'success'
                  ? 'rgba(16,185,129,0.12)'
                  : 'rgba(56,189,248,0.12)',
            border:
              notice.tone === 'error'
                ? '1px solid rgba(239,68,68,0.35)'
                : notice.tone === 'success'
                  ? '1px solid rgba(16,185,129,0.35)'
                  : '1px solid rgba(56,189,248,0.35)',
            color: notice.tone === 'error' ? '#fca5a5' : notice.tone === 'success' ? '#6ee7b7' : '#bae6fd',
          }}
        >
          {notice.text}
        </div>
      )}

      {loading && <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>Loading {mode.toLowerCase()}...</div>}

      {/* ===================== DOCUMENTS MODE ===================== */}
      {mode === 'DOCUMENTS' && (
        <>
          <form onSubmit={handleUploadDocuments} className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h5 className="c360-section-title" style={{ margin: 0 }}>
                <Upload size={14} color="#38bdf8" /> Share Private Customer Documents
              </h5>
              <span style={{ fontSize: '0.7rem', color: '#94a3b8' }}>PDF, DOCX, XLSX, PNG, JPEG, WebP · Private storage</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.5rem' }}>
              <input
                type="text"
                placeholder="Document title (optional for multi-upload)"
                value={docTitle}
                onChange={e => setDocTitle(e.target.value)}
                className="form-input"
              />
              <select value={docCategory} onChange={e => setDocCategory(e.target.value)} className="form-input">
                {DOC_CATEGORIES.map(c => (
                  <option key={c.value} value={c.value}>{c.label}</option>
                ))}
              </select>
              <input
                type="date"
                value={docExpiry}
                onChange={e => setDocExpiry(e.target.value)}
                title="Optional expiry date"
                className="form-input"
              />
            </div>
            <textarea
              rows={2}
              placeholder="Description visible to customer (optional)"
              value={docDesc}
              onChange={e => setDocDesc(e.target.value)}
              className="form-input"
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.6rem', alignItems: 'center' }}>
              <input
                type="file"
                multiple
                accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.webp"
                onChange={e => setDocFiles(Array.from(e.target.files || []))}
                style={{ fontSize: '0.78rem', color: '#cbd5e1' }}
              />
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.76rem', color: '#cbd5e1' }}>
                <input type="checkbox" checked={docNotify} onChange={e => setDocNotify(e.target.checked)} />
                Notify customer
              </label>
              <button type="submit" disabled={busy || docFiles.length === 0} className="btn btn-primary btn-sm">
                <Upload size={13} /> {busy ? 'Uploading...' : `Share ${docFiles.length > 1 ? `${docFiles.length} Files` : 'Document'}`}
              </button>
            </div>
          </form>

          <div className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <h5 className="c360-section-title" style={{ margin: 0 }}>
              <FileText size={14} color="#34d399" /> Shared Customer Documents ({documents.length})
            </h5>
            {documents.length === 0 ? (
              <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>No private documents have been shared with this customer yet.</div>
            ) : (
              documents.map(doc => (
                <div
                  key={doc.id}
                  style={{
                    padding: '0.75rem',
                    borderRadius: 10,
                    background: 'rgba(15,23,42,0.7)',
                    border: '1px solid rgba(148,163,184,0.18)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.4rem',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.86rem' }}>{doc.title}</strong>
                      <span style={{ marginLeft: 8, fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.14)', color: '#7dd3fc' }}>
                        {doc.category} · v{doc.versionNumber}
                      </span>
                      <span
                        style={{
                          marginLeft: 6,
                          fontSize: '0.7rem',
                          padding: '0.1rem 0.45rem',
                          borderRadius: 999,
                          background: doc.effectiveStatus === 'ACTIVE' ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)',
                          color: doc.effectiveStatus === 'ACTIVE' ? '#6ee7b7' : '#fca5a5',
                        }}
                      >
                        {doc.effectiveStatus}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={async () => {
                          try {
                            const dl = await api.downloadStaffCustomerDocument(customerId, doc.id);
                            if (dl.signedUrl) window.open(dl.signedUrl, '_blank', 'noopener,noreferrer');
                            else if (dl.blob) triggerBlobDownload(dl.blob, dl.filename);
                          } catch (err: any) {
                            setNotice({ tone: 'error', text: err?.message || 'Download failed.' });
                          }
                        }}
                      >
                        <Download size={12} /> Download
                      </button>
                      {doc.effectiveStatus === 'ACTIVE' && (
                        <>
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setReplacingDocId(replacingDocId === doc.id ? null : doc.id)}>
                            Replace
                          </button>
                          <button type="button" className="btn btn-secondary btn-sm" style={{ color: '#fca5a5' }} onClick={() => void handleRevokeDocument(doc.id)}>
                            Revoke
                          </button>
                        </>
                      )}
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleToggleDocEvents(doc.id)}>
                        History ({doc.downloadCount || 0} dl)
                      </button>
                    </div>
                  </div>
                  {doc.description && <div style={{ fontSize: '0.76rem', color: '#cbd5e1' }}>{doc.description}</div>}
                  <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                    {doc.originalFilename} · {Math.max(1, Math.round((doc.fileSizeBytes || 0) / 1024))} KB
                    {doc.firstViewedAt ? ` · Viewed ${new Date(doc.firstViewedAt).toLocaleDateString()}` : ' · Not viewed yet'}
                    {doc.expiresAt ? ` · Expires ${new Date(doc.expiresAt).toLocaleDateString()}` : ''}
                  </div>
                  {replacingDocId === doc.id && (
                    <div style={{ marginTop: 4, display: 'flex', gap: 8, alignItems: 'center' }}>
                      <input
                        type="file"
                        accept=".pdf,.docx,.xlsx,.png,.jpg,.jpeg,.webp"
                        onChange={e => {
                          const f = e.target.files?.[0];
                          if (f) void handleReplaceFile(doc.id, f);
                        }}
                        style={{ fontSize: '0.74rem', color: '#cbd5e1' }}
                      />
                    </div>
                  )}
                  {docEventsMap[doc.id] && (
                    <div style={{ marginTop: 4, padding: '0.45rem 0.6rem', borderRadius: 8, background: 'rgba(2,6,23,0.6)', fontSize: '0.72rem', color: '#94a3b8' }}>
                      {docEventsMap[doc.id].map((ev: any) => (
                        <div key={ev.id}>
                          <strong>{ev.eventType}</strong> by {ev.actorType} · {new Date(ev.createdAt).toLocaleString()}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* ===================== PROJECTS MODE ===================== */}
      {mode === 'PROJECTS' && (
        <>
          <form onSubmit={handleSaveProject} className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h5 className="c360-section-title" style={{ margin: 0 }}>
                <FolderKanban size={14} color="#38bdf8" /> {editingProjId ? 'Edit Customer Project' : 'Assign / Create Customer Project'}
              </h5>
              {editingProjId && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={resetProjectForm}>Cancel Edit</button>
              )}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '0.5rem' }}>
              <select
                value={projCatalogId}
                onChange={e => {
                  const id = e.target.value;
                  setProjCatalogId(id);
                  const found = catalogProjects.find(p => p.id === id);
                  if (found && !projTitle.trim()) setProjTitle(found.name);
                }}
                className="form-input"
              >
                <option value="">Standalone Project (Optional Catalog Link)</option>
                {catalogProjects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
              <input
                type="text"
                required={!projCatalogId}
                placeholder="Project title *"
                value={projTitle}
                onChange={e => setProjTitle(e.target.value)}
                className="form-input"
              />
              <select value={projStatus} onChange={e => setProjStatus(e.target.value)} className="form-input">
                {PROJECT_STATUSES.map(s => (
                  <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>
                ))}
              </select>
              <QuantityStepper
                label="Progress:"
                value={projProgress}
                onChange={setProjProgress}
                min={0}
                max={100}
                step={5}
                unit="%"
                ariaLabel="Project completion percentage"
              />
              <input type="date" value={projStart} onChange={e => setProjStart(e.target.value)} title="Start date" className="form-input" />
              <input type="date" value={projExpected} onChange={e => setProjExpected(e.target.value)} title="Expected completion" className="form-input" />
            </div>
            <textarea rows={2} placeholder="Customer-visible project description" value={projDesc} onChange={e => setProjDesc(e.target.value)} className="form-input" />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <textarea rows={2} placeholder="Customer-visible progress notes" value={projNotes} onChange={e => setProjNotes(e.target.value)} className="form-input" />
              <textarea rows={2} placeholder="Internal staff notes (NEVER shown to customer)" value={projInternalNotes} onChange={e => setProjInternalNotes(e.target.value)} className="form-input" />
            </div>
            <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                type="text"
                placeholder="Add milestone title (e.g. Site Handover)"
                value={projMilestoneTitle}
                onChange={e => setProjMilestoneTitle(e.target.value)}
                className="form-input"
                style={{ flex: 1, minWidth: 180 }}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  if (!projMilestoneTitle.trim()) return;
                  setProjMilestones(prev => [...prev, { title: projMilestoneTitle.trim(), status: 'PENDING' }]);
                  setProjMilestoneTitle('');
                }}
              >
                + Add Milestone
              </button>
            </div>
            {projMilestones.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {projMilestones.map((m, idx) => (
                  <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.76rem', color: '#e2e8f0' }}>
                    <span style={{ flex: 1 }}>{m.title}</span>
                    <select
                      value={m.status}
                      onChange={e =>
                        setProjMilestones(prev =>
                          prev.map((item, i) => (i === idx ? { ...item, status: e.target.value as any } : item))
                        )
                      }
                      className="form-input"
                      style={{ width: 130, padding: '0.2rem 0.4rem' }}
                    >
                      <option value="PENDING">Pending</option>
                      <option value="IN_PROGRESS">In Progress</option>
                      <option value="COMPLETED">Completed</option>
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setProjMilestones(prev => prev.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
            <button type="submit" disabled={busy} className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}>
              {busy ? 'Saving...' : editingProjId ? 'Save Project Update' : 'Assign Project to Customer'}
            </button>
          </form>

          <div className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <h5 className="c360-section-title" style={{ margin: 0 }}>
              <FolderKanban size={14} color="#34d399" /> Assigned Projects ({projects.length})
            </h5>
            {projects.length === 0 ? (
              <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>No assigned customer projects yet.</div>
            ) : (
              projects.map(pr => (
                <div key={pr.id} style={{ padding: '0.75rem', borderRadius: 10, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(148,163,184,0.18)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.88rem' }}>{pr.title}</strong>
                      <span style={{ marginLeft: 8, fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#6ee7b7' }}>
                        {pr.status} · {pr.progressPercent}%
                      </span>
                      {pr.archivedAt && <span style={{ marginLeft: 6, fontSize: '0.7rem', color: '#f87171' }}>ARCHIVED</span>}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setEditingProjId(pr.id);
                          setProjCatalogId(pr.catalogProjectId || '');
                          setProjTitle(pr.title || '');
                          setProjDesc(pr.description || '');
                          setProjStatus(pr.status || 'IN_PROGRESS');
                          setProjProgress(pr.progressPercent || 0);
                          setProjStart(pr.startDate || '');
                          setProjExpected(pr.expectedCompletionDate || '');
                          setProjNotes(pr.customerNotes || '');
                          setProjInternalNotes(pr.internalNotes || '');
                          setProjMilestones(Array.isArray(pr.milestones) ? pr.milestones : []);
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await api.updateCustomerProject(customerId, pr.id, { archive: !pr.archivedAt, notifyCustomer: false });
                            await loadData();
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Archive size={12} /> {pr.archivedAt ? 'Restore' : 'Archive'}
                      </button>
                    </div>
                  </div>
                  {pr.description && <div style={{ fontSize: '0.76rem', color: '#cbd5e1', marginTop: 4 }}>{pr.description}</div>}
                  {Array.isArray(pr.milestones) && pr.milestones.length > 0 && (
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: 4 }}>
                      Milestones: {pr.milestones.map((m: any) => `${m.title} (${m.status})`).join(' · ')}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* ===================== BOOKINGS MODE ===================== */}
      {mode === 'BOOKINGS' && (
        <>
          <form onSubmit={handleSaveBooking} className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h5 className="c360-section-title" style={{ margin: 0 }}>
                <ShoppingBag size={14} color="#38bdf8" /> {editingBookingId ? 'Edit Booking / Purchase' : 'Record Booking / Purchase'}
              </h5>
              {editingBookingId && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={resetBookingForm}>Cancel Edit</button>
              )}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.5rem' }}>
              <input type="text" placeholder="Reference # (e.g. BK-2026-01)" value={bkRef} onChange={e => setBkRef(e.target.value)} className="form-input" />
              <input type="text" placeholder="Project / Product name" value={bkProjectName} onChange={e => setBkProjectName(e.target.value)} className="form-input" />
              <input type="text" placeholder="Unit / Plot / Item label" value={bkUnit} onChange={e => setBkUnit(e.target.value)} className="form-input" />
              <input type="date" value={bkDate} onChange={e => setBkDate(e.target.value)} className="form-input" />
              <select value={bkStatus} onChange={e => setBkStatus(e.target.value)} className="form-input">
                {BOOKING_STATUSES.map(s => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
              </select>
              <select value={bkPaymentStatus} onChange={e => setBkPaymentStatus(e.target.value)} className="form-input">
                {PAYMENT_STATUSES.map(s => <option key={s} value={s}>Payment: {s}</option>)}
              </select>
              <input type="text" placeholder="Registration status (optional)" value={bkRegStatus} onChange={e => setBkRegStatus(e.target.value)} className="form-input" />
              <input type="number" min={0} step="0.01" placeholder="Amount (INR)" value={bkAmount} onChange={e => setBkAmount(e.target.value)} className="form-input" />
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.76rem', color: '#fde68a' }}>
              <input type="checkbox" checked={bkShowAmount} onChange={e => setBkShowAmount(e.target.checked)} />
              Authorize showing financial amount to customer in Relationship Space (hidden by default)
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
              <textarea rows={2} placeholder="Customer-visible notes" value={bkCustomerNotes} onChange={e => setBkCustomerNotes(e.target.value)} className="form-input" />
              <textarea rows={2} placeholder="Internal staff notes (NEVER exposed to customer)" value={bkInternalNotes} onChange={e => setBkInternalNotes(e.target.value)} className="form-input" />
            </div>
            <button type="submit" disabled={busy} className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}>
              {busy ? 'Saving...' : editingBookingId ? 'Save Booking Changes' : 'Save Booking / Purchase'}
            </button>
          </form>

          <div className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
            <h5 className="c360-section-title" style={{ margin: 0 }}>
              <ShoppingBag size={14} color="#34d399" /> Bookings &amp; Purchases ({bookings.length})
            </h5>
            {bookings.length === 0 ? (
              <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>No bookings or purchases recorded for this customer yet.</div>
            ) : (
              bookings.map(bk => (
                <div key={bk.id} style={{ padding: '0.75rem', borderRadius: 10, background: 'rgba(15,23,42,0.7)', border: '1px solid rgba(148,163,184,0.18)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div>
                      <strong style={{ color: '#fff', fontSize: '0.86rem' }}>
                        {bk.projectName || 'Booking'} {bk.unitLabel ? `· ${bk.unitLabel}` : ''} {bk.purchaseReference ? `(${bk.purchaseReference})` : ''}
                      </strong>
                      <span style={{ marginLeft: 8, fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(52,211,153,0.16)', color: '#6ee7b7' }}>
                        {bk.transactionStatus}
                      </span>
                      {bk.paymentStatus && (
                        <span style={{ marginLeft: 6, fontSize: '0.7rem', padding: '0.1rem 0.45rem', borderRadius: 999, background: 'rgba(56,189,248,0.14)', color: '#7dd3fc' }}>
                          Pay: {bk.paymentStatus}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setEditingBookingId(bk.id);
                          setBkRef(bk.purchaseReference || '');
                          setBkProjectName(bk.projectName || '');
                          setBkUnit(bk.unitLabel || '');
                          setBkDate(bk.purchaseDate || '');
                          setBkStatus(bk.transactionStatus || 'CONFIRMED');
                          setBkPaymentStatus(bk.paymentStatus || 'PENDING');
                          setBkRegStatus(bk.registrationStatus || '');
                          setBkAmount(bk.amount !== null && bk.amount !== undefined ? String(bk.amount) : '');
                          setBkShowAmount(Boolean(bk.showAmountToCustomer));
                          setBkCustomerNotes(bk.customerNotes || '');
                          setBkInternalNotes(bk.internalNotes || '');
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await api.updateCustomerBooking(customerId, bk.id, { archive: !bk.archivedAt, notifyCustomer: false });
                            await loadData();
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {bk.archivedAt ? 'Restore' : 'Archive'}
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8', marginTop: 4 }}>
                    {bk.purchaseDate ? `Date: ${bk.purchaseDate}` : 'Date pending'}
                    {bk.amount !== null && bk.amount !== undefined
                      ? ` · Amount: ${bk.currency} ${Number(bk.amount).toLocaleString()} (${bk.showAmountToCustomer ? 'Visible to customer' : 'Hidden from customer'})`
                      : ''}
                    {bk.registrationStatus ? ` · Registration: ${bk.registrationStatus}` : ''}
                  </div>
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* ===================== PERSONAL QR MODE ===================== */}
      {mode === 'QR' && (
        <div className="c360-section" style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <h5 className="c360-section-title" style={{ margin: 0 }}>
              <QrCode size={14} color="#38bdf8" /> Personal Customer QR Code
            </h5>
            {qrMeta && (
              <span
                style={{
                  fontSize: '0.72rem',
                  padding: '0.15rem 0.55rem',
                  borderRadius: 999,
                  background: qrMeta.canDownload ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)',
                  color: qrMeta.canDownload ? '#6ee7b7' : '#fca5a5',
                }}
              >
                {qrMeta.status} · Token v{qrMeta.tokenVersion || 1} · EC-H
              </span>
            )}
          </div>

          {qrMeta && (
            <div style={{ display: 'flex', gap: '1.1rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ background: '#fff', padding: 12, borderRadius: 12, border: `2px solid ${qrMeta.primaryColor || '#d4af37'}` }}>
                {qrPreviewUrl ? (
                  <img src={qrPreviewUrl} alt={`Personal QR for ${customerName}`} style={{ width: 176, height: 176, display: 'block' }} />
                ) : (
                  <div style={{ width: 176, height: 176, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: '0.78rem', textAlign: 'center' }}>
                    QR unavailable while access is revoked
                  </div>
                )}
              </div>
              <div style={{ flex: 1, minWidth: 220, display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                <div style={{ fontSize: '0.82rem', color: '#e2e8f0' }}>
                  <strong>{qrMeta.companyName}</strong> — {qrMeta.customerDisplayName}
                </div>
                <div style={{ fontSize: '0.76rem', color: '#94a3b8' }}>
                  {qrMeta.instructions}
                </div>
                <div style={{ fontSize: '0.74rem', color: '#fde68a', display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{qrMeta.privacyWarning}</span>
                </div>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>
                  Downloads recorded: {qrMeta.qrDownloadCount || 0}
                  {qrMeta.qrLastDownloadedAt ? ` · Last downloaded ${new Date(qrMeta.qrLastDownloadedAt).toLocaleString()}` : ''}
                </div>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap', marginTop: 4 }}>
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy || !qrMeta.canDownload} onClick={() => void handleDownloadQr('card')}>
                    <Download size={13} /> Branded QR Card PNG
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !qrMeta.canDownload} onClick={() => void handleDownloadQr('qr')}>
                    <Download size={13} /> QR PNG
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !qrPreviewUrl} onClick={handlePrintQrCard}>
                    <Printer size={13} /> Print / PDF Card
                  </button>
                  {onRotateSpaceToken && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await onRotateSpaceToken();
                          await loadData();
                          setNotice({ tone: 'success', text: 'Rotated relationship access token — all old QR codes are now invalidated.' });
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      <RefreshCw size={12} /> Rotate &amp; Invalidate Old QR
                    </button>
                  )}
                  {onRevokeSpaceToken && qrMeta.canDownload && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      style={{ color: '#fca5a5' }}
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        try {
                          await onRevokeSpaceToken();
                          await loadData();
                          setNotice({ tone: 'info', text: 'Revoked relationship space — QR access is disabled.' });
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      <ShieldAlert size={12} /> Revoke QR Access
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const WorkerAndPushPipelineBadge: React.FC<{ diagnostics: any | null }> = ({ diagnostics }) => {
  if (!diagnostics) return null;
  const worker = diagnostics.worker;
  const workerStatus = worker?.workerStatus || 'WORKER_NOT_RUNNING';
  const ok = workerStatus === 'WORKER_RUNNING';
  return (
    <div
      style={{
        padding: '0.65rem 0.85rem',
        borderRadius: 10,
        background: ok ? 'rgba(16,185,129,0.08)' : 'rgba(245,158,11,0.1)',
        border: ok ? '1px solid rgba(16,185,129,0.3)' : '1px solid rgba(245,158,11,0.35)',
        fontSize: '0.76rem',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
        <strong style={{ color: ok ? '#6ee7b7' : '#fcd34d', display: 'flex', alignItems: 'center', gap: 6 }}>
          {ok ? <CheckCircle2 size={14} /> : <ShieldCheck size={14} />}
          Worker: {workerStatus.replace(/_/g, ' ')} ({worker?.activeWorkers ?? 0} active)
        </strong>
        <span style={{ color: '#cbd5e1' }}>
          Transport: <strong>{diagnostics.activeTransport || 'NONE'}</strong> · Stage:{' '}
          <strong>{String(diagnostics.honestDeliveryStage || 'DEVICE_NOT_REGISTERED').replace(/_/g, ' ')}</strong>
        </span>
      </div>
      <div style={{ color: '#94a3b8' }}>
        FCM: {diagnostics.fcmReady ? 'Ready' : 'Not Ready'} · VAPID: {diagnostics.vapidReady ? 'Ready' : 'Not Ready'} · Queue: {worker?.queueDepth?.pending ?? 0} pending / {worker?.queueDepth?.retryWait ?? 0} retrying / {worker?.queueDepth?.failedDeadLetter ?? 0} failed
      </div>
      {worker?.diagnosticMessage && <div style={{ color: '#fde68a' }}>{worker.diagnosticMessage}</div>}
    </div>
  );
};
