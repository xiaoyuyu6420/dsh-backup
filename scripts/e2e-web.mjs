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
import { createSessionFixtures } from './fixtures/web-session-fixtures.mjs';
import { hostInstallation } from './host-installation.mjs';
import { testWorkspaceImport } from './fixtures/web-workspace-import.mjs';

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
const zh = process.env.E2E_WEB_LOCALE === 'zh-CN';
const captureAll = process.env.E2E_WEB_CAPTURE_ALL === '1';
const label = (en, cn) => zh ? cn : en;

assert.ok(['plugins', 'legacy'].includes(surface));
// Scope HOME/XDG to child processes; never boot a developer's existing profile.
const env = { ...process.env, DSH_HOME: home, HOME: user, USERPROFILE: user,
  XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_DATA_HOME: path.join(dir, 'data'),
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ''}` };
const report = { host: host.version, node: process.version, platform: process.platform,
  surface, locale: zh ? 'zh-CN' : 'en-US', spec: null, checks: [], errors: [], resources: [] };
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
async function stopHost() {
  if (!boot || boot.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(boot.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try { process.kill(-boot.pid, 'SIGTERM'); } catch { /* already stopped */ }
  }
  await Promise.race([new Promise(resolve => boot.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 3000))]);
}
async function startHost() {
  const logPath = path.join(dir, 'boot.log');
  const logFd = fs.openSync(logPath, 'w');
  boot = spawn(process.execPath, [host.cli, 'web', '--no-open'], {
    env, cwd: dir, detached: process.platform !== 'win32', stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);
  let token;
  let ready = false;
  for (let i = 0; i < 90; i++) {
    if (boot.exitCode !== null) throw new Error(`dsh web exited ${boot.exitCode}; see ${logPath}`);
    token = fs.readFileSync(logPath, 'utf8').match(/dsh web: \S+\?token=(\S+)/)?.[1];
    if (token) {
      try {
        const response = await fetch(`${base}/?token=${token}`, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
        if (response.status === 303) { ready = true; break; }
      } catch { /* still booting */ }
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.ok(token && ready, 'dsh web started and accepted authentication');
  return token;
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
  const fixtures = /^0\.[34]\.0-rc\./.test(host.version) ? createSessionFixtures(home) : [];
  const token = await startHost();
  browser = await chromium.launch({
    ...(process.env.DSH_E2E_CHROMIUM ? { executablePath: process.env.DSH_E2E_CHROMIUM } : {}),
    headless: true,
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: zh ? 'zh-CN' : 'en-US' });
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('response', response => {
    if (response.url().includes('/plugins/')) report.resources.push({ url: response.url(), status: response.status() });
  });
  await page.goto(`${base}/?token=${token}`);
  await page.getByRole('button', { name: label('Continue', '继续'), exact: true }).click();
  await page.getByRole('button', { name: label('Close', '关闭'), exact: true }).click(); // dismiss fresh-profile sign-in invitation
  // The signed-out host can present this invitation asynchronously on reload.
  // Handle that exact optional dialog whenever it interrupts a user action.
  const invitation = page.getByRole('dialog').filter({
    has: page.getByRole('heading', { name: label('Get started', '开始使用'), exact: true }),
  });
  await page.addLocatorHandler(invitation, async dialog => {
    await dialog.getByRole('button', { name: label('Close', '关闭'), exact: true }).click();
  });
  const initial = await rpc('status');
  check('backupPanel/status RPC is active', initial.status === 200 && initial.body.result?.ok === true);
  check('fresh isolated profile has no backups', initial.body.result.value.backups.length === 0);
  check('browser loaded the backup client resource', report.resources.some(resource =>
    decodeURIComponent(resource.url).includes(`${pkg.name}/client.js`) && resource.status === 200));
  const openPanel = async () => {
    await page.getByRole('button', { name: label('Plugins', '插件'), exact: true }).click();
    // 0.4 moves the enable action from the list to the selected plugin detail.
    if (surface === 'plugins' && /^0\.4\./.test(host.version)) {
      const row = page.locator('[data-plugin-package="@xiaoyuyu6420/dsh-backup"]');
      await row.getByRole('button').click();
      check('installed plugin is enabled', await row.getAttribute('data-enabled') === 'true');
      return;
    }
    const enabled = page.getByRole('switch', { name: `${label('Enable', '启用')} ${pkg.name}`, exact: true });
    await enabled.waitFor();
    if (surface === 'legacy') {
      await page.getByRole('button', { name: label('Account menu', '账号菜单'), exact: true }).click();
      await page.getByRole('menuitem', { name: label('Settings', '设置'), exact: true }).click();
      await page.getByRole('button', { name: label('Built-in plugins', '内置插件'), exact: true }).click();
      await page.getByRole('tab', { name: label('Backup', '备份'), exact: true }).click();
    } else {
      await page.getByRole('button', { name: `${label('View', '查看')} ${pkg.name}`, exact: true }).click();
    }
    check('installed plugin is enabled', await enabled.isChecked());
  };
  await openPanel();
  const panel = page.locator('div[data-dsh-backup]');
  await panel.waitFor({ state: 'visible' });
  await panel.getByRole('button', { name: label('Back up now', '立即备份'), exact: true }).waitFor();
  check('Backup panel opens through the user interface', await panel.isVisible());
  const overview = panel.locator('.dsb-overview');
  check('installed panel shows the expected plugin version', (await overview.innerText()).includes('v' + pkg.version));
  const restoreLatest = overview.getByRole('button', { name: label('Restore latest backup…', '恢复最近备份…'), exact: true });
  check('empty overview does not offer a latest restore',
    await overview.locator('[data-dsb-latest="empty"]').isVisible() && await restoreLatest.count() === 0);
  await panel.getByRole('button', { name: label('Back up now', '立即备份'), exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(dir, 'panel.png'), fullPage: true });
  if (captureAll) await overview.screenshot({ path: path.join(dir, 'ui-01-empty.png') });
  const backupResponse = page.waitForResponse(response => response.url().includes('/api/backupPanel/backup') && response.request().method() === 'POST');
  await panel.getByRole('button', { name: label('Back up now', '立即备份'), exact: true }).click();
  const backup = (await (await backupResponse).json()).result;
  check('Back up now returns a successful result', backup?.ok === true && backup.value?.ok === true);
  const after = await rpc('status');
  const archive = after.body.result?.value?.backups?.[0]?.name;
  check('backup is listed through RPC', typeof archive === 'string');
  check('archive is written into isolated destination', fs.existsSync(path.join(destination, archive)));
  const listing = run('tar', ['-tzf', path.join(destination, archive)]);
  check('archive includes synthetic fixture', listing.includes('.dsh/skills/web-smoke.txt'));
  check('archive preserves fixture content', run('tar', ['-xOzf', path.join(destination, archive), '.dsh/skills/web-smoke.txt']) === 'synthetic browser backup fixture\n');
  await overview.locator('[data-dsb-latest="present"]').waitFor();
  check('overview updates after the first backup', await restoreLatest.isVisible());
  const state = (value) => overview.locator('[data-dsb-archive-state="' + value + '"]');
  await state('verified').waitFor();
  check('new backup verifies automatically without clicking verify',
    (await overview.locator('[data-dsb-verification-receipt]').innerText()) ===
      label('Automatically verified · SHA-256 matched', '自动校验通过 · SHA-256 一致'));
  if (captureAll) await panel.screenshot({ path: path.join(dir, 'ui-02-backup.png') });
  const verifyLatest = overview.getByRole('button', { name: label('Verify again', '重新校验'), exact: true });
  const savedArchive = path.join(destination, archive);
  const original = fs.readFileSync(savedArchive);
  await page.reload();
  await openPanel();
  await state('verified').waitFor();
  check('automatic verification is still visible after page reload', await state('verified').isVisible());
  const damaged = Buffer.from(original);
  damaged[Math.floor(damaged.length / 2)] ^= 1;
  fs.writeFileSync(savedArchive, damaged);
  await page.reload();
  await openPanel();
  await state('stale').waitFor();
  check('same-size archive change invalidates the previous check on reload', await state('stale').isVisible());
  await verifyLatest.click();
  await state('failed').waitFor();
  check('altered archive visibly fails the checksum', await state('failed').isVisible());
  check('known-bad latest archive cannot be restored from the overview', await restoreLatest.isDisabled());
  await page.reload();
  await openPanel();
  await state('failed').waitFor();
  check('failed verification survives a reload', await state('failed').isVisible());
  check('persisted result explains the checksum mismatch', (await overview.locator('[data-dsb-verification-receipt]').innerText())
    === label('Checksum did not match', '校验和不一致'));
  if (zh) await overview.screenshot({ path: path.join(dir, 'verification-failed.png') });
  if (captureAll) await overview.screenshot({ path: path.join(dir, 'ui-03-check-failed.png') });
  fs.writeFileSync(savedArchive, original);
  await verifyLatest.click();
  await state('verified').waitFor();
  check('verified archive still shows that no restore has run',
    (await overview.locator('[data-dsb-restore-receipt]').innerText()).includes(label('Not run', '未执行')));

  const coverageFile = savedArchive + '.meta.json';
  const completeMeta = fs.readFileSync(coverageFile, 'utf8');
  fs.writeFileSync(coverageFile, JSON.stringify({ ...JSON.parse(completeMeta), archiveStatus: 'incomplete',
    quarantined: ['sessions/synthetic-corrupt/session.jsonl'] }));
  await verifyLatest.click();
  await overview.locator('[data-dsb-coverage="incomplete"]').waitFor();
  check('matching checksum does not hide that a session was omitted', (await state('verified').innerText()) ===
    label('Checksum passed, but some files are missing', '归档校验通过，但备份不完整'));
  check('coverage warning leaves a read-only recovery preview available', await restoreLatest.isEnabled());
  fs.writeFileSync(coverageFile, completeMeta);
  await verifyLatest.click();
  await overview.locator('[data-dsb-coverage]').waitFor({ state: 'hidden' });
  await state('verified').waitFor();

  await overview.screenshot({ path: path.join(dir, 'overview-desktop.png') });
  const collapseSidebar = page.getByRole('button', { name: label('Collapse sidebar', '收起侧边栏'), exact: true });
  if (surface === 'plugins' && await collapseSidebar.isVisible()) await collapseSidebar.click();
  await page.setViewportSize({ width: 390, height: 844 });
  // The host can animate its sidebar across a viewport change; measure the
  // settled plugin without suppressing or clipping real horizontal overflow.
  const measureOverview = el => ({
    width: el.clientWidth, scrollWidth: el.scrollWidth,
    overflowing: [...el.querySelectorAll('*')].filter(child => {
      const bounds = child.getBoundingClientRect();
      return bounds.width && bounds.right > el.getBoundingClientRect().right + 1;
    }).slice(0, 8).map(child => child.className || child.tagName),
  });
  const deadline = Date.now() + 3000;
  let overviewSize = await overview.evaluate(measureOverview);
  while (overviewSize.scrollWidth > overviewSize.width + 1 && Date.now() < deadline) {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    overviewSize = await overview.evaluate(measureOverview);
  }
  if (overviewSize.scrollWidth > overviewSize.width + 1) console.error('Overview layout at 390px:', overviewSize);
  check('overview fits its container at 390px', overviewSize.width > 0 && overviewSize.scrollWidth <= overviewSize.width + 1);
  await restoreLatest.click({ trial: true });
  await overview.screenshot({ path: path.join(dir, 'overview-mobile.png') });
  if (captureAll) {
    await page.setViewportSize({ width: 390, height: 1420 });
    await overview.scrollIntoViewIfNeeded();
    await overview.screenshot({ path: path.join(dir, 'ui-09-mobile.png') });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const settingsTab = panel.getByRole('tab', { name: label('Settings', '设置'), exact: true });
  const backupTab = panel.getByRole('tab', { name: label('Backup', '备份'), exact: true });
  const destinationInput = panel.getByRole('textbox', { name: label('Backup destination', '备份目录'), exact: true });
  const settingsCard = panel.locator('.dsb-card').filter({
    has: page.getByRole('heading', { name: label('Backup settings', '备份设置'), exact: true }),
  });
  const saveSettings = settingsCard.getByRole('button', { name: label('Save', '保存'), exact: true });
  const savedNotice = settingsCard.getByText(zh ? /^已保存，立即生效/ : /^Saved/).first();
  const checkNotice = /^0\.4\./.test(host.version);
  if (checkNotice) {
    // Two real saves, three browser seconds apart. Keep the DSH clock real.
    const now = new Date();
    await page.clock.install({ time: now });
    await page.clock.pauseAt(new Date(now.getTime() + 2000));
  }
  const switchDestination = async (dir) => {
    await settingsTab.click();
    await destinationInput.fill(dir);
    const [saved] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/dsh-backup/settings') && response.request().method() === 'POST'),
      saveSettings.click(),
    ]);
    assert.ok(saved.ok(), 'Destination settings save: HTTP ' + saved.status() + ' ' + (await saved.text()));
    check('destination settings save succeeds', true);
    await savedNotice.waitFor();
    await backupTab.click();
    await overview.locator('.dsb-overview-destination dd').filter({ hasText: dir }).waitFor();
  };
  await switchDestination(path.join(dir, 'other-backups'));
  check('new backup folder never shows verification or restore history from the old folder',
    await state('empty').isVisible() &&
    (await overview.locator('[data-dsb-restore-receipt]').innerText()) === label('Not run', '未执行'));
  if (checkNotice) await page.clock.fastForward(3000);
  await switchDestination(destination);
  await state('verified').waitFor();
  check('switching back shows the original verification without refreshing the page', await state('verified').isVisible());
  if (checkNotice) {
    await settingsTab.click();
    await page.clock.fastForward(1100);
    await page.clock.runFor(32);
    check('the first save deadline does not dismiss the second confirmation', await savedNotice.isVisible());
    await page.clock.fastForward(3000);
    await savedNotice.waitFor({ state: 'hidden' });
    check('the second confirmation expires on its own deadline', true);
    await page.clock.resume();
    await backupTab.click();
  }

  if (captureAll) {
    const restoreTab = panel.getByRole('tab', { name: label('Restore', '恢复'), exact: true });
    await restoreTab.click();
    await panel.screenshot({ path: path.join(dir, 'ui-04-restore.png') });
    await page.setViewportSize({ width: 1440, height: 4650 });
    await settingsTab.click();
    await destinationInput.waitFor();
    await panel.screenshot({ path: path.join(dir, 'ui-07-settings-all.png') });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await backupTab.click();
  }
  const fixture = path.join(home, 'skills', 'web-smoke.txt');
  fs.writeFileSync(fixture, 'changed after backup');
  for (const session of fixtures) fs.unlinkSync(session.file);
  await restoreLatest.click();
  const dialog = panel.getByRole('alertdialog');
  await dialog.waitFor();
  check('latest restore opens confirmation for the listed archive', (await dialog.innerText()).includes(archive));
  if (captureAll) await dialog.screenshot({ path: path.join(dir, 'ui-05-preview.png') });
  await dialog.getByRole('button', { name: label('Cancel', '取消'), exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  check('cancel leaves the current data untouched', fs.readFileSync(fixture, 'utf8') === 'changed after backup');
  check('original archive re-verifies after being put back', await state('verified').isVisible());
  check('no uncaught browser errors', report.errors.length === 0);
  await page.screenshot({ path: path.join(dir, 'backup.png'), fullPage: true });
  await restoreLatest.click();
  await dialog.waitFor();
  const restoreResponse = page.waitForResponse(response =>
    response.url().includes('/api/backupPanel/restore') && response.request().method() === 'POST');
  await dialog.getByRole('button', { name: label('Confirm restore', '确认恢复'), exact: true }).click();
  const restore = (await (await restoreResponse).json()).result;
  check('explicit confirmation restores the archive', restore?.ok === true && restore.value?.ok === true);
  check('restored file has the archived content', fs.readFileSync(fixture, 'utf8') === 'synthetic browser backup fixture\n');
  const written = overview.getByText(label('Files restored; reopen not yet tested', '文件已写回，尚未重启验证'), { exact: true });
  // This fixture is isolated. Record the active backup folder and the receipt
  // separately so a host reconfiguration cannot be mistaken for a write error.
  async function captureRestoreReceipt(phase) {
    const value = (await rpc('status')).body.result?.value;
    const card = overview.locator('[data-dsb-restore-receipt]');
    report.restoreReceipts ??= {};
    report.restoreReceipts[phase] = {
      destination: value?.destination ?? null,
      receipt: value?.receipts?.restore ?? null,
      card: (await card.allTextContents())[0] ?? null,
      profilePatchContainsDestination: fs.existsSync(patch) && fs.readFileSync(patch, 'utf8').includes(destination),
    };
  }
  await captureRestoreReceipt('afterRestore');
  await written.waitFor();
  check('the restore receipt is visible before a page reload', await written.isVisible());
  // The archive intentionally excludes node_modules. Keep the test installation
  // staged by this same run; test recovery of the data, not a dependency reinstall.
  const profile = path.join(home, 'profiles', 'web');
  const priorHome = fs.readdirSync(dir).filter(name => name.startsWith('.dsh.pre-restore-')).sort().at(-1);
  assert.ok(priorHome, 'restore left a rollback snapshot');
  const previousDeps = path.join(dir, priorHome, 'profiles', 'web', 'node_modules');
  const deps = path.join(profile, 'node_modules');
  if (!fs.existsSync(deps) && fs.existsSync(previousDeps)) {
    fs.cpSync(previousDeps, deps, { recursive: true, verbatimSymlinks: true });
  }
  await page.reload();
  await openPanel();
  await captureRestoreReceipt('afterReload');
  await written.waitFor();
  check('a fresh page retains the restore record without claiming a session reopen', await written.isVisible());
  // Model a single early host snapshot during a new mount. Reading back
  // through the actual RPC on subsequent calls must correct the mounted UI.
  const statusPath = '**/api/backupPanel/status';
  let simulatedEarlyStatus = false;
  await page.route(statusPath, async route => {
    const response = await route.fetch();
    const body = await response.json();
    assert.equal(body.result?.value?.receipts?.restore?.name, archive);
    body.result.value.receipts.restore = null;
    simulatedEarlyStatus = true;
    await route.fulfill({ response, json: body });
  }, { times: 1 });
  await page.reload();
  await openPanel();
  await written.waitFor();
  check('mounted overview re-reads a temporarily missing restore receipt',
    simulatedEarlyStatus && await written.isVisible());
  await overview.screenshot({ path: path.join(dir, 'overview-restored.png') });
  if (captureAll) await overview.screenshot({ path: path.join(dir, 'ui-06-restored.png') });

  if (fixtures.length) {
    check('restored normal, side and rewind logs are byte-identical',
      fixtures.every(session => fs.readFileSync(session.file).equals(session.bytes)));
    await stopHost();
    const reopenedToken = await startHost();
    await context.clearCookies();
    await page.goto(base + '/?token=' + reopenedToken);
    const status = await rpc('status');
    check('restore history also survives a DSH restart', status.body.result?.value?.receipts?.restore?.name === archive
      && status.body.result?.value?.receipts?.restore?.state === 'written');
    const method = /^0\.4\./.test(host.version) ? 'session/events' : 'session/page';
    for (const session of fixtures) {
      const result = await page.evaluate(async ({ id, marker, method }) => {
        const response = await fetch('/api/' + method, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(),
            method, payload: { args: { request: { address: { kind: 'session', sessionId: id } } } } }),
        });
        return response.ok && (await response.text()).includes(marker);
      }, { id: session.id, marker: session.marker, method });
      check('DSH read restored session after restart: ' + session.id, result);
    }
  }



  if (/^0\.4\./.test(host.version)) {
    const restart = async () => {
      const key = await startHost();
      await context.clearCookies();
      await page.goto(base + '/?token=' + key);
      await openPanel();
      await panel.waitFor({ state: 'visible' });
    };
    await testWorkspaceImport({ dir, home, page, panel, rpc, restart, stopHost, label, check });
  }

  await page.reload();
  await openPanel();
  const week = await rpc('setWeekly', { schedules: [{ day: 3, time: '18:40' }] });
  check('the isolated profile can set a weekly backup', week.body.result?.ok && week.body.result?.value?.ok);
  await page.reload();
  await openPanel();
  await overview.getByText(label('Weekly: Wed 18:40', '每周 周三 18:40'), { exact: true }).waitFor();
  check('weekly backup shows its real schedule, not Off', await overview.getByText(label('Weekly: Wed 18:40', '每周 周三 18:40'), { exact: true }).isVisible());
  const beforeDisable = await rpc('status');
  check('the retention hint matches the actual weekly policy', beforeDisable.body.result?.value?.autoKeepRecent === 3 &&
    await panel.getByText(label('Keeps the latest 3 backups, plus daily and weekly history.', '保留最近 3 份，另按日／周保留历史。'), { exact: true }).isVisible());
  await panel.getByRole('button', { name: label('Turn off auto-backup', '停用自动备份'), exact: true }).click();
  await overview.getByText(label('Off', '未开启'), { exact: true }).waitFor();
  check('turning off in the panel clears the weekly schedule', (await rpc('status')).body.result?.value?.weeklySchedules?.length === 0);
  const passwordBox = panel.getByPlaceholder(label('Password (not saved, this run only)', '输入口令（不保存，仅本次）'), { exact: true });
  const testPassword = ' synthetic browser fixture only ';
  await passwordBox.fill(testPassword);
  const [encryptedResponse] = await Promise.all([
    page.waitForResponse(response => response.url().includes('/api/backupPanel/backup') && response.request().method() === 'POST'),
    panel.getByRole('button', { name: label('Back up now', '立即备份'), exact: true }).click(),
  ]);
  const encrypted = (await encryptedResponse.json()).result?.value;
  check('encrypted backup was created through the actual panel', encrypted?.ok && encrypted.encrypted);
  const metadata = path.join(destination, path.basename(encrypted.path) + '.encrypted.json');
  const verificationReceipt = overview.locator('[data-dsb-verification-receipt]');
  await overview.getByText(label('Password and recovery have not been tested.', '尚未验证口令，也未试恢复。'), { exact: true }).waitFor();
  check('encrypted backup distinguishes verified ciphertext and untested recovery', await verificationReceipt.innerText() ===
    label('Ciphertext SHA-256 matched; encryption metadata format is valid', '密文 SHA-256 一致，解密参数格式有效'));
  const savedMetadata = fs.readFileSync(metadata);
  fs.unlinkSync(metadata);
  await page.reload();
  await openPanel();
  await state('stale').waitFor();
  await verifyLatest.click();
  await state('failed').waitFor();
  check('missing encryption metadata never shows green even with matching ciphertext', await verificationReceipt.innerText() ===
    label('Encryption metadata is missing, damaged, or unsupported', '解密参数文件缺失、损坏或格式不兼容'));
  check('broken encrypted backup cannot replace user data from overview', await restoreLatest.isDisabled());
  await panel.getByRole('tab', { name: label('Restore', '恢复'), exact: true }).click();
  const earlier = panel.locator('li.dsb-item').filter({ has: page.locator(`[title="${archive}"]`) });
  await earlier.getByRole('button', { name: label('Restore', '恢复'), exact: true }).click();
  await dialog.waitFor();
  check('older backup remains available through an explicit preview', (await dialog.innerText()).includes(archive));
  await dialog.getByRole('button', { name: label('Cancel', '取消'), exact: true }).click();

  fs.writeFileSync(metadata, savedMetadata, { mode: 0o600 });
  await backupTab.click();
  await verifyLatest.click();
  await state('verified').waitFor();
  fs.writeFileSync(fixture, 'changed after encrypted backup');
  const unlock = panel.getByRole('dialog', { name: label('Unlock backup', '解锁备份'), exact: true });
  const unlockPassword = unlock.getByLabel(label('Backup password', '备份口令'), { exact: true });
  const unlockPreview = unlock.getByRole('button', { name: label('Unlock and preview', '解锁并预览'), exact: true });
  await restoreLatest.click();
  await unlock.waitFor();
  check('encrypted restoration cannot preview without a password', await unlockPreview.isDisabled());
  await unlockPassword.fill('wrong synthetic password');
  await unlockPreview.click();
  await unlock.getByRole('alert').waitFor();
  check('wrong password stays in the unlock dialog, cleared for retry', await unlock.isVisible()
    && await unlockPassword.inputValue() === '' && await dialog.count() === 0);
  await unlockPassword.fill(testPassword);
  await unlockPreview.click();
  await dialog.waitFor();
  check('correct exact password opens a preview without replacing current data',
    fs.readFileSync(fixture, 'utf8') === 'changed after encrypted backup');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await restoreLatest.click();
  await unlock.waitFor();
  check('cancelled preview never retains the password', await unlockPassword.inputValue() === '');
  await unlockPassword.fill(testPassword);
  await unlockPreview.click();
  await dialog.waitFor();
  const [encryptedRestoreResponse] = await Promise.all([
    page.waitForResponse(response => response.url().includes('/api/backupPanel/restore') && response.request().method() === 'POST'),
    dialog.getByRole('button', { name: label('Confirm restore', '确认恢复'), exact: true }).click(),
  ]);
  const encryptedRestore = (await encryptedRestoreResponse.json()).result;
  check('encrypted restore writes archived data only after explicit confirmation', encryptedRestore?.ok && encryptedRestore.value?.ok
    && fs.readFileSync(fixture, 'utf8') === 'synthetic browser backup fixture\n');
  check('encrypted preview and restore leave no plaintext temporary archives',
    !fs.readdirSync(destination).some(name => name.startsWith('.decrypt-')));

  // The live service is still available from memory after restoration, but
  // its profile no longer has node_modules. Saving must not unload the plugin.
  if (/^0\.4\./.test(host.version)) {
    check('restore without reinstall leaves plugin dependencies absent', !fs.existsSync(path.join(deps, pkg.name)));
    await settingsTab.click();
    const count = settingsCard.locator('input[type="number"]').first();
    await count.fill('8');
    const [blocked] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/dsh-backup/settings') && r.request().method() === 'POST'),
      saveSettings.click(),
    ]);
    check('post-restore save does not trigger an unload', blocked.status() === 503
      && (await blocked.json()).error === 'plugin-files-missing');
    await settingsCard.getByText(/pnpm install/).waitFor();
    const reset = await page.evaluate(async () => {
      const response = await fetch('/dsh-backup/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true }),
      });
      return response.status === 503 && (await response.json()).error === 'plugin-files-missing';
    });
    const github = (await rpc('setGithubRepo', { repo: '' })).body.result?.value;
    check('reset and sync settings are guarded until reinstall', reset
      && github?.ok === false && github.summary.includes('pnpm install'));
    const status = await rpc('status');
    check('the panel and recovery service remain available', await panel.isVisible()
      && status.body.result?.ok && status.body.result.value?.destination === destination);
  }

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
  await browser?.close().catch(() => {});
  await stopHost();
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, resources: report.resources.length,
    ...(process.env.E2E_WEB_KEEP === '1' ? { evidence: dir } : {}) }, null, 2));
  if (process.env.E2E_WEB_KEEP !== '1') fs.rmSync(dir, { recursive: true, force: true });
}
