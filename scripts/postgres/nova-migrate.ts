import 'dotenv/config';
import { runNovaMigration } from '../../server/db/postgres/novaMigrationTool.ts';
import { resetPostgresPoolForTests } from '../../server/db/postgres/pool.ts';

function readArg(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function main() {
  const apply = hasFlag('--apply');
  const dryRun = !apply || hasFlag('--dry-run');
  const allowRemoteTarget = hasFlag('--allow-remote-target');
  const sqlitePath = readArg('--sqlite');
  const organizationSlug = readArg('--org-slug') || 'nova';
  const organizationDisplayName = readArg('--org-name') || 'NOVA Properties';
  const batchSizeRaw = readArg('--batch-size');
  const batchSize = batchSizeRaw ? Number(batchSizeRaw) : undefined;

  try {
    const report = await runNovaMigration({
      sqlitePath,
      organizationSlug,
      organizationDisplayName,
      dryRun,
      batchSize,
      allowRemoteTarget,
    });

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await resetPostgresPoolForTests();
  }
}

main().catch(err => {
  console.error('[nova-migrate] Failed:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
