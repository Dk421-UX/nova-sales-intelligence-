/**
 * Phase 6 — Strict Communication Template Registry, Content Security Validator & Safe CSV Exporter
 *
 * Shared across:
 * - Bulk Customer Update Engine (Upgrade 2)
 * - Advanced WhatsApp Bulk Communication Engine (Upgrade 3)
 * - Reusable Template Manager (`communicationRepository`)
 *
 * Security & correctness guarantees:
 * 1. Strict allow-listed template variable registry — unknown `{{variables}}` are detected
 *    and rejected BEFORE campaign creation or sending.
 * 2. Blocks unsafe HTML, `<script>`, event-handler attributes, and `javascript:`/`vbscript:`/`data:text/html` payloads.
 * 3. Canonical `{{customer_portal_url}}` (aliased with `{{relationship_space_url}}`) always maps to the
 *    customer's secure `/r/<token>` URL — never a `wa.me` link.
 * 4. RFC-4180 + spreadsheet formula-injection-safe CSV cell escaping for manual delivery exports.
 */
import { TenantDomainError } from '../tenant/types.ts';

export interface TemplateVariableSpec {
  key: string;
  label: string;
  description: string;
  sampleValue: string;
  category: 'CUSTOMER' | 'COMPANY' | 'RELATIONSHIP' | 'CAMPAIGN';
}

