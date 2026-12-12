import { NormalizedFieldResult } from './types.ts';

const EMPTY_STRINGS = new Set(['', 'na', 'n/a', 'null', 'none', 'nil', '-', '--', 'tbd', 'unknown']);

export function isEmptyCellValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') {
    return EMPTY_STRINGS.has(value.trim().toLowerCase());
  }
  return false;
}

export function normalizeWhitespace(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).normalize('NFC').replace(/[\u00A0\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

export function normalizeHeader(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .normalize('NFC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
}

export function neutralizeFormulaInjection(value: string): string {
  const trimmed = value.trim();
  if (/^[=+\-@\t\r]/.test(trimmed)) {
    return trimmed.replace(/^[=+\-@\t\r]+/, '').trim();
  }
  return trimmed;
}

export function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  // Protect Excel / LibreOffice consumers from CSV formula injection
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function maskSensitiveValue(value: unknown, sensitive = false): string {
  if (value === null || value === undefined) return '';
  const text = normalizeWhitespace(value);
  if (!text) return '';
  if (!sensitive) {
    return text.length > 48 ? `${text.slice(0, 45)}...` : text;
  }
  if (text.includes('@')) {
    const [local, domain] = text.split('@');
    const prefix = local.slice(0, 2);
    return `${prefix}***@${domain || '***'}`;
  }
  const digits = text.replace(/\D/g, '');
  if (digits.length >= 6) {
    return `***${digits.slice(-4)}`;
  }
  if (text.length <= 3) return '***';
  return `${text.slice(0, 2)}***${text.slice(-1)}`;
}

export function normalizeStringField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  const cleaned = neutralizeFormulaInjection(normalizeWhitespace(raw));
  if (!cleaned) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  return { raw, normalized: cleaned, status: 'OK' };
}

export function normalizeEmailField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  const cleaned = neutralizeFormulaInjection(normalizeWhitespace(raw)).toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  if (!emailRegex.test(cleaned)) {
    return { raw, normalized: null, status: 'INVALID', error: 'Invalid email address format.' };
  }
  return { raw, normalized: cleaned, status: 'OK' };
}

export function normalizePhoneField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  const rawStr = normalizeWhitespace(raw);
  if (/[a-zA-Z]{2,}/.test(rawStr) && !/^tel:/i.test(rawStr)) {
    return { raw, normalized: null, status: 'INVALID', error: 'Phone number contains alphabetic characters.' };
  }
  const hasPlus = rawStr.startsWith('+');
  let digits = rawStr.replace(/\D/g, '');
  // Trim leading 00 international prefix if present
  if (!hasPlus && digits.startsWith('00') && digits.length >= 12) {
    digits = digits.slice(2);
  }
  // Indian 11-digit mobile starting with leading 0 -> 10 digits
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length < 7 || digits.length > 15) {
    return { raw, normalized: null, status: 'INVALID', error: `Phone number must have 7-15 digits (got ${digits.length}).` };
  }
  // Canonicalize 10-digit Indian numbers or +E.164 international format
  if (digits.length === 10 && /^[6-9]/.test(digits) && !hasPlus) {
    return { raw, normalized: `+91${digits}`, status: 'OK' };
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return { raw, normalized: `+${digits}`, status: 'OK' };
  }
  return { raw, normalized: `+${digits}`, status: 'OK' };
}

export function normalizeNumberField(raw: unknown): NormalizedFieldResult<number> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { raw, normalized: null, status: 'INVALID', error: 'Value is not a finite number.' };
    }
    return { raw, normalized: raw, status: 'OK' };
  }
  const text = normalizeWhitespace(raw)
    .replace(/,/g, '')
    .replace(/\b(sq\.?\s*ft\.?|sqft|sft|floors?|units?)\b/gi, '')
    .trim();
  if (!/^[-+]?\d+(\.\d+)?$/.test(text)) {
    return { raw, normalized: null, status: 'INVALID', error: 'Value is not a valid number.' };
  }
  const num = Number(text);
  if (!Number.isFinite(num)) {
    return { raw, normalized: null, status: 'INVALID', error: 'Numeric overflow or invalid number.' };
  }
  return { raw, normalized: num, status: 'OK' };
}

