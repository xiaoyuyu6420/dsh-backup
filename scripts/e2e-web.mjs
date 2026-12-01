#!/usr/bin/env node
/** Real dsh web + Chromium smoke; all installs, profiles and backups are synthetic.
 * DSH_E2E_HOST_ROOT=/path/to/node_modules/@deepseek-ai/dsh node scripts/e2e-web.mjs
 * Optional: DSH_E2E_PLUGIN_SPEC (default: pack this checkout), E2E_WEB_PORT,
 * DSH_E2E_PLAYWRIGHT (absolute playwright index.mjs), DSH_E2E_CHROMIUM (browser).
 * E2E_WEB_SURFACE=legacy checks the pre-0.2.3 Settings tab instead of Plugins.
 * E2E_WEB_KEEP=1 retains only this run's temporary evidence/profile on exit.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hostInstallation } from './host-installation.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json')));
assert.ok(process.env.DSH_E2E_HOST_ROOT, 'Set DSH_E2E_HOST_ROOT to an installed DSH package');
const host = hostInstallation(process.env.DSH_E2E_HOST_ROOT);
const { chromium } = await import(process.env.DSH_E2E_PLAYWRIGHT
  ? pathToFileURL(process.env.DSH_E2E_PLAYWRIGHT).href : 'playwright');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-backup-web-'));
const home = path.join(dir, '.dsh');
const user = path.join(dir, 'user');
const destination = path.join(dir, 'backups');
fs.mkdirSync(user);
const port = Number(process.env.E2E_WEB_PORT || 13151);
const base = `http://127.0.0.1:${port}`;
const surface = process.env.E2E_WEB_SURFACE || 'plugins';
assert.ok(['plugins', 'legacy'].includes(surface));
// Scope HOME/XDG to child processes; never boot a developer's existing profile.
const env = { ...process.env, DSH_HOME: home, HOME: user, USERPROFILE: user,
  XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_DATA_HOME: path.join(dir, 'data'),
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}` };
const report = { host: host.version, node: process.version, platform: process.platform,
  surface, spec: null, checks: [], errors: [], resources: [] };
let boot, browser, page;
const check = (name, condition) => { assert.ok(condition, name); report.checks.push(name); };
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { env, cwd: dir, encoding: 'utf8', timeout: 240_000, ...options });
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.status}): ${result.error?.message || ''}\n${result.stderr || result.stdout}`);
  return result.stdout;
}
async function rpc(method, args = {}) {
  return page.evaluate(async ({ method, args }) => {
    const response = await fetch(`/api/backupPanel/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(),
        method: `backupPanel/${method}`, payload: { args } }),
    });
    return { status: response.status, body: await response.json() };
  }, { method, args });
}
async function stop() {
  await browser?.close().catch(() => {});
  if (!boot || boot.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(boot.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-boot.pid, 'SIGTERM'); } catch { /* already stopped */ }
  }
  await Promise.race([new Promise(resolve => boot.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
}
try {
  let spec = process.env.DSH_E2E_PLUGIN_SPEC;
  if (!spec) {
    const packed = JSON.parse(run(process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['pack', '--json', '--pack-destination', dir], { cwd: repo, shell: process.platform === 'win32' }));
    spec = path.join(dir, packed[0].filename);
  }
  report.spec = spec;
  fs.writeFileSync(path.join(dir, 'install.log'), run(process.execPath, [host.cli, 'plugin', '--profile', 'web', 'add', spec]));
  report.checks.push('normal plugin CLI install');
  const patch = path.join(home, 'profiles', 'web', 'cordis.patch.yml');
  fs.writeFileSync(patch, `- id: webserver\n  config:\n    host: 127.0.0.1\n    port: ${port}\n- id: dsh-backup\n  config:\n    destination: ${JSON.stringify(destination)}\n`);
  fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'web-smoke.txt'), 'synthetic browser backup fixture\n');
  const logPath = path.join(dir, 'boot.log');
  const logFd = fs.openSync(logPath, 'w');
  boot = spawn(process.execPath, [host.cli, 'web', '--no-open'], {
    env, cwd: dir, detached: process.platform !== 'win32', stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  let token;
  for (let i = 0; i < 90; i++) {
    if (boot.exitCode !== null) throw new Error(`dsh web exited ${boot.exitCode}; see ${logPath}`);
    token = fs.readFileSync(logPath, 'utf8').match(/dsh web: \S+\?token=(\S+)/)?.[1];
    if (token) {
      try {
        const response = await fetch(`${base}/?token=${token}`, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
        if (response.status === 303) break;
      } catch { /* still booting */ }
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(token, 'dsh web printed an authenticated URL');
  browser = await chromium.launch({
    ...(process.env.DSH_E2E_CHROMIUM ? { executablePath: process.env.DSH_E2E_CHROMIUM } : {}),
    headless: true,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('response', response => {
    if (response.url().includes('/plugins/')) report.resources.push({ url: response.url(), status: response.status() });
  });
  await page.goto(`${base}/?token=${token}`);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Close', exact: true }).click(); // dismiss fresh-profile sign-in invitation
  const initial = await rpc('status');
  check('backupPanel/status RPC is active', initial.status === 200 && initial.body.result?.ok === true);
  check('fresh isolated profile has no backups', initial.body.result.value.backups.length === 0);
  check('browser loaded the backup client resource', report.resources.some(resource =>
    decodeURIComponent(resource.url).includes(`${pkg.name}/client.js`) && resource.status === 200));
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  const enabled = page.getByRole('switch', { name: `Enable ${pkg.name}`, exact: true });
  await enabled.waitFor();
  check('installed plugin is enabled', await enabled.isChecked());
  if (surface === 'legacy') {
    await page.getByRole('button', { name: 'Account menu', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Built-in plugins', exact: true }).click();
    await page.getByRole('tab', { name: 'Backup', exact: true }).click();
  } else {
    await page.getByRole('button', { name: `View ${pkg.name}`, exact: true }).click();
  }
  const panel = page.locator('div[data-dsh-backup]');
  await panel.waitFor({ state: 'visible' });
  await panel.getByRole('button', { name: 'Back up now', exact: true }).waitFor();
  check('Backup panel opens through the user interface', await panel.isVisible());
  await panel.getByRole('button', { name: 'Back up now', exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(dir, 'panel.png'), fullPage: true });
  const backupResponse = page.waitForResponse(response => response.url().includes('/api/backupPanel/backup') && response.request().method() === 'POST');
  await panel.getByRole('button', { name: 'Back up now', exact: true }).click();
  const backup = (await (await backupResponse).json()).result;
  check('Back up now returns a successful result', backup?.ok === true && backup.value?.ok === true);
  const after = await rpc('status');
  const archive = after.body.result?.value?.backups?.[0]?.name;
  check('backup is listed through RPC', typeof archive === 'string');
  check('archive is written into isolated destination', fs.existsSync(path.join(destination, archive)));
  const listing = run('tar', ['-tzf', path.join(destination, archive)]);
  check('archive includes synthetic fixture', listing.includes('.dsh/skills/web-smoke.txt'));
  check('archive preserves fixture content', run('tar', ['-xOzf', path.join(destination, archive), '.dsh/skills/web-smoke.txt']) === 'synthetic browser backup fixture\n');
  const verified = await rpc('verify', { selector: 'latest' });
  check('created archive verifies', verified.body.result?.ok === true && verified.body.result.value?.ok === true);
  check('no uncaught browser errors', report.errors.length === 0);
  await page.screenshot({ path: path.join(dir, 'backup.png'), fullPage: true });
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.failure = error.message;
  if (page) {
    await page.screenshot({ path: path.join(dir, 'failure.png'), fullPage: true }).catch(() => {});
    fs.writeFileSync(path.join(dir, 'failure.txt'), await page.locator('body').innerText().catch(() => ''));
  }
  process.exitCode = 1;
} finally {
  await stop();
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, resources: report.resources.length,
    ...(process.env.E2E_WEB_KEEP === '1' ? { evidence: dir } : {}) }, null, 2));
  if (process.env.E2E_WEB_KEEP !== '1') fs.rmSync(dir, { recursive: true, force: true });
}
