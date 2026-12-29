import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { installSmokeStubs, makeCtx, mkTmpHome, rmTemp } from './smoke.mjs';

await installSmokeStubs();
const { apply } = await import('../lib/index.js');

test('failed full restore leaves the existing DSH profile and its sessions intact', async () => {
  const t = await mkTmpHome();
  try {
    const tar = process.platform === 'win32'
      ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar';
    const tarInfo = spawnSync(tar, ['--version'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(tarInfo.status, 0, tarInfo.stderr || tarInfo.error?.message);
    if (process.platform === 'win32') assert.match(tarInfo.stdout, /bsdtar/i);
    const mock = makeCtx(t);
    let transactionOpen = false;
    let transactionCount = 0;
    const get = mock.ctx.get;
    mock.ctx.get = name => name === 'hmr' ? {
      async runExclusive(action) {
        assert.equal(transactionOpen, false);
        transactionOpen = true;
        transactionCount++;
        try { return await action(); } finally { transactionOpen = false; }
      },
    } : get(name);
    const resolveExecutable = mock.ctx.subprocess.resolveExecutable;
    mock.ctx.subprocess.resolveExecutable = async (name) => name === 'tar' ? tar : resolveExecutable(name);
    apply(mock.ctx, { keep: 2 });
    const panel = mock.services.find(s => s.name === 'backupPanel');

    const relativeFile = 'sessions/restore-rollback/session.v4.jsonl';
    const file = path.join(t.dsh, relativeFile);
    const settings = path.join(t.dsh, 'settings.json');
    const partialFile = path.join(t.dsh, 'partial-extraction.txt');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const log = name => JSON.stringify({ type: 'session', version: 4, id: 'restore-rollback',
      createdAt: 1724544000000, delegationDepth: 0, cwd: '/test/' + name }) + '\\n';
    await fs.writeFile(file, log('archived'));
    const backup = await panel.backup();
    assert.equal(backup.ok, true, backup.summary);
    const archive = await fs.readFile(backup.path);
    const selector = path.basename(backup.path);
    const expectedFile = log('live-not-in-the-archive');
    const expectedSettings = '{"synthetic":"live settings after backup"}\n';
    await fs.writeFile(file, expectedFile);
    await fs.writeFile(settings, expectedSettings);

    // A changed archive must fail before a snapshot or rename happens.
    const damaged = Buffer.from(archive);
    damaged[Math.floor(damaged.length / 2)] ^= 1;
    await fs.writeFile(backup.path, damaged);
    const rejected = await panel.restore(selector, false);
    assert.equal(rejected.ok, false);
    assert.match(rejected.summary, /校验未通过.*恢复已中止/);
    assert.equal(await fs.readFile(file, 'utf8'), expectedFile);
    assert.equal(await fs.readFile(settings, 'utf8'), expectedSettings);
    assert.equal((await fs.readdir(t.home)).some(n => n.startsWith('.dsh.pre-restore-')), false);
    assert.equal((await fs.readdir(t.root)).some(n => n.startsWith('dsh-pre-restore-')), false);

    // Only fail the extraction, after the real tar list and real pre-restore
    // snapshot. Directory renames/removal use the native filesystem.
    await fs.writeFile(backup.path, archive);
    const preview = await panel.restore(selector, true);
    assert.equal(preview.ok, true);
    assert.match(preview.previewIdentity, /^[a-f0-9]{64}$/);
    // A destination that was present at preview must not silently switch to a fresh restore.
    const moved = t.dsh + '.temporarily-relocated';
    await fs.rename(t.dsh, moved);
    try {
      const changed = await panel.restore(selector, false, undefined, false, undefined, preview.previewIdentity);
      assert.equal(changed.ok, false);
      assert.match(changed.summary, /重新预览/);
      await assert.rejects(fs.access(t.dsh), { code: 'ENOENT' });
      assert.equal(await fs.readFile(path.join(moved, relativeFile), 'utf8'), expectedFile);
    } finally {
      await fs.rename(moved, t.dsh);
    }
    const spawn = mock.ctx.subprocess.spawn;
    // Neither validation failure nor a stale preview can enter the HMR queue.
    assert.equal(transactionCount, 0);
    let lateFailureCount = 0;
    let partialCreated = false;
    mock.ctx.subprocess.spawn = (spec) => {
      if (spec.argv[1] !== '-xzf' || spec.argv[2] !== selector) return spawn(spec);
      lateFailureCount++;
      const done = (async () => {
        assert.equal(transactionOpen, true, 'HMR must wait until replacement or rollback completes');
        assert.ok((await fs.readdir(t.home)).some(n => n.startsWith('.dsh.pre-restore-')),
          'Must reach extraction with the original data moved aside');
        await fs.mkdir(t.dsh, { recursive: true });
        await fs.writeFile(partialFile, 'interrupted extraction');
        partialCreated = true;
        return { exitCode: 2, signal: null };
      })();
      return {
        done, terminate() {}, waitForExit: async () => {},
        collected: { stderr: { readFrom: () => ({ text: 'synthetic extraction failure' }) } },
      };
    };
    const rolledBack = await panel.restore(selector, false, undefined, false, undefined, preview.previewIdentity);
    assert.equal(transactionCount, 1);
    assert.equal(transactionOpen, false);
    assert.equal(lateFailureCount, 1);
    assert.equal(partialCreated, true, 'Must actually leave a partial file for rollback to remove');
    assert.equal(rolledBack.ok, false);
    assert.match(rolledBack.summary, /已自动还原到恢复前状态/);
    assert.equal(await fs.readFile(file, 'utf8'), expectedFile);
    assert.equal(await fs.readFile(settings, 'utf8'), expectedSettings);
    await assert.rejects(fs.access(partialFile), { code: 'ENOENT' });
    assert.equal((await fs.readdir(t.home)).some(n => n.startsWith('.dsh.pre-restore-')), false);
    assert.equal((await fs.readdir(t.root)).filter(n => n.startsWith('dsh-pre-restore-') && n.endsWith('.tar.gz')).length, 1);
    assert.equal((await panel.verify(selector)).ok, true);
    assert.deepEqual(await fs.readFile(backup.path), archive);
  } finally {
    await rmTemp(t.dir);
  }
});