export function normalizeCurrencyField(raw: unknown): NormalizedFieldResult<number> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      return { raw, normalized: null, status: 'INVALID', error: 'Currency amount must be a non-negative finite number.' };
    }
    return { raw, normalized: Number(raw.toFixed(2)), status: 'OK' };
  }
  let text = normalizeWhitespace(raw)
    .replace(/[₹$€£]/g, '')
    .replace(/\b(rs\.?|inr|usd)\b/gi, '')
    .replace(/,/g, '')
    .trim();

  let multiplier = 1;
  if (/\b(cr|crore|crores)\b/i.test(text) || /^[\d.]+\s*cr$/i.test(text)) {
    multiplier = 10_000_000;
    text = text.replace(/\b(cr|crore|crores)\b|cr$/gi, '').trim();
  } else if (/\b(l|lac|lacs|lakh|lakhs)\b/i.test(text) || /^[\d.]+\s*l$/i.test(text)) {
    multiplier = 100_000;
    text = text.replace(/\b(l|lac|lacs|lakh|lakhs)\b|l$/gi, '').trim();
  } else if (/\b(k)\b/i.test(text) || /^[\d.]+\s*k$/i.test(text)) {
    multiplier = 1_000;
    text = text.replace(/\bk$/gi, '').trim();
  }

  if (!/^[-+]?\d+(\.\d+)?$/.test(text)) {
    return { raw, normalized: null, status: 'INVALID', error: 'Invalid monetary amount format.' };
  }
  const amount = Number(text) * multiplier;
  if (!Number.isFinite(amount) || amount < 0) {
    return { raw, normalized: null, status: 'INVALID', error: 'Currency amount must be non-negative.' };
  }
  return { raw, normalized: Number(amount.toFixed(2)), status: 'OK' };
}

