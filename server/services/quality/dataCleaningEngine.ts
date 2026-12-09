import {
  isEmptyCellValue,
  normalizeCurrencyField,
  normalizeDateField,
  normalizeEmailField,
  normalizeWhitespace,
} from '../ingestion/normalizer.ts';

export interface OrganizationCleaningConfig {
  defaultCountryCode: string; // e.g. 'IN', 'US', 'GB', 'AE', 'SG', 'AU'
  phoneDialCode: string;      // e.g. '+91', '+1', '+44', '+971'
  defaultCurrency: string;    // e.g. 'INR', 'USD', 'GBP', 'AED'
  dateFormat: 'DMY' | 'MDY' | 'YMD';
  thresholds: {
    exact: number;
    strongProbable: number;
    possible: number;
  };
  customRules?: Record<string, unknown>;
}

export const DEFAULT_CLEANING_CONFIG: OrganizationCleaningConfig = {
  defaultCountryCode: 'IN',
  phoneDialCode: '+91',
  defaultCurrency: 'INR',
  dateFormat: 'DMY',
  thresholds: {
    exact: 90,
    strongProbable: 70,
    possible: 48,
  },
  customRules: {},
};

export type QualityIssueType = 'MISSING' | 'INVALID' | 'SUSPICIOUS' | 'FORMAT_WARNING';
export type QualityIssueSeverity = 'LOW' | 'MEDIUM' | 'HIGH';

export interface CleanedFieldAssessment {
  fieldName: string;
  rawValue: string | null;
  normalizedValue: string | null;
  ruleApplied: string;
  issue?: {
    issueType: QualityIssueType;
    severity: QualityIssueSeverity;
    explanation: string;
  };
}

const HONORIFIC_PREFIXES = /^(mr|mrs|ms|miss|dr|prof|shri|smt|er|ca)\.?\s+/i;
const SUSPICIOUS_NAMES = new Set([
  'test', 'testing', 'asdf', 'qwerty', 'dummy', 'sample', 'demo', 'unknown', 'customer', 'client', 'abc', 'xyz', 'na', 'none', 'nil',
]);
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  'mailinator.com', 'tempmail.com', 'guerrillamail.com', '10minutemail.com', 'yopmail.com', 'example.com', 'test.com',
]);

export function normalizeCustomerName(raw: unknown): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'customer_name',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: 'name.required_check',
      issue: {
        issueType: 'MISSING',
        severity: 'HIGH',
        explanation: 'Customer name is missing.',
      },
    };
  }
  const rawText = String(raw);
  const cleaned = normalizeWhitespace(rawText).replace(HONORIFIC_PREFIXES, '').trim();
  const normalized = cleaned
    .toLowerCase()
    .replace(/[^a-z0-9\s.'-]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized || normalized.length < 2) {
    return {
      fieldName: 'customer_name',
      rawValue: rawText,
      normalizedValue: normalized || null,
      ruleApplied: 'name.min_length',
      issue: {
        issueType: 'INVALID',
        severity: 'HIGH',
        explanation: 'Customer name is too short to identify a person or company.',
      },
    };
  }

  if (/^\d+$/.test(normalized.replace(/\s+/g, '')) || SUSPICIOUS_NAMES.has(normalized) || /(.)\1{4,}/.test(normalized)) {
    return {
      fieldName: 'customer_name',
      rawValue: rawText,
      normalizedValue: normalized,
      ruleApplied: 'name.placeholder_detection',
      issue: {
        issueType: 'SUSPICIOUS',
        severity: 'MEDIUM',
        explanation: `Customer name "${rawText.trim()}" looks like a placeholder or test value.`,
      },
    };
  }

  return {
    fieldName: 'customer_name',
    rawValue: rawText,
    normalizedValue: normalized,
    ruleApplied: 'name.standardize_lowercase_trimmed',
  };
}

