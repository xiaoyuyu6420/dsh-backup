/** #147/#149: real Windows System32 bsdtar and synthetic files, through the plugin entry points. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { installSmokeStubs, makeCtx, mkTmpHome, rmTemp } from './smoke.mjs';

assert.equal(process.platform, 'win32', 'Requires Windows sharing semantics');
const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const version = spawnSync(tar, ['--version'], { encoding: 'utf8', timeout: 10000 });
assert.equal(version.status, 0, version.error?.message || version.stderr);
assert.match(version.stdout, /bsdtar/i);
console.log(version.stdout.trim());
await installSmokeStubs();
const { apply } = await import('../lib/index.js');
const t = await mkTmpHome();
const log = 'profiles/web/rescue-daemon.log';
const startupLog = 'profiles/web/open-boot.log';
const duplicate = 'workspaces/keep/.dsh/' + log;
const session = 'sessions/synthetic-147/session.v4.jsonl';
const header = JSON.stringify({ type: 'session', version: 4, id: 'synthetic-147', createdAt: 0, delegationDepth: 0 }) + '\n';
const held = new Set();
async function startWriter(rel, share) {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$file = [IO.File]::Open($env:PROBE_FILE, 'Append', 'Write', '${share}'); try { [Console]::WriteLine('READY'); [void][Console]::ReadLine() } finally { $file.Dispose() }`],
    { env: { ...process.env, PROBE_FILE: path.join(t.dsh, rel) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  void closed.catch(() => {});
  const writer = { child, closed };
  held.add(writer);
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  let timer;
  try {
    await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => assert.match(String(chunk), /READY/)),
      closed.then(() => { throw new Error('Writer exited before READY: ' + error); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Writer did not become ready: ' + error)), 15000); }),
    ]);
  } finally { clearTimeout(timer); }
  return writer;
}
async function stopWriter(writer) {
  writer.child.stdin.end('stop\n');
  await writer.closed;
  held.delete(writer);
}
function runTar(args) {
  const r = spawnSync(tar, args, { cwd: t.root, encoding: 'utf8', timeout: 20000 });
  if (r.error) throw r.error;
  return r;
}
function listing(name) {
  const r = runTar(['-tzf', name]);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split(/\r?\n/);
}
try {
  for (const [rel, data] of [[log, 'optional'], [startupLog, 'optional startup'], [duplicate, 'must retain this separate file'], [session, header]]) {
    const file = path.join(t.dsh, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }
  const mock = makeCtx(t);
  const resolveCmd = mock.ctx.subprocess.resolveExecutable;
  mock.ctx.subprocess.resolveExecutable = async (name) => name === 'tar' ? tar : resolveCmd(name);
  apply(mock.ctx, { keep: 1 });
  const panel = mock.services.find(s => s.name === 'backupPanel');
  const clean = await panel.backup(1);
  const first = path.basename(clean.path);
  assert.equal(clean.archiveStatus, 'complete');
  const cleanEntries = listing(first);
  assert.ok(cleanEntries.includes('.dsh/' + log));
  assert.ok(cleanEntries.includes('.dsh/' + startupLog));

  // Some newer native tar builds might permit FileShare.ReadWrite. Report the
  // result, then force a held-open read denial with share=None if necessary.
  let writer = await startWriter(log, 'ReadWrite');
  const rawArgs = ['-cf', 'raw-149.tar', '-C', t.home, '.dsh/' + log];
  const appendResult = runTar(rawArgs);
  console.log('Native tar with append writer sharing ReadWrite:', appendResult.status, appendResult.stderr.trim());
  if (appendResult.status === 0) {
    await stopWriter(writer);
    writer = await startWriter(log, 'None');
  }
  const raw = runTar(rawArgs);
  assert.equal(raw.status, 1, raw.stderr);
  assert.match(raw.stderr, /Couldn't open .*rescue-daemon\.log: Permission denied/);
  await fs.rm(path.join(t.root, 'raw-149.tar'), { force: true });

  await new Promise(resolve => setTimeout(resolve, 1100));
  const repaired = await panel.backup(1);
  const name = path.basename(repaired.path);
  assert.notEqual(name, first);
  assert.equal(repaired.archiveStatus, 'incomplete');
  assert.equal(repaired.retentionPaused, true);
  assert.equal(repaired.stale, 0);
  assert.deepEqual(repaired.omittedRuntimeLogs, [log]);
  const entries = listing(name);
  assert.ok(!entries.includes('.dsh/' + log));
  assert.ok(entries.includes('.dsh/' + duplicate), 'Anchored exclusion must preserve a path with the same suffix');
  assert.ok(entries.includes('.dsh/' + session));
  const extracted = runTar(['-xOf', name, '.dsh/' + session]);
  assert.equal(extracted.status, 0, extracted.stderr);
  assert.equal(extracted.stdout.replace(/\r\n/g, '\n'), header);
  assert.ok(listing(first).includes('.dsh/' + log));
  const meta = JSON.parse(await fs.readFile(repaired.path + '.meta.json', 'utf8'));
  assert.equal(meta.archiveStatus, 'incomplete');
  assert.deepEqual(meta.omittedRuntimeLogs, [log]);
  assert.match((await mock.handler('list')).text, /未包含运行日志/);
  assert.deepEqual((await panel.status()).backups.find(b => b.name === name).omittedRuntimeLogs, [log]);
  const check = await panel.verify(name);
  assert.equal(check.ok, true);
  assert.match(check.summary, /SHA-256 匹配.*未包含运行日志/);
  const preview = await panel.restore(name, true);
  assert.equal(preview.ok, true, preview.summary);
  assert.match(preview.preflight.join('\n'), /未包含运行日志/);
  console.log('PASS held runtime log: archive members, extracted session, SHA, preview and retained backup');
  const startupWriter = await startWriter(startupLog, 'None');
  // Exercise the scheduled command's actual callback with both logs denied.
  await mock.handler('auto 2');
  await mock.timeouts.at(-1).fn();
  const afterAuto = JSON.parse(await fs.readFile(path.join(t.root, 'auto.json'), 'utf8'));
  assert.equal(afterAuto.lastAutoError, null);
  assert.equal(afterAuto.lastAutoWarning.status, 'incomplete');
  assert.match(afterAuto.lastAutoWarning.message, /rescue-daemon\.log/);
  assert.match(afterAuto.lastAutoWarning.message, /open-boot\.log/);
  const archives = () => fs.readdir(t.root).then(files => files.filter(n => n.startsWith('dsh-')).sort());
  const autoArchive = (await archives()).filter(n => n.endsWith('.tar.gz')).at(-1);
  const autoMetadata = JSON.parse(await fs.readFile(path.join(t.root, autoArchive + '.meta.json'), 'utf8'));
  assert.deepEqual(autoMetadata.omittedRuntimeLogs.sort(), [log, startupLog].sort());
  const autoEntries = listing(autoArchive);
  for (const omitted of [log, startupLog]) assert.ok(!autoEntries.includes('.dsh/' + omitted));
  assert.ok(autoEntries.includes('.dsh/' + duplicate));
  assert.ok(autoEntries.includes('.dsh/' + session));
  assert.equal((await panel.verify(first)).ok, true, 'Keep the earlier verified archive across degraded runs');
  await stopWriter(startupWriter);

  const sessionWriter = await startWriter(session, 'None');
  const before = await Promise.all((await archives()).map(async n => [n, await fs.readFile(path.join(t.root, n))]));
  await new Promise(resolve => setTimeout(resolve, 1100));
  const rejected = await mock.handler('');
  assert.equal(rejected.kind, 'error', rejected.text);
  assert.match(rejected.text, /session\.v4\.jsonl/);
  assert.deepEqual(await archives(), before.map(([n]) => n));
  for (const [n, data] of before) assert.deepEqual(await fs.readFile(path.join(t.root, n)), data, n);
  await stopWriter(sessionWriter);
  await stopWriter(writer);
  console.log('PASS locked required session: aborted, no new archive, old backups and sidecars unchanged');

  const recovered = await panel.backup(1);
  assert.equal(recovered.archiveStatus, 'complete');
  assert.equal(recovered.retentionPaused, false);
  assert.ok(recovered.stale > 0, 'Rotation must resume once the locks are released');
  assert.ok(listing(path.basename(recovered.path)).includes('.dsh/' + log));
  console.log('PASS unlocked logs: clean backup resumes retention');
} finally {
  for (const writer of held) {
    writer.child.kill();
    await writer.closed.catch(() => {});
  }
  await rmTemp(t.dir);
}
