import 'dotenv/config';
import { runMigrations } from '../../server/db/postgres/index.ts';
runMigrations().then(() => console.log('PostgreSQL migrations completed.')).catch(error => { console.error('PostgreSQL migration failed:', error instanceof Error ? error.message : 'unknown error'); process.exitCode = 1; });
