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

  // Settings form
  const [displayName, setDisplayName] = useState('');
  const [businessCategory, setBusinessCategory] = useState('real_estate');
  const [businessEmail, setBusinessEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [country, setCountry] = useState('India');
  const [publicCatalogEnabled, setPublicCatalogEnabled] = useState(false);
  const [brandTagline, setBrandTagline] = useState('');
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
      setDisplayName(cfgRes.organization?.displayName || '');
      setBusinessCategory(cfgRes.settings?.businessCategory || 'real_estate');
      setBusinessEmail(cfgRes.settings?.businessEmail || '');
      setContactPhone(cfgRes.settings?.contactPhone || '');
      setCountry(cfgRes.settings?.country || 'India');
      setPublicCatalogEnabled(Boolean(cfgRes.settings?.publicCatalogEnabled));
      setBrandTagline(String(cfgRes.settings?.branding?.tagline || ''));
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
        branding: { brandName: displayName.trim(), tagline: brandTagline.trim() },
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
