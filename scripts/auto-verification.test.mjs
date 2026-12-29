import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { installSmokeStubs, makeCtx, mkTmpHome, rmTemp } from './smoke.mjs';

await installSmokeStubs();
const { apply } = await import('../lib/index.js');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('a scheduled backup records verification without a manual click', async t => {
  const env = await mkTmpHome();
  t.after(() => rmTemp(env.dir));
  const mock = makeCtx(env);
  apply(mock.ctx, { keep: 1 });
  const panel = mock.services.find(s => s.name === 'backupPanel');
  await mock.handler('auto 2');
  await mock.timeouts.at(-1).fn();
  const status = await panel.status();
  assert.equal(status.backups.length, 1);
  assert.equal(status.receipts.verification?.state, 'verified');
  assert.equal(status.receipts.verification?.source, 'auto');
  assert.equal(status.receipts.restore, null);
});

for (const failure of ['ciphertext', 'metadata']) test(`failed readback (${failure}) keeps older backups and does not start sync`, { skip: process.platform === 'win32' }, async t => {
  const env = await mkTmpHome();
  t.after(() => rmTemp(env.dir));
  const first = makeCtx(env);
  apply(first.ctx, { keep: 1 });
  const original = await first.services.find(s => s.name === 'backupPanel').backup();
  const oldBytes = await fs.readFile(original.path);
  const mirror = path.join(env.root, 'vault', '.credentials.yaml');
  const prior = await fs.readFile(mirror);
  await fs.writeFile(path.join(env.dsh, '.credentials.yaml'), 'version: 1\nkey: changed\n');
  const oldFiles = (await fs.readdir(env.root)).filter(name => /^dsh-/.test(name)).sort();

  const mock = makeCtx({ ...env, env: { DSH_BACKUP_GITHUB_TOKEN: 'synthetic' } });
  const spawn = mock.ctx.subprocess.spawn;
  const which = mock.ctx.subprocess.resolveExecutable;
  mock.ctx.subprocess.resolveExecutable = async name =>
    name === 'sha256sum' ? '__test_checksum__' : name === 'git' ? '__no_external_git__' : which(name);
  let hashCalls = 0;
  let gitCalls = 0;
  mock.ctx.subprocess.spawn = spec => {
    const [bin, file] = spec.argv;
    if (bin === '__no_external_git__') {
      gitCalls++;
      throw new Error('External sync is not permitted in a test');
    }
    if (bin !== '__test_checksum__') return spawn(spec);
    let stdout = '';
    const done = (async () => {
      hashCalls++;
      const bytes = await fs.readFile(file);
      if (hashCalls === 2) {
        if (failure === 'metadata') await fs.rm(file + '.encrypted.json');
        else {
          bytes[bytes.length >> 1] ^= 1;
          await fs.writeFile(file, bytes);
        }
      }
      stdout = sha(bytes);
      return { exitCode: 0, signal: null };
    })();
    return { done, terminate() {}, collected: { stdout: { readFrom: () => ({ text: stdout }) } } };
  };
  apply(mock.ctx, { keep: 1, githubRepo: 'fixture/test' });
  const panel = mock.services.find(s => s.name === 'backupPanel');
  await assert.rejects(() => panel.backup(undefined, undefined, failure === 'metadata' ? 'fixture password' : undefined),
    failure === 'metadata' ? /已保留旧备份.*本次未同步.*解密参数文件/ : /自动校验未通过.*已保留旧备份.*本次未同步/);
  assert.equal(hashCalls, 2);
  assert.equal(gitCalls, 0);
  assert.deepEqual((await fs.readdir(env.root)).filter(name => /^dsh-/.test(name)).sort(), oldFiles);
  assert.deepEqual(await fs.readFile(original.path), oldBytes);
  assert.deepEqual(await fs.readFile(mirror), prior);
  const status = await panel.status();
  assert.equal(status.backups[0].name, path.basename(original.path));
  assert.equal(status.receipts.verification?.source, 'auto');
  assert.equal((await panel.restore(status.backups[0].name, true)).ok, true);
});

