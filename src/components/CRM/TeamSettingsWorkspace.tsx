import React, { useEffect, useState } from 'react';
import { Copy, ImagePlus, MailPlus, Save, Shield, Trash2, Users } from 'lucide-react';
import { api } from '../../services/api.ts';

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
  const [primaryColor, setPrimaryColor] = useState('#d4af37');
  const [secondaryColor, setSecondaryColor] = useState('#1e293b');
  const [accentColor, setAccentColor] = useState('#38bdf8');
  const [backgroundColor, setBackgroundColor] = useState('#070b14');
  const [themeColor, setThemeColor] = useState('#0a0d12');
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
      setPrimaryColor(String(b.primaryColor || '#d4af37'));
      setSecondaryColor(String(b.secondaryColor || '#1e293b'));
      setAccentColor(String(b.accentColor || '#38bdf8'));
      setBackgroundColor(String(b.backgroundColor || '#070b14'));
      setThemeColor(String(b.themeColor || b.primaryColor || '#0a0d12'));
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
    const file = e.target.files?.[0];
    if (!file) return;
    setLogoBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await api.uploadWorkspaceLogo(organizationId, file);
      setSuccessMsg('Company logo updated cleanly.');
      await loadAll();
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to upload company logo.');
    } finally {
      setLogoBusy(false);
    }
  };

  const handleLogoRemove = async () => {
    setLogoBusy(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await api.deleteWorkspaceLogo(organizationId);
      setSuccessMsg('Company logo removed.');
      await loadAll();
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to remove company logo.');
    } finally {
      setLogoBusy(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setSuccessMsg(null);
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
          primaryColor,
          secondaryColor,
          accentColor,
          backgroundColor,
          themeColor,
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
      setSuccessMsg('Company settings saved.');
      await onConfigUpdated();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save company settings.');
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
              <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>Stored privately for your company workspace (PNG, JPG, or WebP, max 2 MB).</div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
                  {logoBusy ? 'Uploading...' : logoUrl ? 'Replace Logo' : 'Upload Logo'}
                  <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleLogoUpload} disabled={logoBusy} style={{ display: 'none' }} />
                </label>
                {logoUrl && (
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

          {/* Multi-Tenant Brand Theme Palette & Customer App Preview */}
          <div style={{ padding: '1rem', borderRadius: 10, background: 'rgba(15,23,42,0.65)', border: '1px solid var(--border-subtle)', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem' }}>
              <div>
                <strong style={{ color: '#fff', fontSize: '0.9rem' }}>Customer App Branding &amp; Theme Palette</strong>
                <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  Applied dynamically to your company&apos;s Customer Relationship Space ({orgSlug ? `/s/${orgSlug}` : '/s/your-company'}), installable PWA manifest, and push notifications.
                  {brandStorageProvider ? ` Logo store: ${brandStorageProvider}.` : ''}
                </div>
              </div>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#e2e8f0', cursor: 'pointer' }}>
                <input type="checkbox" checked={customerAppEnabled} onChange={e => setCustomerAppEnabled(e.target.checked)} />
                Enable Installable Customer App
              </label>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '0.65rem' }}>
              {[
                { label: 'Primary Color', val: primaryColor, set: setPrimaryColor },
                { label: 'Secondary Color', val: secondaryColor, set: setSecondaryColor },
                { label: 'Accent Color', val: accentColor, set: setAccentColor },
                { label: 'Background Color', val: backgroundColor, set: setBackgroundColor },
                { label: 'Theme / Status Bar', val: themeColor, set: setThemeColor },
              ].map(c => (
                <label key={c.label} style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                  {c.label}
                  <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                    <input type="color" value={/^#[0-9a-fA-F]{6}$/.test(c.val) ? c.val : '#d4af37'} onChange={e => c.set(e.target.value)} style={{ width: 34, height: 30, padding: 2, borderRadius: 6 }} />
                    <input type="text" value={c.val} onChange={e => c.set(e.target.value)} maxLength={7} style={{ width: 88, fontSize: '0.78rem' }} />
                  </div>
                </label>
              ))}
            </div>
            {/* Live Customer App & Push Notification Preview */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0.75rem' }}>
              <div style={{ padding: '0.85rem', borderRadius: 12, background: backgroundColor, border: `1px solid ${primaryColor}55`, borderTop: `3px solid ${primaryColor}` }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  {logoUrl || publicBrandLogoUrl ? (
                    <img src={logoUrl || publicBrandLogoUrl || ''} alt="Brand preview" style={{ width: 34, height: 34, objectFit: 'contain', borderRadius: 8 }} />
                  ) : (
                    <div style={{ width: 34, height: 34, borderRadius: 8, background: `${primaryColor}25`, color: primaryColor, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 800 }}>
                      {(displayName || 'C').slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div>
                    <div style={{ fontSize: '0.76rem', fontWeight: 800, color: primaryColor, letterSpacing: '0.08em', textTransform: 'uppercase' }}>{displayName || 'Company Name'}</div>
                    <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>{brandTagline || 'Customer Relationship Space'}</div>
                  </div>
                </div>
              </div>
              <div style={{ padding: '0.85rem', borderRadius: 12, background: '#0f172a', border: '1px solid rgba(148,163,184,0.22)' }}>
                <div style={{ fontSize: '0.68rem', color: '#94a3b8', marginBottom: 4 }}>Notification Preview (uses company icon)</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
                  <img src={logoUrl || publicBrandLogoUrl || '/viyaan-ai-logo.png'} alt="Notification icon" style={{ width: 32, height: 32, objectFit: 'contain', borderRadius: 6 }} />
                  <div>
                    <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#fff' }}>{displayName || 'Your Company'}</div>
                    <div style={{ fontSize: '0.74rem', color: '#cbd5e1' }}>Your project update is ready in your personal space.</div>
                  </div>
                </div>
              </div>
            </div>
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
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '0.65rem' }}>
              <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                1st Reminder (hours)
                <input type="number" min={1} max={168} value={recallFirstHours} onChange={e => setRecallFirstHours(Number(e.target.value) || 24)} style={{ width: '100%', marginTop: 4 }} />
              </label>
              <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                2nd Reminder (hours)
                <input type="number" min={2} max={336} value={recallSecondHours} onChange={e => setRecallSecondHours(Number(e.target.value) || 72)} style={{ width: '100%', marginTop: 4 }} />
              </label>
              <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                Customer Cooldown (hrs)
                <input type="number" min={1} max={168} value={recallCooldownHours} onChange={e => setRecallCooldownHours(Number(e.target.value) || 24)} style={{ width: '100%', marginTop: 4 }} />
              </label>
              <label style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                Max Reminders / 7d
                <input type="number" min={1} max={10} value={recallMaxPer7Days} onChange={e => setRecallMaxPer7Days(Number(e.target.value) || 4)} style={{ width: '100%', marginTop: 4 }} />
              </label>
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

          <button type="submit" className="btn btn-primary btn-sm" style={{ alignSelf: 'flex-start' }}>
            <Save size={14} /> Save Organization Settings
          </button>
        </form>
      )}
    </div>
  );
};
