// Test Group 38: Phase 1 Data Engineering & Security Foundation
// Verifies:
// 1. Dockerfile & .dockerignore production build fixes
// 2. Removal of vulnerable xlsx@0.18.5; ExcelJS + csv-parse streaming, malformed/XXE/ZIP-traversal/row-limit/cancel guards
// 3. Large-file streaming CSV ingestion (30,000 rows)
// 4. DuckDB large-file profiling, tenant-isolated Parquet export/aggregation, cross-tenant & SQL-injection guards
// 5. Fail-closed JWT revocation (HTTP 503 on DB error), bounded rate limiter, HKDF v2 + legacy v1 credential vault compatibility
// 6. Universal core isolation (zero hardcoded NOVA UUID/branding in universal core)

import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { authenticateToken, setRevocationCheckerForTests } from '../server/middleware/auth.ts';
import { getRateLimitStats, rateLimit, resetRateLimitsForTests } from '../server/middleware/security.ts';
import {
  decryptProviderSecret,
  encryptProviderSecret,
  rotateEncryptedSecret,
} from '../server/services/communications/providers/credentialVault.ts';
import { parseTabularBufferAsync } from '../server/services/ingestion/fileParser.ts';
import {
  buildXlsxBufferAsync,
  buildXlsxBufferSync,
  inspectOoxmlZipSafety,
} from '../server/services/ingestion/spreadsheetAdapter.ts';
import {
  aggregateTenantParquetSnapshot,
  deleteTenantParquetSnapshot,
  exportCsvToTenantParquet,
  profileLargeCsvWithDuckDb,
  resolveTenantParquetPath,
} from '../server/services/analytics/duckdbAnalyticsService.ts';
import { getPilotTenantAdapterConfig } from '../server/services/tenant/adapters/pilotTenantAdapter.ts';
import { signUserJwt } from '../server/services/tenant/saasAuthService.ts';

type AssertFn = (condition: boolean, message: string) => void;

function buildRawZipSingleEntry(filename: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(filename, 'utf8');
  const compressed = zlib.deflateRawSync(content);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt16LE(8, 8);
  lh.writeUInt32LE(compressed.length, 18);
  lh.writeUInt32LE(content.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(content.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const cdOffset = lh.length + nameBuf.length + compressed.length;
  const cdSize = cd.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lh, nameBuf, compressed, cd, nameBuf, eocd]);
}

