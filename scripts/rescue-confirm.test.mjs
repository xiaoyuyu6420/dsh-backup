import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const rescue = fileURLToPath(new URL('../rescue/rescue.mjs', import.meta.url));
test('standalone rescue writes only after confirming a current preview', { timeout: 20000 }, async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsh-rescue-confirm-'));
  let child;
  try {
    const origin = path.join(temp, 'backup-input');
    const homes = path.join(temp, 'destination');
    const dshHome = path.join(homes, '.dsh');
    const storage = path.join(temp, 'archives');
    for (const dir of [path.join(origin, '.dsh'), dshHome, storage]) await mkdir(dir, { recursive: true });
    const archive = 'dsh-20261219-000000000.tar.gz';
    const tarball = path.join(storage, archive);
    const settings = path.join(dshHome, 'settings.json');
    await writeFile(path.join(origin, '.dsh', 'settings.json'), '{"saved":true}');
    await writeFile(settings, '{"live":true}');
    const tar = spawnSync('tar', ['-czf', tarball, '-C', origin, '.dsh'], { encoding: 'utf8' });
    assert.equal(tar.status, 0, tar.stderr || tar.error?.message);
    const digest = createHash('sha256').update(await readFile(tarball)).digest('hex');
    await writeFile(tarball + '.sha256', digest + '\n');
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address();
    await new Promise(resolve => listener.close(resolve));

    child = spawn(process.execPath, [rescue, 'serve', '--root', storage, '--port', String(port)],
      { env: { ...process.env, DSH_HOME: dshHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    for (let i = 0; i < 100 && !output.includes('已启动'); i++) await new Promise(r => setTimeout(r, 25));
    assert.match(output, /已启动/);
    const restore = async body => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/restore', {
        method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-dsh-rescue': '1' },
        signal: AbortSignal.timeout(5000),
      });
      return { status: response.status, ...await response.json() };
    };
    assert.equal((await restore({ selector: archive, confirm: true })).status, 409);
    const preview = await restore({ selector: archive, dryRun: true });
    assert.equal(preview.targetExists, true);
    assert.equal(await readFile(settings, 'utf8'), '{"live":true}');
    await writeFile(tarball + '.meta.json', '{"validation":{"scanIncomplete":true}}');
    const stale = await restore({ selector: archive, confirm: true, token: preview.token });
    assert.equal(stale.ok, false);
    assert.match(stale.error, /重新预览/);
    assert.equal(await readFile(settings, 'utf8'), '{"live":true}');
    const current = await restore({ selector: archive, dryRun: true });
    assert.equal((await restore({ selector: archive, confirm: true, token: current.token })).ok, true);
    assert.equal(await readFile(settings, 'utf8'), '{"saved":true}');
    const past = (await readdir(homes)).find(name => name.startsWith('.dsh.pre-restore-'));
    assert.ok(past);
    assert.equal(await readFile(path.join(homes, past, 'settings.json'), 'utf8'), '{"live":true}');
    assert.equal((await restore({ selector: archive, confirm: true, token: current.token })).status, 409);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    await rm(temp, { recursive: true, force: true });
  }
});
