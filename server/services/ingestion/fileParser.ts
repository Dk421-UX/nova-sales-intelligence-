import crypto from 'crypto';
import path from 'path';
import * as xlsx from 'xlsx';
import { CANONICAL_FIELDS } from './canonicalSchema.ts';
import { normalizeHeader } from './normalizer.ts';
import { ParsedTabularFile } from './types.ts';
import { MAX_INGESTION_FILE_BYTES } from '../storage/objectStorage.ts';

export const MAX_INGESTION_ROWS = 25000;
export const MAX_INGESTION_COLUMNS = 150;

const ZIP_MAGIC = [0x50, 0x4b]; // PK
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0]; // .xls compound document
const MZ_EXE_MAGIC = [0x4d, 0x5a]; // Windows PE
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46]; // ELF
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46]; // %PDF

const ALL_SYNONYM_SET = new Set(
  Object.values(CANONICAL_FIELDS).flatMap(field => field.synonyms.map(s => normalizeHeader(s)))
);

function startsWithBytes(buf: Buffer, prefix: number[]): boolean {
  if (buf.length < prefix.length) return false;
  return prefix.every((b, idx) => buf[idx] === b);
}

export function detectFileFormatFromContent(buffer: Buffer, originalFilename: string): 'xlsx' | 'xls' | 'csv' {
  if (!buffer || buffer.length === 0) {
    throw new Error('Uploaded file is empty (0 bytes).');
  }
  if (buffer.length > MAX_INGESTION_FILE_BYTES) {
    throw new Error(`File exceeds maximum supported limit of ${Math.round(MAX_INGESTION_FILE_BYTES / (1024 * 1024))}MB.`);
  }

  // Block dangerous binaries disguised under spreadsheet extensions
  if (startsWithBytes(buffer, MZ_EXE_MAGIC) || startsWithBytes(buffer, ELF_MAGIC) || startsWithBytes(buffer, PDF_MAGIC)) {
    throw new Error('Rejected unsafe or unsupported binary content disguised as a tabular file.');
  }

  const ext = path.extname(String(originalFilename || '')).toLowerCase();
  const isZip = startsWithBytes(buffer, ZIP_MAGIC);
  const isOle2 = startsWithBytes(buffer, OLE2_MAGIC);

  if (ext === '.xlsx') {
    if (!isZip) {
      throw new Error('Invalid .xlsx file: ZIP/OOXML container signature not detected.');
    }
    return 'xlsx';
  }

  if (ext === '.xls') {
    if (!isOle2 && !isZip) {
      const head = buffer.subarray(0, 256).toString('utf-8').trimStart().toLowerCase();
      if (!head.startsWith('<?xml') && !head.startsWith('<workbook')) {
        throw new Error('Invalid .xls file: expected OLE2 binary workbook or SpreadsheetML content.');
      }
    }
    return 'xls';
  }

  if (ext === '.csv' || ext === '.tsv') {
    if (isZip || isOle2) {
      throw new Error(`Invalid ${ext} file: binary Excel container uploaded with ${ext} extension.`);
    }
    const sample = buffer.subarray(0, 1024);
    const hasUtf16Bom = (sample[0] === 0xff && sample[1] === 0xfe) || (sample[0] === 0xfe && sample[1] === 0xff);
    if (!hasUtf16Bom && sample.includes(0x00)) {
      throw new Error(`Invalid ${ext} file: binary NUL bytes detected.`);
    }
    const headLower = sample.toString('utf-8').trimStart().toLowerCase();
    if (headLower.startsWith('<!doctype html') || headLower.startsWith('<html') || headLower.startsWith('<script')) {
      throw new Error(`Invalid ${ext} file: HTML or script payload detected instead of delimited text.`);
    }
    return 'csv';
  }

  throw new Error('Unsupported file extension. Only .xlsx, .xls, .csv, and .tsv files are permitted.');
}

