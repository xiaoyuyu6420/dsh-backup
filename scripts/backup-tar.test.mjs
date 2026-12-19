import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBackupArchive } from '../lib/backup-tar.js';

const GNU = 'C:\\DSH host\\usr\\bin\\tar.exe';
const runner = fileURLToPath(new URL('../lib/backup-tar-runner.js', import.meta.url));
const AV = 0xc0000005;

async function fixture(t, outcomes, overrides = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'backup-tar-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const archive = path.join(cwd, 'backup.tar.gz');
  const calls = [];
  const subprocess = {
    spawn(spec) {
      const index = calls.length;
      const outcome = outcomes[index];
      assert.ok(outcome, 'Unexpected extra attempt');
      const call = { spec, terminated: false, settled: false };
      calls.push(call);
      return {
        done: (async () => {
          if (index) {
            assert.equal(calls[index - 1].settled, true, 'First process range must exit before retry');
            assert.equal(await fs.stat(archive).then(() => true, () => false), false, 'Remove partial archive before retry');
          }
          await fs.writeFile(archive, outcome.exitCode === 0 ? 'complete' : 'partial');
          await overrides.onDone?.(index);
          return { signal: null, ...outcome };
        })(),
        terminate() { call.terminated = true; },
        async waitForExit() {
          if (outcome.exitCode !== 0 || outcome.signal) assert.equal(call.terminated, true);
          call.settled = true;
        },
        collected: {
          stdout: { readFrom: () => ({ text: '' }) },
          stderr: { readFrom: () => ({ text: outcome.stderr || '' }) },
        },
      };
    },
  };
  const argv = [GNU, '--exclude=*node_modules*', '--exclude=.system', '--exclude=.dsh/.env', '--exclude=.dsh/back[[]ups[]]*', '-czf', 'backup.tar.gz', '-C', 'C:/用户 home/', '.dsh'];
  const options = { subprocess, argv, cwd, archive, platform: 'win32', ...overrides };
  return { options, calls, archive, subprocess };
}

test('normal backup keeps the selected tar and host collection contract', async t => {
  const f = await fixture(t, [{ exitCode: 0 }]);
  assert.deepEqual(await createBackupArchive(f.options), { executable: GNU, retried: false });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].settled, true);
  assert.equal(f.calls[0].terminated, false);
  assert.deepEqual(f.calls[0].spec.stdio, { stdin: 'ignore', stdout: { maxBytes: 8192, spill: { maxBytes: 1 << 20 } }, stderr: { maxBytes: 8192, spill: { maxBytes: 1 << 20 } } });
});

for (const exitCode of [AV, AV - 2 ** 32]) {
  test(`Windows access violation ${exitCode} retries the same tar via Node once after quiescence`, async t => {
    const controller = new AbortController();
    const f = await fixture(t, [{ exitCode }, { exitCode: 0 }], { signal: controller.signal });
    assert.deepEqual(await createBackupArchive(f.options), { executable: GNU, retried: true });
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[0].terminated, true);
    assert.deepEqual(f.calls[1].spec, { ...f.calls[0].spec, argv: [process.execPath, runner, ...f.options.argv] });
    assert.equal(await fs.readFile(f.archive, 'utf8'), 'complete');
  });
}

for (const outcome of [{ exitCode: 1 }, { exitCode: 2 }, { exitCode: null, signal: 'SIGTERM' }, { exitCode: 0xc0000017 }]) {
  test(`other failures do not retry: ${JSON.stringify(outcome)}`, async t => {
    const f = await fixture(t, [outcome]);
    await assert.rejects(createBackupArchive(f.options), /tar 归档失败/);
    assert.equal(f.calls.length, 1);
  });
}

for (const platform of ['linux', 'darwin']) {
  test(`${platform} does not interpret exit codes as Windows exceptions`, async t => {
    const f = await fixture(t, [{ exitCode: AV }], { platform });
    await assert.rejects(createBackupArchive(f.options), /exit=3221225477/);
  });
}

test('pre-cancelled backup never spawns or resolves another executable', async t => {
  const f = await fixture(t, [], { signal: AbortSignal.abort() });
  await assert.rejects(createBackupArchive(f.options), /操作已取消/);
  assert.equal(f.calls.length, 0);
});

