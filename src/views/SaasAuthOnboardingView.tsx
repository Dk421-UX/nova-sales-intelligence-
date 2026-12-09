import React, { useEffect, useState } from 'react';
import { ArrowLeft, Building2, CheckCircle2, KeyRound, Mail, ShieldCheck, UserPlus } from 'lucide-react';
import { api } from '../services/api.ts';
import { OrganizationSummary } from '../types/models.ts';

export type AuthFlowMode = 'login' | 'register' | 'onboarding' | 'invite' | 'forgot' | 'workspace-select';

interface SaasAuthOnboardingViewProps {
  initialMode: AuthFlowMode;
  initialInviteToken?: string;
  onAuthenticatedWorkspace: (organizationId: string, organizations: OrganizationSummary[]) => void;
  onBackToLanding: () => void;
}

export const SaasAuthOnboardingView: React.FC<SaasAuthOnboardingViewProps> = ({
  initialMode,
  initialInviteToken = '',
  onAuthenticatedWorkspace,
  onBackToLanding,
}) => {
  const [mode, setMode] = useState<AuthFlowMode>(initialMode);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  // Login / Register fields
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');

  // Company Onboarding fields
  const [companyName, setCompanyName] = useState('');
  const [organizationSlug, setOrganizationSlug] = useState('');
  const [businessCategory, setBusinessCategory] = useState('real_estate');
  const [country, setCountry] = useState('India');
  const [publicCatalogEnabled, setPublicCatalogEnabled] = useState(false);

  // Invitation fields
  const [inviteToken, setInviteToken] = useState(initialInviteToken);
  const [inspectedInvite, setInspectedInvite] = useState<any | null>(null);

  // Password reset fields
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');

  // Multi-org selection
  const [workspaces, setWorkspaces] = useState<OrganizationSummary[]>([]);

  const isSignedIn = Boolean(localStorage.getItem('nova_auth_token'));

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (mode === 'workspace-select' && isSignedIn) {
      api.getSaasWorkspaces().then(setWorkspaces).catch(() => {});
    }
    if (mode === 'invite' && inviteToken) {
      handleInspectInvite(inviteToken);
    }
  }, [mode]);

  const routeAfterAuth = (orgs: OrganizationSummary[]) => {
    const activeOrgs = (orgs || []).filter(o => o.membershipStatus === 'ACTIVE' && o.organizationStatus === 'ACTIVE');
    setWorkspaces(activeOrgs);
    if (activeOrgs.length === 1) {
      api.setActiveOrganizationId(activeOrgs[0].organizationId);
      onAuthenticatedWorkspace(activeOrgs[0].organizationId, activeOrgs);
      return;
    }
    setMode('workspace-select');
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.loginSaasUser(identifier.trim(), password);
      if (inviteToken) {
        const accepted = await api.acceptInvitation(inviteToken);
        api.setActiveOrganizationId(accepted.organizationId);
        onAuthenticatedWorkspace(accepted.organizationId, accepted.organizations || []);
        return;
      }
      routeAfterAuth(res.organizations || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Invalid credentials.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg(null);
    try {
      await api.registerSaasUser({ email: email.trim(), password, displayName: displayName.trim() });
      if (inviteToken) {
        const accepted = await api.acceptInvitation(inviteToken);
        api.setActiveOrganizationId(accepted.organizationId);
        onAuthenticatedWorkspace(accepted.organizationId, accepted.organizations || []);
        return;
      }
      setInfoMsg('Individual account created. Create your organization workspace or accept a team invitation.');
      setMode('onboarding');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Registration failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleOnboarding = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const slug = organizationSlug.trim() || companyName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const payload: any = {
        companyName: companyName.trim(),
        organizationSlug: slug,
        businessCategory,
        country,
        publicCatalogEnabled,
      };
      if (!isSignedIn) {
        payload.account = {
          email: email.trim(),
          password,
          displayName: displayName.trim(),
        };
      }
      const res = await api.onboardCompany(payload);
      api.setActiveOrganizationId(res.organization.id);
      onAuthenticatedWorkspace(res.organization.id, res.organizations || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Organization onboarding failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleInspectInvite = async (tokenStr: string) => {
    if (!tokenStr.trim()) return;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.inspectInvitation(tokenStr.trim());
      setInspectedInvite(res.invitation);
      setEmail(res.invitation.email || '');
    } catch (err: any) {
      setInspectedInvite(null);
      setErrorMsg(err?.message || 'Invitation token could not be verified.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleAcceptInviteSignedIn = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.acceptInvitation(inviteToken.trim());
      api.setActiveOrganizationId(res.organizationId);
      onAuthenticatedWorkspace(res.organizationId, res.organizations || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Could not accept invitation.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.forgotPassword(email.trim());
      if (res.resetToken) {
        setResetToken(res.resetToken);
        setInfoMsg('Password reset token issued for local/dev verification. Enter your new password below.');
      } else {
        setInfoMsg('If an active account exists for that email, a password reset link has been generated.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Password reset request failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCompleteReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);
    setErrorMsg(null);
    try {
      await api.resetPassword(resetToken.trim(), newPassword);
      setInfoMsg('Password updated cleanly. You can now sign in.');
      setMode('login');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Password reset failed.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', background: '#0b0f17', color: '#e2e8f0', padding: '2rem 1.25rem', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <div style={{ width: '100%', maxWidth: 520 }}>
        <button className="btn btn-secondary btn-sm" onClick={onBackToLanding} style={{ marginBottom: '1.5rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
          <ArrowLeft size={14} /> Back to Platform Home
        </button>

        <div style={{ background: '#111827', border: '1px solid rgba(148, 163, 184, 0.2)', borderRadius: 12, padding: '2rem' }}>
          <div style={{ marginBottom: '1.5rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', marginBottom: '0.75rem' }}>
              <img src="/viyaan-ai-logo.png" alt="Viyaan AI" style={{ height: 30, width: 'auto', borderRadius: 5 }} />
              <div>
                <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.07em', color: '#38bdf8', fontWeight: 700 }}>
                  Universal Data Intelligence Platform
                </div>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Powered by Viyaan AI</div>
              </div>
            </div>
            <h2 style={{ margin: '0.25rem 0 0.35rem', color: '#f8fafc', fontSize: '1.45rem' }}>
              {mode === 'login' && 'Sign In to Your Account'}
              {mode === 'register' && 'Create Your Account'}
              {mode === 'onboarding' && 'Create Company Workspace'}
              {mode === 'invite' && 'Accept Team Invitation'}
              {mode === 'forgot' && 'Password Recovery'}
              {mode === 'workspace-select' && 'Select Company Workspace'}
            </h2>
          </div>

          {errorMsg && (
            <div role="alert" style={{ padding: '0.75rem 0.95rem', marginBottom: '1rem', borderRadius: 8, background: 'rgba(239, 68, 68, 0.14)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>
              {errorMsg}
            </div>
          )}

          {infoMsg && (
            <div role="status" style={{ padding: '0.75rem 0.95rem', marginBottom: '1rem', borderRadius: 8, background: 'rgba(16, 185, 129, 0.14)', border: '1px solid rgba(16, 185, 129, 0.35)', color: '#6ee7b7', fontSize: '0.86rem' }}>
              {infoMsg}
            </div>
          )}

          {mode === 'login' && (
            <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Email or Username</label>
                <input type="text" required value={identifier} onChange={e => setIdentifier(e.target.value)} placeholder="name@company.com or username" style={{ width: '100%' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Password</label>
                <input type="password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter password" style={{ width: '100%' }} />
              </div>
              <button type="submit" className="btn btn-primary" disabled={isLoading} style={{ width: '100%', padding: '0.8rem', fontWeight: 700 }}>
                {isLoading ? 'Signing in...' : 'Sign In'}
              </button>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginTop: '0.4rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                <button type="button" className="nav-link" onClick={() => { setErrorMsg(null); setMode('onboarding'); }}>Create Company Workspace</button>
                <button type="button" className="nav-link" onClick={() => { setErrorMsg(null); setMode('forgot'); }}>Forgot password?</button>
              </div>
            </form>
          )}

          {mode === 'register' && (
            <form onSubmit={handleRegister} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Full Name</label>
                <input type="text" required value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Jane Doe" style={{ width: '100%' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Work Email</label>
                <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="jane@company.com" style={{ width: '100%' }} />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Password (min 8 characters)</label>
                <input type="password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} placeholder="Create strong password" style={{ width: '100%' }} />
              </div>
              <button type="submit" className="btn btn-primary" disabled={isLoading} style={{ width: '100%', padding: '0.8rem', fontWeight: 700 }}>
                <UserPlus size={15} /> {isLoading ? 'Creating Account...' : 'Create Account'}
              </button>
              <button type="button" className="nav-link" onClick={() => setMode('login')} style={{ fontSize: '0.82rem' }}>Already have an account? Sign In</button>
            </form>
          )}

          {mode === 'onboarding' && (
            <form onSubmit={handleOnboarding} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              {!isSignedIn && (
                <>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase' }}>1. Initial Administrator Account</div>
                  <input type="text" required value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Administrator Full Name" style={{ width: '100%' }} />
                  <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Work Email (name@company.com)" style={{ width: '100%' }} />
                  <input type="password" required minLength={8} value={password} onChange={e => setPassword(e.target.value)} placeholder="Individual Password (min 8 chars)" style={{ width: '100%' }} />
                </>
              )}

              <div style={{ fontSize: '0.75rem', fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', marginTop: '0.25rem' }}>
                {isSignedIn ? 'Organization Details' : '2. Organization Workspace'}
              </div>
              <input
                type="text"
                required
                value={companyName}
                onChange={e => {
                  setCompanyName(e.target.value);
                  if (!organizationSlug) {
                    setOrganizationSlug(e.target.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
                  }
                }}
                placeholder="Company Name (e.g. Horizon Realty Group)"
                style={{ width: '100%' }}
              />
              <input
                type="text"
                required
                value={organizationSlug}
                onChange={e => setOrganizationSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                placeholder="Workspace Identifier / Slug (e.g. horizon-realty)"
                style={{ width: '100%' }}
              />
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.75rem' }}>
                <select value={businessCategory} onChange={e => setBusinessCategory(e.target.value)} style={{ width: '100%', padding: '0.55rem', background: '#0f172a', color: '#fff', border: '1px solid rgba(148,163,184,0.25)', borderRadius: 6 }}>
                  <option value="real_estate">Real Estate & Property</option>
                  <option value="retail">Retail & Commerce</option>
                  <option value="financial_services">Financial Services</option>
                  <option value="healthcare">Healthcare</option>
                  <option value="general_enterprise">General Enterprise</option>
                </select>
                <input type="text" value={country} onChange={e => setCountry(e.target.value)} placeholder="Country" style={{ width: '100%' }} />
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.82rem', color: '#cbd5e1', cursor: 'pointer' }}>
                <input type="checkbox" checked={publicCatalogEnabled} onChange={e => setPublicCatalogEnabled(e.target.checked)} />
                Enable optional public catalog storefront for this organization
              </label>

              <button type="submit" className="btn btn-primary" disabled={isLoading} style={{ width: '100%', padding: '0.85rem', fontWeight: 700 }}>
                <Building2 size={15} /> {isLoading ? 'Provisioning Workspace...' : 'Create Organization & Launch Workspace'}
              </button>
              {!isSignedIn && (
                <button type="button" className="nav-link" onClick={() => setMode('login')} style={{ fontSize: '0.82rem' }}>
                  Already have an account? Sign In
                </button>
              )}
            </form>
          )}

          {mode === 'invite' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.35rem', color: '#cbd5e1' }}>Invitation Token</label>
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <input type="text" value={inviteToken} onChange={e => setInviteToken(e.target.value)} placeholder="Paste invitation token" style={{ flex: 1 }} />
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleInspectInvite(inviteToken)}>Verify</button>
                </div>
              </div>

              {inspectedInvite && (
                <div style={{ background: '#0f172a', border: '1px solid rgba(56, 189, 248, 0.3)', borderRadius: 8, padding: '1rem', fontSize: '0.86rem' }}>
                  <div style={{ fontWeight: 700, color: '#f8fafc', marginBottom: '0.35rem' }}>
                    {inspectedInvite.organizationName || inspectedInvite.organizationId}
                  </div>
                  <div style={{ color: '#94a3b8' }}>Invited Email: <strong>{inspectedInvite.email}</strong></div>
                  <div style={{ color: '#94a3b8' }}>Assigned Roles: <strong>{(inspectedInvite.roleKeys || []).join(', ')}</strong></div>
                  <div style={{ color: '#94a3b8' }}>Status: <strong>{inspectedInvite.status}</strong></div>

                  {inspectedInvite.status === 'PENDING' && (
                    <div style={{ marginTop: '0.9rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                      {isSignedIn ? (
                        <button className="btn btn-primary btn-sm" onClick={handleAcceptInviteSignedIn} disabled={isLoading}>
                          <CheckCircle2 size={14} /> Accept Invitation as Current Account
                        </button>
                      ) : (
                        <>
                          <button className="btn btn-primary btn-sm" onClick={() => setMode('register')}>Create Account & Accept</button>
                          <button className="btn btn-secondary btn-sm" onClick={() => setMode('login')}>Sign In & Accept</button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {mode === 'forgot' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <form onSubmit={handleForgotPassword} style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Registered account email" style={{ width: '100%' }} />
                <button type="submit" className="btn btn-secondary" disabled={isLoading}>
                  <Mail size={14} /> Request Password Reset Token
                </button>
              </form>
              <form onSubmit={handleCompleteReset} style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem', borderTop: '1px solid rgba(148,163,184,0.16)', paddingTop: '1rem' }}>
                <input type="text" required value={resetToken} onChange={e => setResetToken(e.target.value)} placeholder="Reset token" style={{ width: '100%' }} />
                <input type="password" required minLength={8} value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="New password (min 8 chars)" style={{ width: '100%' }} />
                <button type="submit" className="btn btn-primary" disabled={isLoading}>
                  <KeyRound size={14} /> Update Password
                </button>
              </form>
            </div>
          )}

          {mode === 'workspace-select' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {workspaces.length === 0 ? (
                <p style={{ color: '#94a3b8', fontSize: '0.88rem', margin: 0 }}>
                  You do not belong to an active organization workspace yet. Create a new company workspace or accept a team invitation.
                </p>
              ) : (
                workspaces.map(org => (
                  <button
                    key={org.organizationId}
                    type="button"
                    onClick={() => {
                      api.setActiveOrganizationId(org.organizationId);
                      onAuthenticatedWorkspace(org.organizationId, workspaces);
                    }}
                    style={{
                      textAlign: 'left',
                      background: '#0f172a',
                      border: '1px solid rgba(148, 163, 184, 0.25)',
                      borderRadius: 8,
                      padding: '0.9rem 1rem',
                      color: '#f8fafc',
                      cursor: 'pointer',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700 }}>{org.displayName}</div>
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                        {org.slug} • Roles: {(org.roleKeys || []).join(', ')}
                      </div>
                    </div>
                    <ShieldCheck size={16} color="#38bdf8" />
                  </button>
                ))
              )}

              <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.5rem', flexWrap: 'wrap' }}>
                <button className="btn btn-primary btn-sm" onClick={() => setMode('onboarding')}>
                  + Create New Organization
                </button>
                <button className="btn btn-secondary btn-sm" onClick={() => setMode('invite')}>
                  Accept Invitation
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
