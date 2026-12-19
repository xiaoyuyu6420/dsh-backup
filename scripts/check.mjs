import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
function run(command, args) {
  const r = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}
if (!process.argv.includes('--tests-only')) {
  run(process.execPath, ['scripts/build-client.mjs', '--check']);
}
for (const file of ['smoke', 'smoke-settings', 'smoke-client', 'regression-review', 'regression-doctor']) {
  run(process.execPath, ['scripts/' + file + '.mjs']);
}
run(process.execPath, ['--test', 'scripts/client-slots.test.mjs', 'scripts/backup-tar.test.mjs', 'scripts/release.test.mjs', 'scripts/restore-rollback.test.mjs', 'scripts/rescue-confirm.test.mjs', 'scripts/panel-receipts.test.mjs', 'scripts/auto-verification.test.mjs']);