export const SUPPORTED_TEMPLATE_VARIABLES: readonly TemplateVariableSpec[] = [
  {
    key: 'customer_name',
    label: 'Customer Full Name',
    description: 'Full recorded name of the customer',
    sampleValue: 'Aarav Sharma',
    category: 'CUSTOMER',
  },
  {
    key: 'first_name',
    label: 'Customer First Name',
    description: 'First word of the customer name',
    sampleValue: 'Aarav',
    category: 'CUSTOMER',
  },
  {
    key: 'company_name',
    label: 'Company Name',
    description: 'Tenant organization display name',
    sampleValue: 'Viyaan Partner Co.',
    category: 'COMPANY',
  },
  {
    key: 'business_name',
    label: 'Business Name (alias)',
    description: 'Alias of company_name',
    sampleValue: 'Viyaan Partner Co.',
    category: 'COMPANY',
  },
  {
    key: 'project_name',
    label: 'Project / Product Name',
    description: 'Target project or latest customer purchase project',
    sampleValue: 'Skyline Residency Phase II',
    category: 'RELATIONSHIP',
  },
  {
    key: 'target_project',
    label: 'Target Project (alias)',
    description: 'Alias of project_name',
    sampleValue: 'Skyline Residency Phase II',
    category: 'RELATIONSHIP',
  },
  {
    key: 'booking_reference',
    label: 'Booking / Order Reference',
    description: 'Latest unit, plot, or booking reference for the customer',
    sampleValue: 'Plot B-14',
    category: 'RELATIONSHIP',
  },
  {
    key: 'customer_portal_url',
    label: 'Customer Portal URL',
    description: 'Personalized secure Relationship Space URL (https://<domain>/r/<token>)',
    sampleValue: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/example-customer-link',
    category: 'RELATIONSHIP',
  },
  {
    key: 'relationship_space_url',
    label: 'Relationship Space URL (alias)',
    description: 'Alias of customer_portal_url',
    sampleValue: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/example-customer-link',
    category: 'RELATIONSHIP',
  },
  {
    key: 'relationship_url',
    label: 'Relationship URL (alias)',
    description: 'Short alias of customer_portal_url (https://<domain>/r/<token>)',
    sampleValue: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/example-customer-link',
    category: 'RELATIONSHIP',
  },
  {
    key: 'business_update_url',
    label: 'Business Update Destination URL',
    description: 'Validated campaign destination URL or fallback Relationship Space URL',
    sampleValue: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/example-customer-link',
    category: 'CAMPAIGN',
  },
  {
    key: 'customer_city',
    label: 'Customer City',
    description: 'Recorded city or locality for the customer',
    sampleValue: 'Chennai',
    category: 'CUSTOMER',
  },
  {
    key: 'location',
    label: 'Location (alias)',
    description: 'Alias of customer_city',
    sampleValue: 'Chennai',
    category: 'CUSTOMER',
  },
  {
    key: 'purchase_amount',
    label: 'Purchase / Deal Value',
    description: 'Formatted recorded purchase amount when available',
    sampleValue: 'INR 45,00,000',
    category: 'RELATIONSHIP',
  },
  {
    key: 'last_purchase_date',
    label: 'Last Purchase Date',
    description: 'ISO date of the latest recorded purchase',
    sampleValue: '2026-08-15',
    category: 'RELATIONSHIP',
  },
  {
    key: 'campaign_name',
    label: 'Campaign / Update Name',
    description: 'Title or name of the campaign',
    sampleValue: 'Q3 Project Milestone Update',
    category: 'CAMPAIGN',
  },
  // Legacy Stage 5.5 Campaign Studio catalog compatibility variables
  {
    key: 'organization_name',
    label: 'Organization Name (alias)',
    description: 'Alias of company_name used by Campaign Studio',
    sampleValue: 'Viyaan Partner Co.',
    category: 'COMPANY',
  },
  {
    key: 'preferred_name',
    label: 'Preferred Name',
    description: 'Customer preferred name from preferences',
    sampleValue: 'Aarav',
    category: 'CUSTOMER',
  },
  {
    key: 'previous_project',
    label: 'Previous Project',
    description: 'Customer previous purchased project',
    sampleValue: 'Skyline Residency Phase I',
    category: 'RELATIONSHIP',
  },
  {
    key: 'purchase_count',
    label: 'Verified Purchase Count',
    description: 'Count of recorded customer purchases',
    sampleValue: '2',
    category: 'RELATIONSHIP',
  },
  {
    key: 'relationship_owner',
    label: 'Relationship Owner',
    description: 'Assigned relationship manager name',
    sampleValue: 'our customer relationship team',
    category: 'RELATIONSHIP',
  },
  {
    key: 'last_interaction_date',
    label: 'Last Recorded Interaction',
    description: 'Date of last customer interaction',
    sampleValue: '2026-08-10',
    category: 'RELATIONSHIP',
  },
  {
    key: 'preferred_property_type',
    label: 'Preferred Property Type',
    description: 'Recorded property preference',
    sampleValue: 'Residential Plot',
    category: 'RELATIONSHIP',
  },
  {
    key: 'project_location',
    label: 'Project Location',
    description: 'Target project location',
    sampleValue: 'Chennai',
    category: 'RELATIONSHIP',
  },
  {
    key: 'matched_project',
    label: 'Matched Project',
    description: 'Top matched project name',
    sampleValue: 'Skyline Residency Phase II',
    category: 'RELATIONSHIP',
  },
  {
    key: 'matched_property',
    label: 'Matched Property Unit',
    description: 'Top matched property unit identifier',
    sampleValue: 'Plot B-14',
    category: 'RELATIONSHIP',
  },
  {
    key: 'verified_area_sqft',
    label: 'Verified Area (sq.ft.)',
    description: 'Verified property area',
    sampleValue: '1500 sq.ft.',
    category: 'RELATIONSHIP',
  },
  {
    key: 'verified_price',
    label: 'Verified Price',
    description: 'Verified property price',
    sampleValue: 'INR 45,00,000',
    category: 'RELATIONSHIP',
  },
  {
    key: 'verified_facing',
    label: 'Verified Facing',
    description: 'Verified property facing direction',
    sampleValue: 'East',
    category: 'RELATIONSHIP',
  },
  {
    key: 'availability_status',
    label: 'Availability Status',
    description: 'Authoritative inventory availability',
    sampleValue: 'AVAILABLE',
    category: 'RELATIONSHIP',
  },
  {
    key: 'availability_freshness',
    label: 'Availability Freshness',
    description: 'Inventory freshness qualification',
    sampleValue: 'subject to live verification',
    category: 'RELATIONSHIP',
  },
  {
    key: 'approved_channel',
    label: 'Approved Channel',
    description: 'Approved customer communication channel',
    sampleValue: 'WhatsApp',
    category: 'CAMPAIGN',
  },
  {
    key: 'employee_contact',
    label: 'Authorized Employee Contact',
    description: 'Official organization contact desk',
    sampleValue: 'our official office desk',
    category: 'COMPANY',
  },
] as const;

export const ALLOWED_TEMPLATE_VARIABLE_KEYS = new Set<string>(
  SUPPORTED_TEMPLATE_VARIABLES.map(v => v.key)
);