export function cleanRegionalPhone(
  raw: unknown,
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'phone',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: 'phone.empty_check',
    };
  }
  const rawStr = normalizeWhitespace(raw);
  if (/[a-zA-Z]{2,}/.test(rawStr) && !/^tel:/i.test(rawStr)) {
    return {
      fieldName: 'phone',
      rawValue: rawStr,
      normalizedValue: null,
      ruleApplied: 'phone.digit_validation',
      issue: {
        issueType: 'INVALID',
        severity: 'HIGH',
        explanation: 'Phone number contains unexpected letters.',
      },
    };
  }

  const hasPlus = rawStr.startsWith('+');
  let digits = rawStr.replace(/\D/g, '');
  if (!hasPlus && digits.startsWith('00') && digits.length >= 11) {
    digits = digits.slice(2);
  }

  const dialDigits = (config.phoneDialCode || '+91').replace(/\D/g, '');
  if (!hasPlus && digits.startsWith('0') && digits.length >= 10 && digits.length <= 12) {
    digits = digits.slice(1);
  }

  if (digits.length < 7 || digits.length > 15) {
    return {
      fieldName: 'phone',
      rawValue: rawStr,
      normalizedValue: null,
      ruleApplied: `phone.e164_${config.defaultCountryCode}`,
      issue: {
        issueType: 'INVALID',
        severity: 'HIGH',
        explanation: `Phone number must have between 7 and 15 digits (found ${digits.length}).`,
      },
    };
  }

  // Detect obvious dummy sequences like 0000000000, 1234567890, 9999999999
  const lastTen = digits.slice(-10);
  const isSuspicious = /^(\d)\1{6,}$/.test(digits) || lastTen === '1234567890' || lastTen === '0123456789';

  let e164: string;
  if (hasPlus) {
    e164 = `+${digits}`;
  } else if (dialDigits && digits.startsWith(dialDigits) && digits.length > dialDigits.length + 6) {
    e164 = `+${digits}`;
  } else if (dialDigits && digits.length <= 10) {
    e164 = `+${dialDigits}${digits}`;
  } else {
    e164 = `+${digits}`;
  }

  if (isSuspicious) {
    return {
      fieldName: 'phone',
      rawValue: rawStr,
      normalizedValue: e164,
      ruleApplied: `phone.suspicious_pattern_${config.defaultCountryCode}`,
      issue: {
        issueType: 'SUSPICIOUS',
        severity: 'MEDIUM',
        explanation: 'Phone number appears to be a repeated or placeholder sequence.',
      },
    };
  }

  return {
    fieldName: 'phone',
    rawValue: rawStr,
    normalizedValue: e164,
    ruleApplied: `phone.regional_e164_${config.defaultCountryCode}`,
  };
}

export function cleanEmailAddress(raw: unknown): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'email',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: 'email.empty_check',
    };
  }
  const rawStr = String(raw);
  const base = normalizeEmailField(rawStr);
  if (base.status === 'INVALID' || !base.normalized) {
    return {
      fieldName: 'email',
      rawValue: rawStr,
      normalizedValue: null,
      ruleApplied: 'email.rfc_format',
      issue: {
        issueType: 'INVALID',
        severity: 'HIGH',
        explanation: base.error || 'Email address format is invalid.',
      },
    };
  }

  const domain = base.normalized.split('@')[1] || '';
  if (DISPOSABLE_EMAIL_DOMAINS.has(domain)) {
    return {
      fieldName: 'email',
      rawValue: rawStr,
      normalizedValue: base.normalized,
      ruleApplied: 'email.disposable_domain_check',
      issue: {
        issueType: 'SUSPICIOUS',
        severity: 'MEDIUM',
        explanation: `Email uses a placeholder or disposable domain (${domain}).`,
      },
    };
  }

  return {
    fieldName: 'email',
    rawValue: rawStr,
    normalizedValue: base.normalized,
    ruleApplied: 'email.lowercase_trimmed',
  };
}

export function cleanAddressField(raw: unknown): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'address',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: 'address.empty_check',
    };
  }
  const rawStr = String(raw);
  const normalized = normalizeWhitespace(rawStr)
    .replace(/\b(rd|st|ave|blvd|apt|no)\.?\b/gi, m => {
      const low = m.toLowerCase().replace('.', '');
      if (low === 'rd') return 'Road';
      if (low === 'st') return 'Street';
      if (low === 'ave') return 'Avenue';
      if (low === 'blvd') return 'Boulevard';
      if (low === 'apt') return 'Apartment';
      if (low === 'no') return 'No.';
      return m;
    })
    .replace(/\s*,\s*/g, ', ')
    .trim();

  return {
    fieldName: 'address',
    rawValue: rawStr,
    normalizedValue: normalized,
    ruleApplied: 'address.standardize_abbreviations',
  };
}

