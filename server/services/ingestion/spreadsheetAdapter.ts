// Phase 1 Hardened Spreadsheet & Delimited File Adapter
// Replaces vulnerable xlsx@0.18.5 with:
//   - ExcelJS (MIT) streaming WorkbookReader for async .xlsx ingestion
//   - csv-parse (MIT) streaming & sync parsers for .csv / .tsv ingestion
//   - Hardened ZIP/OOXML security scanner (ZIP-bomb, compression ratio, path traversal, XXE, external links)
//   - Pure-TS synchronous OOXML reader/writer (zlib) for backwards-compatible sync callers (seed.ts, legacy excelService.ts)

import { Readable } from 'stream';
import zlib from 'zlib';
import ExcelJS from 'exceljs';
import { parse as parseCsvStream } from 'csv-parse';
import { parse as parseCsvSyncLib } from 'csv-parse/sync';

export interface SpreadsheetSecurityPolicy {
  maxFileBytes: number;
  maxRows: number;
  maxColumns: number;
  maxZipEntries: number;
  maxUncompressedBytes: number;
  maxEntryBytes: number;
  maxCompressionRatio: number;
  timeoutMs: number;
}

export const DEFAULT_SPREADSHEET_POLICY: SpreadsheetSecurityPolicy = {
  maxFileBytes: Number(process.env.INGESTION_MAX_FILE_BYTES || 15 * 1024 * 1024),
  maxRows: Number(process.env.INGESTION_MAX_ROWS || 25_000),
  maxColumns: Number(process.env.INGESTION_MAX_COLUMNS || 150),
  maxZipEntries: 500,
  maxUncompressedBytes: Number(process.env.INGESTION_MAX_UNCOMPRESSED_BYTES || 64 * 1024 * 1024),
  maxEntryBytes: 32 * 1024 * 1024,
  maxCompressionRatio: 100,
  timeoutMs: Number(process.env.INGESTION_PARSE_TIMEOUT_MS || 60_000),
};

export interface ParsedSheetData {
  name: string;
  visibility: 'visible' | 'hidden' | 'veryHidden';
  rows: unknown[][];
  mergedCellCount: number;
  formulaCellCount: number;
  hasExternalLinks: boolean;
}

export interface ParsedWorkbookData {
  sheetNames: string[];
  sheets: Record<string, ParsedSheetData>;
  hasExternalLinks: boolean;
}

interface ZipCentralEntry {
  filename: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  flags: number;
}