export function normalizeDateField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }

  // Excel serial date (between 1950 and 2100)
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 18264 && raw <= 73050) {
      const utcDays = Math.floor(raw - 25569);
      const dt = new Date(utcDays * 86400 * 1000);
      if (!Number.isNaN(dt.getTime())) {
        return { raw, normalized: dt.toISOString().slice(0, 10), status: 'OK' };
      }
    }
    return { raw, normalized: null, status: 'INVALID', error: 'Numeric value is out of supported Excel date range.' };
  }

  const text = normalizeWhitespace(raw);
  // ISO YYYY-MM-DD (or YYYY/MM/DD)
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/.exec(text);
  if (isoMatch) {
    const [, yStr, mStr, dStr] = isoMatch;
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d) {
      return { raw, normalized: `${yStr.padStart(4, '0')}-${mStr.padStart(2, '0')}-${dStr.padStart(2, '0')}`, status: 'OK' };
    }
    return { raw, normalized: null, status: 'INVALID', error: 'Calendar date does not exist.' };
  }

  // DD-MM-YYYY or DD/MM/YYYY
  const dmyMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(text);
  if (dmyMatch) {
    const first = Number(dmyMatch[1]);
    const second = Number(dmyMatch[2]);
    const y = Number(dmyMatch[3]);
    let day = first;
    let month = second;
    let warning: string | undefined;
    if (month > 12 && day <= 12) {
      // Unambiguous US MM/DD/YYYY fallback
      month = first;
      day = second;
      warning = 'Interpreted numeric date using MM/DD/YYYY order because second component exceeded 12.';
    }
    const dt = new Date(Date.UTC(y, month - 1, day));
    if (month >= 1 && month <= 12 && dt.getUTCFullYear() === y && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day) {
      return {
        raw,
        normalized: `${String(y).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        status: 'OK',
        warning,
      };
    }
    return { raw, normalized: null, status: 'INVALID', error: 'Calendar date is invalid.' };
  }

  // Fallback textual month names e.g. "12 Jan 2026"
  if (/[a-zA-Z]{3}/.test(text)) {
    const parsed = Date.parse(text);
    if (!Number.isNaN(parsed)) {
      const dt = new Date(parsed);
      return { raw, normalized: dt.toISOString().slice(0, 10), status: 'OK' };
    }
  }

  return { raw, normalized: null, status: 'INVALID', error: 'Unrecognized date format. Expected YYYY-MM-DD or DD/MM/YYYY.' };
}

export function normalizeBooleanField(raw: unknown): NormalizedFieldResult<boolean> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  if (typeof raw === 'boolean') return { raw, normalized: raw, status: 'OK' };
  const text = normalizeWhitespace(raw).toLowerCase();
  if (['true', 'yes', 'y', '1', 'active'].includes(text)) return { raw, normalized: true, status: 'OK' };
  if (['false', 'no', 'n', '0', 'inactive'].includes(text)) return { raw, normalized: false, status: 'OK' };
  return { raw, normalized: null, status: 'INVALID', error: 'Invalid boolean value.' };
}

const STATUS_SYNONYM_MAP: Record<string, string> = {
  avail: 'AVAILABLE',
  available: 'AVAILABLE',
  open: 'AVAILABLE',
  unsold: 'AVAILABLE',
  vacant: 'AVAILABLE',
  booked: 'BOOKED',
  allotted: 'BOOKED',
  sold: 'SOLD',
  closed: 'CLOSED',
  registered: 'REGISTERED',
  reg: 'REGISTERED',
  reserved: 'RESERVED',
  hold: 'RESERVED',
  blocked: 'BLOCKED',
  new: 'NEW',
  contacted: 'CONTACTED',
  active: 'ACTIVE',
  completed: 'COMPLETED',
  comingsoon: 'COMING_SOON',
};

export function normalizeStatusField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  const cleaned = normalizeWhitespace(raw).toUpperCase().replace(/[\s-]+/g, '_');
  const compact = cleaned.replace(/[^A-Z]/g, '').toLowerCase();
  const mapped = STATUS_SYNONYM_MAP[compact] || cleaned;
  return { raw, normalized: mapped, status: 'OK' };
}

export function normalizeFacingField(raw: unknown): NormalizedFieldResult<string> {
  if (isEmptyCellValue(raw)) {
    return { raw, normalized: null, status: 'EMPTY' };
  }
  const rawClean = normalizeWhitespace(raw);
  const compact = rawClean.toLowerCase().replace(/[^a-z]/g, '');
  const map: Record<string, string> = {
    n: 'North', north: 'North',
    s: 'South', south: 'South',
    e: 'East', east: 'East',
    w: 'West', west: 'West',
    ne: 'North-East', northeast: 'North-East',
    nw: 'North-West', northwest: 'North-West',
    se: 'South-East', southeast: 'South-East',
    sw: 'South-West', southwest: 'South-West',
  };
  return { raw, normalized: map[compact] || rawClean, status: 'OK' };
}

export function normalizeNameField(raw: unknown): NormalizedFieldResult<string> {
  const base = normalizeStringField(raw);
  if (base.status !== 'OK' || !base.normalized) return base;
  const cleaned = base.normalized
    .replace(/\s*[,;]+\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return { raw, normalized: null, status: 'EMPTY' };
  // Preserve hex hashes / codes / mixed-case business names, only title-case all-lowercase or all-uppercase multi-letter human names
  const isHexLike = /^[0-9a-f]{16,}$/i.test(cleaned);
  if (!isHexLike && (cleaned === cleaned.toLowerCase() || cleaned === cleaned.toUpperCase()) && /[a-z]/i.test(cleaned)) {
    const titleCased = cleaned
      .toLowerCase()
      .replace(/(^|\s|[-.])([a-z])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`);
    return { raw, normalized: titleCased, status: 'OK' };
  }
  return { raw, normalized: cleaned, status: 'OK' };
}

export function normalizeAddressField(raw: unknown): NormalizedFieldResult<string> {
  const base = normalizeStringField(raw);
  if (base.status !== 'OK' || !base.normalized) return base;
  const cleaned = base.normalized
    .replace(/\s*,\s*/g, ', ')
    .replace(/,{2,}/g, ',')
    .replace(/^,\s*|,\s*$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return { raw, normalized: null, status: 'EMPTY' };
  return { raw, normalized: cleaned, status: 'OK' };
}
