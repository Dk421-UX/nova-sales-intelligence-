import { closePostgresPool, getPostgresHealth, isPostgresEnabled, runMigrations, verifyMigrations } from '../../server/db/postgres/index.ts';
import { runStage37RlsTests } from './stage37RlsTests.ts';

async function run() {
  if (!isPostgresEnabled() || !process.env.POSTGRES_TEST_DATABASE_URL) {
    console.log('SKIPPED: RLS integration tests require POSTGRES_ENABLED=true and an isolated POSTGRES_TEST_DATABASE_URL.');
    return;
  }
  if (process.env.DATABASE_URL !== process.env.POSTGRES_TEST_DATABASE_URL) {
    throw new Error('DATABASE_URL must exactly equal POSTGRES_TEST_DATABASE_URL for destructive integration tests.');
  }
  const health = await getPostgresHealth();
  if (!health.healthy) throw new Error(`PostgreSQL health check failed: ${health.error || 'unknown error'}`);
  await runMigrations();
  await verifyMigrations();
  await runStage37RlsTests();
  await closePostgresPool();
  console.log('PASS: Stage 3.7 PostgreSQL RLS penetration tests (restricted roles, SELECT/INSERT/UPDATE/DELETE, missing/invalid context, pool reuse, role bypass, public mode, cross-table joins, HTTP stack).');
}

run().catch(async error => {
  console.error('RLS integration test failed:', error instanceof Error ? error.stack || error.message : 'unknown error');
  try {
    await closePostgresPool();
  } finally {
    process.exitCode = 1;
  }
});
