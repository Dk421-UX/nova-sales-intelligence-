import React, { useEffect, useState } from 'react';
import { AlertTriangle, Download, Printer, QrCode, Share2 } from 'lucide-react';
import { api } from '../../services/api.ts';

interface CustomerPersonalQrCardProps {
  spaceTarget: string | { sessionOrgSlug: string };
  brandColor: string;
  compact?: boolean;
  onOpenSettingsQr?: () => void;
}

function triggerDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const CustomerPersonalQrCard: React.FC<CustomerPersonalQrCardProps> = ({
  spaceTarget,
  brandColor,
  compact = false,
  onOpenSettingsQr,
}) => {
  const [qrMeta, setQrMeta] = useState<any | null>(null);
  const [qrImgUrl, setQrImgUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const targetKey = typeof spaceTarget === 'string' ? spaceTarget : `sess:${spaceTarget.sessionOrgSlug}`;

  useEffect(() => {
    let active = true;
    let currentObjUrl: string | null = null;
    setLoading(true);
    setError(null);

    api
      .getPublicSpaceQrMeta(spaceTarget)
      .then(async res => {
        if (!active) return;
        setQrMeta(res.qr || null);
        if (!compact && res.qr?.canDownload) {
          const img = await api.fetchPublicSpaceQrBlob(spaceTarget, 'qr', false);
          if (!active) return;
          currentObjUrl = URL.createObjectURL(img.blob);
          setQrImgUrl(currentObjUrl);
        }
      })
      .catch((err: any) => {
        if (active) setError(err?.message || 'Unable to load your personal QR code right now.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      if (currentObjUrl) URL.revokeObjectURL(currentObjUrl);
    };
  }, [targetKey, compact]);

  const handleDownload = async (variant: 'qr' | 'card') => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const { blob, filename } = await api.fetchPublicSpaceQrBlob(spaceTarget, variant, true);
      triggerDownload(blob, filename);
      setMessage(
        variant === 'card'
          ? 'Branded QR card saved to your device.'
          : 'Personal QR image saved to your device.'
      );
    } catch (err: any) {
      setError(err?.message || 'Unable to download your QR code.');
    } finally {
      setBusy(false);
    }
  };

  const handleShare = async () => {
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const { blob, filename } = await api.fetchPublicSpaceQrBlob(spaceTarget, 'card', true);
      const file = new File([blob], filename, { type: 'image/png' });
      const nav: any = navigator;
      if (nav && typeof nav.share === 'function' && (!nav.canShare || nav.canShare({ files: [file] }))) {
        await nav.share({
          title: `${qrMeta?.companyName || 'Company'} — Personal QR Code`,
          text: 'Scan this code anytime to open your Customer Relationship Space.',
          files: [file],
        });
        setMessage('Personal QR card shared.');
      } else {
        triggerDownload(blob, filename);
        setMessage('Sharing is not supported in this browser; downloaded your branded QR card instead.');
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        setError(err?.message || 'Unable to share QR code.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePrint = () => {
    if (!qrImgUrl || !qrMeta) return;
    const win = window.open('', '_blank', 'width=720,height=920');
    if (!win) return;
    const esc = (s: unknown) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const logoHtml = qrMeta.companyLogoUrl
      ? `<img src="${esc(qrMeta.companyLogoUrl)}" alt="${esc(qrMeta.companyName)}" style="max-height:68px;max-width:220px;object-fit:contain;margin-bottom:12px;" />`
      : '';
    win.document.write(`<!doctype html><html><head><title>${esc(qrMeta.companyName)} — My Personal QR Code</title>
      <style>
        @media print { body { padding: 0; } .no-print { display: none; } }
        body { font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; padding: 32px; background: #fff; color: #0f172a; }
        .card { border: 2px solid ${esc(brandColor)}; border-radius: 20px; padding: 32px 28px; max-width: 440px; text-align: center; }
        .qr { width: 280px; height: 280px; margin: 18px auto; display: block; padding: 10px; border: 1px solid #cbd5e1; border-radius: 14px; background: #fff; }
        .warn { font-size: 12px; color: #475569; margin-top: 12px; line-height: 1.5; }
      </style></head><body>
      <div class="card">
        ${logoHtml}
        <h2 style="margin:4px 0 6px;font-size:20px;">${esc(qrMeta.companyName)}</h2>
        <div style="font-size:14px;color:#334155;">Personal Relationship Space · <strong>${esc(qrMeta.customerDisplayName)}</strong></div>
        <img class="qr" src="${qrImgUrl}" alt="Personal QR Code" />
        <p style="font-size:14px;font-weight:600;margin:8px 0;">Save your personal QR code. Scan it anytime to access your Customer Relationship Space.</p>
        <p class="warn">${esc(qrMeta.privacyWarning)}</p>
      </div>
      <script>window.onload=function(){setTimeout(function(){window.print()},300);};</script>
    </body></html>`);
    win.document.close();
  };

  if (compact) {
    if (loading || !qrMeta?.canDownload) return null;
    return (
      <div
        style={{
          padding: '0.85rem 1rem',
          borderRadius: 12,
          background: 'rgba(15,23,42,0.85)',
          border: `1px solid ${brandColor}44`,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '0.7rem',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
          <div style={{ width: 36, height: 36, borderRadius: 10, background: `${brandColor}22`, color: brandColor, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <QrCode size={18} />
          </div>
          <div>
            <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#fff' }}>Your personal access QR code is ready</div>
            <div style={{ fontSize: '0.75rem', color: '#94a3b8' }}>Save it on your phone to scan and return to {qrMeta.companyName} anytime.</div>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleDownload('card')}>
            <Download size={13} /> Save QR Card
          </button>
          {onOpenSettingsQr && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenSettingsQr}>
              View QR
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        padding: '1.1rem',
        borderRadius: 14,
        background: 'rgba(15,23,42,0.9)',
        border: `1px solid ${brandColor}44`,
        display: 'flex',
        flexDirection: 'column',
        gap: '0.85rem',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <QrCode size={17} color={brandColor} />
          <h3 style={{ margin: 0, fontSize: '1rem', color: '#fff' }}>My Personal QR Code</h3>
        </div>
        {qrMeta && (
          <span
            style={{
              fontSize: '0.72rem',
              fontWeight: 700,
              padding: '0.16rem 0.55rem',
              borderRadius: 999,
              background: qrMeta.canDownload ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)',
              color: qrMeta.canDownload ? '#6ee7b7' : '#fca5a5',
            }}
          >
            {qrMeta.canDownload ? 'Ready to Scan' : qrMeta.status}
          </span>
        )}
      </div>

      {loading ? (
        <div style={{ fontSize: '0.82rem', color: '#94a3b8' }}>Preparing your personal QR code...</div>
      ) : error ? (
        <div style={{ fontSize: '0.82rem', color: '#fca5a5' }}>{error}</div>
      ) : qrMeta ? (
        <div style={{ display: 'flex', gap: '1.2rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <div
            style={{
              background: '#ffffff',
              padding: 14,
              borderRadius: 14,
              border: `2px solid ${brandColor}`,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 8,
            }}
          >
            {qrMeta.companyLogoUrl && (
              <img
                src={qrMeta.companyLogoUrl}
                alt={qrMeta.companyName}
                style={{ maxHeight: 34, maxWidth: 140, objectFit: 'contain' }}
              />
            )}
            {qrImgUrl ? (
              <img
                src={qrImgUrl}
                alt={`Personal QR code for ${qrMeta.companyName}`}
                style={{ width: 196, height: 196, display: 'block' }}
              />
            ) : (
              <div style={{ width: 196, height: 196, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', fontSize: '0.78rem', textAlign: 'center' }}>
                QR unavailable
              </div>
            )}
            <div style={{ fontSize: '0.72rem', fontWeight: 700, color: '#0f172a' }}>{qrMeta.companyName}</div>
          </div>

          <div style={{ flex: 1, minWidth: 230, display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
            <div style={{ fontSize: '0.92rem', fontWeight: 700, color: '#fff' }}>
              {qrMeta.companyName} · {qrMeta.customerDisplayName}
            </div>
            <p style={{ margin: 0, fontSize: '0.82rem', color: '#cbd5e1', lineHeight: 1.5 }}>
              Save your personal QR code. Scan it anytime to access your Customer Relationship Space.
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !qrMeta.canDownload}
                onClick={() => void handleDownload('card')}
              >
                <Download size={13} /> Download Branded QR Card
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !qrMeta.canDownload}
                onClick={() => void handleDownload('qr')}
              >
                <Download size={13} /> Download QR PNG
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !qrMeta.canDownload}
                onClick={() => void handleShare()}
              >
                <Share2 size={13} /> Share QR
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={busy || !qrImgUrl}
                onClick={handlePrint}
              >
                <Printer size={13} /> Print / PDF
              </button>
            </div>
            {message && <div style={{ fontSize: '0.78rem', color: '#6ee7b7' }}>{message}</div>}
            <div
              style={{
                padding: '0.55rem 0.75rem',
                borderRadius: 10,
                background: 'rgba(245,158,11,0.1)',
                border: '1px solid rgba(245,158,11,0.3)',
                color: '#fde68a',
                fontSize: '0.74rem',
                display: 'flex',
                gap: 6,
                alignItems: 'flex-start',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>{qrMeta.privacyWarning}</span>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
