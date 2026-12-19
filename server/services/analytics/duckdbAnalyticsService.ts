// Phase 1 — Embedded DuckDB (@duckdb/node-api, MIT) Columnar Analytics & Parquet Service
// Architectural Guarantees:
// 1. PostgreSQL remains the SOLE authoritative transactional source of truth.
// 2. DuckDB runs strictly in-process (:memory:) for large-file profiling, columnar aggregations,
//    and reusable tenant-isolated Parquet snapshots stored in private_object_storage/.
// 3. Every Parquet path is strictly scoped to org/<safeOrgId>/analytics/<safeName>.parquet
//    with canonical boundary enforcement (cross-tenant access is rejected).
// 4. Zero arbitrary SQL execution — all identifiers are strictly allowlisted/quoted.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { DuckDBInstance } from '@duckdb/node-api';
import { TenantDomainError } from '../tenant/types.ts';

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]{1,100}$/;

function sanitizeSegment(raw: string, label: string): string {
  const clean = String(raw || '').trim();
  if (!SAFE_SEGMENT_RE.test(clean) || clean.includes('..')) {
    throw new TenantDomainError(400, 'INVALID_ANALYTICS_IDENTIFIER', `Invalid ${label}.`);
  }
  return clean;
}

function quoteIdent(ident: string): string {
  const clean = String(ident || '').trim();
  if (!SAFE_IDENT_RE.test(clean)) {
    throw new TenantDomainError(400, 'INVALID_COLUMN_IDENTIFIER', `Unsupported column identifier '${clean}'.`);
  }
  return `"${clean}"`;
}

function escapeSqlLiteral(val: string): string {
  return `'${String(val).replace(/'/g, "''")}'`;
}

function getAnalyticsStorageRoot(): string {
  return path.resolve(process.cwd(), 'private_object_storage');
}

export function resolveTenantParquetPath(organizationId: string, snapshotName: string): {
  storageKey: string;
  absolutePath: string;
} {
  const safeOrg = sanitizeSegment(organizationId, 'organizationId');
  const rawName = sanitizeSegment(snapshotName.replace(/\.parquet$/i, ''), 'snapshotName');
  const storageKey = `org/${safeOrg}/analytics/${rawName}.parquet`;
  const root = getAnalyticsStorageRoot();
  const orgRoot = path.resolve(root, 'org', safeOrg, 'analytics');
  const absolutePath = path.resolve(orgRoot, `${rawName}.parquet`);

  if (!absolutePath.startsWith(orgRoot + path.sep)) {
    throw new TenantDomainError(403, 'CROSS_TENANT_ANALYTICS_PATH', 'Cross-tenant analytical artifact access denied.');
  }
  return { storageKey, absolutePath };
}

export interface DuckDbColumnProfile {
  columnName: string;
  duckdbType: string;
  nullCount: number;
  distinctCount: number;
  minValue: string | null;
  maxValue: string | null;
}

export interface DuckDbLargeFileProfile {
  rowCount: number;
  columnCount: number;
  columns: DuckDbColumnProfile[];
  durationMs: number;
}

async function withDuckDb<T>(fn: (conn: Awaited<ReturnType<DuckDBInstance['connect']>>) => Promise<T>): Promise<T> {
  const instance = await DuckDBInstance.create(':memory:');
  const conn = await instance.connect();
  try {
    // Cap in-process memory & threads so analytics never starve the transactional Node/Express event loop
    await conn.run(`SET memory_limit = '${process.env.DUCKDB_MEMORY_LIMIT || '256MB'}'`);
    await conn.run(`SET threads = ${Math.max(1, Math.min(4, Number(process.env.DUCKDB_THREADS || 2)))}`);
    return await fn(conn);
  } finally {
    try { conn.closeSync(); } catch {}
    try { instance.closeSync(); } catch {}
  }
}

/**
 * Profiles a large CSV/TSV file directly via DuckDB's parallel C++ CSV reader without loading
 * all rows into Node.js V8 heap.
 */
