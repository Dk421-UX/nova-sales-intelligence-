// Plain-language translation utilities for the Stage 6.3 Universal Data Hub.
// Keeps deterministic technical metadata inspectable while explaining findings clearly to business users.

export interface PlainLanguageBadge {
  label: string;
  color: string;
  bg: string;
}

export const ENTITY_LABELS: Array<{ key: string; label: string; realEstateOnly?: boolean }> = [
  { key: 'CUSTOMERS', label: 'Customers' },
  { key: 'CUSTOMER_CONTACTS', label: 'Customer Contacts' },
  { key: 'PURCHASE_RECORDS', label: 'Purchases & Bookings' },
  { key: 'CUSTOMER_INTERACTIONS', label: 'Customer Interactions' },
  { key: 'FOLLOW_UPS', label: 'Customer Follow-ups' },
  { key: 'ENQUIRIES', label: 'Customer Enquiries & Leads' },
  { key: 'PROPERTIES', label: 'Properties / Plots / Units', realEstateOnly: true },
  { key: 'INVENTORY', label: 'Property Inventory Availability', realEstateOnly: true },
  { key: 'PROJECTS', label: 'Projects', realEstateOnly: true },
  { key: 'BUILDINGS', label: 'Buildings / Towers', realEstateOnly: true },
  { key: 'FLOORS', label: 'Building Floors', realEstateOnly: true },
  { key: 'OTHER_UNKNOWN', label: 'Other Business Records' },
];

export function formatEntityLabel(category?: string | null): string {
  const found = ENTITY_LABELS.find(e => e.key === String(category || '').toUpperCase());
  return found ? found.label : 'Business Records';
}

export function translateDataType(rawType?: string | null): string {
  const t = String(rawType || '').toLowerCase();
  if (t.includes('phone') || t.includes('mobile')) return 'Phone Number';
  if (t.includes('email')) return 'Email Address';
  if (t.includes('date') || t.includes('time')) return 'Date';
  if (t.includes('currency') || t.includes('money') || t.includes('price')) return 'Currency / Amount';
  if (t.includes('int') || t.includes('num') || t.includes('float') || t.includes('decimal')) return 'Number';
  if (t.includes('bool')) return 'Yes / No';
  if (t.includes('id') || t.includes('code')) return 'Identifier / Code';
  return 'Text';
}

export function translateIssueToPlainLanguage(rawMessage?: string | null): string {
  const msg = String(rawMessage || '').trim();
  if (!msg) return 'Please review this record before importing.';
  const lower = msg.toLowerCase();

  if (lower.includes('type mismatch') || (lower.includes('integer') && lower.includes('text')) || lower.includes('invalid number')) {
    return 'Some records contain text in a field that usually contains numbers.';
  }
  if (lower.includes('invalid email') || lower.includes('malformed email')) {
    return 'One or more email addresses do not look properly formatted.';
  }
  if (lower.includes('invalid phone') || lower.includes('phone')) {
    return 'Some phone numbers appear incomplete or formatted inconsistently.';
  }
  if (lower.includes('invalid date') || lower.includes('date')) {
    return 'Some dates use an unrecognized format and should be checked.';
  }
  if (lower.includes('missing required') || lower.includes('required field')) {
    return 'A required business field is blank on one or more rows.';
  }
  if (lower.includes('duplicate')) {
    return 'This record looks similar to an existing entry and requires review to avoid duplicates.';
  }
  if (lower.includes('conflict')) {
    return 'This record contains information that conflicts with an existing workspace record.';
  }
  return msg;
}

export function getMappingConfidenceBadge(
  canonicalField: string | undefined,
  confidence: number | undefined,
  isConflict: boolean
): PlainLanguageBadge {
  if (isConflict) {
    return { label: 'Conflicting Mapping', color: '#f87171', bg: 'rgba(248,113,113,0.14)' };
  }
  if (!canonicalField || canonicalField === 'unmapped') {
    return { label: 'Unmapped', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  }
  const pct = Number(confidence || 0);
  if (pct >= 0.8) {
    return { label: `High Confidence (${Math.round(pct * 100)}%)`, color: '#34d399', bg: 'rgba(16,185,129,0.14)' };
  }
  return { label: `Check Suggestion (${Math.round(pct * 100)}%)`, color: '#fbbf24', bg: 'rgba(251,191,36,0.14)' };
}

export function detectConflictingMappings(mappings: Record<string, string>): Set<string> {
  const targetCounts = new Map<string, number>();
  for (const val of Object.values(mappings)) {
    if (!val || val === 'unmapped') continue;
    targetCounts.set(val, (targetCounts.get(val) || 0) + 1);
  }
  const conflicts = new Set<string>();
  for (const [target, count] of targetCounts.entries()) {
    if (count > 1) conflicts.add(target);
  }
  return conflicts;
}

export function getLifecycleBadge(status?: string | null): PlainLanguageBadge {
  const s = String(status || '').toUpperCase();
  if (s === 'COMPLETED') return { label: 'Completed', color: '#34d399', bg: 'rgba(16,185,129,0.14)' };
  if (s === 'PARTIALLY_COMPLETED') return { label: 'Partially Imported', color: '#fbbf24', bg: 'rgba(251,191,36,0.16)' };
  if (s === 'FAILED') return { label: 'Failed', color: '#f87171', bg: 'rgba(248,113,113,0.14)' };
  if (s === 'CANCELLED') return { label: 'Cancelled', color: '#94a3b8', bg: 'rgba(148,163,184,0.16)' };
  if (s === 'READY_FOR_REVIEW' || s === 'ANALYZED') return { label: 'Needs Review', color: '#38bdf8', bg: 'rgba(56,189,248,0.14)' };
  return { label: s ? s.replace(/_/g, ' ') : 'In Progress', color: '#cbd5e1', bg: 'rgba(148,163,184,0.14)' };
}

export function validateSelectedFile(file?: File | null): string | null {
  if (!file || typeof file.name !== 'string' || !file.name.trim()) {
    return 'Please choose a valid Excel (.xlsx, .xls) or CSV (.csv) spreadsheet.';
  }
  const name = file.name.toLowerCase();
  const allowed = name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv');
  if (!allowed) {
    return 'Unsupported file format. Please upload an Excel (.xlsx, .xls) or CSV (.csv) spreadsheet.';
  }
  if (file.size === 0) {
    return 'This file appears to be empty (0 bytes). Please choose a file with data rows.';
  }
  const maxBytes = 15 * 1024 * 1024;
  if (file.size > maxBytes) {
    return 'This file exceeds the 15 MB upload limit. Please split it into smaller spreadsheets and try again.';
  }
  return null;
}