test('matching ciphertext does not hide missing or damaged recovery metadata', async t => {
  const env = await mkTmpHome();
  t.after(() => rmTemp(env.dir));
  const mock = makeCtx(env);
  apply(mock.ctx, { keep: 1 });
  const panel = mock.services.find(s => s.name === 'backupPanel');
  const password = 'synthetic test only';
  const archive = await panel.backup(undefined, undefined, password);
  assert.equal(archive.encrypted, true, archive.summary);
  const name = path.basename(archive.path);
  const sidePath = archive.path + '.encrypted.json';
  const valid = await fs.readFile(sidePath, 'utf8');
  const params = JSON.parse(valid);
  for (const [label, data] of [
    ['missing', null], ['broken JSON', '{'], ['empty object', '{}'],
    ['bad nonce', JSON.stringify({ ...params, nonce: 'bad' })],
    ['bad size', JSON.stringify({ ...params, ciphertextSize: params.ciphertextSize + 1 })],
    ['unknown KDF', JSON.stringify({ ...params, kdf: 'unknown' })],
    ['non-file', 'directory'],
  ]) {
    if (data === null) await fs.rm(sidePath);
    else if (data === 'directory') { await fs.rm(sidePath); await fs.mkdir(sidePath); }
    else await fs.writeFile(sidePath, data);
    const verified = await panel.verify(name);
    assert.equal(verified.ok, false, label);
    assert.match(verified.summary, /解密参数文件/, label);
    const preview = await panel.restore(name, true);
    assert.equal(preview.ok, false, label);
    assert.match(preview.summary, /解密参数文件/, label);
    if (data === 'directory') await fs.rmdir(sidePath);
  }
  await fs.writeFile(sidePath, valid);
  const verified = await panel.verify(name);
  assert.equal(verified.ok, true, verified.summary);
  assert.match(verified.summary, /尚未验证口令/);
  assert.equal((await panel.status()).receipts.verification.encrypted, true);
  const missing = await panel.restore(name, true);
  assert.match(missing.summary, /需要口令/);
  const wrong = await panel.restore(name, true, undefined, false, 'wrong test password');
  assert.match(wrong.summary, /口令错误/);
  const good = await panel.restore(name, true, undefined, false, password);
  assert.equal(good.ok, true, good.summary);

  // A well-formed but nonmatching sidecar can only be detected by authentication.
  const nonce = Buffer.from(params.nonce, 'base64');
  nonce[0] ^= 1;
  await fs.writeFile(sidePath, JSON.stringify({ ...params, nonce: nonce.toString('base64') }));
  const structural = await panel.verify(name);
  assert.equal(structural.ok, true, structural.summary);
  assert.match(structural.summary, /尚未验证口令/);
  const notAuthenticated = await panel.restore(name, true, undefined, false, password);
  assert.equal(notAuthenticated.ok, false);
  assert.match(notAuthenticated.summary, /口令错误或归档已损坏/);
  assert.ok(!(await fs.readdir(env.root)).some(name => name.startsWith('.decrypt-')));
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function schedulerFixture(t) {
  const env = await mkTmpHome();
  const started = deferred();
  const proceed = deferred();
  t.after(async () => { proceed.resolve(); await rmTemp(env.dir); });
  const mock = makeCtx(env);
  const active = new Set();
  mock.ctx.timeout = (fn, ms) => {
    const timer = { ms, fire: () => { active.delete(timer); return fn(); } };
    active.add(timer);
    return () => active.delete(timer);
  };
  const spawn = mock.ctx.subprocess.spawn;
  let tarRuns = 0;
  mock.ctx.subprocess.spawn = spec => {
    if (!spec.argv.includes('-czf') || ++tarRuns !== 1) return spawn(spec);
    // Block the first automated archive while the UI/CLI changes its schedule.
    started.resolve();
    let handle;
    return {
      done: proceed.promise.then(() => { handle = spawn(spec); return handle.done; }),
      terminate: () => handle?.terminate(),
      collected: {
        stdout: { readFrom: offset => handle.collected.stdout.readFrom(offset) },
        stderr: { readFrom: offset => handle.collected.stderr.readFrom(offset) },
      },
    };
  };
  apply(mock.ctx, { keep: 1 });
  const panel = mock.services.find(s => s.name === 'backupPanel');
  return { panel, mock, active, started, proceed, tarRuns: () => tarRuns };
}

test('changing the interval during a backup cannot rearm its old timer', { timeout: 10000 }, async t => {
  const { panel, active, started, proceed, tarRuns } = await schedulerFixture(t);
  await panel.setAuto(1);
  const inProgress = [...active][0].fire();
  await started.promise;
  await panel.setAuto(2);
  const newTimer = [...active][0];
  proceed.resolve();
  await inProgress;
  assert.deepEqual([...active], [newTimer], 'only the current schedule retains a timer');
  await panel.setAuto(0);
  assert.equal(active.size, 0);
  // A callback already dispatched on the event loop can run after disposal.
  await newTimer.fire();
  assert.equal(tarRuns(), 1, 'a disposed callback must not start a backup');
  assert.equal(active.size, 0);
});

test('a queued automated backup does not run after scheduling is disabled', { timeout: 10000 }, async t => {
  const { panel, active, started, proceed, tarRuns } = await schedulerFixture(t);
  await panel.setAuto(1);
  const inProgress = [...active][0].fire();
  await started.promise;
  await panel.setAuto(2);
  const queued = [...active][0].fire();
  await panel.setAuto(0);
  proceed.resolve();
  await Promise.all([inProgress, queued]);
  assert.equal(tarRuns(), 1, 'recheck permission when leaving the heavy-job queue');
  assert.equal(active.size, 0);
});

test('turning weekly scheduling off does not restart or misreport an hourly plan', { timeout: 10000 }, async t => {
  const { panel, active, mock } = await schedulerFixture(t);
  await panel.setAuto(12);
  const current = [...active][0];
  const result = await mock.handler('auto weekly off');
  assert.equal(result.kind, 'success');
  assert.match(result.text, /每周备份未开启.*每 12 小时/);
  assert.deepEqual([...active], [current]);
  assert.equal((await panel.status()).autoHours, 12);
});
