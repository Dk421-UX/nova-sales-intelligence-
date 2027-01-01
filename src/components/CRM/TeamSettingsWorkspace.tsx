import React, { useEffect, useState } from 'react';
import { Bell, Building2, CheckCircle2, Copy, FileText, ImagePlus, MailPlus, RotateCcw, Save, Shield, ShoppingBag, Trash2, Users } from 'lucide-react';
import { api } from '../../services/api.ts';
import { QuantityStepper } from '../common/QuantityStepper.tsx';

const DEFAULT_BRAND_PALETTE = {
  primaryColor: '#d4af37',
  secondaryColor: '#1e293b',
  accentColor: '#38bdf8',
  backgroundColor: '#070b14',
  surfaceColor: '#0f172a',
  textPrimaryColor: '#f8fafc',
  textSecondaryColor: '#94a3b8',
  buttonColor: '#d4af37',
  buttonTextColor: '#0a0d12',
  themeColor: '#0a0d12',
} as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ALLOWED_LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_LOGO_BYTES = 2 * 1024 * 1024;

interface TeamSettingsWorkspaceProps {
  organizationId: string;
  initialView?: 'TEAM' | 'SETTINGS';
  onConfigUpdated: () => void | Promise<void>;
}

const ALL_MODULES = [
  { key: 'ingestion', label: 'Data Ingestion' },
  { key: 'data_intelligence', label: 'Data Intelligence & Relationships' },
  { key: 'customers', label: 'Customer Master 360' },
  { key: 'purchases', label: 'Purchase History' },
  { key: 'projects', label: 'Projects' },
  { key: 'inventory', label: 'Property Inventory' },
  { key: 'plot_explorer', label: 'Plot Explorer & Layouts' },
  { key: 'analytics', label: 'Analytics' },
  { key: 'ai', label: 'AI Assistant' },
  { key: 'team', label: 'Team & Invitations' },
  { key: 'settings', label: 'Organization Settings' },
];

