import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { safeDestination, safeRelativePath } from './paths.js';
import { compileRedaction } from './redact.js';

export function credentialPath(rel) {
  safeRelativePath(rel);
  if (rel.split('/')[0].toLowerCase() === 'preserved') {
    throw new Error('凭据路径与 vault/preserved 保留目录冲突');
  }
  return rel;
}

// Match the paths tar actually excludes, including nested files and globs.
// Never walk the backup store itself or follow directory links.
export async function credentialFiles(home, backupRel, patterns, signal, excludes = []) {
  const ignored = excludes.map(compileRedaction);
  const base = basename(home);
  const rules = patterns.map(compileRedaction);
  const found = new Set();
  async function walk(dir, prefix) {
    signal?.throwIfAborted();
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (rel === backupRel || entry.name.includes('node_modules') || entry.name === '.system') continue;
      if (ignored.some(rule => rule.test(base + '/' + rel))) continue;
      if (entry.isDirectory()) {
        await walk(join(dir, entry.name), rel + '/');
      } else if (rules.some(rule => rule.test(rel))) {
        if (!entry.isFile()) throw new Error('凭据文件必须是普通文件，已保留旧备份');
        found.add(credentialPath(rel));
      }
    }
  }
  if (rules.length) await walk(home, '');
  return found;
}

// A running host may recreate a credentials file between extraction and copy.
// Install a complete private file atomically, never write through a link.
export async function copyCredential(from, to, rel, signal, destRel = rel) {
  const src = await safeDestination(from, credentialPath(rel));
  const entry = await lstat(src).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (!entry) return false;
  if (!entry.isFile()) throw new Error('凭据源不是普通文件');
  const dst = await safeDestination(to, destRel);
  await mkdir(dirname(dst), { recursive: true, mode: 0o700 });
  const temp = join(dirname(dst), '.restore-' + randomUUID());
  const fd = await open(temp, 'wx', 0o600);
  try {
    try { await fd.writeFile(createReadStream(src), { signal }); }
    finally { await fd.close(); }
    await rename(temp, dst);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
  return true;
}

// Called only after archive verification, under both the operation and vault locks.
// Stage complete private copies on the same filesystem. The independent preserved/
// history never moves. Reverse completed renames on any failure during cutover.
export async function replaceMirror(home, vault, files, signal) {
  await mkdir(vault, { recursive: true, mode: 0o700 });
  if (!(await lstat(vault)).isDirectory()) throw new Error('vault 必须是独立目录');
  if (process.platform !== 'win32') await chmod(vault, 0o700);
  const tmp = await mkdtemp(join(dirname(vault), '.vault-update-'));
  const next = join(tmp, 'next');
  const old = join(tmp, 'previous');
  const undo = [];
  let retain = false;
  const move = async (from, to, name) => {
    await rename(join(from, name), join(to, name));
    undo.push([join(to, name), join(from, name)]);
  };
  try {
    await mkdir(next, { mode: 0o700 });
    await mkdir(old, { mode: 0o700 });
    for (const rel of files) {
      signal?.throwIfAborted();
      if (!await copyCredential(home, next, rel, signal)) throw new Error('凭据源已变化，请重试');
    }
    signal?.throwIfAborted();
    for (const name of await readdir(vault)) {
      if (name.toLowerCase() !== 'preserved') await move(vault, old, name);
    }
    for (const name of await readdir(next)) await move(next, vault, name);
  } catch (err) {
    for (const [src, dst] of undo.reverse()) {
      try { await rename(src, dst); } catch { retain = true; }
    }
    if (retain) throw new Error(`凭据镜像回滚未完成，请检查本机 ${vault} 和 ${tmp}`, { cause: err });
    throw err;
  } finally {
    if (!retain) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
