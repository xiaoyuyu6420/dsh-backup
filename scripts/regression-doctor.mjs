/** #143: synthetic logs only, through the command/tool/panel/timer/rescue entry points. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import * as zlib from 'node:zlib';
import { SESSION_LIMITS, decodeZstdLog, decodePlainLog, readSessionBytes, SessionLimitError, SessionCorruptError } from '../lib/session-log.js';
import { installSmokeStubs, makeCtx, mkTmpHome, tarList, rmTemp } from './smoke.mjs';
await installSmokeStubs();
const { apply } = await import('../lib/index.js');
const header = JSON.stringify({ type: 'session', version: 4, id: 'synthetic-143', createdAt: 0, delegationDepth: 0 }) + '\n';
const line = JSON.stringify({ type: 'future', data: 'x'.repeat(1024 * 1024) }) + '\n';
const compress = (s) => zlib.zstdCompressSync(Buffer.from(s));
const hasZstd = typeof zlib.zstdCompressSync === 'function';
let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`PASS ${name}`); }
const exists = (p) => fs.stat(p).then(() => true, () => false);
const t = await mkTmpHome();
try {
  // Git may check out text as CRLF on Windows; compare source after normalizing EOLs.
  const sourceText = async (rel) => (await fs.readFile(new URL(rel, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const lib = await sourceText('../lib/session-log.js');
  const rescue = await sourceText('../rescue/rescue.mjs');
  check('standalone rescue reader stays identical to shared reader', () => assert.equal(
    rescue.split('// BEGIN BOUNDED SESSION READER\n')[1].split('// END BOUNDED SESSION READER')[0],
    lib.slice(lib.indexOf('// Mirrored'), lib.indexOf('\nexport {'))));
  check('plain line budget and empty-line semantics', () => {
    assert.deepEqual(decodePlainLog(Buffer.from(header + '\n{}')), [header.trim(), '{}']);
    assert.throws(() => decodePlainLog(Buffer.from('{}\n'.repeat(SESSION_LIMITS.lines + 1))), SessionLimitError);
    assert.throws(() => decodePlainLog(Buffer.alloc(SESSION_LIMITS.line + 1, 120)), SessionLimitError);
  });
  const sparse = `${t.dir}/over-limit`;
  const fd = await fs.open(sparse, 'w'); await fd.truncate(SESSION_LIMITS.input + 1); await fd.close();
  await assert.rejects(readSessionBytes(sparse), SessionLimitError); checks++;
  await assert.rejects(readSessionBytes(`${t.dir}/missing`), { code: 'ENOENT' }); checks++;
  await fs.writeFile(`${t.dsh}/.credentials.yaml`, 'version: 1\nkey: synthetic\n');
  const sessionDir = `${t.dsh}/sessions/synthetic-143`;
  await fs.mkdir(sessionDir, { recursive: true });
  const rel = `sessions/synthetic-143/session.v4.jsonl${hasZstd ? '.zstd' : ''}`;
  const largeFile = `${t.dsh}/${rel}`;
  const good = hasZstd ? compress(header) : Buffer.from(header);
  // 65 small, highly compressible frames exceed the cumulative decoded budget without
  // allocating a 65 MiB string. The bytes on disk are only a few KiB.
  const large = hasZstd ? Buffer.concat([good, ...Array(65).fill(compress(line))]) : Buffer.from(header + '{}\n'.repeat(SESSION_LIMITS.lines));
  if (hasZstd) {
    check('cumulative decoded budget, one-frame bomb and frame-count budget are unverified', () => {
      assert.throws(() => decodeZstdLog(large), SessionLimitError);
      assert.throws(() => decodeZstdLog(Buffer.concat([good, compress(Buffer.alloc(SESSION_LIMITS.frame + 1, 120))])), SessionLimitError);
      assert.throws(() => decodeZstdLog(Buffer.concat([good, ...Array(SESSION_LIMITS.frames).fill(compress(''))])), SessionLimitError);
    });
    check('UTF-8 and logical lines can cross frame boundaries', () => {
      const raw = Buffer.from('{"text":"鱼"}\n'); const cut = raw.indexOf(Buffer.from('鱼')) + 1;
      const r = decodeZstdLog(Buffer.concat([good, compress(raw.subarray(0, cut)), compress(raw.subarray(cut))]));
      assert.equal(r.lines[1], '{"text":"鱼"}');
    });
    check('container corruption remains corruption', () => {
      assert.throws(() => decodeZstdLog(Buffer.concat([good, Buffer.from([1])])), SessionCorruptError);
      assert.throws(() => decodeZstdLog(compress(header + '{}\n'), { checkHeaderFrame: true }), SessionCorruptError);
    });
  }
  await fs.writeFile(largeFile, large);
  const mock = makeCtx(t); apply(mock.ctx, { keep: 1 });
  await new Promise((r) => setTimeout(r, 80));
  const panel = mock.services.find((s) => s.name === 'backupPanel');
  let scan = await panel.doctorScan();
  check('panel Doctor marks over-limit content unverified with no repair candidates', () => {
    assert.equal(scan.corruptCount, 0); assert.equal(scan.skippedCount, 1);
    assert.equal(scan.unverified[0].rel, rel); assert.match(scan.summary, /未能深度校验/);
  });
  if (hasZstd) {
    const brokenHeader = compress('{"type":"model/selection","seq":13311}\n');
    await fs.writeFile(largeFile, Buffer.concat([brokenHeader, ...Array(65).fill(compress(line))]));
    const provenBad = await panel.doctorScan();
    check('proven bad first header still wins before a later resource limit', () => { assert.equal(provenBad.corruptCount, 1); assert.equal(provenBad.skippedCount, 0); });
    const checksum = zlib.zstdCompressSync(Buffer.from(header), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
    checksum[checksum.length - 1] ^= 1;
    await fs.writeFile(largeFile, checksum);
    const damaged = await panel.doctorScan();
    check('native checksum failure remains confirmed corruption', () => { assert.equal(damaged.corruptCount, 1); assert.equal(damaged.skippedCount, 0); });
    await fs.writeFile(largeFile, large);
  }
  const repairNone = await mock.handler('doctor --repair');
  check('command repair does not require an archive or touch an unverified file', () => {
    assert.equal(repairNone.kind, 'success'); assert.match(repairNone.text, /未能深度校验/);
  });
  assert.deepEqual(await fs.readFile(largeFile), large);
  const toolScan = await mock.tool().execute({ mode: 'doctor' }, {});
  check('model tool reports skipped coverage separately', () => assert.equal(toolScan.skippedCount, 1));
  if (hasZstd) {
    const rewind = await panel.sessionRewindPreview('synthetic-143');
    check('oversize rewind preview fails safely without a new session', () => { assert.equal(rewind.ok, false); assert.match(rewind.summary, /资源上限/); });
    assert.deepEqual(await fs.readFile(largeFile), large);
  }
  const migration = await mock.handler('migrate-check');
  check('migration preflight does not declare oversize logs broken', () => {
    assert.match(migration.text, /跳过|未预检|未验证|未能判定/); assert.doesNotMatch(migration.text, /doctor 体检会按损坏处理/);
  });
  await fs.mkdir(t.root, { recursive: true });
  // v4 origins must survive both archive validation and standalone repair.
  const child = (origin, parentSession) => JSON.stringify({
    ...JSON.parse(header), id: origin, isSeeded: false, origin, parentSession,
  }) + '\n';
  const children = ['side', 'rewind'].map(origin => ({
    origin, file: `${t.dsh}/sessions/${origin}/session.v4.jsonl`,
  }));
  for (const { origin, file } of children) {
    await fs.mkdir(`${t.dsh}/sessions/${origin}`, { recursive: true });
    await fs.writeFile(file, child(origin, 'archived'));
  }
  // Archive names use local time. UTC sentinels can fall in a different retention day.
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('');
  const old = ['000000001', '000000002'].map((stamp) => `${t.root}/dsh-${today}-${stamp}.tar.gz`);
  for (const p of old) await fs.writeFile(p, 'synthetic rotation sentinel');
  const backup = await panel.backup(1);
  const entries = await tarList(t.root, backup.path.split('/').pop());
  check('real tar backup includes unverified sessions and keeps rotation active', () => {
    assert.equal(backup.archiveStatus, 'unverified'); assert.equal(backup.retentionPaused, false);
    assert.deepEqual(backup.quarantined, []); assert.ok(backup.stale > 0);
    assert.ok(entries.includes(`.dsh/${rel}`));
  });
  assert.ok((await Promise.all(old.map(exists))).some((present) => !present));
  const extracted = spawnSync('tar', ['-xOzf', backup.path.split('/').pop(), `.dsh/${rel}`], { cwd: t.root, maxBuffer: large.length + 1024 });
  check('archived unverified bytes are exact', () => { assert.equal(extracted.status, 0); assert.deepEqual(extracted.stdout, large); });
  const meta = JSON.parse(await fs.readFile(`${backup.path}.meta.json`, 'utf8'));
  check('archive metadata persists verification limits', () => { assert.equal(meta.archiveStatus, 'unverified'); assert.equal(meta.validation.unverified[0].rel, rel); });
  for (const { origin, file } of children) {
    assert.ok(entries.includes(`.dsh/sessions/${origin}/session.v4.jsonl`));
    await fs.writeFile(file, child(origin, 'current'));
  }
  const standalone = spawnSync(process.execPath, [`${t.root}/rescue.mjs`, 'doctor', '--repair'], { env: { ...process.env, DSH_HOME: t.dsh }, encoding: 'utf8' });
  check('copied standalone rescue never repairs over-limit content', () => { assert.equal(standalone.status, 0, standalone.stderr); assert.match(standalone.stdout, /未能深度校验/); });
  assert.deepEqual(await fs.readFile(largeFile), large);
  for (const { origin, file } of children) {
    const actual = await fs.readFile(file, 'utf8');
    check(`rescue preserves live ${origin} lineage`, () => assert.equal(actual, child(origin, 'current')));
    await fs.rm(file);
  }
  const preview = await mock.handler(`restore ${backup.path.split('/').pop()} --dry-run`);
  check('restore preview carries unverified-content warning', () => assert.match(preview.text, /会话未全部验证/));
  // A broken current log restored from an oversized backup must not claim healthy.
  await fs.writeFile(largeFile, hasZstd ? compress('{"type":"model/selection","seq":13311}\n') : Buffer.from('{"type":"model/selection","seq":13311}\n'));
  const repaired = await panel.doctorRepair(backup.path.split('/').pop());
  check('repair from unverified archive does not claim a healthy recheck', () => { assert.match(repaired.summary, /恢复后未验证/); assert.doesNotMatch(repaired.summary, /复检全部健康/); });
  assert.deepEqual(await fs.readFile(largeFile), large);
  if (process.platform !== 'win32') {
    const unreadable = `${sessionDir}/session.v2.jsonl`;
    await fs.symlink(`${t.dir}/nonexistent`, unreadable);
    const unavailable = await panel.doctorScan();
    check('read errors are unverified and cannot authorize repair', () => { assert.equal(unavailable.corruptCount, 0); assert.equal(unavailable.skippedCount, 2); });
    await fs.unlink(unreadable);
  }
  const bad = `${sessionDir}/session.v3.jsonl`;
  await fs.writeFile(bad, '{"type":"model/selection","seq":13311}\n');
  scan = await panel.doctorScan();
  check('missing session header is still proven corruption alongside unverified content', () => {
    assert.equal(scan.corruptCount, 1); assert.equal(scan.skippedCount, 1); assert.match(scan.corrupt[0].reason, /type 不是/);
  });
  const sentinel = `${t.root}/dsh-${today}-000000003.tar.gz`; await fs.writeFile(sentinel, 'preserve me');
  const logs = [], warnings = [], errors = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  async function tick() {
    const index = mock.timeouts.length;
    await mock.handler('auto 2');
    console.log = (...a) => logs.push(a.join(' ')); console.warn = (...a) => warnings.push(a.join(' ')); console.error = (...a) => errors.push(a.join(' '));
    try { await mock.timeouts[index].fn(); } finally { Object.assign(console, orig); }
    return JSON.parse(await fs.readFile(`${t.root}/auto.json`, 'utf8'));
  }
  let state = await tick();
  check('automatic incomplete archive is a persistent warning, not fatal failure or clean success', () => {
    assert.equal(state.lastAutoWarning.status, 'incomplete'); assert.equal(state.lastAutoError, null);
    assert.ok(state.lastAutoAt); assert.ok(warnings.some((s) => s.includes('归档不完整')));
    assert.ok(!logs.some((s) => s.includes('自动备份完成'))); assert.equal(errors.length, 0);
  });
  assert.ok(await exists(sentinel));
  const archiveNames = (await fs.readdir(t.root)).filter((n) => /^dsh-\d.*\.tar\.gz$/.test(n)).sort();
  const incomplete = `${t.root}/${archiveNames.at(-1)}`;
  const autoEntries = await tarList(t.root, incomplete.split('/').pop());
  check('automatic tar excludes only proven corruption', () => {
    assert.ok(autoEntries.includes(`.dsh/${rel}`)); assert.ok(!autoEntries.includes('.dsh/sessions/synthetic-143/session.v3.jsonl'));
  });
  const mock2 = makeCtx(t); apply(mock2.ctx, { keep: 1 }); await new Promise((r) => setTimeout(r, 80));
  const resumed = await mock2.handler('auto status');
  check('warning survives restart in command and panel status', () => assert.match(resumed.text, /归档不完整/));
  assert.match((await mock2.services.find((s) => s.name === 'backupPanel').status()).autoNotice, /归档不完整/);
  await fs.rm(bad); state = await tick();
  check('only oversized content produces unverified warning, with no retention pause', () => { assert.equal(state.lastAutoWarning.status, 'unverified'); assert.equal(state.lastAutoError, null); });
  assert.equal(await exists(sentinel), false);
  const originalResolve = mock.ctx.subprocess.resolveExecutable;
  mock.ctx.subprocess.resolveExecutable = async () => { throw new Error('synthetic fatal spawn failure'); };
  state = await tick();
  check('fatal archive failure stays distinct from verification warnings', () => { assert.match(state.lastAutoError.message, /synthetic fatal/); assert.equal(state.lastAutoWarning, null); });
  mock.ctx.subprocess.resolveExecutable = originalResolve;
  await fs.writeFile(largeFile, good); state = await tick();
  check('subsequent healthy success clears both warning and failure', () => { assert.equal(state.lastAutoWarning, null); assert.equal(state.lastAutoError, null); });
  assert.ok((await fs.readdir(sessionDir)).filter((n) => n.includes('.corrupt-')).length === 1, 'only the deliberately broken log was repaired');
  const runtimeRoot = `${t.dsh}/dsh-runtimes`;
  await fs.mkdir(`${runtimeRoot}/primary/dependencies/python/Lib/site-packages/synthetic/d/e`, { recursive: true });
  const runtimeScan = await panel.doctorScan();
  check('DSH runtime dependencies are skipped by the session scan', () => {
    assert.equal(runtimeScan.incomplete, false);
    assert.deepEqual(runtimeScan.scanIssues, []);
  });
  await fs.rm(runtimeRoot, { recursive: true });
  const deepRoot = `${t.dsh}/deep-synthetic`;
  await fs.mkdir(`${deepRoot}/${Array(9).fill('d').join('/')}`, { recursive: true });
  const partialScan = await panel.doctorScan();
  const partialBackup = await panel.backup(1);
  check('directory scan limits remain explicit and preserve retention safety', () => {
    assert.equal(partialScan.incomplete, true); assert.equal(partialBackup.archiveStatus, 'unverified');
    assert.equal(partialBackup.retentionPaused, true); assert.equal(partialBackup.validation.scanIncomplete, true);
  });
  check('#155 depth diagnostic is coarse and shared by panel and CLI', () => {
    assert.deepEqual(partialScan.scanIssues, ['depth_limit']);
    assert.deepEqual(partialBackup.validation.scanIssues, ['depth_limit']);
    assert.match(partialScan.summary, /目录深度上限/);
    assert.doesNotMatch(partialScan.summary, /deep-synthetic/);
  });
  const partialCLI = await mock.handler('doctor');
  assert.match(partialCLI.text, /目录深度上限/); checks++;
  await fs.rm(deepRoot, { recursive: true });
  const absentRoot = t.dsh + '-temporarily-unavailable';
  await fs.rename(t.dsh, absentRoot);
  try {
    const unread = await panel.doctorScan();
    check('#155 unavailable directory yields a path-free diagnostic and never claims coverage', () => {
      assert.equal(unread.incomplete, true);
      assert.deepEqual(unread.scanIssues, ['directory_read']);
      assert.match(unread.summary, /目录未能读取/);
      assert.ok(!unread.summary.includes(t.dsh));
    });
  } finally { await fs.rename(absentRoot, t.dsh); }
  assert.deepEqual((await panel.doctorScan()).scanIssues, []); checks++;
  const capHome = await mkTmpHome();
  const capFixture = capHome.dsh;
  try {
    await fs.rm(`${capFixture}/sessions`, { recursive: true });
    const capHost = makeCtx(capHome);
    apply(capHost.ctx, { keep: 7 });
    const capPanel = capHost.services.find((s) => s.name === 'backupPanel');
    for (let start = 0; start < 4001; start += 64) {
      await Promise.all(Array.from({length: Math.min(64, 4001 - start)}, async (_, offset) => {
        const dir = `${capFixture}/${String(start + offset).padStart(4, '0')}`;
        await fs.mkdir(dir);
        await fs.writeFile(`${dir}/session.v4.jsonl`, header);
      }));
    }
    const rescueCoverage = () => {
      // Make README trail the candidates regardless of filesystem enumeration.
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs/promises';
        const list = fs.readdir;
        fs.readdir = async (...args) => {
          const entries = await list(...args);
          return args[1]?.withFileTypes ? entries.sort((a,b) => Number(a.name==='README')-Number(b.name==='README')) : entries;
        };
        await import(${JSON.stringify(new URL('../rescue/rescue.mjs', import.meta.url).href)});
      `, 'rescue.mjs', 'doctor', '--root', capHome.root], {
        env: { ...process.env, DSH_HOME: capFixture }, encoding: 'utf8', timeout: 60000,
      });
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, /4000 健康/);
      return child.stdout.includes('未覆盖');
    };
    check('standalone Doctor reports a real overflow', () => assert.equal(rescueCoverage(), true));
    const capped = await capPanel.doctorScan();
    check('#155 file limit distinguishes coverage from skipped log validation', () => {
      assert.equal(capped.incomplete, true);
      assert.equal(capped.scanned, 4000);
      assert.deepEqual(capped.scanIssues, ['candidate_limit']);
      assert.match(capped.summary, /会话文件数上限/);
      assert.doesNotMatch(capped.summary, /candidate-limit-synthetic/);
    });
    await fs.rm(`${capFixture}/4000`, { recursive: true });
    await fs.writeFile(`${capFixture}/README`, 'not a session log');
    await fs.mkdir(`${capFixture}/vault`);
    check('standalone Doctor ignores unrelated trailing files at the limit', () => assert.equal(rescueCoverage(), false));
    const readdir = fs.readdir;
    let order = 'first';
    // Force the two orders only for this synthetic directory; OS enumeration is unspecified.
    fs.readdir = async (dir, options) => {
      const entries = await readdir(dir, options);
      if (String(dir).replaceAll('\\', '/') !== capFixture.replaceAll('\\', '/') || !options?.withFileTypes) return entries;
      const sorted = entries.sort((a, b) => a.name.localeCompare(b.name));
      const candidates = sorted.filter((d) => /^\d{4}$/.test(d.name));
      const other = sorted.filter((d) => !/^\d{4}$/.test(d.name));
      return order === 'first' ? [...other, ...candidates] : [...candidates, ...other];
    };
    syncBuiltinESMExports();
    try {
      for (order of ['first', 'last']) {
        const exact = await capPanel.doctorScan();
        check(`#155 exact cap ignores README and explicitly skipped directory (${order})`, () => {
          assert.equal(exact.scanned, 4000);
          assert.equal(exact.incomplete, false);
          assert.deepEqual(exact.scanIssues, []);
        });
      }
      await fs.mkdir(`${capFixture}/unvisited`);
      const unknown = await capPanel.doctorScan();
      check('#155 exact cap stays incomplete with an unvisited eligible directory', () => {
        assert.equal(unknown.scanned, 4000);
        assert.equal(unknown.incomplete, true);
        assert.deepEqual(unknown.scanIssues, ['candidate_limit']);
      });
    } finally {
      fs.readdir = readdir;
      syncBuiltinESMExports();
    }
  } finally { await rmTemp(capHome.dir); }


  // #155: a skipped decode is not the same as incomplete directory coverage.
  const rotation = await mkTmpHome();
  try {
    await fs.mkdir(`${rotation.dsh}/sessions/rotation`, { recursive: true });
    const rotationRel = `sessions/rotation/${rel.split('/').at(-1)}`;
    const rotationFile = `${rotation.dsh}/${rotationRel}`;
    await fs.writeFile(rotationFile, good);
    const harness = makeCtx(rotation);
    apply(harness.ctx, { keep: 7 });
    const rotationPanel = harness.services.find((s) => s.name === 'backupPanel');
    const healthy = await rotationPanel.backup(7);
    assert.equal(healthy.archiveStatus, 'complete');
    const healthyName = healthy.path.split('/').at(-1);
    const todayPrefix = healthyName.match(/^dsh-\d{8}-/)[0];
    const healthyArchive = await fs.readFile(healthy.path);
    await fs.unlink(healthy.path);
    const list = async () => (await fs.readdir(rotation.root)).filter(n => /^dsh-\d.*\.tar\.gz$/.test(n)).sort();
    for (let i = 1; i <= 7; i++) {
      await fs.writeFile(`${rotation.root}/${todayPrefix}00000000${i}.tar.gz`, healthyArchive);
    }
    await fs.writeFile(rotationFile, large);
    async function rotationTick(blocked) {
      const before = await list();
      const index = harness.timeouts.length;
      await harness.handler('auto 2');
      await harness.timeouts[index].fn();
      const after = await list();
      const added = after.filter(n => !before.includes(n));
      assert.equal(added.length, 1, 'each tick writes a distinct archive');
      const name = added[0];
      const expected = [...before, name].sort();
      assert.deepEqual(after, blocked ? expected : expected.slice(-7));
      const meta = JSON.parse(await fs.readFile(`${rotation.root}/${name}.meta.json`, 'utf8'));
      const receipt = JSON.parse(await fs.readFile(`${rotation.root}/auto.json`, 'utf8'));
      assert.equal(meta.validation.scanIncomplete, blocked);
      assert.deepEqual(meta.validation.unverified.map(entry => entry.rel), [rotationRel]);
      assert.equal(receipt.lastAutoError, null);
      assert.equal(receipt.lastAutoWarning.status, 'unverified');
      assert.equal(receipt.lastAutoWarning.message.includes('已暂停轮换'), blocked);
      assert.deepEqual(meta.validation.scanIssues, blocked ? ['depth_limit'] : undefined);
      assert.equal(receipt.lastAutoWarning.message.includes('目录深度上限'), blocked);
      assert.doesNotMatch(receipt.lastAutoWarning.message, /extra-directory|sessions\/deep/);
      const payload = spawnSync('tar', ['-xOzf', name, `.dsh/${rotationRel}`], { cwd: rotation.root, maxBuffer: large.length + 1024 });
      assert.equal(payload.status, 0, payload.stderr?.toString());
      assert.deepEqual(payload.stdout, large);
      assert.deepEqual(await fs.readFile(rotationFile), large);
    }
    await rotationTick(false);
    for (const subtree of ['extra-directory', 'sessions/deep']) {
      const root = `${rotation.dsh}/${subtree}`;
      const deep = `${root}/${Array(9).fill('d').join('/')}`;
      await fs.mkdir(deep, { recursive: true });
      if (subtree.startsWith('sessions/')) await fs.writeFile(`${deep}/session.v4.jsonl`, header);
      await rotationTick(true);
      await fs.rm(root, { recursive: true });
      await rotationTick(false);
    }
    check('#155 automatic keep=7 pauses and resumes on coverage while the same skipped bytes stay archived', () => {});
  } finally { await rmTemp(rotation.dir); }
  // #155: manual expiry cleanup must preserve archives if Doctor cannot finish.
  const expiry = await mkTmpHome();
  try {
    const session = `${expiry.dsh}/sessions/expiry/session.v4.jsonl`;
    await fs.mkdir(session.slice(0, session.lastIndexOf('/')), { recursive: true });
    await fs.writeFile(session, header);
    const harness = makeCtx(expiry);
    apply(harness.ctx, { keep: 7 });
    const expiryPanel = harness.services.find((s) => s.name === 'backupPanel');
    const healthy = await expiryPanel.backup(7);
    assert.equal(healthy.archiveStatus, 'complete');
    const prefix = healthy.path.split('/').at(-1).match(/^dsh-\d{8}-/)[0];
    const redundant = `${prefix}000000000.tar.gz`;
    const keepNames = Array.from({ length: 7 }, (_, i) => `${prefix}23595999${i}.tar.gz`);
    const daily = 'dsh-20200101-000000000.tar.gz';
    const archive = await fs.readFile(healthy.path);
    await fs.unlink(healthy.path);
    for (const name of [...keepNames, redundant, daily]) await fs.writeFile(`${expiry.root}/${name}`, archive);
    const sidecar = `${expiry.root}/${redundant}.sha256`;
    await fs.writeFile(sidecar, 'synthetic checksum marker');
    const partial = `${expiry.dsh}/extra/${Array(9).fill('d').join('/')}`;
    await fs.mkdir(partial, { recursive: true });
    const scan = await expiryPanel.doctorScan();
    assert.equal(scan.incomplete, true);
    assert.equal(scan.corruptCount, 0);
    const stopped = await expiryPanel.cleanup('expired');
    assert.match(stopped.summary, /未完成/);
    assert.equal(stopped.removed, 0);
    const cliStopped = await harness.handler('disk clean-expired');
    assert.match(cliStopped.text, /未完成/);
    async function assertArchive(name) {
      assert.deepEqual(await fs.readFile(`${expiry.root}/${name}`), archive);
    }
    await assertArchive(redundant);
    assert.equal(await exists(sidecar), true);
    await fs.rm(`${expiry.dsh}/extra`, { recursive: true });
    await fs.writeFile(session, '{"type":"wrong"}\n');
    const corrupt = await expiryPanel.doctorScan();
    assert.equal(corrupt.incomplete, false);
    assert.equal(corrupt.corruptCount, 1);
    const corruptStopped = await harness.handler('disk clean-expired');
    assert.match(corruptStopped.text, /损坏会话/);
    await assertArchive(redundant);
    assert.equal(await exists(sidecar), true);
    await fs.writeFile(session, header);
    const resumed = await expiryPanel.cleanup('expired');
    assert.deepEqual(resumed.names, [redundant]);
    assert.equal(await exists(`${expiry.root}/${redundant}`), false);
    assert.equal(await exists(sidecar), false);
    for (const name of [...keepNames, daily]) await assertArchive(name);
    check('#155 manual cleanup blocks on incomplete and corrupt scans, then prunes only redundant archives', () => {});
  } finally { await rmTemp(expiry.dir); }
  console.log(`PASS ${checks} Doctor/backup regressions (${process.version}; zstd=${hasZstd})`);
} finally { await rmTemp(t.dir); }