test('cancellation at failed process completion takes precedence over recovery', async t => {
  const controller = new AbortController();
  const f = await fixture(t, [{ exitCode: AV }], { signal: controller.signal, onDone: () => controller.abort() });
  await assert.rejects(createBackupArchive(f.options), /操作已取消/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].settled, true);
});

test('retry failure preserves both errors and never tries a third time', async t => {
  const f = await fixture(t, [{ exitCode: AV }, { exitCode: 2, stderr: 'No space left on device' }]);
  await assert.rejects(createBackupArchive(f.options), error => {
    assert.match(error.message, /0xC0000005/);
    assert.match(error.message, /Node 启动器重试失败/);
    assert.match(error.message, /No space left on device/);
    return true;
  });
  assert.equal(f.calls.length, 2);
});

test('failure to clean the partial archive prevents a second writer', async t => {
  const f = await fixture(t, [{ exitCode: AV }], { onDone: async () => {
    await fs.rm(f.archive);
    await fs.mkdir(f.archive);
  } });
  await assert.rejects(createBackupArchive(f.options), /EISDIR|EPERM/);
  assert.equal(f.calls.length, 1);
});

test('host launch rejection is not mistaken for the child access violation', async t => {
  const f = await fixture(t, []);
  f.subprocess.spawn = () => { throw new Error('host launch failed'); };
  await assert.rejects(createBackupArchive(f.options), /host launch failed/);
});

test('a process range that fails to settle cannot trigger a second writer', async t => {
  const f = await fixture(t, [{ exitCode: AV }]);
  const spawn = f.subprocess.spawn;
  f.subprocess.spawn = spec => ({ ...spawn(spec), waitForExit: async () => { throw new Error('range cleanup failed'); } });
  await assert.rejects(createBackupArchive(f.options), /range cleanup failed/);
  assert.equal(f.calls.length, 1);
});

test('cancellation during Node recovery never reports success', async t => {
  const controller = new AbortController();
  const f = await fixture(t, [{ exitCode: AV }, { exitCode: 0 }], {
    signal: controller.signal,
    onDone: index => { if (index === 1) controller.abort(); },
  });
  await assert.rejects(createBackupArchive(f.options), /操作已取消/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].terminated, true);
  assert.equal(f.calls[1].settled, true);
});