const XXE_PATTERN = /<!(?:DOCTYPE|ENTITY)\b/i;

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function indexToColLetters(colIdx: number): string {
  let n = colIdx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Inspects an OOXML (.xlsx) ZIP container's Central Directory before decompression.
 * Blocks malformed ZIPs, encrypted archives, path traversal, ZIP bombs, and excessive entries.
 */
export function inspectOoxmlZipSafety(
  buffer: Buffer,
  policyOverrides: Partial<SpreadsheetSecurityPolicy> = {}
): { entries: Map<string, ZipCentralEntry>; hasExternalLinks: boolean } {
  const policy = { ...DEFAULT_SPREADSHEET_POLICY, ...policyOverrides };
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Malformed workbook: file is truncated or not a valid ZIP/OOXML archive.');
  }
  if (buffer.length > policy.maxFileBytes) {
    throw new Error(`Workbook exceeds maximum allowed size (${Math.round(policy.maxFileBytes / (1024 * 1024))}MB).`);
  }
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error('Malformed workbook: missing ZIP/OOXML signature.');
  }

  // Locate End of Central Directory (EOCD: 0x06054b50) within last 65KB
  const searchStart = Math.max(0, buffer.length - 65557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= searchStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Malformed workbook: ZIP End-of-Central-Directory record not found.');
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > policy.maxZipEntries) {
    throw new Error(`Malformed workbook: ZIP entry count (${totalEntries}) outside safe bounds (1..${policy.maxZipEntries}).`);
  }
  if (cdOffset + cdSize > buffer.length) {
    throw new Error('Malformed workbook: corrupted ZIP central directory offset/size.');
  }

  const entries = new Map<string, ZipCentralEntry>();
  let totalUncompressed = 0;
  let hasExternalLinks = false;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Malformed workbook: invalid ZIP central directory header.');
    }
    const flags = buffer.readUInt16LE(pos + 8);
    if ((flags & 0x01) !== 0) {
      throw new Error('Encrypted/password-protected workbooks are not supported.');
    }
    const compressionMethod = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const filename = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8').replace(/\\/g, '/');
    pos += 46 + nameLen + extraLen + commentLen;

    if (filename.startsWith('/') || filename.includes('\0') || filename.split('/').some(seg => seg === '..')) {
      throw new Error(`Unsafe workbook archive entry path detected: '${filename}'.`);
    }
    if (uncompressedSize > policy.maxEntryBytes) {
      throw new Error(`Workbook entry '${filename}' exceeds safe uncompressed limit (${Math.round(policy.maxEntryBytes / (1024 * 1024))}MB).`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > policy.maxUncompressedBytes) {
      throw new Error(`Workbook decompressed size exceeds safe limit (${Math.round(policy.maxUncompressedBytes / (1024 * 1024))}MB). Possible ZIP bomb.`);
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > policy.maxCompressionRatio && uncompressedSize > 1024 * 1024) {
      throw new Error(`Workbook entry '${filename}' exceeded safe compression ratio (${policy.maxCompressionRatio}:1). Possible ZIP bomb.`);
    }
    if (/^xl\/externalLinks\//i.test(filename)) {
      hasExternalLinks = true;
    }

    entries.set(filename, {
      filename,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      flags,
    });
  }

  if (!entries.has('xl/workbook.xml') && !entries.has('[Content_Types].xml')) {
    throw new Error('Malformed workbook: missing required OOXML workbook structure (xl/workbook.xml).');
  }

  // Enforce XXE protection (reject <!DOCTYPE / <!ENTITY) on core XML entries BEFORE any parser touches the archive
  for (const [name, entry] of entries.entries()) {
    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      readZipEntryBuffer(buffer, entry, Math.min(policy.maxEntryBytes, 16 * 1024 * 1024));
    }
  }

  return { entries, hasExternalLinks };
}