export async function runPhase1FoundationTests(assert: AssertFn): Promise<void> {
  console.log('\n--- TEST GROUP 38: Phase 1 Data Engineering & Security Foundation ---');

  // 1. Dockerfile, .dockerignore & dependency hygiene
  const dockerfile = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
  assert(
    dockerfile.includes('COPY scripts ./scripts') &&
      dockerfile.includes('npm prune --omit=dev') &&
      dockerfile.includes('./node_modules/.bin/tsx'),
    'Dockerfile copies scripts into builder, prunes devDependencies, and uses local tsx binary'
  );
  assert(fs.existsSync(path.resolve(process.cwd(), '.dockerignore')), '.dockerignore exists to keep build context clean');

  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert(!pkg.dependencies?.xlsx && !pkg.devDependencies?.xlsx, 'Vulnerable xlsx@0.18.5 dependency completely removed from package.json');
  assert(
    Boolean(pkg.dependencies?.exceljs && pkg.dependencies?.['csv-parse'] && pkg.dependencies?.['@duckdb/node-api']),
    'MIT-licensed exceljs, csv-parse, and @duckdb/node-api installed in package.json'
  );

  // 2. ExcelJS + csv-parse hardened ingestion & malformed/security workbook guards
  const xlsxBuf = await buildXlsxBufferAsync([
    { name: 'Summary', rows: [['Note']] },
    {
      name: 'Buyers',
      rows: [
        ['Customer Name', 'Email', 'City'],
        ['Anitha Kumar', 'anitha.p1@example.com', 'Chennai'],
        ['Suresh Babu', 'suresh.p1@example.com', 'Coimbatore'],
      ],
    },
  ]);
  const parsedXlsx = await parseTabularBufferAsync(xlsxBuf, 'buyers_phase1.xlsx', { sheetName: 'Buyers' });
  assert(
    parsedXlsx.selectedSheet === 'Buyers' && parsedXlsx.totalRawRows === 2 && parsedXlsx.sheets.length === 2,
    'ExcelJS async parser reads multi-sheet .xlsx accurately'
  );

  // Malformed truncated workbook rejected
  let malformedRejected = false;
  try {
    await parseTabularBufferAsync(Buffer.from('PK\x03\x04corrupted-not-a-valid-zip'), 'broken.xlsx');
  } catch (e: any) {
    malformedRejected = /Malformed workbook/i.test(String(e?.message || ''));
  }
  assert(malformedRejected, 'Malformed/truncated .xlsx workbook is rejected cleanly');

  // ZIP path traversal entry rejected
  let traversalRejected = false;
  try {
    const evilZip = buildRawZipSingleEntry('../evil.xml', Buffer.from('<x/>'));
    inspectOoxmlZipSafety(evilZip);
  } catch (e: any) {
    traversalRejected = /Unsafe workbook archive entry path/i.test(String(e?.message || ''));
  }
  assert(traversalRejected, 'ZIP path-traversal entry (../evil.xml) is blocked by OOXML validator');

  // XXE DOCTYPE/ENTITY payload rejected
  let xxeRejected = false;
  try {
    const xxeZip = buildRawZipSingleEntry(
      'xl/workbook.xml',
      Buffer.from('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>')
    );
    await parseTabularBufferAsync(xxeZip, 'xxe_attack.xlsx');
  } catch (e: any) {
    xxeRejected = /DOCTYPE|ENTITY|Malformed/i.test(String(e?.message || ''));
  }
  assert(xxeRejected, 'XXE DOCTYPE/ENTITY payload inside OOXML XML is rejected');

  // Configurable row limit enforced
  const tenRowsBuf = buildXlsxBufferSync([
    {
      name: 'Sheet1',
      rows: [
        ['Name', 'Email'],
        ...Array.from({ length: 10 }, (_, i) => [`User ${i}`, `u${i}@example.com`]),
      ],
    },
  ]);
  let rowLimitEnforced = false;
  try {
    await parseTabularBufferAsync(tenRowsBuf, 'limit_check.xlsx', { policy: { maxRows: 5 } });
  } catch (e: any) {
    rowLimitEnforced = /exceeding maximum limit of 5 rows/i.test(String(e?.message || ''));
  }
  assert(rowLimitEnforced, 'Configurable tenant/system maxRows policy rejects oversized datasets');

  // AbortSignal cancellation enforced
  const ac = new AbortController();
  ac.abort();
  let cancelEnforced = false;
  try {
    await parseTabularBufferAsync(Buffer.from('Name,Email\nAlice,a@b.com\n'), 'cancel.csv', { signal: ac.signal });
  } catch (e: any) {
    cancelEnforced = /cancelled/i.test(String(e?.message || ''));
  }
  assert(cancelEnforced, 'AbortSignal cancellation aborts streaming CSV parsing cleanly');

  // Large-file streaming CSV test (30,000 rows within configurable policy)
  const largeLines = ['Customer Name,Email,City'];
  for (let i = 0; i < 30_000; i++) {
    largeLines.push(`Buyer ${i},buyer${i}@example.com,Chennai`);
  }
  const largeCsvBuf = Buffer.from(largeLines.join('\n'), 'utf8');
  const parsedLarge = await parseTabularBufferAsync(largeCsvBuf, 'large_30k.csv', {
    policy: { maxRows: 35_000, timeoutMs: 30_000 },
  });
  assert(parsedLarge.totalRawRows === 30_000, `Large-file streaming CSV parsed all 30,000 rows (got ${parsedLarge.totalRawRows})`);

  // 3. DuckDB large-file profiling, tenant-isolated Parquet export & aggregation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viyaan-p1-duck-'));
  const orgP1 = `org-p1-${crypto.randomUUID().slice(0, 8)}`;
  const snapP1 = 'phase1_customers';
  try {
    const csvPath = path.join(tmpDir, 'sample_5k.csv');
    const lines = ['customer_id,city,amount'];
    for (let i = 0; i < 5000; i++) {
      lines.push(`c_${i},${i % 2 === 0 ? 'Chennai' : 'Madurai'},${i % 2 === 0 ? 100 : 200}`);
    }
    fs.writeFileSync(csvPath, lines.join('\n'), 'utf8');

    const prof = await profileLargeCsvWithDuckDb(csvPath);
    assert(prof.rowCount === 5000 && prof.columnCount === 3, `DuckDB profiled 5,000-row CSV accurately (rows=${prof.rowCount}, cols=${prof.columnCount})`);

    const pq = await exportCsvToTenantParquet(orgP1, snapP1, csvPath);
    assert(pq.rowCount === 5000 && pq.sizeBytes > 0 && pq.storageKey.startsWith(`org/${orgP1}/analytics/`), 'DuckDB exported tenant-scoped ZSTD Parquet snapshot');

    const agg = await aggregateTenantParquetSnapshot(orgP1, snapP1, { groupByColumn: 'city', sumColumn: 'amount' });
    const chennai = agg.groups.find(g => g.key === 'Chennai');
    const madurai = agg.groups.find(g => g.key === 'Madurai');
    assert(
      chennai?.rowCount === 2500 && chennai?.totalSum === 250_000 && madurai?.rowCount === 2500 && madurai?.totalSum === 500_000,
      'DuckDB Parquet GROUP BY returns exact row counts and sums'
    );

    // Cross-tenant path traversal & SQL injection rejected
    let pqTraversalBlocked = false;
    try { resolveTenantParquetPath(orgP1, '../../other_org/secret'); } catch { pqTraversalBlocked = true; }
    assert(pqTraversalBlocked, 'DuckDB Parquet path resolver blocks cross-tenant path traversal');

    let pqSqlInjBlocked = false;
    try {
      await aggregateTenantParquetSnapshot(orgP1, snapP1, { groupByColumn: 'city; DROP TABLE x' });
    } catch {
      pqSqlInjBlocked = true;
    }
    assert(pqSqlInjBlocked, 'DuckDB Parquet aggregation rejects non-allowlisted SQL column identifiers');

    const deletedSnap = deleteTenantParquetSnapshot(orgP1, snapP1);
    assert(deletedSnap === true, 'Tenant Parquet analytical snapshot cleaned up cleanly');
  } finally {
    try { fs.rmSync(path.resolve(process.cwd(), 'private_object_storage', 'org', orgP1), { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  // 4. Fail-closed JWT revocation check (HTTP 503 when revocation store errors)
  const app = express();
  app.get('/protected', authenticateToken, (_req, res) => res.json({ ok: true }));
  app.get('/rl', rateLimit('p1_rl_test', 2, 60_000), (_req, res) => res.json({ ok: true }));
  const srv = await new Promise<http.Server>(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (srv.address() as any).port;
    const validToken = signUserJwt(
      { id: 'u1', authSubject: 'u1', username: 'u1', email: 'u1@example.com', displayName: 'U1', emailVerified: true, isActive: true },
      'ADMIN'
    );

    setRevocationCheckerForTests(async () => {
      throw new Error('Simulated PostgreSQL connection loss');
    });
    const failClosedRes = await fetch(`http://127.0.0.1:${port}/protected`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    const failClosedJson: any = await failClosedRes.json();
    assert(
      failClosedRes.status === 503 && failClosedJson.code === 'AUTH_REVOCATION_UNAVAILABLE',
      `JWT revocation verification fails closed with HTTP 503 when store errors (got ${failClosedRes.status})`
    );

    setRevocationCheckerForTests(null);
    const okRes = await fetch(`http://127.0.0.1:${port}/protected`, {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    assert(okRes.status === 200, 'Protected route succeeds once revocation verification recovers');

    resetRateLimitsForTests();
    await fetch(`http://127.0.0.1:${port}/rl`);
    await fetch(`http://127.0.0.1:${port}/rl`);
    const rl3 = await fetch(`http://127.0.0.1:${port}/rl`);
    const rlStats = getRateLimitStats();
    assert(rl3.status === 429 && rlStats.maxBuckets >= 1000 && rlStats.activeBuckets >= 1, 'Hardened rate limiter enforces 429 and bounded bucket tracking');
  } finally {
    setRevocationCheckerForTests(null);
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }

  // 5. Credential Vault HKDF v2 + 100% backward-compatible v1 decryption & rotation
  const prevMaster = process.env.COMM_CREDENTIAL_MASTER_KEY;
  process.env.COMM_CREDENTIAL_MASTER_KEY = 'phase1-test-master-key-32-bytes-minimum!!';
  try {
    const env1 = encryptProviderSecret('super-secret-whatsapp-token-1234');
    const env2 = encryptProviderSecret('super-secret-whatsapp-token-1234');
    assert(
      env1.ciphertext.startsWith('v2:') && env1.ciphertext !== env2.ciphertext,
      'Credential vault v2 uses HKDF-SHA256 with unique random salt/IV per encryption'
    );
    assert(
      decryptProviderSecret(env1.ciphertext, env1.keyId) === 'super-secret-whatsapp-token-1234',
      'Credential vault v2 decrypts accurately'
    );

    // Construct a legacy v1 SHA-256 AES-256-GCM ciphertext and verify backward compatibility
    const legacyKey = crypto.createHash('sha256').update(process.env.COMM_CREDENTIAL_MASTER_KEY, 'utf8').digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
    const enc = Buffer.concat([cipher.update('legacy-v1-smtp-pass', 'utf8'), cipher.final()]);
    const legacyCiphertext = `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
    assert(
      decryptProviderSecret(legacyCiphertext, 'v1') === 'legacy-v1-smtp-pass',
      'Credential vault preserves 100% backward compatibility with existing v1 encrypted credentials'
    );
    const rotated = rotateEncryptedSecret(legacyCiphertext, 'v1');
    assert(
      rotated.ciphertext.startsWith('v2:') && decryptProviderSecret(rotated.ciphertext, rotated.keyId) === 'legacy-v1-smtp-pass',
      'rotateEncryptedSecret safely upgrades legacy v1 credentials to HKDF v2'
    );
  } finally {
    if (prevMaster === undefined) delete process.env.COMM_CREDENTIAL_MASTER_KEY;
    else process.env.COMM_CREDENTIAL_MASTER_KEY = prevMaster;
  }

  // 6. Universal Core Isolation Check
  const retRepoSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/repositories/retentionRepository.ts'), 'utf8');
  const authSvcSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/services/tenant/saasAuthService.ts'), 'utf8');
  assert(
    !retRepoSrc.includes('00000000-0000-4000-8000-000000000001'),
    'retentionRepository.ts contains zero hardcoded NOVA organization UUID'
  );
  assert(
    !authSvcSrc.includes('00000000-0000-4000-8000-000000000001') && !authSvcSrc.includes("'NOVA Life Space'"),
    'saasAuthService.ts delegates pilot tenant metadata to explicit tenant adapter (zero hardcoded NOVA literals)'
  );
  const pilotCfg = getPilotTenantAdapterConfig();
  assert(Boolean(pilotCfg.slug && pilotCfg.displayName && pilotCfg.organizationId), 'Explicit pilotTenantAdapter provides configurable tenant metadata');
}