export async function profileLargeCsvWithDuckDb(csvFilePath: string): Promise<DuckDbLargeFileProfile> {
  const startedAt = Date.now();
  const absPath = path.resolve(csvFilePath);
  if (!fs.existsSync(absPath)) {
    throw new TenantDomainError(404, 'FILE_NOT_FOUND', 'CSV file not found for DuckDB profiling.');
  }

  return withDuckDb(async conn => {
    const fileLit = escapeSqlLiteral(absPath.replace(/\\/g, '/'));
    const descReader = await conn.runAndReadAll(
      `DESCRIBE SELECT * FROM read_csv_auto(${fileLit}, ignore_errors=true, sample_size=20480)`
    );
    const schemaRows = descReader.getRowObjectsJson() as Array<{ column_name: string; column_type: string }>;

    const countReader = await conn.runAndReadAll(
      `SELECT COUNT(*)::BIGINT AS total_rows FROM read_csv_auto(${fileLit}, ignore_errors=true, sample_size=20480)`
    );
    const rowCount = Number((countReader.getRowObjectsJson()[0] as any)?.total_rows || 0);

    // Single columnar scan computing null_count, distinct_count, min & max for up to 64 columns
    const columns: DuckDbColumnProfile[] = [];
    const targetCols = schemaRows.slice(0, 64);
    if (targetCols.length > 0) {
      const exprs = targetCols.map((col, idx) => {
        const q = `"${String(col.column_name).replace(/"/g, '""')}"`;
        return [
          `COUNT(*) FILTER (WHERE ${q} IS NULL)::BIGINT AS n_${idx}`,
          `APPROX_COUNT_DISTINCT(${q})::BIGINT AS d_${idx}`,
          `CAST(MIN(${q}) AS VARCHAR) AS mn_${idx}`,
          `CAST(MAX(${q}) AS VARCHAR) AS mx_${idx}`,
        ].join(', ');
      });
      const statsReader = await conn.runAndReadAll(
        `SELECT ${exprs.join(', ')} FROM read_csv_auto(${fileLit}, ignore_errors=true, sample_size=20480)`
      );
      const statsRow = (statsReader.getRowObjectsJson()[0] || {}) as Record<string, any>;
      targetCols.forEach((col, idx) => {
        columns.push({
          columnName: col.column_name,
          duckdbType: col.column_type,
          nullCount: Number(statsRow[`n_${idx}`] || 0),
          distinctCount: Number(statsRow[`d_${idx}`] || 0),
          minValue: statsRow[`mn_${idx}`] ?? null,
          maxValue: statsRow[`mx_${idx}`] ?? null,
        });
      });
    }

    return {
      rowCount,
      columnCount: schemaRows.length,
      columns,
      durationMs: Date.now() - startedAt,
    };
  });
}

/**
 * Exports a CSV file into a private, ZSTD-compressed, tenant-isolated Parquet analytical snapshot.
 */
export async function exportCsvToTenantParquet(
  organizationId: string,
  snapshotName: string,
  csvFilePath: string
): Promise<{ storageKey: string; sizeBytes: number; rowCount: number; durationMs: number }> {
  const startedAt = Date.now();
  const { storageKey, absolutePath } = resolveTenantParquetPath(organizationId, snapshotName);
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true });

  const inLit = escapeSqlLiteral(path.resolve(csvFilePath).replace(/\\/g, '/'));
  const outLit = escapeSqlLiteral(absolutePath.replace(/\\/g, '/'));

  const rowCount = await withDuckDb(async conn => {
    await conn.run(
      `COPY (SELECT * FROM read_csv_auto(${inLit}, ignore_errors=true)) TO ${outLit} (FORMAT PARQUET, COMPRESSION ZSTD)`
    );
    const cnt = await conn.runAndReadAll(`SELECT COUNT(*)::BIGINT AS c FROM read_parquet(${outLit})`);
    return Number((cnt.getRowObjectsJson()[0] as any)?.c || 0);
  });

  const sizeBytes = fs.existsSync(absolutePath) ? fs.statSync(absolutePath).size : 0;
  return { storageKey, sizeBytes, rowCount, durationMs: Date.now() - startedAt };
}

/**
 * Executes a safe, allowlisted columnar GROUP BY aggregation directly against a tenant's Parquet snapshot.
 */
export async function aggregateTenantParquetSnapshot(
  organizationId: string,
  snapshotName: string,
  options: {
    groupByColumn: string;
    sumColumn?: string;
    limit?: number;
  }
): Promise<{
  groups: Array<{ key: string | null; rowCount: number; totalSum: number | null; avgValue: number | null }>;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const { absolutePath } = resolveTenantParquetPath(organizationId, snapshotName);
  if (!fs.existsSync(absolutePath)) {
    throw new TenantDomainError(404, 'SNAPSHOT_NOT_FOUND', `Analytical snapshot '${snapshotName}' not found for organization.`);
  }

  const pqLit = escapeSqlLiteral(absolutePath.replace(/\\/g, '/'));
  const grpCol = quoteIdent(options.groupByColumn);
  const sumExpr = options.sumColumn
    ? `SUM(TRY_CAST(${quoteIdent(options.sumColumn)} AS DOUBLE)) AS total_sum, AVG(TRY_CAST(${quoteIdent(options.sumColumn)} AS DOUBLE)) AS avg_val`
    : `NULL::DOUBLE AS total_sum, NULL::DOUBLE AS avg_val`;
  const lim = Math.max(1, Math.min(500, Number(options.limit || 100)));

  return withDuckDb(async conn => {
    const reader = await conn.runAndReadAll(
      `SELECT CAST(${grpCol} AS VARCHAR) AS grp_key, COUNT(*)::BIGINT AS row_count, ${sumExpr}
       FROM read_parquet(${pqLit})
       GROUP BY 1
       ORDER BY row_count DESC
       LIMIT ${lim}`
    );
    const rows = reader.getRowObjectsJson() as Array<Record<string, any>>;
    return {
      groups: rows.map(r => ({
        key: r.grp_key ?? null,
        rowCount: Number(r.row_count || 0),
        totalSum: r.total_sum === null || r.total_sum === undefined ? null : Number(r.total_sum),
        avgValue: r.avg_val === null || r.avg_val === undefined ? null : Number(r.avg_val),
      })),
      durationMs: Date.now() - startedAt,
    };
  });
}

