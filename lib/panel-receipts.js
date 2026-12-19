import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** A hint for displaying past checks, never an integrity check or an input to restore. */
export async function archiveRevision(root, name) {
  if (!validName(name)) return null;
  const entries = [];
  for (const suffix of ['', '.sha256', '.encrypted.json', '.meta.json']) {
    try {
      const s = await lstat(join(root, name + suffix));
      if (!s.isFile()) return null;
      entries.push([s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
    } catch (error) {
      if (!suffix || error?.code !== 'ENOENT') return null;
      entries.push(null);
    }
  }
  return JSON.stringify(entries);
}

const validName = name => typeof name === 'string' && /^dsh-[^/\\\u0000-\u001f]{1,200}\.tar\.gz$/.test(name);
const knownReasons = ['sidecar', 'mismatch', 'encryption'];
const digest = value => createHash('sha256').update(value).digest('hex');
const stamp = () => new Date().toISOString();
const validTime = value => typeof value === 'string' && value.length <= 30 && Number.isFinite(Date.parse(value));
const fileFor = (root, kind, dshHome) => join(root,
  kind === 'verify' ? '.panel-verification.json' : '.panel-restore-' + digest(dshHome) + '.json');

async function readReceipt(file, states) {
  let handle;
  try {
    const entry = await lstat(file);
    if (!entry.isFile()) return null;
    handle = await open(file, 'r');
    // Read at most one small record, even if the file grows after stat.
    const buffer = Buffer.alloc(2049);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 2048) return null;
    const record = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
    if (!validName(record?.name) || !validTime(record.at) || !states.includes(record.state)) return null;
    return record;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writeReceipt(file, record) {
  if (!validName(record.name)) return false;
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
    return true;
  } catch {
    return false; // I/O for UI history must never fail a backup/check/restore.
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export function saveVerification(root, name, revision, ok, reason, source = 'manual', encrypted = false) {
  if (!revision) return false;
  return writeReceipt(fileFor(root, 'verify'), { name, revision, at: stamp(), state: ok ? 'verified' : 'failed', source,
    ...(encrypted ? { encrypted: true } : {}),
    ...(!ok && knownReasons.includes(reason) ? { reason } : {}),
  });
}

export function saveRestore(root, dshHome, name, ok) {
  return writeReceipt(fileFor(root, 'restore', dshHome), {
    name, at: stamp(), state: ok ? 'written' : 'failed',
  });
}

export async function panelReceipts(root, dshHome, latestName, encrypted = false) {
  const [verified, restored] = await Promise.all([
    latestName ? readReceipt(fileFor(root, 'verify'), ['verified', 'failed']) : null,
    readReceipt(fileFor(root, 'restore', dshHome), ['written', 'failed']),
  ]);
  let verification = null;
  if (verified && verified.name === latestName && typeof verified.revision === 'string') {
    const revision = await archiveRevision(root, latestName);
    verification = {
      at: verified.at, state: revision && revision === verified.revision
        && !(encrypted && verified.state === 'verified' && verified.encrypted !== true) ? verified.state : 'stale',
      source: verified.source === 'auto' ? 'auto' : 'manual',
      ...(verified.encrypted === true ? { encrypted: true } : {}),
      ...(verified.state === 'failed' && knownReasons.includes(verified.reason) ? { reason: verified.reason } : {}),
    };
  }
  return { verification, restore: restored ? { name: restored.name, at: restored.at, state: restored.state } : null };
}