function readZipEntryBuffer(buffer: Buffer, entry: ZipCentralEntry, maxBytes: number): Buffer {
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buffer.length || buffer.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Malformed workbook: invalid local file header for '${entry.filename}'.`);
  }
  const nameLen = buffer.readUInt16LE(lh + 26);
  const extraLen = buffer.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buffer.length) {
    throw new Error(`Malformed workbook: truncated entry data for '${entry.filename}'.`);
  }
  const raw = buffer.subarray(dataStart, dataEnd);

  let out: Buffer;
  if (entry.compressionMethod === 0) {
    out = raw;
  } else if (entry.compressionMethod === 8) {
    out = zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
  } else {
    throw new Error(`Unsupported ZIP compression method (${entry.compressionMethod}) in '${entry.filename}'.`);
  }

  if (entry.filename.endsWith('.xml') || entry.filename.endsWith('.rels')) {
    const head = out.subarray(0, 4096).toString('utf8');
    if (XXE_PATTERN.test(head)) {
      throw new Error(`Security violation: XML DOCTYPE/ENTITY declaration rejected in '${entry.filename}'.`);
    }
  }
  return out;
}

function parseSharedStringsXml(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const inner = m[1];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let combined = '';
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(inner)) !== null) {
      combined += decodeXmlEntities(tm[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function parseWorkbookSheetDefs(workbookXml: string, relsXml: string): Array<{
  name: string;
  target: string;
  visibility: 'visible' | 'hidden' | 'veryHidden';
}> {
  const relMap = new Map<string, string>();
  const relRe = /<Relationship\b([^>]+?)\/?\s*>/g;
  let rm: RegExpExecArray | null;
  while ((rm = relRe.exec(relsXml)) !== null) {
    const attrs = rm[1];
    const idM = /\bId="([^"]+)"/.exec(attrs);
    const targetM = /\bTarget="([^"]+)"/.exec(attrs);
    if (idM && targetM) {
      const cleanTarget = targetM[1].replace(/^\/+/, '').replace(/^\.\.\//, '');
      relMap.set(idM[1], cleanTarget.startsWith('xl/') ? cleanTarget : `xl/${cleanTarget}`);
    }
  }

  const sheets: Array<{ name: string; target: string; visibility: 'visible' | 'hidden' | 'veryHidden' }> = [];
  const sheetRe = /<sheet\b([^>]+?)\/?\s*>/g;
  let sm: RegExpExecArray | null;
  while ((sm = sheetRe.exec(workbookXml)) !== null) {
    const attrs = sm[1];
    const nameM = /\bname="([^"]+)"/.exec(attrs);
    const ridM = /\br:id="([^"]+)"/.exec(attrs);
    const stateM = /\bstate="([^"]+)"/.exec(attrs);
    if (nameM && ridM) {
      const target = relMap.get(ridM[1]);
      if (target) {
        const st = stateM?.[1];
        const visibility = st === 'veryHidden' ? 'veryHidden' : st === 'hidden' ? 'hidden' : 'visible';
        sheets.push({ name: decodeXmlEntities(nameM[1]), target, visibility });
      }
    }
  }
  return sheets;
}

function parseWorksheetXml(
  xml: string,
  sharedStrings: string[],
  policy: SpreadsheetSecurityPolicy
): { rows: unknown[][]; mergedCellCount: number; formulaCellCount: number } {
  const mergedMatch = xml.match(/<mergeCell\b/g);
  const mergedCellCount = mergedMatch ? mergedMatch.length : 0;

  let formulaCellCount = 0;
  const rows: unknown[][] = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;
  let lastRowNum = 0;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowAttrs = rowMatch[1];
    const rowInner = rowMatch[2];
    const rAttr = /\br="(\d+)"/.exec(rowAttrs);
    const rowNum = rAttr ? parseInt(rAttr[1], 10) : lastRowNum + 1;

    if (rowNum > policy.maxRows + 50) {
      throw new Error(`Worksheet exceeds maximum allowed row limit (${policy.maxRows} rows).`);
    }
    // Preserve blank rows between populated rows up to rowNum
    while (rows.length < rowNum - 1) {
      rows.push([]);
    }
    lastRowNum = rowNum;

    const cells: unknown[] = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cMatch: RegExpExecArray | null;
    let nextColIdx = 0;

    while ((cMatch = cellRe.exec(rowInner)) !== null) {
      const cAttrs = cMatch[1];
      const cInner = cMatch[2] || '';
      const refM = /\br="([A-Z]+)\d+"/.exec(cAttrs);
      const colIdx = refM ? colLettersToIndex(refM[1]) : nextColIdx;
      nextColIdx = colIdx + 1;

      if (colIdx >= policy.maxColumns) continue;
      while (cells.length < colIdx) cells.push(null);

      const typeM = /\bt="([^"]+)"/.exec(cAttrs);
      const cellType = typeM ? typeM[1] : 'n';

      if (/<f\b/.test(cInner)) {
        formulaCellCount++;
      }

      let value: unknown = null;
      if (cellType === 'inlineStr') {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let combined = '';
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(cInner)) !== null) {
          combined += decodeXmlEntities(tm[1]);
        }
        value = combined;
      } else {
        const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(cInner);
        if (vM) {
          const rawVal = decodeXmlEntities(vM[1]);
          if (cellType === 's') {
            const sIdx = parseInt(rawVal, 10);
            value = Number.isFinite(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : rawVal;
          } else if (cellType === 'b') {
            value = rawVal === '1' || rawVal.toLowerCase() === 'true';
          } else if (cellType === 'str' || cellType === 'e') {
            value = rawVal;
          } else {
            const num = Number(rawVal);
            value = rawVal.trim() !== '' && Number.isFinite(num) ? num : rawVal;
          }
        }
      }
      cells[colIdx] = value;
    }

    rows.push(cells);
  }

  return { rows, mergedCellCount, formulaCellCount };
}

/**
 * Synchronous hardened OOXML (.xlsx) workbook reader (zero xlsx@0.18.5 dependency).
 * Used by synchronous callers (seed.ts, excelService.ts, workbookIntelligence.ts).
 */
export function readXlsxWorkbookSync(
  buffer: Buffer,
  options: {
    sheetName?: string;
    sheetNamesOnly?: boolean;
    policy?: Partial<SpreadsheetSecurityPolicy>;
  } = {}
): ParsedWorkbookData {
  const policy = { ...DEFAULT_SPREADSHEET_POLICY, ...(options.policy || {}) };
  const { entries, hasExternalLinks } = inspectOoxmlZipSafety(buffer, policy);

  const wbEntry = entries.get('xl/workbook.xml');
  if (!wbEntry) throw new Error('Malformed workbook: missing xl/workbook.xml.');
  const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
  const wbXml = readZipEntryBuffer(buffer, wbEntry, policy.maxEntryBytes).toString('utf8');
  const relsXml = relsEntry ? readZipEntryBuffer(buffer, relsEntry, policy.maxEntryBytes).toString('utf8') : '';

  const defs = parseWorkbookSheetDefs(wbXml, relsXml);
  if (defs.length === 0) {
    throw new Error('Spreadsheet workbook contains no sheets.');
  }
  const validDefs = defs.filter((d): d is NonNullable<typeof d> => Boolean(d && typeof d.name === 'string' && d.name.trim()));
  if (validDefs.length === 0) {
    throw new Error('Spreadsheet workbook contains no readable sheets.');
  }
  const sheetNames = validDefs.map((d, idx) => String(d.name || `Sheet${idx + 1}`));

  if (options.sheetNamesOnly) {
    return { sheetNames, sheets: {}, hasExternalLinks };
  }

  let sharedStrings: string[] = [];
  const ssEntry = entries.get('xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = readZipEntryBuffer(buffer, ssEntry, policy.maxEntryBytes).toString('utf8');
    sharedStrings = parseSharedStringsXml(ssXml);
  }

  const sheets: Record<string, ParsedSheetData> = {};
  const targetDefs = options.sheetName ? validDefs.filter(d => d.name === options.sheetName) : validDefs;
  const defsToRead = targetDefs.length > 0 ? targetDefs : [validDefs[0]];

  for (const def of defsToRead) {
    if (!def?.name) continue;
    const entry = entries.get(def.target);
    if (!entry) continue;
    const sheetXml = readZipEntryBuffer(buffer, entry, policy.maxEntryBytes).toString('utf8');
    const parsed = parseWorksheetXml(sheetXml, sharedStrings, policy);
    sheets[def.name] = {
      name: def.name,
      visibility: def.visibility,
      rows: parsed.rows,
      mergedCellCount: parsed.mergedCellCount,
      formulaCellCount: parsed.formulaCellCount,
      hasExternalLinks,
    };
  }

  return { sheetNames, sheets, hasExternalLinks };
}

function normalizeExcelJsCellValue(val: unknown): { value: unknown; isFormula: boolean } {
  if (val === null || val === undefined) return { value: null, isFormula: false };
  if (val instanceof Date) {
    // Convert Date to Excel serial or ISO string consistently
    return { value: val.toISOString().slice(0, 10), isFormula: false };
  }
  if (typeof val === 'object') {
    const obj = val as Record<string, any>;
    // Formula cell: NEVER execute; read cached result only
    if ('formula' in obj || 'sharedFormula' in obj) {
      const res = obj.result;
      if (res && typeof res === 'object' && 'error' in res) return { value: null, isFormula: true };
      return { value: res instanceof Date ? res.toISOString().slice(0, 10) : (res ?? null), isFormula: true };
    }
    if ('richText' in obj && Array.isArray(obj.richText)) {
      return { value: obj.richText.map((r: any) => String(r?.text || '')).join(''), isFormula: false };
    }
    if ('text' in obj && 'hyperlink' in obj) {
      // Strip hyperlink target to prevent external link injection; keep visible text
      return { value: String(obj.text ?? ''), isFormula: false };
    }
    if ('error' in obj) {
      return { value: null, isFormula: false };
    }
  }
  return { value: val, isFormula: false };
}

/**
 * Memory-bounded streaming .xlsx parser powered by ExcelJS WorkbookReader.
 * Enforces ZIP safety, row/column limits, timeoutMs, and AbortSignal cancellation.
 */
export async function readXlsxStreamAsync(
  buffer: Buffer,
  options: {
    sheetName?: string;
    policy?: Partial<SpreadsheetSecurityPolicy>;
    signal?: AbortSignal;
  } = {}
): Promise<ParsedWorkbookData> {
  const policy = { ...DEFAULT_SPREADSHEET_POLICY, ...(options.policy || {}) };
  const startedAt = Date.now();
  const { hasExternalLinks } = inspectOoxmlZipSafety(buffer, policy);

  if (options.signal?.aborted) {
    throw new Error('Workbook parsing cancelled by caller.');
  }

  // For larger workbooks (>2MB), use ExcelJS streaming WorkbookReader for memory-bounded row iteration
  if (buffer.length > 2 * 1024 * 1024) {
    const stream = Readable.from([buffer]);
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(stream, {
      sharedStrings: 'cache',
      hyperlinks: 'ignore',
      styles: 'ignore',
      worksheets: 'emit',
    });

    const sheetNames: string[] = [];
    const sheets: Record<string, ParsedSheetData> = {};

    for await (const worksheetReader of reader) {
      if (options.signal?.aborted) throw new Error('Workbook parsing cancelled by caller.');
      if (Date.now() - startedAt > policy.timeoutMs) {
        throw new Error(`Workbook parsing exceeded timeout (${policy.timeoutMs}ms).`);
      }

      const wsName = String((worksheetReader as any).name || `Sheet${sheetNames.length + 1}`);
      sheetNames.push(wsName);

      if (options.sheetName && options.sheetName !== wsName) {
        if (typeof (worksheetReader as any).skip === 'function') {
          (worksheetReader as any).skip();
        } else {
          for await (const _row of worksheetReader) {
            if (options.signal?.aborted) throw new Error('Workbook parsing cancelled by caller.');
          }
        }
        continue;
      }

      const rows: unknown[][] = [];
      let formulaCellCount = 0;

      for await (const row of worksheetReader) {
        if (options.signal?.aborted) throw new Error('Workbook parsing cancelled by caller.');
        if (Date.now() - startedAt > policy.timeoutMs) {
          throw new Error(`Workbook parsing exceeded timeout (${policy.timeoutMs}ms).`);
        }

        const rowNum = Number(row.number || rows.length + 1);
        if (rowNum > policy.maxRows + 50) {
          throw new Error(`Dataset contains more than maximum allowed limit (${policy.maxRows} rows).`);
        }
        while (rows.length < rowNum - 1) rows.push([]);

        const rawVals = Array.isArray(row.values) ? row.values.slice(1) : [];
        const limitCols = Math.min(rawVals.length, policy.maxColumns);
        const normalizedRow: unknown[] = new Array(limitCols);
        for (let c = 0; c < limitCols; c++) {
          const norm = normalizeExcelJsCellValue(rawVals[c]);
          if (norm.isFormula) formulaCellCount++;
          normalizedRow[c] = norm.value;
        }
        rows.push(normalizedRow);
      }

      sheets[wsName] = {
        name: wsName,
        visibility: 'visible',
        rows,
        mergedCellCount: 0,
        formulaCellCount,
        hasExternalLinks,
      };
    }

    if (sheetNames.length > 0 && (!options.sheetName || sheets[options.sheetName])) {
      return { sheetNames, sheets, hasExternalLinks };
    }
  }

  // Standard ExcelJS Workbook loader (reliable multi-sheet names, visibility, merges & formula metadata)
  const wb = new ExcelJS.Workbook();
  let excelJsLoaded = false;
  try {
    await wb.xlsx.load(buffer as any);
    excelJsLoaded = true;
  } catch {
    excelJsLoaded = false;
  }

  const validWorksheets = excelJsLoaded
    ? (wb.worksheets || []).filter((w): w is ExcelJS.Worksheet => Boolean(w && typeof w === 'object'))
    : [];

  // Fallback to deterministic OOXML XML reader if ExcelJS returned empty/sparse worksheets
  if (validWorksheets.length === 0) {
    return readXlsxWorkbookSync(buffer, { sheetName: options.sheetName, policy });
  }

  const sheetNames = validWorksheets.map((w, idx) => String(w?.name || `Sheet${idx + 1}`));
  const sheets: Record<string, ParsedSheetData> = {};
  const targetWorksheets = options.sheetName
    ? validWorksheets.filter((w, idx) => String(w?.name || `Sheet${idx + 1}`) === options.sheetName)
    : validWorksheets;
  const toRead = targetWorksheets.length > 0 ? targetWorksheets : [validWorksheets[0]];

  for (let wsIdx = 0; wsIdx < toRead.length; wsIdx++) {
    const ws = toRead[wsIdx];
    if (!ws) continue;
    const wsName = String(ws.name || `Sheet${wsIdx + 1}`);
    if (options.signal?.aborted) throw new Error('Workbook parsing cancelled by caller.');
    if (Date.now() - startedAt > policy.timeoutMs) {
      throw new Error(`Workbook parsing exceeded timeout (${policy.timeoutMs}ms).`);
    }

    const rows: unknown[][] = [];
    let formulaCellCount = 0;
    const totalRows = ws.rowCount || 0;
    if (totalRows > policy.maxRows + 50) {
      throw new Error(`Dataset contains ${totalRows} rows, exceeding maximum limit of ${policy.maxRows} rows.`);
    }

    for (let r = 1; r <= totalRows; r++) {
      if ((r & 511) === 0) {
        if (options.signal?.aborted) throw new Error('Workbook parsing cancelled by caller.');
        if (Date.now() - startedAt > policy.timeoutMs) {
          throw new Error(`Workbook parsing exceeded timeout (${policy.timeoutMs}ms).`);
        }
      }
      const row = ws.getRow(r);
      const rawVals = Array.isArray(row.values) ? row.values.slice(1) : [];
      const limitCols = Math.min(rawVals.length, policy.maxColumns);
      const normalizedRow: unknown[] = new Array(limitCols);
      for (let c = 0; c < limitCols; c++) {
        const norm = normalizeExcelJsCellValue(rawVals[c]);
        if (norm.isFormula) formulaCellCount++;
        normalizedRow[c] = norm.value;
      }
      rows.push(normalizedRow);
    }

    const state = (ws as any).state;
    const visibility: 'visible' | 'hidden' | 'veryHidden' =
      state === 'veryHidden' ? 'veryHidden' : state === 'hidden' ? 'hidden' : 'visible';

    sheets[wsName] = {
      name: wsName,
      visibility,
      rows,
      mergedCellCount: Object.keys((ws as any)._merges || {}).length,
      formulaCellCount,
      hasExternalLinks,
    };
  }

  return { sheetNames, sheets, hasExternalLinks };
}

/**
 * Streaming CSV/TSV parser powered by csv-parse (MIT).
 * Enforces configurable maxRows, timeoutMs, and AbortSignal cancellation.
 */
export async function parseCsvStreamAsync(
  text: string,
  delimiter: string,
  options: {
    policy?: Partial<SpreadsheetSecurityPolicy>;
    signal?: AbortSignal;
  } = {}
): Promise<{ rows: unknown[][]; unclosedQuoteRowIndices: number[] }> {
  const policy = { ...DEFAULT_SPREADSHEET_POLICY, ...(options.policy || {}) };
  const startedAt = Date.now();
  const rows: unknown[][] = [];
  const unclosedQuoteRowIndices: number[] = [];

  const parser = parseCsvStream({
    delimiter,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    bom: true,
  });

  const inputStream = Readable.from([text]);
  inputStream.pipe(parser);

  try {
    for await (const record of parser) {
      if (options.signal?.aborted) {
        parser.destroy();
        throw new Error('CSV parsing cancelled by caller.');
      }
      if (Date.now() - startedAt > policy.timeoutMs) {
        parser.destroy();
        throw new Error(`CSV parsing exceeded timeout (${policy.timeoutMs}ms).`);
      }
      rows.push(Array.isArray(record) ? record : [record]);
      if (rows.length > policy.maxRows + 25) {
        parser.destroy();
        throw new Error(`Dataset exceeds maximum row safeguard (${policy.maxRows} rows).`);
      }
    }
  } catch (err: any) {
    if (String(err?.code || '').includes('CSV_QUOTE_NOT_CLOSED')) {
      unclosedQuoteRowIndices.push(rows.length + 1);
    } else {
      throw err;
    }
  }

  return { rows, unclosedQuoteRowIndices };
}

/**
 * Synchronous CSV/TSV parser powered by csv-parse/sync (MIT).
 */
export function parseCsvSync(
  text: string,
  delimiter: string,
  policyOverrides: Partial<SpreadsheetSecurityPolicy> = {}
): { rows: unknown[][]; unclosedQuoteRowIndices: number[] } {
  const policy = { ...DEFAULT_SPREADSHEET_POLICY, ...policyOverrides };
  const unclosedQuoteRowIndices: number[] = [];
  let rows: unknown[][] = [];

  try {
    rows = parseCsvSyncLib(text, {
      delimiter,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: false,
      bom: true,
      to_line: policy.maxRows + 30,
    }) as unknown[][];
  } catch (err: any) {
    if (String(err?.code || '').includes('CSV_QUOTE_NOT_CLOSED') || String(err?.message || '').toLowerCase().includes('quote')) {
      // Fallback: strip trailing unclosed quote and record malformed row index
      unclosedQuoteRowIndices.push(text.split(/\r\n|\n|\r/).length);
      rows = parseCsvSyncLib(`${text}"`, {
        delimiter,
        relax_column_count: true,
        relax_quotes: true,
        skip_empty_lines: false,
        bom: true,
        to_line: policy.maxRows + 30,
      }) as unknown[][];
    } else {
      throw err;
    }
  }

  if (rows.length > policy.maxRows + 25) {
    throw new Error(`Dataset exceeds maximum row safeguard (${policy.maxRows} rows).`);
  }

  return { rows, unclosedQuoteRowIndices };
}

