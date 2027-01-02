import fs from 'fs/promises'; import os from 'os'; import path from 'path'; import { fileURLToPath } from 'url';
import { config } from '../../server/config.ts';
import { closePostgresPool, getPostgresHealth, isPostgresEnabled, migrationStatus, postgresPoolStats, resetPostgresPoolForTests, runMigrations, verifyMigrations, withPostgresTransaction } from '../../server/db/postgres/index.ts';
import { runStage35Tests } from './stage35Tests.ts';
import { runStage36Tests } from './stage36Tests.ts';
import { runStage37RlsTests } from './stage37RlsTests.ts';
import { runStage38MigrationTests } from './stage38MigrationTests.ts';
import { runStage41IngestionTests } from './stage41IngestionTests.ts';
import { runStage42PgTests } from './stage42PgTests.ts';
import { runStage43PgTests } from './stage43PgTests.ts';
import { runStage44PgTests } from './stage44PgTests.ts';
import { runStage4546PgTests } from './stage4546PgTests.ts';
import { runStage47PgTests } from './stage47PgTests.ts';
import { runStage5CommPgTests } from './stage5CommPgTests.ts';
import { runStage52PgTests } from './stage52PgTests.ts';
import { runStage53PgTests } from './stage53PgTests.ts';
import { runStage54PgTests } from './stage54PgTests.ts';
import { runStage55PgTests } from './stage55PgTests.ts';
import { runStage56PgTests } from './stage56PgTests.ts';
import { runStage57PgTests } from './stage57PgTests.ts';
import { runViyaanConnectPhase2PgTests } from './viyaanConnectPhase2PgTests.ts';
import { runImportManagerPgTests } from './importManagerPgTests.ts';
import { runOptionBViyaanConnectPgTests } from './optionBViyaanConnectPgTests.ts';
import { runPhase40HardeningPgTests } from './phase40HardeningPgTests.ts';
import { runStage3bAnd3cdePgTests } from './stage3bAnd3cdePgTests.ts';
import { runNotificationReliabilityPgTests } from './notificationReliabilityPgTests.ts';
import { runPhase4SecurityPgTests } from './phase4SecurityPgTests.ts';
import { runPhase6CommunicationScalePgTests } from './phase6CommunicationScalePgTests.ts';
import { runPhase7DataManagementPgTests } from './phase7DataManagementPgTests.ts';
import { runUltimateCommunicationPgTests } from './ultimateCommunicationPgTests.ts';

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
  await runMigrations(); await runMigrations(); await verifyMigrations(); await withPostgresTransaction({ readOnly: true, isolationLevel: 'REPEATABLE READ' }, async tx => { const result = await tx.query<{ value: number; isolation: string }>('SELECT 1 AS value, current_setting(\'transaction_isolation\') AS isolation'); if (result.rows[0]?.value !== 1 || result.rows[0]?.isolation !== 'repeatable read') throw new Error('Transaction isolation verification failed.'); let rejected = false; try { await tx.query('CREATE TEMP TABLE stage_3_4_read_only_write_test (id integer)'); } catch (error: any) { rejected = error?.code === '25006'; } if (!rejected) throw new Error('Read-only transaction accepted a write.'); });
  await withPostgresTransaction({}, async tx => { await tx.query('CREATE TEMP TABLE stage_3_3_commit_test (id integer)'); await tx.query('INSERT INTO stage_3_3_commit_test VALUES (1)'); const result = await tx.query<{ count: string }>('SELECT count(*) FROM stage_3_3_commit_test'); if (result.rows[0]?.count !== '1') throw new Error('Transaction commit verification failed.'); });
  let rollbackVerified = false; try { await withPostgresTransaction({}, async tx => { await tx.query('CREATE TEMP TABLE stage_3_3_rollback_test (id integer)'); throw new Error('intentional rollback'); }); } catch (error) { rollbackVerified = error instanceof Error && error.message === 'intentional rollback'; } if (!rollbackVerified) throw new Error('Transaction rollback verification failed.');
  const failingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-pg-migration-failure-')); await fs.writeFile(path.join(failingDir, '9999_failure.sql'), 'SELECT invalid_sql_for_stage_3_4;'); let migrationFailed = false; try { await runMigrations(failingDir); } catch { migrationFailed = true; } const failedStatus = await migrationStatus(failingDir); await fs.rm(failingDir, { recursive: true, force: true }); if (!migrationFailed || failedStatus[0]?.applied) throw new Error('Failed migration was not rolled back without tracking.');
  const checksumDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-pg-migration-checksum-')); const baselineMigration = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../server/db/postgres/migrations/0001_postgres_infrastructure_only.sql'); const checksumMigration = path.join(checksumDir, '0001_postgres_infrastructure_only.sql'); await fs.copyFile(baselineMigration, checksumMigration); await verifyMigrations(checksumDir); await fs.writeFile(checksumMigration, 'SELECT 2;'); let checksumDetected = false; try { await verifyMigrations(checksumDir); } catch { checksumDetected = true; } await fs.rm(checksumDir, { recursive: true, force: true }); if (!checksumDetected) throw new Error('Historical migration checksum mismatch was not detected.');
  await Promise.all([runMigrations(), runMigrations()]);
  const savedAppUrl = process.env.DATABASE_APP_URL;
  const savedConfigAppUrl = config.postgres.appDatabaseUrl;
  const savedEnforce = process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;
  const savedConfigEnforce = config.postgres.enforceRestrictedRole;
  // Legacy stage suites (3.8-3E) perform synthetic teardown via withPostgresTransaction() on immutable tables (e.g. audit_logs);
  // Stage 3.7 RLS tests and Notification Reliability / Migration 0044 FCM tests enforce restricted nova_app (NOBYPASSRLS).
  delete process.env.DATABASE_APP_URL;
  config.postgres.appDatabaseUrl = '';
  process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = 'false';
  config.postgres.enforceRestrictedRole = false;
  await resetPostgresPoolForTests();
  try {
    await runStage35Tests();
    await runStage36Tests();
    await runStage37RlsTests();
    await runStage38MigrationTests();
    await runStage41IngestionTests();
    await runStage42PgTests();
    await runStage43PgTests();
    await runStage44PgTests();
    await runStage4546PgTests();
    await runStage47PgTests();
    await runStage5CommPgTests();
    await runStage52PgTests();
    await runStage53PgTests();
    await runStage54PgTests();
    await runStage55PgTests();
    await runStage56PgTests();
    await runStage57PgTests();
    await runViyaanConnectPhase2PgTests();
    await runImportManagerPgTests();
    await runOptionBViyaanConnectPgTests();
    await runPhase40HardeningPgTests();
    await runStage3bAnd3cdePgTests();
  } finally {
    if (savedAppUrl !== undefined) process.env.DATABASE_APP_URL = savedAppUrl;
    else delete process.env.DATABASE_APP_URL;
    config.postgres.appDatabaseUrl = savedConfigAppUrl;
    if (savedEnforce !== undefined) process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE = savedEnforce;
    else delete process.env.POSTGRES_ENFORCE_RESTRICTED_ROLE;
    config.postgres.enforceRestrictedRole = savedConfigEnforce;
    if (savedAppUrl) {
      const { getMigrationPool } = await import('../../server/db/postgres/index.ts');
      const migPool = getMigrationPool();
      try {
        const appPass = decodeURIComponent(new URL(savedAppUrl).password).replace(/'/g, "''");
        if (appPass) await migPool.query(`ALTER ROLE nova_app WITH LOGIN PASSWORD '${appPass}'`);
        if (process.env.DATABASE_WORKER_URL) {
          const wPass = decodeURIComponent(new URL(process.env.DATABASE_WORKER_URL).password).replace(/'/g, "''");
          if (wPass) await migPool.query(`ALTER ROLE nova_worker WITH LOGIN PASSWORD '${wPass}'`);
        }
      } catch {}
    }
    await resetPostgresPoolForTests();
  }
  await runNotificationReliabilityPgTests();
  await runPhase4SecurityPgTests();
  await runPhase6CommunicationScalePgTests();
  await runPhase7DataManagementPgTests();
  await runUltimateCommunicationPgTests();
  const postRlsHealth = await getPostgresHealth(); if (!postRlsHealth.healthy) throw new Error('Post-RLS health check failed.');
  const status = await migrationStatus(); if (!status.every(item => item.checksumMatches)) throw new Error('Migration checksum verification failed.'); const poolStats = postgresPoolStats(); if (poolStats.total < 1 || poolStats.idle < 1) throw new Error('Connection cleanup verification failed.');
  await closePostgresPool(); console.log('PASS: PostgreSQL connectivity, pool lifecycle, commit/rollback, read-only transactions, isolation, idempotent/concurrent migration execution, failure handling, tracking, checksum verification, Stage 3.5/3.6 suites, and Stage 3.7 RLS penetration tests.');
}
run().catch(async error => { console.error('PostgreSQL integration test failed:', error instanceof Error ? error.message : 'unknown error'); try { await closePostgresPool(); } finally { process.exitCode = 1; } });
