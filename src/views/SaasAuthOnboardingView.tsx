import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  CheckCircle2,
  Eye,
  EyeOff,
  ImagePlus,
  KeyRound,
  Mail,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { api } from '../services/api.ts';
import { OrganizationSummary } from '../types/models.ts';

export type AuthFlowMode =
  | 'login'
  | 'register'
  | 'onboarding'
  | 'invite'
  | 'forgot'
  | 'force-change-password'
  | 'workspace-select';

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
  const [retryCooldownSec, setRetryCooldownSec] = useState(0);
  const submitInFlightRef = useRef(false);

  // Login / Register fields
  const [identifier, setIdentifier] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [displayName, setDisplayName] = useState('');

  // Company Registration fields
  const [companyName, setCompanyName] = useState('');
  const [organizationSlug, setOrganizationSlug] = useState('');
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [businessCategory, setBusinessCategory] = useState('real_estate');
  const [businessEmail, setBusinessEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [country, setCountry] = useState('India');
  const [logoFile, setLogoFile] = useState<File | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState<string | null>(null);

  // Invitation fields
  const [inviteToken, setInviteToken] = useState(initialInviteToken);
  const [inspectedInvite, setInspectedInvite] = useState<any | null>(null);

  // Password recovery & first-login password change fields
  const [resetToken, setResetToken] = useState('');
  const [currentPasswordForChange, setCurrentPasswordForChange] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [pendingOrganizations, setPendingOrganizations] = useState<OrganizationSummary[]>([]);

  // Multi-org selection (authorized companies only)
  const [workspaces, setWorkspaces] = useState<OrganizationSummary[]>([]);

  const isSignedIn = Boolean(localStorage.getItem('nova_auth_token'));

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (retryCooldownSec <= 0) return;
    const timer = window.setInterval(() => {
      setRetryCooldownSec(prev => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryCooldownSec > 0]);

  useEffect(() => {
    if (mode === 'workspace-select' && isSignedIn) {
      api.getSaasWorkspaces().then(setWorkspaces).catch(() => {});
    }
    if (mode === 'invite' && inviteToken) {
      handleInspectInvite(inviteToken);
    }
  }, [mode]);

  useEffect(() => {
    return () => {
      if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    };
  }, [logoPreviewUrl]);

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

  const handleSelectLogo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setErrorMsg('Please select a PNG, JPG, or WebP image for your company logo.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setErrorMsg('Company logo must be 2 MB or smaller.');
      return;
    }
    setErrorMsg(null);
    if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    setLogoFile(file);
    setLogoPreviewUrl(URL.createObjectURL(file));
  };

  const handleRemoveLogo = () => {
    if (logoPreviewUrl) URL.revokeObjectURL(logoPreviewUrl);
    setLogoFile(null);
    setLogoPreviewUrl(null);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitInFlightRef.current || retryCooldownSec > 0) return;
    submitInFlightRef.current = true;
    setIsLoading(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res: any = await api.loginSaasUser(identifier.trim(), password);
      if (res.mustChangePassword) {
        setCurrentPasswordForChange(password);
        setPendingOrganizations(res.organizations || []);
        setInfoMsg('For your account security, please set a new personal password before entering your workspace.');
        setMode('force-change-password');
        return;
      }
      if (inviteToken) {
        const accepted = await api.acceptInvitation(inviteToken);
        api.setActiveOrganizationId(accepted.organizationId);
        onAuthenticatedWorkspace(accepted.organizationId, accepted.organizations || []);
        return;
      }
      routeAfterAuth(res.organizations || []);
    } catch (err: any) {
      if (err?.status === 429 && typeof err?.retryAfterSeconds === 'number' && err.retryAfterSeconds > 0) {
        const waitSec = Math.min(300, Math.max(1, Math.ceil(err.retryAfterSeconds)));
        setRetryCooldownSec(waitSec);
        setErrorMsg(`${err?.message || 'Too many sign-in attempts.'} Please wait ${waitSec}s before trying again.`);
      } else {
        setErrorMsg(err?.message || 'Invalid email or password.');
      }
    } finally {
      submitInFlightRef.current = false;
      setIsLoading(false);
    }
  };

  const handleForceChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (newPassword.length < 8) {
      setErrorMsg('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setErrorMsg('New password and confirmation do not match.');
      return;
    }
    setIsLoading(true);
    try {
      await api.changePassword(currentPasswordForChange, newPassword);
      setCurrentPasswordForChange('');
      setNewPassword('');
      setConfirmNewPassword('');
      routeAfterAuth(pendingOrganizations);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to update password.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (password !== confirmPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }
    setIsLoading(true);
    try {
      await api.registerSaasUser({ email: email.trim(), password, displayName: displayName.trim() });
      if (inviteToken) {
        const accepted = await api.acceptInvitation(inviteToken);
        api.setActiveOrganizationId(accepted.organizationId);
        onAuthenticatedWorkspace(accepted.organizationId, accepted.organizations || []);
        return;
      }
      setInfoMsg('Account created. Complete your company details below.');
      setMode('onboarding');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Registration failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleOnboarding = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!isSignedIn) {
      if (password.length < 8) {
        setErrorMsg('Administrator password must be at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Password and Confirm Password do not match.');
        return;
      }
    }
    setIsLoading(true);
    try {
      const normalizedSlug = organizationSlug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 63);
      const res = await api.onboardCompany({
        companyName: companyName.trim(),
        organizationSlug: normalizedSlug || undefined,
        businessCategory,
        businessEmail: businessEmail.trim() || undefined,
        contactPhone: contactPhone.trim() || undefined,
        country: country.trim() || 'India',
        publicCatalogEnabled: false,
        account: isSignedIn
          ? undefined
          : {
              email: email.trim(),
              password,
              displayName: displayName.trim(),
            },
      });
      const orgId = res.organization?.id || res.organizations?.[0]?.organizationId;
      if (orgId && logoFile) {
        try {
          await api.uploadWorkspaceLogo(orgId, logoFile);
        } catch {
          // Logo can also be uploaded anytime in Company Settings
        }
      }
      if (orgId) {
        api.setActiveOrganizationId(orgId);
        onAuthenticatedWorkspace(orgId, res.organizations || []);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to create company workspace.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleInspectInvite = async (tokenVal: string) => {
    if (!tokenVal.trim()) return;
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await api.inspectInvitation(tokenVal.trim());
      setInspectedInvite(res.invitation);
      if (res.invitation?.email) setEmail(res.invitation.email);
    } catch (err: any) {
      setInspectedInvite(null);
      setErrorMsg(err?.message || 'Invitation is invalid or expired.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleAcceptInviteSignedIn = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const accepted = await api.acceptInvitation(inviteToken.trim());
      api.setActiveOrganizationId(accepted.organizationId);
      onAuthenticatedWorkspace(accepted.organizationId, accepted.organizations || []);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to accept invitation.');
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
        setInfoMsg('Password reset code generated for verification. Enter your new password below.');
      } else {
        setInfoMsg('If an account exists for that email, password recovery instructions have been sent.');
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Password recovery request failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCompleteReset = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (newPassword.length < 8) {
      setErrorMsg('New password must be at least 8 characters.');
      return;
    }
    setIsLoading(true);
    try {
      await api.resetPassword(resetToken.trim(), newPassword);
      setInfoMsg('Password updated cleanly. You can now sign in.');
      setResetToken('');
      setNewPassword('');
      setMode('login');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Password reset failed.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', background: '#0b0f17', color: '#e2e8f0', padding: '1.5rem 1rem', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <div style={{ width: '100%', maxWidth: mode === 'onboarding' ? 620 : 480 }}>
        <button className="btn btn-secondary btn-sm" onClick={onBackToLanding} style={{ marginBottom: '1.25rem', display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
          <ArrowLeft size={14} /> Back to Home
        </button>

        <div style={{ background: '#111827', border: '1px solid rgba(148, 163, 184, 0.2)', borderRadius: 12, padding: 'clamp(1.25rem, 3vw, 2rem)' }}>
          <div style={{ marginBottom: '1.35rem' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', marginBottom: '0.75rem' }}>
              <img src="/viyaan-ai-logo.png" alt="Viyaan AI" style={{ height: 30, width: 'auto', borderRadius: 5 }} />
              <div>
                <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.07em', color: '#38bdf8', fontWeight: 700 }}>
                  Universal Data Intelligence Platform
                </div>
                <div style={{ fontSize: '0.72rem', color: '#94a3b8' }}>Powered by Viyaan AI</div>
              </div>
            </div>
            <h2 style={{ margin: '0.2rem 0 0.3rem', color: '#f8fafc', fontSize: '1.4rem' }}>
              {mode === 'login' && 'Sign In to Your Account'}
              {mode === 'register' && 'Create Your Account'}
              {mode === 'onboarding' && 'Create Company Workspace'}
              {mode === 'invite' && 'Accept Team Invitation'}
              {mode === 'forgot' && 'Password Recovery'}
              {mode === 'force-change-password' && 'Set Your New Password'}
              {mode === 'workspace-select' && 'Select Company Workspace'}
            </h2>
            <p style={{ margin: 0, fontSize: '0.86rem', color: '#94a3b8' }}>
              {mode === 'login' && 'Sign in with your individual account to open your private company workspace.'}
              {mode === 'onboarding' && 'Register your company and administrator account in one step.'}
              {mode === 'force-change-password' && 'Your account requires a personal password update before continuing.'}
              {mode === 'workspace-select' && 'Choose the authorized company workspace you want to open.'}
            </p>
          </div>

          {errorMsg && (
            <div style={{ marginBottom: '1rem', padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#fca5a5', fontSize: '0.85rem' }}>
              {errorMsg}
            </div>
          )}
          {infoMsg && (
            <div style={{ marginBottom: '1rem', padding: '0.75rem 0.9rem', borderRadius: 8, background: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(16, 185, 129, 0.35)', color: '#6ee7b7', fontSize: '0.85rem' }}>
              {infoMsg}
            </div>
          )}

          {/* SIGN IN */}
          {mode === 'login' && (
            <form onSubmit={handleLogin} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Email Address
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={identifier}
                  onChange={e => setIdentifier(e.target.value)}
                  placeholder="name@company.com"
                />
              </label>

              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Password
                <div style={{ position: 'relative' }}>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    style={{ paddingRight: '2.75rem' }}
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    onClick={() => setShowPassword(v => !v)}
                    style={{
                      position: 'absolute',
                      right: '0.65rem',
                      top: '50%',
                      transform: 'translateY(-50%)',
                      color: '#94a3b8',
                      padding: '0.25rem',
                    }}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </div>
              </label>

              <button type="submit" className="btn btn-primary" disabled={isLoading || retryCooldownSec > 0}>
                {isLoading
                  ? 'Signing in...'
                  : retryCooldownSec > 0
                    ? `Please wait (${retryCooldownSec}s)`
                    : 'Sign In'}
              </button>

              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.6rem', fontSize: '0.82rem', paddingTop: '0.35rem' }}>
                <button type="button" style={{ color: '#38bdf8' }} onClick={() => { setErrorMsg(null); setMode('forgot'); }}>
                  Forgot Password?
                </button>
                <button type="button" style={{ color: '#cbd5e1' }} onClick={() => { setErrorMsg(null); setMode('onboarding'); }}>
                  Create Company Workspace
                </button>
              </div>
              <div style={{ textAlign: 'center', fontSize: '0.78rem', color: '#64748b', borderTop: '1px solid rgba(148,163,184,0.12)', paddingTop: '0.75rem' }}>
                Joining an existing company?{' '}
                <button type="button" style={{ color: '#38bdf8' }} onClick={() => { setErrorMsg(null); setMode('invite'); }}>
                  Accept a team invitation
                </button>
              </div>
            </form>
          )}

          {/* FIRST-LOGIN PASSWORD CHANGE */}
          {mode === 'force-change-password' && (
            <form onSubmit={handleForceChangePassword} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                New Password (minimum 8 characters)
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  placeholder="Choose a strong personal password"
                />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Confirm New Password
                <input
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={8}
                  value={confirmNewPassword}
                  onChange={e => setConfirmNewPassword(e.target.value)}
                  placeholder="Re-enter your new password"
                />
              </label>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#94a3b8' }}>
                <input type="checkbox" checked={showPassword} onChange={e => setShowPassword(e.target.checked)} style={{ width: 'auto' }} />
                Show password
              </label>
              <button type="submit" className="btn btn-primary" disabled={isLoading}>
                <KeyRound size={15} /> {isLoading ? 'Updating...' : 'Update Password & Continue'}
              </button>
            </form>
          )}

          {/* NEW COMPANY REGISTRATION */}
          {mode === 'onboarding' && (
            <form onSubmit={handleOnboarding} style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem', paddingBottom: '0.9rem', borderBottom: '1px solid rgba(148,163,184,0.15)' }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  1. Company Information
                </div>
                <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                  Company Name *
                  <input
                    type="text"
                    required
                    value={companyName}
                    onChange={e => {
                      const nextName = e.target.value;
                      setCompanyName(nextName);
                      if (!slugManuallyEdited) {
                        const auto = nextName
                          .toLowerCase()
                          .replace(/[^a-z0-9]+/g, '-')
                          .replace(/^-+|-+$/g, '')
                          .slice(0, 48);
                        setOrganizationSlug(auto);
                      }
                    }}
                    placeholder="e.g. Horizon Realty Group"
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                  Organization Workspace Slug (Optional — auto-generated, must be unique)
                  <input
                    type="text"
                    value={organizationSlug}
                    onChange={e => {
                      setSlugManuallyEdited(true);
                      setOrganizationSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                    }}
                    placeholder="e.g. horizon-realty-group"
                  />
                  <span style={{ fontSize: '0.73rem', color: '#94a3b8' }}>
                    Public storefront &amp; portal identifier: <code>{organizationSlug || 'auto-generated'}</code>
                  </span>
                </label>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Industry / Business Type *
                    <select value={businessCategory} onChange={e => setBusinessCategory(e.target.value)}>
                      <option value="real_estate">Real Estate &amp; Property</option>
                      <option value="retail">Retail &amp; Commerce</option>
                      <option value="healthcare">Healthcare &amp; Clinics</option>
                      <option value="education">Education &amp; Training</option>
                      <option value="financial_services">Financial Services</option>
                      <option value="professional_services">Professional Services</option>
                      <option value="other">Other Business</option>
                    </select>
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Country
                    <input type="text" value={country} onChange={e => setCountry(e.target.value)} placeholder="India" />
                  </label>
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Business Email *
                    <input type="email" required value={businessEmail} onChange={e => setBusinessEmail(e.target.value)} placeholder="contact@yourcompany.com" />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Contact Number *
                    <input type="tel" required value={contactPhone} onChange={e => setContactPhone(e.target.value)} placeholder="+91 98400 00000" />
                  </label>
                </div>

                {/* Optional Company Logo Upload */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
                  <span style={{ fontSize: '0.84rem', color: '#cbd5e1' }}>Company Logo (Optional — PNG, JPG, or WebP, max 2 MB)</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
                    {logoPreviewUrl ? (
                      <img
                        src={logoPreviewUrl}
                        alt="Company logo preview"
                        style={{ width: 56, height: 56, objectFit: 'contain', borderRadius: 8, background: '#0f172a', border: '1px solid rgba(148,163,184,0.25)', padding: 4 }}
                      />
                    ) : (
                      <div style={{ width: 56, height: 56, borderRadius: 8, background: '#0f172a', border: '1px dashed rgba(148,163,184,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b' }}>
                        <ImagePlus size={20} />
                      </div>
                    )}
                    <label className="btn btn-secondary btn-sm" style={{ cursor: 'pointer' }}>
                      {logoFile ? 'Replace Logo' : 'Upload Logo'}
                      <input type="file" accept="image/png,image/jpeg,image/webp" onChange={handleSelectLogo} style={{ display: 'none' }} />
                    </label>
                    {logoFile && (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={handleRemoveLogo}>
                        <Trash2 size={14} /> Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {!isSignedIn && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#38bdf8', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                    2. Administrator Account
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                      Full Name *
                      <input type="text" required value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Your full name" />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                      Administrator Email *
                      <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="admin@yourcompany.com" />
                    </label>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '0.75rem' }}>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                      Password (min. 8 characters) *
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        minLength={8}
                        value={password}
                        onChange={e => setPassword(e.target.value)}
                        placeholder="Create a strong password"
                      />
                    </label>
                    <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                      Confirm Password *
                      <input
                        type={showPassword ? 'text' : 'password'}
                        required
                        minLength={8}
                        value={confirmPassword}
                        onChange={e => setConfirmPassword(e.target.value)}
                        placeholder="Re-enter password"
                      />
                    </label>
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', fontSize: '0.8rem', color: '#94a3b8' }}>
                    <input type="checkbox" checked={showPassword} onChange={e => setShowPassword(e.target.checked)} style={{ width: 'auto' }} />
                    Show passwords
                  </label>
                </div>
              )}

              <button type="submit" className="btn btn-primary" disabled={isLoading}>
                <Building2 size={16} /> {isLoading ? 'Creating Workspace...' : 'Create Company Workspace'}
              </button>

              <div style={{ textAlign: 'center', fontSize: '0.82rem', color: '#94a3b8' }}>
                Already have an account?{' '}
                <button type="button" style={{ color: '#38bdf8' }} onClick={() => { setErrorMsg(null); setMode('login'); }}>
                  Sign In to Your Account
                </button>
              </div>
            </form>
          )}

          {/* INDIVIDUAL ACCOUNT REGISTRATION (for invited users) */}
          {mode === 'register' && (
            <form onSubmit={handleRegister} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Full Name *
                <input type="text" required value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Your full name" />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Email Address *
                <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="name@company.com" />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Password *
                <input type={showPassword ? 'text' : 'password'} required minLength={8} value={password} onChange={e => setPassword(e.target.value)} />
              </label>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Confirm Password *
                <input type={showPassword ? 'text' : 'password'} required minLength={8} value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} />
              </label>
              <button type="submit" className="btn btn-primary" disabled={isLoading}>
                {isLoading ? 'Creating Account...' : 'Create Account & Continue'}
              </button>
            </form>
          )}

          {/* TEAM INVITATION ACCEPTANCE */}
          {mode === 'invite' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                Invitation Token
                <input
                  type="text"
                  value={inviteToken}
                  onChange={e => setInviteToken(e.target.value)}
                  placeholder="Paste the invitation code from your administrator"
                />
              </label>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleInspectInvite(inviteToken)} disabled={isLoading}>
                Verify Invitation
              </button>

              {inspectedInvite && (
                <div style={{ padding: '0.9rem', borderRadius: 8, background: 'rgba(16,185,129,0.1)', border: '1px solid rgba(16,185,129,0.3)', fontSize: '0.85rem' }}>
                  <div style={{ fontWeight: 700, color: '#6ee7b7', marginBottom: '0.25rem' }}>
                    <CheckCircle2 size={14} style={{ display: 'inline', marginRight: 5 }} />
                    Invited to {inspectedInvite.organizationName}
                  </div>
                  <div style={{ color: '#cbd5e1' }}>
                    Assigned Email: <strong>{inspectedInvite.email}</strong>
                  </div>
                  <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.85rem', flexWrap: 'wrap' }}>
                    {isSignedIn ? (
                      <button type="button" className="btn btn-primary btn-sm" onClick={handleAcceptInviteSignedIn} disabled={isLoading}>
                        Accept &amp; Open Workspace
                      </button>
                    ) : (
                      <>
                        <button type="button" className="btn btn-primary btn-sm" onClick={() => setMode('register')}>
                          Create Account to Join
                        </button>
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => setMode('login')}>
                          Sign In to Join
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* FORGOT PASSWORD */}
          {mode === 'forgot' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              {!resetToken ? (
                <form onSubmit={handleForgotPassword} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Account Email Address
                    <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="name@company.com" />
                  </label>
                  <button type="submit" className="btn btn-primary" disabled={isLoading}>
                    <Mail size={15} /> {isLoading ? 'Sending...' : 'Request Password Reset'}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleCompleteReset} style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    Reset Code
                    <input type="text" required value={resetToken} onChange={e => setResetToken(e.target.value)} />
                  </label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', fontSize: '0.84rem', color: '#cbd5e1' }}>
                    New Password (min. 8 characters)
                    <input type="password" required minLength={8} value={newPassword} onChange={e => setNewPassword(e.target.value)} />
                  </label>
                  <button type="submit" className="btn btn-primary" disabled={isLoading}>
                    <KeyRound size={15} /> Update Password
                  </button>
                </form>
              )}
              <button type="button" style={{ color: '#38bdf8', fontSize: '0.82rem', alignSelf: 'flex-start' }} onClick={() => setMode('login')}>
                Back to Sign In
              </button>
            </div>
          )}

          {/* AUTHORIZED COMPANY SELECTOR (ONLY COMPANIES THIS USER BELONGS TO) */}
          {mode === 'workspace-select' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
              {workspaces.length === 0 ? (
                <div style={{ fontSize: '0.88rem', color: '#94a3b8' }}>
                  Your account does not belong to an active company workspace yet.
                  <div style={{ display: 'flex', gap: '0.6rem', marginTop: '0.9rem', flexWrap: 'wrap' }}>
                    <button className="btn btn-primary btn-sm" onClick={() => setMode('onboarding')}>Create Company Workspace</button>
                    <button className="btn btn-secondary btn-sm" onClick={() => setMode('invite')}>Accept Invitation</button>
                  </div>
                </div>
              ) : (
                workspaces.map(ws => (
                  <button
                    key={ws.organizationId}
                    type="button"
                    className="card"
                    onClick={() => {
                      api.setActiveOrganizationId(ws.organizationId);
                      onAuthenticatedWorkspace(ws.organizationId, workspaces);
                    }}
                    style={{
                      padding: '1rem 1.15rem',
                      textAlign: 'left',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: '0.75rem',
                      width: '100%',
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, color: '#f8fafc', fontSize: '0.96rem' }}>{ws.displayName}</div>
                      <div style={{ fontSize: '0.78rem', color: '#94a3b8', marginTop: 2 }}>
                        Access: {(ws.roleKeys || []).join(', ') || 'Member'}
                      </div>
                    </div>
                    <ShieldCheck size={18} color="#34d399" />
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