export const TeamSettingsWorkspace: React.FC<TeamSettingsWorkspaceProps> = ({
  organizationId,
  initialView = 'TEAM',
  onConfigUpdated,
}) => {
  const [view, setView] = useState<'TEAM' | 'SETTINGS'>(initialView);
  const [members, setMembers] = useState<any[]>([]);
  const [invitations, setInvitations] = useState<any[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Invite form
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('ANALYST');
  const [latestInviteToken, setLatestInviteToken] = useState<string | null>(null);

  // Settings & Multi-Tenant Customer App Branding form
  const [orgSlug, setOrgSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [shortName, setShortName] = useState('');
  const [businessCategory, setBusinessCategory] = useState('real_estate');
  const [businessEmail, setBusinessEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [country, setCountry] = useState('India');
  const [publicCatalogEnabled, setPublicCatalogEnabled] = useState(false);
  const [customerAppEnabled, setCustomerAppEnabled] = useState(true);
  const [brandTagline, setBrandTagline] = useState('');
  const [primaryColor, setPrimaryColor] = useState<string>(DEFAULT_BRAND_PALETTE.primaryColor);
  const [secondaryColor, setSecondaryColor] = useState<string>(DEFAULT_BRAND_PALETTE.secondaryColor);
  const [accentColor, setAccentColor] = useState<string>(DEFAULT_BRAND_PALETTE.accentColor);
  const [backgroundColor, setBackgroundColor] = useState<string>(DEFAULT_BRAND_PALETTE.backgroundColor);
  const [surfaceColor, setSurfaceColor] = useState<string>(DEFAULT_BRAND_PALETTE.surfaceColor);
  const [textPrimaryColor, setTextPrimaryColor] = useState<string>(DEFAULT_BRAND_PALETTE.textPrimaryColor);
  const [textSecondaryColor, setTextSecondaryColor] = useState<string>(DEFAULT_BRAND_PALETTE.textSecondaryColor);
  const [buttonColor, setButtonColor] = useState<string>(DEFAULT_BRAND_PALETTE.buttonColor);
  const [buttonTextColor, setButtonTextColor] = useState<string>(DEFAULT_BRAND_PALETTE.buttonTextColor);
  const [themeColor, setThemeColor] = useState<string>(DEFAULT_BRAND_PALETTE.themeColor);
  const [publicBrandLogoUrl, setPublicBrandLogoUrl] = useState<string | null>(null);
  const [brandStorageProvider, setBrandStorageProvider] = useState<string | null>(null);
  const [recallEnabled, setRecallEnabled] = useState(true);
  const [recallFirstHours, setRecallFirstHours] = useState(24);
  const [recallSecondHours, setRecallSecondHours] = useState(72);
  const [recallCooldownHours, setRecallCooldownHours] = useState(24);
  const [recallMaxPer7Days, setRecallMaxPer7Days] = useState(4);
  const [recallStopOn, setRecallStopOn] = useState<'OPENED' | 'VIEWED' | 'ACKNOWLEDGED'>('VIEWED');
  const [enabledModules, setEnabledModules] = useState<string[]>([]);
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const [logoBusy, setLogoBusy] = useState(false);
  const [logoProgressMsg, setLogoProgressMsg] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);

  const loadAll = async () => {
    if (!organizationId) return;
    setErrorMsg(null);
    try {
      const [cfgRes, memRes, invRes] = await Promise.all([
        api.getWorkspaceConfig(organizationId),
        api.listWorkspaceMembers(organizationId).catch(() => ({ members: [] })),
        api.listWorkspaceInvitations(organizationId).catch(() => ({ invitations: [] })),
      ]);
      const b = cfgRes.settings?.branding || {};
      const rd = b.recallDefaults || {};
      setOrgSlug(cfgRes.organization?.slug || '');
      setDisplayName(cfgRes.organization?.displayName || '');
      setShortName(String(b.shortName || cfgRes.organization?.displayName || '').slice(0, 16));
      setBusinessCategory(cfgRes.settings?.businessCategory || 'real_estate');
      setBusinessEmail(cfgRes.settings?.businessEmail || b.supportEmail || '');
      setContactPhone(cfgRes.settings?.contactPhone || b.supportPhone || '');
      setWebsiteUrl(String(b.websiteUrl || ''));
      setCountry(cfgRes.settings?.country || 'India');
      setPublicCatalogEnabled(Boolean(cfgRes.settings?.publicCatalogEnabled));
      setCustomerAppEnabled(b.customerAppEnabled !== false);
      setBrandTagline(String(b.tagline || ''));
      setPrimaryColor(String(b.primaryColor || DEFAULT_BRAND_PALETTE.primaryColor));
      setSecondaryColor(String(b.secondaryColor || DEFAULT_BRAND_PALETTE.secondaryColor));
      setAccentColor(String(b.accentColor || DEFAULT_BRAND_PALETTE.accentColor));
      setBackgroundColor(String(b.backgroundColor || DEFAULT_BRAND_PALETTE.backgroundColor));
      setSurfaceColor(String(b.surfaceColor || DEFAULT_BRAND_PALETTE.surfaceColor));
      setTextPrimaryColor(String(b.textPrimaryColor || DEFAULT_BRAND_PALETTE.textPrimaryColor));
      setTextSecondaryColor(String(b.textSecondaryColor || DEFAULT_BRAND_PALETTE.textSecondaryColor));
      setButtonColor(String(b.buttonColor || b.primaryColor || DEFAULT_BRAND_PALETTE.buttonColor));
      setButtonTextColor(String(b.buttonTextColor || DEFAULT_BRAND_PALETTE.buttonTextColor));
      setThemeColor(String(b.themeColor || b.primaryColor || DEFAULT_BRAND_PALETTE.themeColor));
      setPublicBrandLogoUrl(b.publicBrandAssets?.logoUrl || b.logoUrl || null);
      setBrandStorageProvider(b.publicBrandAssets?.storageProvider || null);
      setRecallEnabled(rd.enabled !== false);
      setRecallFirstHours(Number(rd.firstReminderHours || 24));
      setRecallSecondHours(Number(rd.secondReminderHours || 72));
      setRecallCooldownHours(Number(rd.cooldownHours || 24));
      setRecallMaxPer7Days(Number(rd.maxPer7Days || 4));
      setRecallStopOn(rd.stopOn === 'OPENED' || rd.stopOn === 'ACKNOWLEDGED' ? rd.stopOn : 'VIEWED');
      setEnabledModules(cfgRes.settings?.enabledModules || ALL_MODULES.map(m => m.key));
      setMembers(memRes.members || []);
      setInvitations(invRes.invitations || []);
      if (cfgRes.settings?.hasLogo) {
        const blobUrl = await api.fetchWorkspaceLogoBlobUrl(organizationId);
        setLogoUrl(prev => {
          if (prev) URL.revokeObjectURL(prev);
          return blobUrl;
        });
      } else {
        setLogoUrl(prev => {
          if (prev) URL.revokeObjectURL(prev);
          return null;
        });
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load workspace administration.');
    }
  };

  useEffect(() => {
    loadAll();
  }, [organizationId]);

  const handleCreateInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await api.createWorkspaceInvitation(organizationId, {
        email: inviteEmail.trim(),
        roleKeys: [inviteRole],
      });
      setInviteEmail('');
      setLatestInviteToken(res.inviteToken);
      setSuccessMsg(`Invitation created for ${res.invitation.email}. Share the one-time token securely.`);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create invitation.');
    }
  };

  const handleRevokeInvite = async (invitationId: string) => {
    try {
      await api.revokeWorkspaceInvitation(organizationId, invitationId);
      setSuccessMsg('Invitation revoked.');
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to revoke invitation.');
    }
  };

  const handleMemberRoleChange = async (membershipId: string, nextRole: string) => {
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await api.updateWorkspaceMemberRole(organizationId, membershipId, [nextRole]);
      setSuccessMsg(`Member role updated to ${nextRole}.`);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update member role.');
    }
  };

  const handleMemberStatus = async (membershipId: string, status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED') => {
    try {
      await api.updateWorkspaceMemberStatus(organizationId, membershipId, status);
      setSuccessMsg(`Membership updated to ${status}.`);
      await loadAll();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update membership status.');
    }
  };

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    if (!file) return;
    setErrorMsg(null);
    setSuccessMsg(null);

    if (!ALLOWED_LOGO_TYPES.has(file.type)) {
      setErrorMsg('Unsupported logo format. Please upload a PNG, JPEG, or WebP image (SVG and HTML files are blocked).');
      inputEl.value = '';
      return;
    }
    if (file.size > MAX_LOGO_BYTES) {
      setErrorMsg('Logo file exceeds the 2 MB limit. Please upload a smaller PNG, JPEG, or WebP image.');
      inputEl.value = '';
      return;
    }

    setLogoBusy(true);
    setLogoProgressMsg('Uploading logo and generating 192×192 / 512×512 app icons…');
    try {
      const uploaded: any = await api.uploadWorkspaceLogo(organizationId, file);
      if (uploaded?.publicBrandAssets?.logoUrl) {
        setPublicBrandLogoUrl(uploaded.publicBrandAssets.logoUrl);
        setBrandStorageProvider(uploaded.publicBrandAssets.storageProvider || null);
      }
      setSuccessMsg('Company logo uploaded to durable storage and applied to your Customer Relationship Space.');
      await loadAll();
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to upload company logo.');
    } finally {
      setLogoBusy(false);
      setLogoProgressMsg(null);
      inputEl.value = '';
    }
  };

  const handleLogoRemove = async () => {
    setLogoBusy(true);
    setLogoProgressMsg('Removing company logo…');
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await api.deleteWorkspaceLogo(organizationId);
      setPublicBrandLogoUrl(null);
      setSuccessMsg('Company logo removed.');
      await loadAll();
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to remove company logo.');
    } finally {
      setLogoBusy(false);
      setLogoProgressMsg(null);
    }
  };

  const handleResetDefaultTheme = () => {
    setPrimaryColor(DEFAULT_BRAND_PALETTE.primaryColor);
    setSecondaryColor(DEFAULT_BRAND_PALETTE.secondaryColor);
    setAccentColor(DEFAULT_BRAND_PALETTE.accentColor);
    setBackgroundColor(DEFAULT_BRAND_PALETTE.backgroundColor);
    setSurfaceColor(DEFAULT_BRAND_PALETTE.surfaceColor);
    setTextPrimaryColor(DEFAULT_BRAND_PALETTE.textPrimaryColor);
    setTextSecondaryColor(DEFAULT_BRAND_PALETTE.textSecondaryColor);
    setButtonColor(DEFAULT_BRAND_PALETTE.buttonColor);
    setButtonTextColor(DEFAULT_BRAND_PALETTE.buttonTextColor);
    setThemeColor(DEFAULT_BRAND_PALETTE.themeColor);
    setErrorMsg(null);
    setSuccessMsg('Theme palette reset to defaults in live preview. Click Save Changes to persist.');
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);

    const paletteEntries: Array<[string, string]> = [
      ['Primary Brand Color', primaryColor],
      ['Secondary Brand Color', secondaryColor],
      ['Accent Color', accentColor],
      ['Page Background', backgroundColor],
      ['Surface / Card Background', surfaceColor],
      ['Primary Text Color', textPrimaryColor],
      ['Secondary Text Color', textSecondaryColor],
      ['Button Color', buttonColor],
      ['Button Text Color', buttonTextColor],
      ['Theme / Status Bar Color', themeColor],
    ];
    const invalidColor = paletteEntries.find(([, v]) => !HEX_COLOR_RE.test(v.trim()));
    if (invalidColor) {
      setErrorMsg(`${invalidColor[0]} must be a valid 6-digit hex color (e.g. #d4af37).`);
      return;
    }

    setSavingSettings(true);
    try {
      await api.updateWorkspaceConfig(organizationId, {
        displayName: displayName.trim(),
        businessCategory,
        businessEmail: businessEmail.trim() || null,
        contactPhone: contactPhone.trim() || null,
        country,
        publicCatalogEnabled,
        branding: {
          brandName: displayName.trim(),
          shortName: (shortName.trim() || displayName.trim()).slice(0, 16),
          tagline: brandTagline.trim(),
          primaryColor: primaryColor.trim().toLowerCase(),
          secondaryColor: secondaryColor.trim().toLowerCase(),
          accentColor: accentColor.trim().toLowerCase(),
          backgroundColor: backgroundColor.trim().toLowerCase(),
          surfaceColor: surfaceColor.trim().toLowerCase(),
          textPrimaryColor: textPrimaryColor.trim().toLowerCase(),
          textSecondaryColor: textSecondaryColor.trim().toLowerCase(),
          buttonColor: buttonColor.trim().toLowerCase(),
          buttonTextColor: buttonTextColor.trim().toLowerCase(),
          themeColor: themeColor.trim().toLowerCase(),
          supportEmail: businessEmail.trim() || null,
          supportPhone: contactPhone.trim() || null,
          websiteUrl: websiteUrl.trim() || null,
          customerAppEnabled,
          recallDefaults: {
            enabled: recallEnabled,
            firstReminderHours: recallFirstHours,
            secondReminderHours: recallSecondHours,
            cooldownHours: recallCooldownHours,
            maxPer7Days: recallMaxPer7Days,
            stopOn: recallStopOn,
          },
        },
        enabledModules,
      });
      setSuccessMsg('Company branding, theme palette, and settings saved.');
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save company settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase' }}>
            Organization Administration & Access Governance
          </span>
          <h3 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.25rem' }}>
            Team Members, Secure Invitations & Workspace Configuration
          </h3>
        </div>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <button className={`btn btn-sm ${view === 'TEAM' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('TEAM')}>
            <Users size={14} /> Team & Invitations
          </button>
          <button className={`btn btn-sm ${view === 'SETTINGS' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setView('SETTINGS')}>
            <Shield size={14} /> Organization Settings
          </button>
        </div>
      </div>

      {errorMsg && <div role="alert" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>{errorMsg}</div>}
      {successMsg && <div role="status" style={{ padding: '0.75rem 1rem', borderRadius: 8, background: 'rgba(16,185,129,0.14)', border: '1px solid rgba(16,185,129,0.35)', color: '#6ee7b7', fontSize: '0.86rem' }}>{successMsg}</div>}

      {view === 'TEAM' ? (
        <>
          {/* Invite Employee Form */}
          <form onSubmit={handleCreateInvite} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <h4 style={{ margin: 0, color: '#fff', display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
              <MailPlus size={16} color="#38bdf8" /> Invite Employee by Email
            </h4>
            <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
              <input type="email" required value={inviteEmail} onChange={e => setInviteEmail(e.target.value)} placeholder="employee@company.com" style={{ flex: 1, minWidth: 220 }} />
              <select value={inviteRole} onChange={e => setInviteRole(e.target.value)} style={{ padding: '0.5rem 0.75rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                <option value="ADMIN">ADMIN</option>
                <option value="INVENTORY_EDITOR">INVENTORY_EDITOR</option>
                <option value="SALES">SALES</option>
                <option value="ANALYST">ANALYST</option>
                <option value="VIEWER">VIEWER</option>
              </select>
              <button type="submit" className="btn btn-primary btn-sm">Generate Invitation</button>
            </div>
            {latestInviteToken && (
              <div style={{ background: '#0f172a', border: '1px solid rgba(56,189,248,0.35)', borderRadius: 8, padding: '0.75rem 1rem', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                <span style={{ wordBreak: 'break-all', color: '#7dd3fc' }}>
                  One-time Invite Token: <strong>{latestInviteToken}</strong>
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => navigator.clipboard?.writeText(`${window.location.origin}/?inviteToken=${latestInviteToken}`)}
                >
                  <Copy size={13} /> Copy Invite Link
                </button>
              </div>
            )}
          </form>

          {/* Members Table */}
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
            <h4 style={{ margin: '0 0 0.85rem', color: '#fff' }}>Organization Members ({members.length})</h4>
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Roles</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {members.map(m => (
                    <tr key={m.membershipId}>
                      <td>
                        <div style={{ fontWeight: 600, color: '#fff' }}>{m.displayName || m.email}</div>
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{m.email}</div>
                      </td>
                      <td>
                        {(m.roleKeys || []).includes('OWNER') ? (
                          <span style={{ fontWeight: 700, color: 'var(--brand-gold)' }}>{(m.roleKeys || []).join(', ')}</span>
                        ) : (
                          <select
                            aria-label={`Role for ${m.displayName || m.email}`}
                            value={(m.roleKeys && m.roleKeys[0]) || 'VIEWER'}
                            onChange={e => void handleMemberRoleChange(m.membershipId, e.target.value)}
                            style={{ padding: '0.3rem 0.5rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6, fontSize: '0.8rem' }}
                          >
                            <option value="ADMIN">ADMIN</option>
                            <option value="INVENTORY_EDITOR">INVENTORY_EDITOR</option>
                            <option value="SALES">SALES</option>
                            <option value="ANALYST">ANALYST</option>
                            <option value="VIEWER">VIEWER</option>
                          </select>
                        )}
                      </td>
                      <td><span className={`badge ${m.status === 'ACTIVE' ? 'badge-available' : 'badge-sold'}`}>{m.status}</span></td>
                      <td style={{ display: 'flex', gap: '0.4rem' }}>
                        {m.status === 'ACTIVE' && !(m.roleKeys || []).includes('OWNER') && (
                          <>
                            <button className="btn btn-secondary btn-sm" onClick={() => handleMemberStatus(m.membershipId, 'SUSPENDED')}>Suspend</button>
                            <button className="btn btn-secondary btn-sm" onClick={() => handleMemberStatus(m.membershipId, 'REVOKED')}>Revoke</button>
                          </>
                        )}
                        {m.status === 'SUSPENDED' && (
                          <button className="btn btn-primary btn-sm" onClick={() => handleMemberStatus(m.membershipId, 'ACTIVE')}>Reactivate</button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Invitations Table */}
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
            <h4 style={{ margin: '0 0 0.85rem', color: '#fff' }}>Invitations ({invitations.length})</h4>
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>Roles</th>
                    <th>Status</th>
                    <th>Expires</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {invitations.map(inv => (
                    <tr key={inv.id}>
                      <td style={{ color: '#fff' }}>{inv.email}</td>
                      <td>{(inv.roleKeys || []).join(', ')}</td>
                      <td><span className="badge badge-draft">{inv.status}</span></td>
                      <td style={{ fontSize: '0.8rem' }}>{inv.expiresAt ? new Date(inv.expiresAt).toLocaleString() : '—'}</td>
                      <td>
                        {inv.status === 'PENDING' && (
                          <button className="btn btn-secondary btn-sm" onClick={() => handleRevokeInvite(inv.id)}>
                            <Trash2 size={13} /> Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        <form onSubmit={handleSaveSettings} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {/* Company Logo Upload / Replace / Remove */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', flexWrap: 'wrap', paddingBottom: '0.9rem', borderBottom: '1px solid var(--border-subtle)' }}>
            {logoUrl ? (
              <img
                src={logoUrl}
                alt="Company logo"
                style={{ width: 64, height: 64, objectFit: 'contain', borderRadius: 10, background: '#0f172a', border: '1px solid var(--border-medium)', padding: 4 }}
              />
            ) : (
              <div style={{ width: 64, height: 64, borderRadius: 10, background: '#0f172a', border: '1px dashed var(--border-medium)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b' }}>
                <ImagePlus size={22} />
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              <div style={{ fontWeight: 600, color: '#f8fafc', fontSize: '0.9rem' }}>Company Logo</div>
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Stored durably for your company workspace and Customer Relationship Space (PNG, JPEG, or WebP, max 2 MB).
                {brandStorageProvider ? ` Active store: ${brandStorageProvider}.` : ''}
              </div>
              {logoProgressMsg && (
                <div role="status" style={{ fontSize: '0.76rem', color: '#7dd3fc' }}>
                  {logoProgressMsg}
                </div>
              )}
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <label className="btn btn-secondary btn-sm" style={{ cursor: logoBusy ? 'not-allowed' : 'pointer', opacity: logoBusy ? 0.7 : 1 }}>
                  {logoBusy ? 'Uploading...' : logoUrl || publicBrandLogoUrl ? 'Replace Logo' : 'Upload Logo'}
                  <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleLogoUpload} disabled={logoBusy} style={{ display: 'none' }} />
                </label>
                {(logoUrl || publicBrandLogoUrl) && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={handleLogoRemove} disabled={logoBusy}>
                    <Trash2 size={14} /> Remove Logo
                  </button>
                )}
              </div>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '0.85rem' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Company Name</label>
              <input type="text" required value={displayName} onChange={e => setDisplayName(e.target.value)} style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Industry / Business Type</label>
              <select value={businessCategory} onChange={e => setBusinessCategory(e.target.value)} style={{ width: '100%', padding: '0.5rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                <option value="real_estate">Real Estate</option>
                <option value="retail">Retail &amp; Commerce</option>
                <option value="financial_services">Financial Services</option>
                <option value="healthcare">Healthcare</option>
                <option value="education">Education &amp; Training</option>
                <option value="professional_services">Professional Services</option>
                <option value="other">Other Business</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Business Email</label>
              <input type="email" value={businessEmail} onChange={e => setBusinessEmail(e.target.value)} placeholder="contact@company.com" style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Contact Number</label>
              <input type="tel" value={contactPhone} onChange={e => setContactPhone(e.target.value)} placeholder="+91 98400 00000" style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Country</label>
              <input type="text" value={country} onChange={e => setCountry(e.target.value)} style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Company Tagline</label>
              <input type="text" value={brandTagline} onChange={e => setBrandTagline(e.target.value)} style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>App Short Name (Home Screen, max 16 chars)</label>
              <input type="text" maxLength={16} value={shortName} onChange={e => setShortName(e.target.value)} placeholder="Nova Space" style={{ width: '100%' }} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '0.35rem' }}>Website URL (HTTPS)</label>
              <input type="url" value={websiteUrl} onChange={e => setWebsiteUrl(e.target.value)} placeholder="https://company.com" style={{ width: '100%' }} />
            </div>
          </div>

          {/* Multi-Tenant Brand Theme Palette & Live Customer App Preview */}
          <div style={{ padding: '1.1rem', borderRadius: 12, background: 'rgba(15,23,42,0.65)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.95rem' }}>Customer App Branding &amp; Theme Palette</strong>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: 2 }}>
                  Applied dynamically across your company&apos;s Customer Relationship Space ({orgSlug ? `/s/${orgSlug}` : '/s/your-company'} and /r/:token), installable PWA, and push notifications.
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
                  <input type="checkbox" checked={customerAppEnabled} onChange={e => setCustomerAppEnabled(e.target.checked)} />
                  Enable Installable Customer App
                </label>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleResetDefaultTheme}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                >
                  <RotateCcw size={13} /> Reset to Default Theme
                </button>
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(158px, 1fr))', gap: '0.7rem' }}>
              {[
                { label: 'Primary Brand Color', val: primaryColor, set: setPrimaryColor, def: DEFAULT_BRAND_PALETTE.primaryColor },
                { label: 'Secondary Brand Color', val: secondaryColor, set: setSecondaryColor, def: DEFAULT_BRAND_PALETTE.secondaryColor },
                { label: 'Accent Color', val: accentColor, set: setAccentColor, def: DEFAULT_BRAND_PALETTE.accentColor },
                { label: 'Page Background', val: backgroundColor, set: setBackgroundColor, def: DEFAULT_BRAND_PALETTE.backgroundColor },
                { label: 'Surface / Card Background', val: surfaceColor, set: setSurfaceColor, def: DEFAULT_BRAND_PALETTE.surfaceColor },
                { label: 'Primary Text Color', val: textPrimaryColor, set: setTextPrimaryColor, def: DEFAULT_BRAND_PALETTE.textPrimaryColor },
                { label: 'Secondary Text Color', val: textSecondaryColor, set: setTextSecondaryColor, def: DEFAULT_BRAND_PALETTE.textSecondaryColor },
                { label: 'Button Color', val: buttonColor, set: setButtonColor, def: DEFAULT_BRAND_PALETTE.buttonColor },
                { label: 'Button Text Color', val: buttonTextColor, set: setButtonTextColor, def: DEFAULT_BRAND_PALETTE.buttonTextColor },
                { label: 'Mobile Status Bar', val: themeColor, set: setThemeColor, def: DEFAULT_BRAND_PALETTE.themeColor },
              ].map(c => {
                const valid = HEX_COLOR_RE.test(c.val.trim());
                return (
                  <label key={c.label} style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.74rem', color: 'var(--text-secondary)' }}>
                    <span>{c.label}</span>
                    <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                      <input
                        type="color"
                        aria-label={`${c.label} picker`}
                        value={valid ? c.val : c.def}
                        onChange={e => c.set(e.target.value)}
                        style={{ width: 34, height: 30, padding: 2, borderRadius: 6, cursor: 'pointer' }}
                      />
                      <input
                        type="text"
                        aria-label={`${c.label} hex`}
                        value={c.val}
                        onChange={e => c.set(e.target.value)}
                        maxLength={7}
                        placeholder={c.def}
                        style={{
                          width: 92,
                          fontSize: '0.78rem',
                          borderColor: valid ? undefined : '#ef4444',
                        }}
                      />
                    </div>
                  </label>
                );
              })}
            </div>

            {/* Live Unsaved Customer App Preview (Desktop & Mobile Responsive) */}
            {(() => {
              const pPrimary = HEX_COLOR_RE.test(primaryColor) ? primaryColor : DEFAULT_BRAND_PALETTE.primaryColor;
              const pSecondary = HEX_COLOR_RE.test(secondaryColor) ? secondaryColor : DEFAULT_BRAND_PALETTE.secondaryColor;
              const pAccent = HEX_COLOR_RE.test(accentColor) ? accentColor : DEFAULT_BRAND_PALETTE.accentColor;
              const pBg = HEX_COLOR_RE.test(backgroundColor) ? backgroundColor : DEFAULT_BRAND_PALETTE.backgroundColor;
              const pSurface = HEX_COLOR_RE.test(surfaceColor) ? surfaceColor : DEFAULT_BRAND_PALETTE.surfaceColor;
              const pText = HEX_COLOR_RE.test(textPrimaryColor) ? textPrimaryColor : DEFAULT_BRAND_PALETTE.textPrimaryColor;
              const pTextMuted = HEX_COLOR_RE.test(textSecondaryColor) ? textSecondaryColor : DEFAULT_BRAND_PALETTE.textSecondaryColor;
              const pBtnBg = HEX_COLOR_RE.test(buttonColor) ? buttonColor : pPrimary;
              const pBtnText = HEX_COLOR_RE.test(buttonTextColor) ? buttonTextColor : DEFAULT_BRAND_PALETTE.buttonTextColor;
              const previewLogo = logoUrl || publicBrandLogoUrl || null;
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                    <span style={{ fontSize: '0.74rem', fontWeight: 700, color: '#cbd5e1', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                      Live Customer App Preview (updates before saving)
                    </span>
                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                      Click &ldquo;Save Workspace Settings&rdquo; below to publish
                    </span>
                  </div>
                  <div
                    style={{
                      padding: '1rem',
                      borderRadius: 14,
                      background: `radial-gradient(circle at top right, ${pPrimary}22, transparent 48%), ${pBg}`,
                      border: `1px solid ${pPrimary}55`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '0.85rem',
                    }}
                  >
                    {/* Preview Header */}
                    <div
                      style={{
                        padding: '0.85rem 1rem',
                        borderRadius: 12,
                        background: pSurface,
                        border: `1px solid ${pPrimary}44`,
                        borderTop: `3px solid ${pPrimary}`,
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: '0.75rem',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem' }}>
                        {previewLogo ? (
                          <img src={previewLogo} alt="Brand preview" style={{ width: 38, height: 38, objectFit: 'contain', borderRadius: 8, background: 'rgba(255,255,255,0.06)', padding: 3 }} />
                        ) : (
                          <div style={{ width: 38, height: 38, borderRadius: 8, background: `${pPrimary}25`, color: pPrimary, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800 }}>
                            {(displayName || 'C').slice(0, 1).toUpperCase()}
                          </div>
                        )}
                        <div>
                          <div style={{ fontSize: '0.82rem', fontWeight: 800, color: pPrimary, letterSpacing: '0.06em', textTransform: 'uppercase' }}>
                            {displayName || 'Company Name'}
                          </div>
                          <div style={{ fontSize: '0.74rem', color: pTextMuted }}>
                            {brandTagline || 'Your Private Customer Relationship Space'}
                          </div>
                        </div>
                      </div>
                      <span
                        style={{
                          padding: '0.4rem 0.85rem',
                          borderRadius: 8,
                          background: pBtnBg,
                          color: pBtnText,
                          fontSize: '0.75rem',
                          fontWeight: 700,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        <Bell size={13} /> Enable Alerts
                      </span>
                    </div>

                    {/* Preview Navigation Bar */}
                    <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                      {[
                        { label: 'Updates', active: true },
                        { label: 'My Projects', active: false },
                        { label: 'My Bookings', active: false },
                        { label: 'My Documents', active: false },
                        { label: 'Settings', active: false },
                      ].map(tab => (
                        <span
                          key={tab.label}
                          style={{
                            padding: '0.35rem 0.72rem',
                            borderRadius: 999,
                            fontSize: '0.73rem',
                            fontWeight: 600,
                            background: tab.active ? pBtnBg : pSecondary,
                            color: tab.active ? pBtnText : pText,
                            border: `1px solid ${tab.active ? pBtnBg : `${pPrimary}33`}`,
                          }}
                        >
                          {tab.label}
                        </span>
                      ))}
                    </div>

                    {/* Preview Cards Grid: Project, Booking, Document & Notification */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '0.7rem' }}>
                      {/* Project Card */}
                      <div style={{ padding: '0.8rem', borderRadius: 10, background: pSurface, border: `1px solid ${pSecondary}`, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: pAccent, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Building2 size={13} /> My Project
                          </span>
                          <span style={{ fontSize: '0.68rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: `${pAccent}22`, color: pAccent }}>75% Complete</span>
                        </div>
                        <div style={{ fontSize: '0.82rem', fontWeight: 700, color: pText }}>Phase 2 Residency</div>
                        <div style={{ height: 6, borderRadius: 999, background: pSecondary, overflow: 'hidden' }}>
                          <div style={{ width: '75%', height: '100%', background: pPrimary }} />
                        </div>
                        <div style={{ fontSize: '0.71rem', color: pTextMuted }}>Milestone: Road &amp; utilities in progress</div>
                      </div>

                      {/* Booking & Documents Card */}
                      <div style={{ padding: '0.8rem', borderRadius: 10, background: pSurface, border: `1px solid ${pSecondary}`, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <span style={{ fontSize: '0.72rem', fontWeight: 700, color: pPrimary, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <ShoppingBag size={13} /> Booking &amp; Docs
                          </span>
                          <span style={{ fontSize: '0.68rem', padding: '0.15rem 0.45rem', borderRadius: 999, background: `${pPrimary}22`, color: pPrimary }}>Confirmed</span>
                        </div>
                        <div style={{ fontSize: '0.82rem', fontWeight: 700, color: pText }}>Unit 42A · Allotment Ready</div>
                        <div style={{ fontSize: '0.71rem', color: pTextMuted, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <FileText size={12} /> 2 private documents shared
                        </div>
                        <span style={{ alignSelf: 'flex-start', padding: '0.28rem 0.65rem', borderRadius: 6, background: pBtnBg, color: pBtnText, fontSize: '0.7rem', fontWeight: 700 }}>
                          Open Document
                        </span>
                      </div>

                      {/* Notification Element Preview */}
                      <div style={{ padding: '0.8rem', borderRadius: 10, background: pSurface, border: `1px solid ${pAccent}44`, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ fontSize: '0.68rem', color: pTextMuted, display: 'flex', alignItems: 'center', gap: 4 }}>
                          <CheckCircle2 size={12} color={pAccent} /> Push Notification Preview
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
                          <img src={previewLogo || '/viyaan-ai-logo.png'} alt="Notification icon" style={{ width: 30, height: 30, objectFit: 'contain', borderRadius: 6 }} />
                          <div>
                            <div style={{ fontSize: '0.78rem', fontWeight: 700, color: pText }}>{displayName || 'Your Company'}</div>
                            <div style={{ fontSize: '0.71rem', color: pTextMuted }}>New milestone update ready in your space.</div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>

          {/* Smart Recall Reminder Governance */}
          <div style={{ padding: '1rem', borderRadius: 10, background: 'rgba(15,23,42,0.65)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Smart Recall Engagement Defaults</strong>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  Automatically reminds customers about unread updates via consented &amp; verified channels, stopping immediately when engaged.
                </div>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
                <input type="checkbox" checked={recallEnabled} onChange={e => setRecallEnabled(e.target.checked)} />
                Allow Smart Recall Reminders
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))', gap: '0.75rem', alignItems: 'end' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>1st Reminder</span>
                <QuantityStepper value={recallFirstHours} onChange={setRecallFirstHours} min={1} max={168} unit="hrs" ariaLabel="First reminder hours" />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>2nd Reminder</span>
                <QuantityStepper value={recallSecondHours} onChange={setRecallSecondHours} min={2} max={336} unit="hrs" ariaLabel="Second reminder hours" />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Customer Cooldown</span>
                <QuantityStepper value={recallCooldownHours} onChange={setRecallCooldownHours} min={1} max={168} unit="hrs" ariaLabel="Customer cooldown hours" />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>Max Reminders / 7d</span>
                <QuantityStepper value={recallMaxPer7Days} onChange={setRecallMaxPer7Days} min={1} max={10} ariaLabel="Max reminders per 7 days" />
              </div>
              <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                Stop Reminders When
                <select value={recallStopOn} onChange={e => setRecallStopOn(e.target.value as any)} style={{ width: '100%', marginTop: 4, padding: '0.45rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                  <option value="OPENED">Update Opened</option>
                  <option value="VIEWED">Update Viewed</option>
                  <option value="ACKNOWLEDGED">Update Acknowledged</option>
                </select>
              </label>
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.85rem', color: '#e2e8f0', cursor: 'pointer' }}>
            <input type="checkbox" checked={publicCatalogEnabled} onChange={e => setPublicCatalogEnabled(e.target.checked)} />
            Enable Public Storefront / Property Discovery Portal for this organization
          </label>

          <div>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.5rem' }}>Enabled Workspace Modules</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.5rem' }}>
              {ALL_MODULES.map(mod => {
                const checked = enabledModules.includes(mod.key);
                return (
                  <label key={mod.key} style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', color: '#cbd5e1', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={e =>
                        setEnabledModules(prev =>
                          e.target.checked ? [...new Set([...prev, mod.key])] : prev.filter(k => k !== mod.key)
                        )
                      }
                    />
                    {mod.label}
                  </label>
                );
              })}
            </div>
          </div>

          <button type="submit" className="btn btn-primary btn-sm" disabled={savingSettings} style={{ alignSelf: 'flex-start' }}>
            <Save size={14} /> {savingSettings ? 'Saving Changes…' : 'Save Workspace Settings'}
          </button>
        </form>
      )}
    </div>
  );
};