function decodeTextBuffer(buffer: Buffer): { text: string; encoding: string } {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: buffer.subarray(3).toString('utf-8'), encoding: 'utf-8-bom' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { text: buffer.subarray(2).toString('utf16le'), encoding: 'utf-16le' };
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2);
    for (let i = 2; i + 1 < buffer.length; i += 2) {
      swapped[i - 2] = buffer[i + 1];
      swapped[i - 1] = buffer[i];
    }
    return { text: swapped.toString('utf16le'), encoding: 'utf-16be' };
  }
  const utf8Text = buffer.toString('utf-8');
  if (utf8Text.includes('\uFFFD')) {
    return { text: buffer.toString('latin1'), encoding: 'latin1' };
  }
  return { text: utf8Text, encoding: 'utf-8' };
}

export function detectCsvDelimiter(sampleText: string): string {
  const candidates = [',', ';', '\t', '|'];
  const lines = sampleText.split(/\r\n|\n|\r/).filter(l => l.trim().length > 0).slice(0, 12);
  if (lines.length === 0) return ',';

  let bestDelimiter = ',';
  let bestScore = -1;

  for (const delim of candidates) {
    const counts: number[] = [];
    for (const line of lines) {
      let inQuotes = false;
      let count = 0;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (!inQuotes && ch === delim) {
          count++;
        }
      }
      counts.push(count);
    }
    const nonZero = counts.filter(c => c > 0);
    if (nonZero.length === 0) continue;
    const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
    const variance = counts.reduce((acc, c) => acc + Math.pow(c - avg, 2), 0) / counts.length;
    const score = avg * 10 - variance;
    if (score > bestScore) {
      bestScore = score;
      bestDelimiter = delim;
    }
  }

  return bestDelimiter;
}

function parseCsvRows(text: string, delimiter: string): { rows: unknown[][]; unclosedQuoteRowIndices: number[] } {
  const rows: unknown[][] = [];
  const unclosedQuoteRowIndices: number[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length > MAX_INGESTION_ROWS + 25) {
        throw new Error(`Dataset exceeds maximum row safeguard (${MAX_INGESTION_ROWS} rows).`);
      }
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length > MAX_INGESTION_ROWS + 25) {
        throw new Error(`Dataset exceeds maximum row safeguard (${MAX_INGESTION_ROWS} rows).`);
      }
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    unclosedQuoteRowIndices.push(rows.length + 1);
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return { rows, unclosedQuoteRowIndices };
}

export function detectUniversalHeaderRowIndex(matrix: unknown[][]): number {
  const limit = Math.min(matrix.length, 15);
  let bestIdx = 0;
  let bestScore = -Infinity;

  for (let r = 0; r < limit; r++) {
    const row = matrix[r];
    if (!Array.isArray(row)) continue;
    const nonEmpty = row.filter(c => c !== null && c !== undefined && String(c).trim() !== '');
    if (nonEmpty.length === 0) continue;
    if (nonEmpty.length === 1 && r < limit - 1) continue; // Likely report title banner

    let score = 0;
    let stringCells = 0;
    let synonymHits = 0;
    const seenCols = new Set<string>();

    for (const cell of nonEmpty) {
      const normalized = normalizeHeader(cell);
      if (!normalized) continue;
      seenCols.add(normalized);
      if (typeof cell === 'string' && !/^\d+(\.\d+)?$/.test(cell.trim())) {
        stringCells++;
      }
      if (ALL_SYNONYM_SET.has(normalized)) {
        synonymHits++;
        score += 25;
      } else {
        for (const syn of ALL_SYNONYM_SET) {
          if (normalized.includes(syn) || syn.includes(normalized)) {
            score += 8;
            break;
          }
        }
      }
    }

    score += seenCols.size * 3 + stringCells * 2;
    if (synonymHits === 0 && nonEmpty.length <= 2) {
      score -= 10;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIdx = r;
    }
  }

  return bestIdx;
}

