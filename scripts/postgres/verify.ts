import 'dotenv/config';
import { verifyMigrations } from '../../server/db/postgres/index.ts';
verifyMigrations().then(() => console.log('PostgreSQL migration verification passed.')).catch(error => { console.error('PostgreSQL migration verification failed:', error instanceof Error ? error.message : 'unknown error'); process.exitCode = 1; });
