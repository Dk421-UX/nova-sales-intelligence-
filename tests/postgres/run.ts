import fs from 'fs/promises'; import os from 'os'; import path from 'path';
import { closePostgresPool, getPostgresHealth, isPostgresEnabled, migrationStatus, runMigrations, verifyMigrations, withPostgresTransaction } from '../../server/db/postgres/index.ts';

async function run() {
  if (!isPostgresEnabled() || !process.env.POSTGRES_TEST_DATABASE_URL) {
    console.log('SKIPPED: PostgreSQL integration tests require POSTGRES_ENABLED=true and an isolated POSTGRES_TEST_DATABASE_URL. No database was contacted.');
    return;
  }
  if (process.env.DATABASE_URL !== process.env.POSTGRES_TEST_DATABASE_URL) throw new Error('DATABASE_URL must exactly equal POSTGRES_TEST_DATABASE_URL for destructive integration tests.');
  const target = new URL(process.env.POSTGRES_TEST_DATABASE_URL);
  const localHost = ['localhost', '127.0.0.1', '::1'].includes(target.hostname);
  const testNamed = /(^|[_-])(test|testing|ci)([_-]|$)/i.test(target.pathname);
  if (!localHost && process.env.POSTGRES_TEST_ALLOW_REMOTE !== 'true') throw new Error('Refusing remote PostgreSQL integration tests without POSTGRES_TEST_ALLOW_REMOTE=true.');
  if (!testNamed) throw new Error('Refusing PostgreSQL integration tests unless the database name is explicitly test-designated.');
  const health = await getPostgresHealth(); if (!health.healthy) throw new Error(`PostgreSQL health check failed: ${health.error || 'unknown error'}`);
  await runMigrations(); await verifyMigrations(); await withPostgresTransaction({ readOnly: true, isolationLevel: 'REPEATABLE READ' }, async tx => { const result = await tx.query<{ value: number; isolation: string }>('SELECT 1 AS value, current_setting(\'transaction_isolation\') AS isolation'); if (result.rows[0]?.value !== 1 || result.rows[0]?.isolation !== 'repeatable read') throw new Error('Read-only transaction/isolation verification failed.'); });
  await withPostgresTransaction({}, async tx => { await tx.query('CREATE TEMP TABLE stage_3_3_commit_test (id integer)'); await tx.query('INSERT INTO stage_3_3_commit_test VALUES (1)'); const result = await tx.query<{ count: string }>('SELECT count(*) FROM stage_3_3_commit_test'); if (result.rows[0]?.count !== '1') throw new Error('Transaction commit verification failed.'); });
  let rollbackVerified = false; try { await withPostgresTransaction({}, async tx => { await tx.query('CREATE TEMP TABLE stage_3_3_rollback_test (id integer)'); throw new Error('intentional rollback'); }); } catch (error) { rollbackVerified = error instanceof Error && error.message === 'intentional rollback'; } if (!rollbackVerified) throw new Error('Transaction rollback verification failed.');
  const failingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-pg-migration-failure-')); await fs.writeFile(path.join(failingDir, '9999_failure.sql'), 'SELECT invalid_sql_for_stage_3_3;'); let migrationFailed = false; try { await runMigrations(failingDir); } catch { migrationFailed = true; } finally { await fs.rm(failingDir, { recursive: true, force: true }); } if (!migrationFailed) throw new Error('Migration failure handling verification failed.');
  const status = await migrationStatus(); if (!status.every(item => item.checksumMatches)) throw new Error('Migration checksum verification failed.');
  await closePostgresPool(); console.log('PASS: PostgreSQL connectivity, pool lifecycle, commit/rollback, isolation, migration execution/failure handling, tracking and checksum verification.');
}
run().catch(async error => { console.error('PostgreSQL integration test failed:', error instanceof Error ? error.message : 'unknown error'); try { await closePostgresPool(); } finally { process.exitCode = 1; } });