export function cleanDateField(
  raw: unknown,
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'date',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: `date.empty_check_${config.dateFormat}`,
    };
  }
  const rawStr = String(raw).trim();
  // Support MDY when configured (MM/DD/YYYY)
  if (config.dateFormat === 'MDY') {
    const mdy = rawStr.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    if (mdy) {
      const m = Number(mdy[1]);
      const d = Number(mdy[2]);
      const y = Number(mdy[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        const dt = new Date(Date.UTC(y, m - 1, d));
        if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
          return {
            fieldName: 'date',
            rawValue: rawStr,
            normalizedValue: dt.toISOString().slice(0, 10),
            ruleApplied: 'date.regional_MDY_to_ISO',
          };
        }
      }
    }
  }
  const base = normalizeDateField(rawStr);
  if (base.status === 'INVALID' || !base.normalized) {
    return {
      fieldName: 'date',
      rawValue: rawStr,
      normalizedValue: null,
      ruleApplied: `date.parse_${config.dateFormat}`,
      issue: {
        issueType: 'INVALID',
        severity: 'MEDIUM',
        explanation: base.error || 'Date could not be parsed cleanly.',
      },
    };
  }
  return {
    fieldName: 'date',
    rawValue: rawStr,
    normalizedValue: base.normalized,
    ruleApplied: `date.parse_${config.dateFormat}_to_ISO`,
  };
}

export function cleanCurrencyAmount(
  raw: unknown,
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): CleanedFieldAssessment {
  if (isEmptyCellValue(raw)) {
    return {
      fieldName: 'amount',
      rawValue: raw === null || raw === undefined ? null : String(raw),
      normalizedValue: null,
      ruleApplied: `currency.empty_${config.defaultCurrency}`,
    };
  }
  const rawStr = String(raw);
  const res = normalizeCurrencyField(raw);
  if (res.status === 'INVALID' || res.normalized === null) {
    return {
      fieldName: 'amount',
      rawValue: rawStr,
      normalizedValue: null,
      ruleApplied: `currency.parse_${config.defaultCurrency}`,
      issue: {
        issueType: 'INVALID',
        severity: 'MEDIUM',
        explanation: res.error || 'Amount is not a valid number.',
      },
    };
  }
  if (res.normalized < 0) {
    return {
      fieldName: 'amount',
      rawValue: rawStr,
      normalizedValue: String(res.normalized),
      ruleApplied: `currency.non_negative_${config.defaultCurrency}`,
      issue: {
        issueType: 'SUSPICIOUS',
        severity: 'MEDIUM',
        explanation: 'Purchase amount is negative and requires review.',
      },
    };
  }
  return {
    fieldName: 'amount',
    rawValue: rawStr,
    normalizedValue: String(res.normalized),
    ruleApplied: `currency.standardize_${config.defaultCurrency}`,
  };
}

export function assessCustomerRecordQuality(
  customer: {
    id: string;
    customer_name: string;
    address?: string | null;
    city?: string | null;
    customer_status?: string | null;
    contacts: Array<{ id: string; contactType: string; rawValue: string; normalizedValue?: string | null }>;
  },
  config: OrganizationCleaningConfig = DEFAULT_CLEANING_CONFIG
): {
  normalizedName: string | null;
  qualityScore: number;
  assessments: CleanedFieldAssessment[];
} {
  const assessments: CleanedFieldAssessment[] = [];
  const nameCheck = normalizeCustomerName(customer.customer_name);
  assessments.push(nameCheck);

  if (customer.address) {
    assessments.push(cleanAddressField(customer.address));
  }

  let hasValidContact = false;
  for (const contact of customer.contacts || []) {
    if (contact.contactType === 'PHONE' || contact.contactType === 'ALTERNATE_PHONE') {
      const p = cleanRegionalPhone(contact.rawValue, config);
      assessments.push({ ...p, fieldName: `contact:${contact.contactType.toLowerCase()}` });
      if (!p.issue && p.normalizedValue) hasValidContact = true;
    } else if (contact.contactType === 'EMAIL' || contact.contactType === 'ALTERNATE_EMAIL') {
      const e = cleanEmailAddress(contact.rawValue);
      assessments.push({ ...e, fieldName: `contact:${contact.contactType.toLowerCase()}` });
      if (!e.issue && e.normalizedValue) hasValidContact = true;
    }
  }

  if (!hasValidContact && (!customer.contacts || customer.contacts.length === 0)) {
    assessments.push({
      fieldName: 'contact',
      rawValue: null,
      normalizedValue: null,
      ruleApplied: 'contact.presence_check',
      issue: {
        issueType: 'MISSING',
        severity: 'MEDIUM',
        explanation: 'Customer has no phone number or email address on file.',
      },
    });
  }

  let penalty = 0;
  for (const a of assessments) {
    if (!a.issue) continue;
    if (a.issue.severity === 'HIGH') penalty += 30;
    else if (a.issue.severity === 'MEDIUM') penalty += 15;
    else penalty += 5;
  }

  return {
    normalizedName: nameCheck.normalizedValue,
    qualityScore: Math.max(0, 100 - penalty),
    assessments,
  };
}
