import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  Edit3,
  FileText,
  Mail,
  Phone,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import { api } from '../../services/api.ts';
import { Project } from '../../types/models.ts';

interface CustomerMasterWorkspaceProps {
  organizationId: string;
  projects: Project[];
  initialSubTab?: 'CUSTOMERS' | 'PURCHASES';
}

export const CustomerMasterWorkspace: React.FC<CustomerMasterWorkspaceProps> = ({
  organizationId,
  projects,
  initialSubTab = 'CUSTOMERS',
}) => {
  const loadEpochRef = useRef(0);
  const [subTab, setSubTab] = useState<'CUSTOMERS' | 'PURCHASES'>(initialSubTab);
  const [customers, setCustomers] = useState<any[]>([]);
  const [purchases, setPurchases] = useState<any[]>([]);
  const [searchQ, setSearchQ] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [selectedProfile, setSelectedProfile] = useState<any | null>(null);
  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [newName, setNewName] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newCity, setNewCity] = useState('');

  // Edit customer inline state
  const [isEditingCustomer, setIsEditingCustomer] = useState(false);
  const [editName, setEditName] = useState('');
  const [editCity, setEditCity] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editNotes, setEditNotes] = useState('');

  // Source identifier & recorded preferences state
  const [idType, setIdType] = useState<'EXTERNAL_CODE' | 'ALTERNATE_NAME'>('EXTERNAL_CODE');
  const [idValue, setIdValue] = useState('');
  const [idSystem, setIdSystem] = useState('');
  const [prefCities, setPrefCities] = useState('');
  const [prefBudgetMax, setPrefBudgetMax] = useState('');
  const [prefAreaMin, setPrefAreaMin] = useState('');
  const [prefFacing, setPrefFacing] = useState('');
  const [prefNotes, setPrefNotes] = useState('');

  // Quick add contact / purchase inside Customer 360
  const [contactType, setContactType] = useState<'PHONE' | 'ALTERNATE_PHONE' | 'EMAIL' | 'ALTERNATE_EMAIL'>('PHONE');
  const [contactValue, setContactValue] = useState('');
  const [purchAmount, setPurchAmount] = useState('');
  const [purchProjectId, setPurchProjectId] = useState('');
  const [purchDate, setPurchDate] = useState('');
  const [purchRef, setPurchRef] = useState('');

  const loadData = async (epoch = loadEpochRef.current) => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [cRes, pRes] = await Promise.all([
        api.listCustomers({ q: searchQ || undefined, status: statusFilter || undefined }),
        api.listPurchases(),
      ]);
      if (epoch !== loadEpochRef.current) return;
      setCustomers(cRes.customers || []);
      setPurchases(pRes.purchases || []);
    } catch (err: any) {
      if (epoch !== loadEpochRef.current) return;
      setErrorMsg(err?.message || 'Failed to load customer master records.');
    } finally {
      if (epoch === loadEpochRef.current) setIsLoading(false);
    }
  };

  useEffect(() => {
    loadEpochRef.current += 1;
    setSelectedProfile(null);
    setIsEditingCustomer(false);
    setNoticeMsg(null);
    setErrorMsg(null);
    setCustomers([]);
    setPurchases([]);
    void loadData(loadEpochRef.current);
  }, [organizationId]);

  const handleOpenProfile = async (customerId: string) => {
    setErrorMsg(null);
    setIsEditingCustomer(false);
    try {
      const profile = await api.getCustomer360(customerId);
      setSelectedProfile(profile);
      setEditName(profile?.customer?.customer_name || '');
      setEditCity(profile?.customer?.city || '');
      setEditAddress(profile?.customer?.address || '');
      setEditNotes(profile?.customer?.notes || '');
      setPrefCities(Array.isArray(profile?.preferences?.preferred_cities) ? profile.preferences.preferred_cities.join(', ') : '');
      setPrefBudgetMax(profile?.preferences?.budget_max != null ? String(profile.preferences.budget_max) : '');
      setPrefAreaMin(profile?.preferences?.preferred_area_min_sqft != null ? String(profile.preferences.preferred_area_min_sqft) : '');
      setPrefFacing(profile?.preferences?.preferred_facing || '');
      setPrefNotes(profile?.preferences?.notes || '');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to load customer 360 profile.');
    }
  };

  const handleSaveCustomerEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !editName.trim()) return;
    setErrorMsg(null);
    try {
      await api.updateCustomer(selectedProfile.customer.id, {
        customerName: editName.trim(),
        city: editCity.trim() || null,
        address: editAddress.trim() || null,
        notes: editNotes.trim() || null,
      });
      setIsEditingCustomer(false);
      setNoticeMsg('Customer profile updated.');
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update customer.');
    }
  };

  const handleToggleArchiveCustomer = async () => {
    if (!selectedProfile?.customer?.id) return;
    const isArchived = selectedProfile.customer.customer_status === 'ARCHIVED';
    setErrorMsg(null);
    try {
      await api.updateCustomer(selectedProfile.customer.id, {
        customerStatus: isArchived ? 'ACTIVE' : 'ARCHIVED',
      });
      setNoticeMsg(isArchived ? 'Customer restored to ACTIVE.' : 'Customer archived cleanly (records preserved).');
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update customer status.');
    }
  };

  const handleAddIdentifier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !idValue.trim()) return;
    setErrorMsg(null);
    try {
      await api.addCustomerSourceIdentifier(selectedProfile.customer.id, {
        aliasType: idType,
        rawValue: idValue.trim(),
        sourceSystem: idSystem.trim() || null,
        verificationStatus: 'SOURCE_BACKED',
      });
      setIdValue('');
      setIdSystem('');
      setNoticeMsg('Source identifier saved.');
      await handleOpenProfile(selectedProfile.customer.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to add source identifier.');
    }
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id) return;
    setErrorMsg(null);
    try {
      await api.upsertCustomerPreferences(selectedProfile.customer.id, {
        preferredCities: prefCities.split(',').map(s => s.trim()).filter(Boolean),
        budgetMax: prefBudgetMax ? Number(prefBudgetMax) : null,
        preferredAreaMinSqft: prefAreaMin ? Number(prefAreaMin) : null,
        preferredFacing: prefFacing.trim() || null,
        notes: prefNotes.trim() || null,
        preferenceSource: 'STAFF_RECORDED',
      });
      setNoticeMsg('Recorded customer preferences saved.');
      await handleOpenProfile(selectedProfile.customer.id);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to save customer preferences.');
    }
  };

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setErrorMsg(null);
    try {
      const contacts: any[] = [];
      if (newPhone.trim()) contacts.push({ contactType: 'PHONE', value: newPhone.trim(), isPrimary: true });
      if (newEmail.trim()) contacts.push({ contactType: 'EMAIL', value: newEmail.trim(), isPrimary: !newPhone.trim() });
      await api.createCustomer({
        customerName: newName.trim(),
        city: newCity.trim() || null,
        contacts,
      });
      setNewName('');
      setNewPhone('');
      setNewEmail('');
      setNewCity('');
      setShowNewCustomer(false);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to create customer.');
    }
  };

  const handleAddContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id || !contactValue.trim()) return;
    try {
      await api.addCustomerContact(selectedProfile.customer.id, { contactType, value: contactValue.trim() });
      setContactValue('');
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to add contact.');
    }
  };

  const handleRecordPurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfile?.customer?.id) return;
    try {
      await api.createPurchase({
        customerId: selectedProfile.customer.id,
        projectId: purchProjectId || null,
        amount: purchAmount ? Number(purchAmount) : null,
        purchaseDate: purchDate || null,
        purchaseReference: purchRef.trim() || null,
      });
      setPurchAmount('');
      setPurchProjectId('');
      setPurchDate('');
      setPurchRef('');
      await handleOpenProfile(selectedProfile.customer.id);
      await loadData();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to record purchase.');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Header */}
      <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
        <div>
          <span style={{ fontSize: '0.72rem', color: 'var(--brand-gold)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            Customer Directory &amp; Purchases
          </span>
          <h3 style={{ margin: '0.2rem 0 0', fontSize: '1.25rem', color: '#fff' }}>
            Company Customer Profiles &amp; Purchase History
          </h3>
        </div>

        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          <button className={`btn btn-sm ${subTab === 'CUSTOMERS' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('CUSTOMERS')}>
            <User size={14} /> Customers ({customers.length})
          </button>
          <button className={`btn btn-sm ${subTab === 'PURCHASES' ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setSubTab('PURCHASES')}>
            <ShoppingBag size={14} /> Purchases ({purchases.length})
          </button>
          <button className="btn btn-primary btn-sm" onClick={() => setShowNewCustomer(!showNewCustomer)}>
            <Plus size={14} /> Add Customer
          </button>
        </div>
      </div>

      {errorMsg && (
        <div role="alert" style={{ padding: '0.8rem 1rem', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: '0.86rem' }}>
          {errorMsg}
        </div>
      )}

      {showNewCustomer && (
        <form onSubmit={handleCreateCustomer} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem', alignItems: 'end' }}>
          <input type="text" required value={newName} onChange={e => setNewName(e.target.value)} placeholder="Customer Full Name *" />
          <input type="text" value={newPhone} onChange={e => setNewPhone(e.target.value)} placeholder="Primary Phone" />
          <input type="email" value={newEmail} onChange={e => setNewEmail(e.target.value)} placeholder="Primary Email" />
          <input type="text" value={newCity} onChange={e => setNewCity(e.target.value)} placeholder="City" />
          <button type="submit" className="btn btn-primary btn-sm">Save Customer</button>
        </form>
      )}

      {subTab === 'CUSTOMERS' ? (
        <div className={`saas-customer-layout ${selectedProfile ? '' : 'single'}`}>
          <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.15rem', minWidth: 0 }}>
            <div style={{ display: 'flex', gap: '0.6rem', marginBottom: '1rem', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative', flex: 1, minWidth: 200 }}>
                <Search size={14} style={{ position: 'absolute', left: '0.75rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
                <input
                  type="text"
                  value={searchQ}
                  onChange={e => setSearchQ(e.target.value)}
                  onKeyDown={e => e.key === 'Enter' && loadData()}
                  placeholder="Search by name, code, phone, or email..."
                  style={{ width: '100%', paddingLeft: '2.2rem' }}
                />
              </div>
              <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} style={{ padding: '0.45rem 0.65rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                <option value="">All Statuses</option>
                <option value="ACTIVE">ACTIVE</option>
                <option value="PROSPECT">PROSPECT</option>
                <option value="INACTIVE">INACTIVE</option>
              </select>
              <button className="btn btn-secondary btn-sm" onClick={() => void loadData()}>
                <RefreshCw size={14} /> {isLoading ? 'Loading...' : 'Search'}
              </button>
            </div>

            {customers.length === 0 ? (
              <p style={{ color: 'var(--text-muted)', margin: '1rem 0' }}>
                No customers in this organization yet. Upload a Customer or Purchase dataset in <strong>Data Intelligence</strong> or add one manually above.
              </p>
            ) : (
              <div className="saas-table-wrap">
                <table className="inventory-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>Contacts</th>
                      <th>City</th>
                      <th>Verification</th>
                      <th>Purchases</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {customers.map(c => (
                      <tr key={c.id}>
                        <td>
                          <div style={{ fontWeight: 600, color: '#fff' }}>{c.customer_name}</div>
                          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{c.external_customer_code || c.id}</div>
                        </td>
                        <td style={{ fontSize: '0.8rem' }}>
                          {(c.contacts || []).slice(0, 2).map((ct: any) => (
                            <div key={ct.id}>{ct.contactType}: {ct.normalizedValue || ct.rawValue}</div>
                          ))}
                          {(!c.contacts || c.contacts.length === 0) && '—'}
                        </td>
                        <td>{c.city || '—'}</td>
                        <td><span className="badge badge-draft">{c.verification_status}</span></td>
                        <td>{c.purchase_count || 0}</td>
                        <td>
                          <button className="btn btn-secondary btn-sm" onClick={() => handleOpenProfile(c.id)}>
                            Customer 360
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {selectedProfile && (
            <div style={{ background: 'var(--bg-surface)', border: '1px solid rgba(56, 189, 248, 0.35)', borderRadius: 'var(--radius-md)', padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div>
                  <span style={{ fontSize: '0.72rem', color: '#38bdf8', fontWeight: 700, textTransform: 'uppercase' }}>Customer 360 Profile</span>
                  <h4 style={{ margin: '0.2rem 0 0', color: '#fff', fontSize: '1.15rem' }}>{selectedProfile.customer.customer_name}</h4>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                    {selectedProfile.customer.city || 'No city'} • Stage: {String(selectedProfile.customer.lifecycle_stage || 'NEW_CUSTOMER').replace(/_/g, ' ')} • Status: {selectedProfile.customer.customer_status}
                  </div>
                </div>
                <button className="btn btn-secondary btn-sm" onClick={() => setSelectedProfile(null)} aria-label="Close profile">
                  <X size={14} />
                </button>
              </div>

              {/* Contacts */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.45rem' }}>
                  Contact Channels ({selectedProfile.contacts.length})
                </div>
                {selectedProfile.contacts.map((ct: any) => (
                  <div key={ct.id} style={{ padding: '0.5rem 0.65rem', background: 'var(--bg-surface-raised)', borderRadius: 6, marginBottom: '0.4rem', fontSize: '0.8rem', display: 'flex', justifyContent: 'space-between', gap: '0.5rem' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                      {ct.contact_type.includes('EMAIL') ? <Mail size={13} /> : <Phone size={13} />}
                      <strong>{ct.normalized_value || ct.raw_value}</strong>
                      <span style={{ color: 'var(--text-muted)' }}>(raw: {ct.raw_value})</span>
                    </span>
                    <span className="badge badge-draft">{ct.verification_status}</span>
                  </div>
                ))}
                <form onSubmit={handleAddContact} style={{ display: 'flex', gap: '0.4rem', marginTop: '0.5rem' }}>
                  <select value={contactType} onChange={e => setContactType(e.target.value as any)} style={{ padding: '0.35rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                    <option value="PHONE">Phone</option>
                    <option value="ALTERNATE_PHONE">Alt Phone</option>
                    <option value="EMAIL">Email</option>
                    <option value="ALTERNATE_EMAIL">Alt Email</option>
                  </select>
                  <input type="text" value={contactValue} onChange={e => setContactValue(e.target.value)} placeholder="Add phone or email" style={{ flex: 1 }} />
                  <button type="submit" className="btn btn-secondary btn-sm">Add</button>
                </form>
              </div>

              {/* Purchase History */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.45rem' }}>
                  Purchase History ({selectedProfile.purchases.length})
                </div>
                {selectedProfile.purchases.length === 0 ? (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No purchases recorded for this customer yet.</div>
                ) : (
                  selectedProfile.purchases.map((p: any) => (
                    <div key={p.id} style={{ padding: '0.55rem 0.65rem', background: 'var(--bg-surface-raised)', borderRadius: 6, marginBottom: '0.4rem', fontSize: '0.8rem' }}>
                      <div style={{ fontWeight: 600, color: '#fff' }}>
                        {p.project_name || p.project_name_raw || 'Unlinked Project'} {p.property_number || p.property_number_raw ? `• Unit ${p.property_number || p.property_number_raw}` : ''}
                      </div>
                      <div style={{ color: 'var(--text-muted)' }}>
                        Amount: {p.amount !== null ? `${p.currency} ${Number(p.amount).toLocaleString()}` : '—'} • Date: {p.purchase_date || '—'} • {p.transaction_status} ({p.verification_status})
                      </div>
                    </div>
                  ))
                )}

                <form onSubmit={handleRecordPurchase} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem', marginTop: '0.55rem' }}>
                  <select value={purchProjectId} onChange={e => setPurchProjectId(e.target.value)} style={{ padding: '0.35rem', background: 'var(--bg-surface-raised)', color: '#fff', border: '1px solid var(--border-medium)', borderRadius: 6 }}>
                    <option value="">Project (Optional)</option>
                    {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <input type="number" step="0.01" value={purchAmount} onChange={e => setPurchAmount(e.target.value)} placeholder="Amount (INR)" />
                  <input type="date" value={purchDate} onChange={e => setPurchDate(e.target.value)} />
                  <input type="text" value={purchRef} onChange={e => setPurchRef(e.target.value)} placeholder="Reference #" />
                  <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>+ Record Purchase</button>
                </form>
              </div>

              {/* Edit / Archive / Restore Customer Controls */}
              <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setIsEditingCustomer(v => !v)} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                  <Edit3 size={13} /> {isEditingCustomer ? 'Cancel Edit' : 'Edit Profile'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleToggleArchiveCustomer()} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                  {selectedProfile.customer.customer_status === 'ARCHIVED' ? <><RotateCcw size={13} /> Restore</> : <><Archive size={13} /> Archive</>}
                </button>
              </div>
              {noticeMsg && (
                <div style={{ padding: '0.45rem 0.65rem', borderRadius: 6, background: 'rgba(16,185,129,0.12)', border: '1px solid rgba(16,185,129,0.3)', color: '#6ee7b7', fontSize: '0.76rem' }}>
                  {noticeMsg}
                </div>
              )}
              {isEditingCustomer && (
                <form onSubmit={handleSaveCustomerEdit} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.45rem', padding: '0.65rem', background: '#0f172a', borderRadius: 8 }}>
                  <input type="text" value={editName} onChange={e => setEditName(e.target.value)} placeholder="Customer Name *" required />
                  <input type="text" value={editCity} onChange={e => setEditCity(e.target.value)} placeholder="City" />
                  <input type="text" value={editAddress} onChange={e => setEditAddress(e.target.value)} placeholder="Address" style={{ gridColumn: '1 / -1' }} />
                  <input type="text" value={editNotes} onChange={e => setEditNotes(e.target.value)} placeholder="Notes" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-primary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Changes</button>
                </form>
              )}

              {/* Profile Reliability & Data Trust (Completeness separated from Trust) */}
              {selectedProfile.dataReliability && (
                <div style={{ padding: '0.65rem 0.75rem', background: '#0f172a', borderRadius: 8, border: '1px solid var(--border-subtle)', fontSize: '0.76rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                    <strong style={{ color: '#fff', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
                      <ShieldCheck size={13} color="#34d399" /> Profile Reliability
                    </strong>
                    <span style={{ color: '#38bdf8', fontWeight: 700 }}>
                      Completeness: {selectedProfile.dataReliability.completenessScore}% · Trust: {selectedProfile.dataReliability.overallTrustStatus}
                    </span>
                  </div>
                  <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                    {selectedProfile.dataReliability.completenessNotice}
                    {selectedProfile.inactivityState ? ` • Activity State: ${selectedProfile.inactivityState.classification}` : ''}
                  </div>
                </div>
              )}

              {/* Communication Consents */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                  Communication Consents
                </div>
                {Array.isArray(selectedProfile.consents) && selectedProfile.consents.length > 0 ? (
                  <div style={{ display: 'flex', gap: '0.4rem', flexWrap: 'wrap' }}>
                    {selectedProfile.consents.map((c: any) => (
                      <span key={c.id} style={{ fontSize: '0.72rem', padding: '0.22rem 0.5rem', borderRadius: 6, background: '#0f172a', border: '1px solid var(--border-subtle)', color: c.consent_status === 'OPTED_IN' ? '#6ee7b7' : '#fca5a5' }}>
                        {c.channel_type}: {c.consent_status}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#94a3b8' }}>No explicit channel consent recorded (UNSPECIFIED — not eligible for campaigns).</div>
                )}
              </div>

              {/* Recorded Preferences */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.35rem' }}>
                  Recorded Preferences (Explicit Staff/Customer Input Only)
                </div>
                <form onSubmit={handleSavePreferences} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem' }}>
                  <input type="text" value={prefCities} onChange={e => setPrefCities(e.target.value)} placeholder="Preferred Cities (comma separated)" />
                  <input type="text" value={prefFacing} onChange={e => setPrefFacing(e.target.value)} placeholder="Preferred Facing (e.g., East)" />
                  <input type="number" value={prefBudgetMax} onChange={e => setPrefBudgetMax(e.target.value)} placeholder="Max Budget (INR)" />
                  <input type="number" value={prefAreaMin} onChange={e => setPrefAreaMin(e.target.value)} placeholder="Min Area (Sq.Ft)" />
                  <input type="text" value={prefNotes} onChange={e => setPrefNotes(e.target.value)} placeholder="Preference notes" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>Save Recorded Preferences</button>
                </form>
              </div>

              {/* Evidence-Backed Relationship Insights */}
              {Array.isArray(selectedProfile.relationshipInsights) && selectedProfile.relationshipInsights.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                    <Sparkles size={13} color="#38bdf8" /> Evidence-Backed Relationship Insights ({selectedProfile.relationshipInsights.length})
                  </div>
                  {selectedProfile.relationshipInsights.slice(0, 6).map((ins: any, idx: number) => (
                    <div key={idx} style={{ padding: '0.45rem 0.65rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.2)', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{String(ins.insightType).replace(/_/g, ' ')}</strong>: {ins.explanation}
                    </div>
                  ))}
                </div>
              )}

              {/* Record History */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.45rem', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <FileText size={13} /> Record History ({selectedProfile.provenance.length})
                </div>
                {selectedProfile.provenance.map((pv: any) => (
                  <div key={pv.id} style={{ padding: '0.5rem 0.65rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.35rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                    <div><strong>{pv.source_filename || 'Manual Entry'}</strong> {pv.source_row ? `(Row #${pv.source_row})` : ''} • {pv.entity_type} • {pv.verification_status}</div>
                  </div>
                ))}
              </div>

              {/* Source Identifiers & Alternate References */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Source Identifiers &amp; Aliases ({selectedProfile.aliases?.length || 0})
                </div>
                {(selectedProfile.aliases || []).map((al: any) => (
                  <div key={al.id} style={{ padding: '0.4rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                    <strong>{String(al.alias_type).replace(/_/g, ' ')}:</strong> {al.raw_value}
                    {al.source_system ? ` · ${al.source_system}` : ''} ({al.verification_status || 'UNVERIFIED'})
                  </div>
                ))}
                <form onSubmit={handleAddIdentifier} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.4rem', marginTop: '0.4rem' }}>
                  <select value={idType} onChange={e => setIdType(e.target.value as any)}>
                    <option value="EXTERNAL_CODE">External Code</option>
                    <option value="ALTERNATE_NAME">Alternate Name</option>
                  </select>
                  <input type="text" value={idSystem} onChange={e => setIdSystem(e.target.value)} placeholder="Source System (e.g., Tally)" />
                  <input type="text" value={idValue} onChange={e => setIdValue(e.target.value)} placeholder="Identifier value" style={{ gridColumn: '1 / -1' }} />
                  <button type="submit" className="btn btn-secondary btn-sm" style={{ gridColumn: '1 / -1' }}>+ Add Source Identifier</button>
                </form>
              </div>

              {/* Stage 5.7: Property Matching History */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Property Matching History ({Array.isArray(selectedProfile.matchingHistory) ? selectedProfile.matchingHistory.length : 0})
                </div>
                {Array.isArray(selectedProfile.matchingHistory) && selectedProfile.matchingHistory.length > 0 ? (
                  selectedProfile.matchingHistory.slice(0, 5).map((run: any) => (
                    <div key={run.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{run.matchedCount} matched</strong> / {run.candidateCount} evaluated · {run.algorithmVersion} (v{run.configVersion}) · {run.createdAt ? new Date(run.createdAt).toLocaleDateString() : ''}
                    </div>
                  ))
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#64748b' }}>No property matching runs recorded for this customer yet.</div>
                )}
              </div>

              {/* Stage 5.7: Campaign Participation */}
              <div>
                <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                  Campaign Participation ({Array.isArray(selectedProfile.campaignParticipation) ? selectedProfile.campaignParticipation.length : 0})
                </div>
                {Array.isArray(selectedProfile.campaignParticipation) && selectedProfile.campaignParticipation.length > 0 ? (
                  selectedProfile.campaignParticipation.slice(0, 5).map((cp: any) => (
                    <div key={`${cp.snapshotId}-${cp.campaignId}`} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{cp.campaignName}</strong> ({cp.channelType}) · {cp.eligibilityStatus}
                      {cp.exclusionReason ? ` — ${cp.exclusionReason}` : ''}
                    </div>
                  ))
                ) : (
                  <div style={{ fontSize: '0.74rem', color: '#64748b' }}>No campaign audience participation recorded for this customer yet.</div>
                )}
              </div>

              {/* Unified Chronological Relationship Timeline */}
              {selectedProfile.relationshipTimeline?.events?.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Unified Relationship Timeline ({selectedProfile.relationshipTimeline.total})
                  </div>
                  {selectedProfile.relationshipTimeline.events.slice(0, 10).map((ev: any) => (
                    <div key={ev.eventId} style={{ padding: '0.4rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{ev.title}</strong> · {ev.sourceModule} · {ev.occurredAt ? new Date(ev.occurredAt).toLocaleDateString() : 'Unknown Date'}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(selectedProfile.recommendations) && selectedProfile.recommendations.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Retention Insights ({selectedProfile.recommendations.length})
                  </div>
                  {selectedProfile.recommendations.map((rec: any) => (
                    <div key={rec.id} style={{ padding: '0.5rem 0.65rem', background: 'rgba(56,189,248,0.08)', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 6, marginBottom: '0.35rem', fontSize: '0.76rem', color: '#cbd5e1' }}>
                      <strong style={{ color: '#7dd3fc' }}>{rec.title}</strong> — {rec.explanation}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(selectedProfile.followups) && selectedProfile.followups.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Scheduled Follow-ups ({selectedProfile.followups.length})
                  </div>
                  {selectedProfile.followups.map((f: any) => (
                    <div key={f.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#f8fafc' }}>{f.title}</strong> • {f.status} • Due {new Date(f.due_at).toLocaleDateString()}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(selectedProfile.activities) && selectedProfile.activities.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Relationship Timeline ({selectedProfile.activities.length})
                  </div>
                  {selectedProfile.activities.slice(0, 8).map((a: any) => (
                    <div key={a.id} style={{ padding: '0.4rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      <strong style={{ color: '#e2e8f0' }}>{a.title}</strong> • {String(a.activity_type).replace(/_/g, ' ')} • {new Date(a.occurred_at).toLocaleDateString()}
                    </div>
                  ))}
                </div>
              )}

              {Array.isArray(selectedProfile.mergeHistory) && selectedProfile.mergeHistory.length > 0 && (
                <div>
                  <div style={{ fontSize: '0.78rem', fontWeight: 700, color: '#cbd5e1', marginBottom: '0.4rem' }}>
                    Merge History ({selectedProfile.mergeHistory.length})
                  </div>
                  {selectedProfile.mergeHistory.map((mh: any) => (
                    <div key={mh.id} style={{ padding: '0.45rem 0.6rem', background: '#0f172a', borderRadius: 6, marginBottom: '0.3rem', fontSize: '0.75rem', color: '#94a3b8' }}>
                      Status: <strong style={{ color: mh.status === 'COMPLETED' ? '#34d399' : '#fbbf24' }}>{mh.status}</strong> · Preserved {mh.reassigned_contacts_count} contact(s) &amp; {mh.reassigned_purchases_count} purchase(s)
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-medium)', borderRadius: 'var(--radius-md)', padding: '1.25rem' }}>
          <h4 style={{ margin: '0 0 1rem', color: '#fff' }}>Organization Purchase History Ledger</h4>
          {purchases.length === 0 ? (
            <p style={{ color: 'var(--text-muted)', margin: 0 }}>No purchase records yet. Upload a Purchase dataset in Data Intelligence or record one on a Customer 360 profile.</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="inventory-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Project / Unit</th>
                    <th>Date</th>
                    <th>Amount</th>
                    <th>Transaction Status</th>
                    <th>Verification</th>
                  </tr>
                </thead>
                <tbody>
                  {purchases.map(p => (
                    <tr key={p.id}>
                      <td style={{ fontWeight: 600, color: '#fff' }}>{p.customer_name}</td>
                      <td>{p.project_name || p.project_name_raw || '—'} {p.property_number || p.property_number_raw ? `• ${p.property_number || p.property_number_raw}` : ''}</td>
                      <td>{p.purchase_date || '—'}</td>
                      <td>{p.amount !== null ? `${p.currency} ${Number(p.amount).toLocaleString()}` : '—'}</td>
                      <td><span className="badge badge-available">{p.transaction_status}</span></td>
                      <td><span className="badge badge-draft">{p.verification_status}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