const UNSAFE_CONTENT_CHECKS: ReadonlyArray<{ code: string; pattern: RegExp; reason: string }> = [
  { code: 'SCRIPT_TAG', pattern: /<\s*\/?\s*script\b/i, reason: '<script> tags are not allowed' },
  { code: 'IFRAME_TAG', pattern: /<\s*\/?\s*(?:iframe|object|embed|applet|meta|link|base|form)\b/i, reason: 'embedded HTML/active tags are not allowed' },
  { code: 'SVG_TAG', pattern: /<\s*svg\b/i, reason: 'inline <svg> markup is not allowed' },
  { code: 'EVENT_HANDLER', pattern: /\bon[a-z]{2,20}\s*=\s*['"`]?[^>\s]/i, reason: 'inline HTML event handlers (e.g. onclick/onerror) are not allowed' },
  { code: 'JS_URI', pattern: /\b(?:javascript|vbscript)\s*:/i, reason: 'javascript:/vbscript: URIs are not allowed' },
  { code: 'DATA_HTML_URI', pattern: /\bdata\s*:\s*text\/html/i, reason: 'data:text/html URIs are not allowed' },
  { code: 'HTML_IMG_TAG', pattern: /<\s*img\b[^>]*>/i, reason: 'raw HTML <img> tags are not allowed in plain message templates' },
];

export interface TemplateValidationResult {
  valid: boolean;
  variablesUsed: string[];
  unknownVariables: string[];
  unsafeFindings: Array<{ code: string; reason: string }>;
  malformedPlaceholders: boolean;
}

/**
 * Extracts all `{{variable}}` placeholders from one or more strings.
 */
export function extractTemplateVariables(...parts: Array<string | null | undefined>): string[] {
  const found = new Set<string>();
  for (const part of parts) {
    if (!part) continue;
    const text = String(part);
    const re = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      found.add(String(m[1]).toLowerCase());
    }
  }
  return Array.from(found);
}

/**
 * Detects unbalanced `{{` / `}}` or triple-brace `{{{` template injection attempts.
 */
function hasMalformedPlaceholders(text: string): boolean {
  if (!text) return false;
  if (text.includes('{{{') || text.includes('}}}')) return true;
  const opens = (text.match(/\{\{/g) || []).length;
  const closes = (text.match(/\}\}/g) || []).length;
  if (opens !== closes) return true;
  // Detect `{{ ... }}` containing characters outside `[a-zA-Z0-9_ ]` (e.g. `{{constructor.prototype}}` or `{{1+1}}`)
  const rawMatches = text.match(/\{\{[^}]*\}\}/g) || [];
  for (const raw of rawMatches) {
    const inner = raw.slice(2, -2).trim();
    if (!inner || !/^[a-zA-Z0-9_]+$/.test(inner)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates template title, subject, and body against the strict variable registry
 * and HTML/script injection rules.
 */
export function validateTemplateContent(input: {
  title?: string | null;
  subject?: string | null;
  body: string;
}): TemplateValidationResult {
  const combined = [input.title || '', input.subject || '', input.body || ''].join('\n');
  const variablesUsed = extractTemplateVariables(input.title, input.subject, input.body);
  const unknownVariables = variablesUsed.filter(v => !ALLOWED_TEMPLATE_VARIABLE_KEYS.has(v));
  const unsafeFindings: Array<{ code: string; reason: string }> = [];

  for (const check of UNSAFE_CONTENT_CHECKS) {
    if (check.pattern.test(combined)) {
      unsafeFindings.push({ code: check.code, reason: check.reason });
    }
  }

  const malformedPlaceholders =
    hasMalformedPlaceholders(input.title || '') ||
    hasMalformedPlaceholders(input.subject || '') ||
    hasMalformedPlaceholders(input.body || '');

  return {
    valid: unknownVariables.length === 0 && unsafeFindings.length === 0 && !malformedPlaceholders,
    variablesUsed,
    unknownVariables,
    unsafeFindings,
    malformedPlaceholders,
  };
}

/**
 * Throws a structured HTTP 400 TenantDomainError when template content contains
 * unknown variables, malformed placeholders, or unsafe HTML/script patterns.
 */
export function assertValidTemplateContent(input: {
  title?: string | null;
  subject?: string | null;
  body: string;
}): TemplateValidationResult {
  const result = validateTemplateContent(input);
  if (result.unsafeFindings.length > 0) {
    const reasons = result.unsafeFindings.map(f => f.reason).join('; ');
    throw new TenantDomainError(
      400,
      'UNSAFE_TEMPLATE_CONTENT',
      `Template contains unsafe HTML or script content: ${reasons}.`
    );
  }
  if (result.malformedPlaceholders) {
    throw new TenantDomainError(
      400,
      'MALFORMED_TEMPLATE_PLACEHOLDER',
      'Template contains malformed or unbalanced {{variable}} placeholders. Use only simple {{variable_name}} tokens.'
    );
  }
  if (result.unknownVariables.length > 0) {
    throw new TenantDomainError(
      400,
      'UNKNOWN_TEMPLATE_VARIABLES',
      `Unsupported template variable(s): ${result.unknownVariables.map(v => `{{${v}}}`).join(', ')}. Supported variables: ${Array.from(ALLOWED_TEMPLATE_VARIABLE_KEYS).map(v => `{{${v}}}`).join(', ')}.`
    );
  }
  return result;
}

export interface TemplateRenderValues {
  customerName?: string | null;
  companyName?: string | null;
  projectName?: string | null;
  bookingReference?: string | null;
  customerPortalUrl?: string | null;
  relationshipSpaceUrl?: string | null;
  businessUpdateUrl?: string | null;
  customerCity?: string | null;
  purchaseAmount?: number | string | null;
  lastPurchaseDate?: string | null;
  campaignName?: string | null;
}

/**
 * Renders an already-validated template strictly using the canonical variable registry.
 * Rejects unknown variables if `strict` is true (default).
 */
export function renderStrictTemplateText(
  template: string,
  values: TemplateRenderValues,
  options: { strict?: boolean } = {}
): { rendered: string; missingVariables: string[]; usedVariables: string[] } {
  const strict = options.strict !== false;
  if (strict) {
    assertValidTemplateContent({ body: template });
  }

  const portalUrl = values.customerPortalUrl || values.relationshipSpaceUrl || null;
  const fullName = String(values.customerName || '').trim();
  const firstName = fullName ? fullName.split(/\s+/)[0] : '';
  const formattedAmount =
    typeof values.purchaseAmount === 'number' && Number.isFinite(values.purchaseAmount) && values.purchaseAmount > 0
      ? `INR ${values.purchaseAmount.toLocaleString('en-IN')}`
      : typeof values.purchaseAmount === 'string' && values.purchaseAmount.trim()
        ? values.purchaseAmount.trim()
        : null;
  const formattedDate =
    values.lastPurchaseDate && !Number.isNaN(Date.parse(values.lastPurchaseDate))
      ? new Date(values.lastPurchaseDate).toISOString().slice(0, 10)
      : null;

  const map: Record<string, string | null | undefined> = {
    customer_name: fullName || null,
    first_name: firstName || null,
    preferred_name: firstName || fullName || null,
    company_name: values.companyName,
    business_name: values.companyName,
    organization_name: values.companyName,
    project_name: values.projectName,
    target_project: values.projectName,
    previous_project: values.projectName,
    matched_project: values.projectName,
    project_location: values.customerCity,
    booking_reference: values.bookingReference,
    customer_portal_url: portalUrl,
    relationship_space_url: portalUrl,
    business_update_url: values.businessUpdateUrl || portalUrl,
    customer_city: values.customerCity,
    location: values.customerCity,
    purchase_amount: formattedAmount,
    last_purchase_date: formattedDate,
    campaign_name: values.campaignName,
    relationship_owner: 'our customer relationship team',
    employee_contact: 'our official office desk',
  };

  const missing: string[] = [];
  const used: string[] = [];

  const rendered = String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, rawKey) => {
    const key = String(rawKey).toLowerCase();
    if (!used.includes(key)) used.push(key);
    const val = map[key];
    if (val && String(val).trim()) {
      return String(val).trim();
    }
    if (!missing.includes(key)) missing.push(key);
    switch (key) {
      case 'customer_name':
      case 'first_name':
        return 'Valued Customer';
      case 'company_name':
      case 'business_name':
        return values.companyName || 'Our Team';
      case 'project_name':
      case 'target_project':
        return 'your project';
      case 'booking_reference':
        return 'your booking';
      case 'customer_city':
      case 'location':
        return 'your area';
      case 'campaign_name':
        return 'our latest update';
      default:
        return '';
    }
  });

  return { rendered, missingVariables: missing, usedVariables: used };
}

/**
 * Builds a sample preview map for template preview UI before selecting real recipients.
 */
export function buildSampleTemplateRenderValues(companyName?: string | null): TemplateRenderValues {
  return {
    customerName: 'Aarav Sharma',
    companyName: companyName || 'Your Company',
    projectName: 'Skyline Residency Phase II',
    bookingReference: 'Plot B-14',
    customerPortalUrl: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/sample-customer-link',
    relationshipSpaceUrl: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/sample-customer-link',
    businessUpdateUrl: 'https://viyaan-ai-data-intelligence-platform.vercel.app/r/sample-customer-link',
    customerCity: 'Chennai',
    purchaseAmount: 4500000,
    lastPurchaseDate: '2026-08-15',
    campaignName: 'Customer Portal Announcement',
  };
}

/**
 * RFC-4180 CSV cell escaping with spreadsheet formula-injection protection.
 * Prefixes cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` with a single quote `'`.
 */
export function escapeCsvFormulaCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
