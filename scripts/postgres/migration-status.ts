import 'dotenv/config';
import { migrationStatus } from '../../server/db/postgres/index.ts';
migrationStatus().then(status => console.table(status.map(item => ({ version: item.version, file: item.filename, applied: item.applied, checksumMatches: item.checksumMatches })))).catch(error => { console.error('PostgreSQL migration status failed:', error instanceof Error ? error.message : 'unknown error'); process.exitCode = 1; });
