/**
 * WhatsApp Click-to-Chat Helper (User-Initiated Only — Never Auto-Sends)
 * Normalizes phone numbers to international E.164 digits and builds official `https://wa.me/{digits}` URLs.
 */

export interface NormalizedWhatsAppPhone {
  valid: boolean;
  e164Digits: string | null; // Digits only, NO '+', spaces, or punctuation (e.g. 919876543210)
  displayE164: string | null; // e.g. +919876543210
  error: string | null;
}

export function normalizePhoneForWhatsApp(
  rawPhone: string | null | undefined,
  defaultCountryCode = '91'
): NormalizedWhatsAppPhone {
  const raw = String(rawPhone || '').trim();
  if (!raw) {
    return { valid: false, e164Digits: null, displayE164: null, error: 'Phone number is missing.' };
  }
  const hasLeadingPlus = raw.startsWith('+');
  const digits = raw.replace(/\D/g, '');
  const cc = String(defaultCountryCode || '91').replace(/\D/g, '') || '91';

  if (digits.length < 10 || digits.length > 15) {
    return {
      valid: false,
      e164Digits: null,
      displayE164: null,
      error: 'Phone number is incomplete or invalid for WhatsApp.',
    };
  }

  let internationalDigits = '';
  if (hasLeadingPlus) {
    internationalDigits = digits;
  } else if (digits.startsWith('00') && digits.length >= 12) {
    internationalDigits = digits.slice(2);
  } else if (digits.length === 10) {
    internationalDigits = `${cc}${digits}`;
  } else if (digits.length === 11 && digits.startsWith('0')) {
    internationalDigits = `${cc}${digits.slice(1)}`;
  } else {
    internationalDigits = digits;
  }

  if (internationalDigits.length < 10 || internationalDigits.length > 15 || /^0+$/.test(internationalDigits)) {
    return {
      valid: false,
      e164Digits: null,
      displayE164: null,
      error: 'Phone number could not be normalized to an international format.',
    };
  }

  return {
    valid: true,
    e164Digits: internationalDigits,
    displayE164: `+${internationalDigits}`,
    error: null,
  };
}

export function buildWhatsAppClickToChatUrl(
  rawPhone: string | null | undefined,
  prefilledMessage?: string | null,
  defaultCountryCode = '91'
): string | null {
  const norm = normalizePhoneForWhatsApp(rawPhone, defaultCountryCode);
  if (!norm.valid || !norm.e164Digits) return null;
  const base = `https://wa.me/${norm.e164Digits}`;
  const msg = String(prefilledMessage || '').trim();
  if (!msg) return base;
  return `${base}?text=${encodeURIComponent(msg)}`;
}

export function isLocalhostUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(url.trim());
}

export function buildRelationshipSpaceWhatsAppMessage(input: {
  customerName: string;
  relationshipUrl?: string | null;
  companyName?: string | null;
}): string {
  const firstName = String(input.customerName || 'Customer').trim().split(/\s+/)[0] || 'there';
  const company = String(input.companyName || '').trim();
  const safeUrl = input.relationshipUrl && !isLocalhostUrl(input.relationshipUrl) ? input.relationshipUrl.trim() : null;

  if (safeUrl) {
    const orgPhrase = company ? ` with ${company}` : '';
    return `Hello ${firstName},\n\nYour personal space${orgPhrase} is ready.\n\nYou can view your relevant information and updates here:\n\n${safeUrl}\n\nWe look forward to staying connected with you.`;
  }
  const companySuffix = company ? ` from ${company}` : '';
  return `Hello ${firstName},\n\nReaching out${companySuffix} to share your latest updates. Please let us know how we can help.`;
}