test('the real Node runner preserves cwd, Unicode argv, environment and exit status', async t => {
  const f = await fixture(t, []);
  const values = ['用户 home', '--exclude=.dsh/密钥.yaml', 'a"b', '$literal'];
  const script = 'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(1),env:process.env.BACKUP_TEST_VALUE}));process.exitCode=7';
  const result = spawnSync(process.execPath, [runner, process.execPath, '-e', script, ...values], {
    cwd: f.options.cwd, env: { ...process.env, BACKUP_TEST_VALUE: 'synthetic' }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(result.status, 7, result.stderr);
  const { cwd, ...reported } = JSON.parse(result.stdout);
  const [expectedDir, actualDir] = await Promise.all([fs.stat(f.options.cwd, { bigint: true }), fs.stat(cwd, { bigint: true })]);
  // Windows may report the same temp path in 8.3 form; verify directory identity.
  if (expectedDir.ino !== 0n && actualDir.ino !== 0n) {
    assert.deepEqual([actualDir.dev, actualDir.ino], [expectedDir.dev, expectedDir.ino]);
  } else {
    assert.equal(await fs.realpath(cwd), await fs.realpath(f.options.cwd));
  }
  assert.deepEqual(reported, { args: values, env: 'synthetic' });
});

test('the real Node runner reports launch failure without claiming success', () => {
  const result = spawnSync(process.execPath, [runner, 'nonexistent-backup-tar-138'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tar 启动失败/);
});

const BSD = 'C:\\Windows\\System32\\tar.EXE';
const heldLog = 'profiles/web/open-boot.log';
const rescueLog = 'profiles/web/rescue-daemon.log';
const bsdDenied = (rel) => `tar.EXE: Couldn't open .dsh/${rel}: Permission denied`;
const bsdTail = 'tar.EXE: Error exit delayed from previous errors';
async function logFixture(t, outcomes, overrides, rels = [heldLog]) {
  const f = await fixture(t, outcomes, overrides);
  f.options.argv[0] = BSD;
  f.options.sourceRoot = path.join(f.options.cwd, '.dsh');
  f.options.archiveBase = '.dsh';
  for (const rel of rels) {
    const file = path.join(f.options.sourceRoot, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'synthetic log');
  }
  return f;
}

test('known Windows runtime logs are excluded only after an explicit failure, with anchored literal paths', async t => {
  const second = 'profiles/测试[web]/open-boot-window.stderr.log';
  const f = await logFixture(t, [{ exitCode: 1, stderr: [bsdDenied(heldLog), bsdDenied(second), bsdTail].join('\r\n') }, { exitCode: 0 }], {}, [heldLog, second]);
  f.options.argv[0] = 'tar';
  assert.deepEqual(await createBackupArchive(f.options), { executable: 'tar', retried: true, omittedRuntimeLogs: [heldLog, second] });
  assert.deepEqual(f.calls[1].spec.argv, ['tar', '--exclude=^.dsh/profiles/web/open-boot.log', '--exclude=^.dsh/profiles/测试\\[web\\]/open-boot-window.stderr.log', ...f.options.argv.slice(1)]);
  assert.equal(await fs.readFile(f.archive, 'utf8'), 'complete');
});

test('#149 retries a locked rescue-daemon.log, alone or with the startup log', async t => {
  for (const rels of [[rescueLog], [heldLog, rescueLog]]) {
    const f = await logFixture(t, [
      { exitCode: 1, stderr: [...rels.map(bsdDenied), bsdTail].join('\r\n') },
      { exitCode: 0 },
    ], {}, rels);
    assert.deepEqual(await createBackupArchive(f.options), {
      executable: BSD, retried: true, omittedRuntimeLogs: rels,
    });
    assert.deepEqual(f.calls[1].spec.argv, [
      BSD, ...rels.map(rel => `--exclude=^.dsh/${rel}`), ...f.options.argv.slice(1),
    ]);
    assert.equal(await fs.readFile(f.archive, 'utf8'), 'complete');
  }
});

test('#149 accumulates separate Windows denials before a successful archive', async t => {
  const f = await logFixture(t, [
    { exitCode: 1, stderr: bsdDenied(heldLog) },
    { exitCode: 1, stderr: bsdDenied(rescueLog) },
    { exitCode: 0 },
  ], {}, [heldLog, rescueLog]);
  const result = await createBackupArchive(f.options);
  assert.deepEqual(result.omittedRuntimeLogs, [heldLog, rescueLog]);
  assert.deepEqual(f.calls[1].spec.argv.slice(1, 2), ['--exclude=^.dsh/' + heldLog]);
  assert.deepEqual(f.calls[2].spec.argv, [
    BSD, '--exclude=^.dsh/' + heldLog, '--exclude=^.dsh/' + rescueLog, ...f.options.argv.slice(1),
  ]);
  assert.equal(await fs.readFile(f.archive, 'utf8'), 'complete');
});

test('repeating a denial after its exclusion stops immediately', async t => {
  const f = await logFixture(t, Array(2).fill({ exitCode: 1, stderr: bsdDenied(rescueLog) }), {}, [rescueLog]);
  await assert.rejects(createBackupArchive(f.options), /rescue-daemon\.log[\s\S]+重试失败[\s\S]+rescue-daemon\.log/);
  assert.equal(f.calls.length, 2);
});

test('Windows log recovery stops after three retries even with new known logs', async t => {
  const rels = [heldLog, rescueLog, 'profiles/a/rescue-daemon.log', 'profiles/b/rescue-daemon.log'];
  const f = await logFixture(t, rels.map(rel => ({ exitCode: 1, stderr: bsdDenied(rel) })), {}, rels);
  await assert.rejects(createBackupArchive(f.options), error => {
    for (const rel of rels) assert.ok(error.message.includes(rel), rel);
    return true;
  });
  assert.equal(f.calls.length, 4);
});

test('a different Windows crash during log recovery does not start Node launcher recovery', async t => {
  const f = await logFixture(t, [{ exitCode: 1, stderr: bsdDenied(rescueLog) }, { exitCode: AV }], {}, [rescueLog]);
  await assert.rejects(createBackupArchive(f.options), /rescue-daemon\.log[\s\S]+0xC0000005/);
  assert.equal(f.calls.length, 2);
});

test('a readable runtime log is not excluded on the first attempt', async t => {
  const f = await logFixture(t, [{ exitCode: 0 }], {}, [heldLog, rescueLog]);
  assert.deepEqual(await createBackupArchive(f.options), { executable: BSD, retried: false });
  assert.deepEqual(f.calls[0].spec.argv, f.options.argv);
});

const unrelatedFiles = [
  'sessions/session.v4.jsonl',
  'rescue-daemon.log',
  'profiles/web/rescue-daemon-extra.log',
  'workspaces/profiles/web/rescue-daemon.log',
  'profiles/web/debug.log',
  'workspaces/profiles/web/open-boot.log',
];

for (const [name, stderr] of Object.entries({
  session: bsdDenied('sessions/session.v4.jsonl'),
  'rescue log outside a profile': bsdDenied('rescue-daemon.log'),
  'lookalike rescue log': bsdDenied('profiles/web/rescue-daemon-extra.log'),
  'rescue log in a nested workspace': bsdDenied('workspaces/profiles/web/rescue-daemon.log'),
  'mixed rescue log and session errors': [bsdDenied(rescueLog), bsdDenied('sessions/session.v4.jsonl'), bsdTail].join('\n'),
  'arbitrary log': bsdDenied('profiles/web/debug.log'),
  'log outside root profile': bsdDenied('workspaces/profiles/web/open-boot.log'),
  traversal: bsdDenied('profiles/../open-boot.log'),
  'mixed log and session errors': [bsdDenied(heldLog), bsdDenied('sessions/session.v4.jsonl'), bsdTail].join('\n'),
  'mixed log and disk errors': [bsdDenied(heldLog), 'tar.EXE: Write error', bsdTail].join('\n'),
  'unrecognized tar text': 'tar: .dsh/profiles/web/open-boot.log: Cannot open: Permission denied',
})) {
  test(`Windows fails closed for ${name}`, async t => {
    const f = await logFixture(t, [{ exitCode: 1, stderr }], {}, [heldLog, rescueLog, ...unrelatedFiles]);
    await assert.rejects(createBackupArchive(f.options), /tar 归档失败/);
    assert.equal(f.calls.length, 1);
  });
}

test('do not exclude an apparent log that is really a directory', async t => {
  const f = await logFixture(t, [{ exitCode: 1, stderr: bsdDenied(rescueLog) }], {}, []);
  await fs.mkdir(path.join(f.options.sourceRoot, rescueLog), { recursive: true });
  await assert.rejects(createBackupArchive(f.options), /tar 归档失败/);
  assert.equal(f.calls.length, 1);
});

test('log fallback refuses incomplete stderr evidence', async t => {
  const f = await logFixture(t, [{ exitCode: 1 }]);
  const spawn = f.subprocess.spawn;
  f.subprocess.spawn = spec => ({
    ...spawn(spec),
    collected: { stderr: { readFrom: () => ({ text: bsdDenied(heldLog), lossy: true }) } },
  });
  await assert.rejects(createBackupArchive(f.options), /tar 归档失败/);
  assert.equal(f.calls.length, 1);
});

test('required-file failure after log fallback remains fatal with both diagnostics', async t => {
  const f = await logFixture(t, [{ exitCode: 1, stderr: bsdDenied(rescueLog) }, { exitCode: 1, stderr: bsdDenied('sessions/session.v4.jsonl') }], {}, [rescueLog]);
  await assert.rejects(createBackupArchive(f.options), /rescue-daemon\.log[\s\S]+重试失败[\s\S]+session\.v4\.jsonl/);
  assert.equal(f.calls.length, 2);
});

test('non-Windows tar does not use the Windows log fallback', async t => {
  const f = await logFixture(t, [{ exitCode: 1, stderr: bsdDenied(heldLog) }], { platform: 'linux' });
  await assert.rejects(createBackupArchive(f.options), /tar 归档失败/);
  assert.equal(f.calls.length, 1);
});