/**
 * Builds a standards-compliant .xlsx Buffer using ExcelJS (async).
 */
export async function buildXlsxBufferAsync(
  sheets: Array<{ name: string; rows: unknown[][] }>
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name || 'Sheet1');
    for (const r of s.rows) {
      ws.addRow(r as any[]);
    }
  }
  const ab = await wb.xlsx.writeBuffer();
  return Buffer.from(ab as ArrayBuffer);
}

/**
 * Builds a minimal, valid OOXML (.xlsx) Buffer synchronously using Node zlib (for sync test helpers).
 */
export function buildXlsxBufferSync(
  sheets: Array<{ name: string; rows: unknown[][]; hidden?: boolean; merges?: string[]; formulas?: Record<string, string> }>
): Buffer {
  const safeSheets = sheets.length > 0 ? sheets : [{ name: 'Sheet1', rows: [] }];
  const zipEntries: Array<{ name: string; data: Buffer }> = [];

  const contentTypeOverrides = safeSheets
    .map((_, idx) => `<Override PartName="/xl/worksheets/sheet${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('');

  zipEntries.push({
    name: '[Content_Types].xml',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        contentTypeOverrides +
        `</Types>`,
      'utf8'
    ),
  });

  zipEntries.push({
    name: '_rels/.rels',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
        `</Relationships>`,
      'utf8'
    ),
  });

  const sheetTags = safeSheets
    .map((s, idx) => {
      const stateAttr = s.hidden ? ` state="hidden"` : '';
      return `<sheet name="${escapeXml(s.name || `Sheet${idx + 1}`)}" sheetId="${idx + 1}"${stateAttr} r:id="rId${idx + 1}"/>`;
    })
    .join('');

  zipEntries.push({
    name: 'xl/workbook.xml',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
        `<sheets>${sheetTags}</sheets></workbook>`,
      'utf8'
    ),
  });

  const relTags = safeSheets
    .map(
      (_, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${idx + 1}.xml"/>`
    )
    .join('');

  zipEntries.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relTags}</Relationships>`,
      'utf8'
    ),
  });

  safeSheets.forEach((s, idx) => {
    const rowXml = s.rows
      .map((row, rIdx) => {
        const rNum = rIdx + 1;
        const cellsXml = (row || [])
          .map((cell, cIdx) => {
            if (cell === null || cell === undefined) return '';
            const ref = `${indexToColLetters(cIdx)}${rNum}`;
            const fExpr = s.formulas?.[ref];
            const fTag = fExpr ? `<f>${escapeXml(fExpr)}</f>` : '';
            if (typeof cell === 'number' && Number.isFinite(cell)) {
              return `<c r="${ref}">${fTag}<v>${cell}</v></c>`;
            }
            if (typeof cell === 'boolean') {
              return `<c r="${ref}" t="b">${fTag}<v>${cell ? 1 : 0}</v></c>`;
            }
            if (fTag) {
              return `<c r="${ref}" t="str">${fTag}<v>${escapeXml(String(cell))}</v></c>`;
            }
            return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(cell))}</t></is></c>`;
          })
          .join('');
        return `<row r="${rNum}">${cellsXml}</row>`;
      })
      .join('');

    const mergeXml =
      s.merges && s.merges.length > 0
        ? `<mergeCells count="${s.merges.length}">${s.merges.map(ref => `<mergeCell ref="${escapeXml(ref)}"/>`).join('')}</mergeCells>`
        : '';

    zipEntries.push({
      name: `xl/worksheets/sheet${idx + 1}.xml`,
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData>${mergeXml}</worksheet>`,
        'utf8'
      ),
    });
  });

  return createZipBuffer(zipEntries);
}

// CRC-32 table for standards-compliant ZIP creation
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const compressed = zlib.deflateRawSync(e.data);
    const checksum = crc32(e.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(e.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt16LE(0, 8);
    cdHeader.writeUInt16LE(8, 10);
    cdHeader.writeUInt16LE(0, 12);
    cdHeader.writeUInt16LE(0, 14);
    cdHeader.writeUInt32LE(checksum, 16);
    cdHeader.writeUInt32LE(compressed.length, 20);
    cdHeader.writeUInt32LE(e.data.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt16LE(0, 30);
    cdHeader.writeUInt16LE(0, 32);
    cdHeader.writeUInt16LE(0, 34);
    cdHeader.writeUInt16LE(0, 36);
    cdHeader.writeUInt32LE(0, 38);
    cdHeader.writeUInt32LE(offset, 42);

    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const cdBuffer = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuffer, eocd]);
}