export function deleteTenantParquetSnapshot(organizationId: string, snapshotName: string): boolean {
  const { absolutePath } = resolveTenantParquetPath(organizationId, snapshotName);
  if (!fs.existsSync(absolutePath)) return false;
  fs.unlinkSync(absolutePath);
  return true;
}

/**
 * Apples-to-apples benchmark comparing DuckDB columnar Parquet aggregation + profiling
 * against in-memory Node.js JS aggregation on a synthetic N-row customer/purchase dataset.
 */
export async function benchmarkDuckDbVsJsAggregation(rowCount = 50_000): Promise<{
  rowCount: number;
  csvSizeBytes: number;
  parquetSizeBytes: number;
  compressionRatio: number;
  duckdbProfileMs: number;
  duckdbParquetExportMs: number;
  duckdbGroupByMs: number;
  jsParseAndGroupByMs: number;
  groupsMatched: boolean;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viyaan-duckdb-bench-'));
  const csvPath = path.join(tmpDir, 'bench_customers.csv');
  const benchOrg = `bench-${Date.now()}`;
  const snapName = 'bench_snapshot';

  const cities = ['Chennai', 'Coimbatore', 'Madurai', 'Salem', 'Trichy', 'Bengaluru', 'Hyderabad'];
  const stages = ['NEW_CUSTOMER', 'ENQUIRED', 'PURCHASED', 'REPEAT_CUSTOMER', 'INACTIVE'];

  try {
    const lines = ['customer_id,city,lifecycle_stage,purchase_amount'];
    for (let i = 0; i < rowCount; i++) {
      const city = cities[i % cities.length];
      const stage = stages[i % stages.length];
      const amount = 500000 + ((i * 17389) % 4500000);
      lines.push(`cust_${i},${city},${stage},${amount}`);
    }
    const csvText = lines.join('\n');
    fs.writeFileSync(csvPath, csvText, 'utf8');
    const csvSizeBytes = Buffer.byteLength(csvText, 'utf8');

    // 1. DuckDB large-file profiling
    const prof = await profileLargeCsvWithDuckDb(csvPath);

    // 2. DuckDB Parquet export
    const exp = await exportCsvToTenantParquet(benchOrg, snapName, csvPath);

    // 3. DuckDB Parquet GROUP BY
    const duckAgg = await aggregateTenantParquetSnapshot(benchOrg, snapName, {
      groupByColumn: 'city',
      sumColumn: 'purchase_amount',
    });

    // 4. Baseline JS in-memory CSV parse + GROUP BY (representing current unifiedAnalyticsService pattern)
    const jsStart = Date.now();
    const rawLines = fs.readFileSync(csvPath, 'utf8').split('\n');
    const jsMap = new Map<string, { count: number; sum: number }>();
    for (let i = 1; i < rawLines.length; i++) {
      const parts = rawLines[i].split(',');
      if (parts.length < 4) continue;
      const city = parts[1];
      const amt = Number(parts[3]);
      const cur = jsMap.get(city) || { count: 0, sum: 0 };
      cur.count += 1;
      cur.sum += amt;
      jsMap.set(city, cur);
    }
    const jsParseAndGroupByMs = Date.now() - jsStart;

    const groupsMatched =
      duckAgg.groups.length === jsMap.size &&
      duckAgg.groups.every(g => {
        const jsRec = jsMap.get(String(g.key));
        return jsRec && jsRec.count === g.rowCount && Math.abs(jsRec.sum - Number(g.totalSum || 0)) < 1;
      });

    return {
      rowCount,
      csvSizeBytes,
      parquetSizeBytes: exp.sizeBytes,
      compressionRatio: exp.sizeBytes > 0 ? Number((csvSizeBytes / exp.sizeBytes).toFixed(2)) : 0,
      duckdbProfileMs: prof.durationMs,
      duckdbParquetExportMs: exp.durationMs,
      duckdbGroupByMs: duckAgg.durationMs,
      jsParseAndGroupByMs,
      groupsMatched,
    };
  } finally {
    try { deleteTenantParquetSnapshot(benchOrg, snapName); } catch {}
    try { fs.rmSync(path.resolve(getAnalyticsStorageRoot(), 'org', benchOrg), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}