export function listWorkbookSheets(buffer: Buffer, originalFilename: string): { format: 'xlsx' | 'xls' | 'csv'; sheets: string[] } {
  const format = detectFileFormatFromContent(buffer, originalFilename);
  if (format === 'csv') {
    return { format, sheets: ['CSV'] };
  }
  const wb = xlsx.read(buffer, { type: 'buffer', bookSheets: true });
  if (!wb.SheetNames || wb.SheetNames.length === 0) {
    throw new Error('Spreadsheet workbook contains no sheets.');
  }
  return { format, sheets: wb.SheetNames };
}

export function parseTabularBuffer(
  buffer: Buffer,
  originalFilename: string,
  options: { sheetName?: string; headerRowIndex?: number } = {}
): ParsedTabularFile {
  const format = detectFileFormatFromContent(buffer, originalFilename);
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

  let sheets: string[];
  let selectedSheet: string;
  let matrix: unknown[][];
  let encoding = 'binary-ooxml';
  let delimiter: string | undefined;

  let unclosedQuoteRowIndices: number[] = [];

  if (format === 'csv') {
    const decoded = decodeTextBuffer(buffer);
    encoding = decoded.encoding;
    const ext = path.extname(String(originalFilename || '')).toLowerCase();
    delimiter = ext === '.tsv' ? '\t' : detectCsvDelimiter(decoded.text.slice(0, 8192));
    const parsedCsv = parseCsvRows(decoded.text, delimiter);
    matrix = parsedCsv.rows;
    unclosedQuoteRowIndices = parsedCsv.unclosedQuoteRowIndices;
    sheets = [ext === '.tsv' ? 'TSV' : 'CSV'];
    selectedSheet = sheets[0];
  } else {
    encoding = format === 'xlsx' ? 'ooxml-xlsx' : 'ole2-xls';
    const wb = xlsx.read(buffer, { type: 'buffer', cellDates: false });
    if (!wb.SheetNames || wb.SheetNames.length === 0) {
      throw new Error('Spreadsheet workbook contains no sheets.');
    }
    sheets = wb.SheetNames;
    selectedSheet = options.sheetName && wb.Sheets[options.sheetName] ? options.sheetName : wb.SheetNames[0];
    const sheet = wb.Sheets[selectedSheet];
    if (!sheet) {
      throw new Error(`Sheet '${selectedSheet}' could not be read.`);
    }
    matrix = xlsx.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, blankrows: true });
  }

  // Trim trailing empty rows
  while (
    matrix.length > 0 &&
    matrix[matrix.length - 1].every(c => c === null || c === undefined || String(c).trim() === '')
  ) {
    matrix.pop();
  }

  if (matrix.length < 2) {
    throw new Error('File must include a header row and at least one data row.');
  }

  const headerRowIndex =
    typeof options.headerRowIndex === 'number' && options.headerRowIndex >= 0 && options.headerRowIndex < matrix.length
      ? options.headerRowIndex
      : detectUniversalHeaderRowIndex(matrix);

  const rawHeaderRow = matrix[headerRowIndex] || [];
  if (rawHeaderRow.length > MAX_INGESTION_COLUMNS) {
    throw new Error(`Dataset has ${rawHeaderRow.length} columns, exceeding maximum allowed (${MAX_INGESTION_COLUMNS}).`);
  }

  // Determine active (non-completely-empty) column indices
  const maxColCount = Math.min(
    MAX_INGESTION_COLUMNS,
    matrix.reduce((max, r) => Math.max(max, Array.isArray(r) ? r.length : 0), rawHeaderRow.length)
  );

  const activeColIndices: number[] = [];
  for (let c = 0; c < maxColCount; c++) {
    const headerVal = rawHeaderRow[c];
    const hasHeader = headerVal !== null && headerVal !== undefined && String(headerVal).trim() !== '';
    if (hasHeader) {
      activeColIndices.push(c);
      continue;
    }
    const sampleLimit = Math.min(matrix.length, headerRowIndex + 25);
    let hasData = false;
    for (let r = headerRowIndex + 1; r < sampleLimit; r++) {
      const cell = matrix[r]?.[c];
      if (cell !== null && cell !== undefined && String(cell).trim() !== '') {
        hasData = true;
        break;
      }
    }
    if (hasData) activeColIndices.push(c);
  }

  if (activeColIndices.length === 0) {
    throw new Error('No populated columns detected in selected sheet.');
  }

  const seenHeaderCounts = new Map<string, number>();
  const rawHeaders: string[] = [];
  const normalizedHeaders: string[] = [];

  for (const colIdx of activeColIndices) {
    const rawCell = rawHeaderRow[colIdx];
    const baseName = rawCell !== null && rawCell !== undefined && String(rawCell).trim() !== ''
      ? String(rawCell).replace(/[\r\n\t]+/g, ' ').trim()
      : `Column_${colIdx + 1}`;
    const count = (seenHeaderCounts.get(baseName) || 0) + 1;
    seenHeaderCounts.set(baseName, count);
    const uniqueName = count > 1 ? `${baseName} (${count})` : baseName;
    rawHeaders.push(uniqueName);
    normalizedHeaders.push(normalizeHeader(uniqueName));
  }

  const dataRowCount = matrix.length - (headerRowIndex + 1);
  if (dataRowCount > MAX_INGESTION_ROWS) {
    throw new Error(`Dataset contains ${dataRowCount} rows, exceeding maximum limit of ${MAX_INGESTION_ROWS} rows.`);
  }

  const unclosedSet = new Set(unclosedQuoteRowIndices);
  const malformedRows: Array<{ rowIndex: number; columnCount: number; expectedColumnCount: number; reason: string }> = [];
  const rows: Array<{ rowIndex: number; values: unknown[]; rawObject: Record<string, unknown> }> = [];
  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const rowArr = Array.isArray(matrix[r]) ? matrix[r] : [];
    const oneBasedRow = r + 1;
    const isNonEmpty = rowArr.some(c => c !== null && c !== undefined && String(c).trim() !== '');
    if (format === 'csv' && isNonEmpty && rowArr.length !== rawHeaderRow.length) {
      malformedRows.push({
        rowIndex: oneBasedRow,
        columnCount: rowArr.length,
        expectedColumnCount: rawHeaderRow.length,
        reason: rowArr.length < rawHeaderRow.length
          ? `Row has fewer columns (${rowArr.length}) than header (${rawHeaderRow.length}); missing trailing cells padded with null.`
          : `Row has more columns (${rowArr.length}) than header (${rawHeaderRow.length}); extra trailing cells beyond mapped columns were ignored.`,
      });
    }
    if (unclosedSet.has(oneBasedRow)) {
      malformedRows.push({
        rowIndex: oneBasedRow,
        columnCount: rowArr.length,
        expectedColumnCount: rawHeaderRow.length,
        reason: 'Unclosed quotation mark detected at end of delimited file.',
      });
    }
    const values = activeColIndices.map(colIdx => (colIdx < rowArr.length ? rowArr[colIdx] ?? null : null));
    const rawObject: Record<string, unknown> = {};
    for (let i = 0; i < rawHeaders.length; i++) {
      rawObject[rawHeaders[i]] = values[i];
    }
    rows.push({
      rowIndex: oneBasedRow, // 1-based spreadsheet row number
      values,
      rawObject,
    });
  }

  return {
    format,
    encoding,
    delimiter,
    sha256,
    sizeBytes: buffer.length,
    sheets,
    selectedSheet,
    headerRowIndex,
    rawHeaders,
    normalizedHeaders,
    totalRawRows: rows.length,
    rows,
    malformedRows: malformedRows.length > 0 ? malformedRows : undefined,
  };
}
