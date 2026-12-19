import crypto from 'crypto'; import fs from 'fs/promises'; import path from 'path'; import { fileURLToPath } from 'url';
import { acquireMigrationClient } from './pool.ts';
export type Migration = { version: string; name: string; filename: string; checksum: string; sql: string };
const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
export async function loadMigrations(dir = migrationsDir): Promise<Migration[]> {
  const names = (await fs.readdir(dir)).filter(name => /^\d{4,}_[a-z0-9_]+\.sql$/i.test(name)).sort();
  const migrations = await Promise.all(names.map(async filename => { const sql = await fs.readFile(path.join(dir, filename), 'utf8'); const [version, ...rest] = filename.replace(/\.sql$/i, '').split('_'); return { version, name: rest.join('_'), filename, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') }; }));
  if (new Set(migrations.map(m => m.version)).size !== migrations.length) throw new Error('Duplicate PostgreSQL migration version detected.'); return migrations;
}
async function ensureTracking(client: any) { await client.query('CREATE TABLE IF NOT EXISTS app_schema_migrations (version text PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())'); }
export async function migrationStatus(dir = migrationsDir) {
  const client = await acquireMigrationClient(); try { await ensureTracking(client); const applied = await client.query('SELECT version, name, checksum, applied_at FROM app_schema_migrations ORDER BY version'); const migrations = await loadMigrations(dir); const byVersion = new Map(applied.rows.map((r: any) => [r.version, r])); return migrations.map(m => ({ ...m, applied: Boolean(byVersion.get(m.version)), checksumMatches: !byVersion.get(m.version) || byVersion.get(m.version).checksum === m.checksum })); } finally { client.release(); }
}
export async function verifyMigrations(dir = migrationsDir) { const status = await migrationStatus(dir); const changed = status.filter(s => s.applied && !s.checksumMatches); if (changed.length) throw new Error(`Historical PostgreSQL migration checksum mismatch: ${changed.map(c => c.filename).join(', ')}`); return status; }
export async function runMigrations(dir = migrationsDir) {
  const client = await acquireMigrationClient(); try { await client.query('SELECT pg_advisory_lock(hashtext($1))', ['nova-postgres-migrations']); await ensureTracking(client); const migrations = await loadMigrations(dir); const applied = new Map((await client.query('SELECT version, checksum FROM app_schema_migrations')).rows.map((r: any) => [r.version, r.checksum]));
    for (const migration of migrations) { const previous = applied.get(migration.version); if (previous && previous !== migration.checksum) throw new Error(`Historical PostgreSQL migration checksum mismatch: ${migration.filename}`); if (previous) continue; await client.query('BEGIN'); try { await client.query(migration.sql); await client.query('INSERT INTO app_schema_migrations(version,name,checksum) VALUES ($1,$2,$3)', [migration.version, migration.name, migration.checksum]); await client.query('COMMIT'); } catch (error) { await client.query('ROLLBACK'); throw error; } }
  } finally { try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', ['nova-postgres-migrations']); } finally { client.release(); } }
}
