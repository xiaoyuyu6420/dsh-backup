#!/usr/bin/env node
/**
 * dsh-rescue —— dsh-backup 的进程外救援通道（零依赖，单文件）。
 *
 * 为什么存在：dsh-backup 插件跑在 DSH 宿主进程里，宿主起不来时插件也死；
 * 而 DSH 依赖 Node 才能跑，所以"DSH 坏了"的场景里 Node 一定活着。本脚本
 * 只用 Node 内置能力（fs/crypto/zlib/child_process）+ 系统 tar，不依赖
 * 任何 @deepseek-ai 包——`node rescue.mjs` 在任何损坏等级下都能恢复。
 *
 * 每次备份时插件会把本文件复制进备份目录；备份目录在哪，救援工具就在哪。
 * 根目录缺省 = 本文件所在目录。
 *
 * 用法：
 *   node rescue.mjs                       # 启动救援网页（本机回环，推荐）
 *   node rescue.mjs list                  # 列出备份
 *   node rescue.mjs verify [前缀|all]     # 校验完整性（缺省最新一份）
 *   node rescue.mjs restore <前缀|latest> # 恢复预览；用完整归档名加 --yes 执行
 *   node rescue.mjs doctor                # 会话日志体检
 *   node rescue.mjs doctor --repair [前缀] # 从备份定点修复损坏的会话日志
 *   node rescue.mjs --root <目录> …       # 指定备份目录（缺省脚本所在目录）
 *
 * 恢复语义与插件对齐（#28/#26）：先校验 → 路径穿越防护 → 现有数据自动快照
 * 后挪旁（.dsh.pre-restore-*）→ 解压（失败自动回滚）→ vault 凭据还原。
 * 老归档（无边车 v0.6.x）静默降级，与插件一致。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';
import { open as openSessionFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const IS_WIN = process.platform === 'win32';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SENSITIVE_DEFAULTS = ['.credentials.yaml', '.env', 'qq-bridge/config.json'];
const VAULT_DIR = 'vault';
const ZSTD_MAGIC = 0xfd2fb528;
// 与 lib/index.js 同源：会话日志名形如 session[.v<N>].jsonl[.zstd]（宿主
// sessionFormatLogFilename 的形态）。写死具体名字会在格式换代当天整体失明
// （#117）——救援台是宿主起不来时的唯一通道，更不能看不见会话。
const SESSION_LOG_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(?:\.zstd)?$/;
const isSessionLogName = (name) => SESSION_LOG_RE.test(name);
const SCAN_SKIP_DIRS = new Set(['node_modules', '.system', '.git', 'vault', 'dsh-runtimes']);
const SCAN_MAX_FILES = 4000;
const SCAN_MAX_DEPTH = 8;
const HASH_MAX_BYTES = 256 * 1024 * 1024;
// 命名空间导入 + 运行时探测：zstd 导出在 Node <22.15/23.8 不存在，具名导入
// 会让本脚本直接加载失败。缺能力时 .zstd 体检降级为 skipped（与插件一致）。
const HAS_NODE_ZSTD = typeof zlib.zstdDecompressSync === 'function';

// ---------- 基础解析 ----------

function toFwd(p) {
  return p && p.includes('\\') ? p.split('\\').join('/') : p;
}

function resolveRoot(explicit) {
  if (explicit) return toFwd(path.resolve(explicit));
  return toFwd(HERE);
}

function resolveDshHome() {
  if (process.env.DSH_HOME) return toFwd(process.env.DSH_HOME.replace(/\/+$/, ''));
  const home = toFwd(IS_WIN ? process.env.USERPROFILE : process.env.HOME);
  if (!home) throw new Error('无法解析 HOME/USERPROFILE（可用 DSH_HOME 环境变量指定）');
  return `${home}/.dsh`;
}

function userHome() {
  const h = toFwd(IS_WIN ? process.env.USERPROFILE : process.env.HOME);
  return h ? h.replace(/\/+$/, '') : null;
}

function stampNow() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}${pad(now.getMilliseconds(), 3)}`;
}

function run(argv, cwd) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) {
    const text = Buffer.concat([r.stdout, r.stderr]).toString('utf8').slice(0, 800);
    throw new Error(`${argv[0]} ${argv.slice(1).join(' ')} 失败 (exit ${r.status}): ${text}`);
  }
  return r.stdout.toString('utf8');
}

// #88：同 lib/index.js——parent 由字符串截取求得，DSH_HOME 挂盘符根时退化
// 为 'D:'，裸盘符作 tar -C 会失败。-C 一律传补过分隔符的值。
const parentTar = (p) => (p.endsWith('/') ? p : `${p}/`);

async function sha256File(absPath) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(absPath).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

// ---------- 备份清单 / 校验（与插件 listBackups/verifyOne 同语义） ----------

async function listBackups(root) {
  let dirents;
  try {
    dirents = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const backups = [];
  for (const d of dirents) {
    if (!d.name.startsWith('dsh-') || d.name.startsWith('dsh-pre-restore-') || d.name.startsWith('dsh-pre-upgrade-') || d.name.startsWith('dsh-t-') || !d.name.endsWith('.tar.gz')) continue;
    let size;
    try {
      size = (await fs.stat(`${root}/${d.name}`)).size;
    } catch {
      size = undefined;
    }
    backups.push({ name: d.name, size });
  }
  return backups.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

async function readArchiveMeta(root, archiveName) {
  let meta = null;
  let redactedFiles = null;
  try {
    meta = JSON.parse(await fs.readFile(`${root}/${archiveName}.meta.json`, 'utf8'));
  } catch { /* 老归档无边车 */ }
  try {
    redactedFiles = JSON.parse(await fs.readFile(`${root}/${archiveName}.redacted.json`, 'utf8'))?.files ?? [];
  } catch { /* 未脱敏或老归档 */ }
  return { meta, redactedFiles };
}

async function verifyOne(root, name) {
  let expected = '';
  try {
    expected = (await fs.readFile(`${root}/${name}.sha256`, 'utf8')).trim().split(/\s+/)[0];
  } catch { /* 边车缺失 */ }
  if (!/^[0-9a-f]{64}$/.test(expected)) return { name, ok: false, note: '缺少或无效的配套校验文件（.sha256）——无法确认这份备份是否完好' };
  const actual = await sha256File(`${root}/${name}`);
  return { name, ok: actual === expected, digest: actual, note: actual === expected ? '完整' : '校验和不匹配（归档或校验文件之一可能损坏）' };
}

async function pickArchive(root, selector) {
  const all = await listBackups(root);
  if (!all.length) throw new Error('暂无备份');
  if (!selector || selector === 'latest') return all[0];
  const exact = all.filter((b) => b.name === selector);
  const hits = exact.length ? exact : all.filter((b) => b.name.startsWith(selector));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`没有匹配 "${selector}" 的备份`);
  throw new Error(`"${selector}" 匹配多份备份，请加长前缀`);
}

// ---------- tar 条目解析与安全校验（与插件 parseTarEntry/safeArchiveEntries 同语义） ----------

function parseTarEntry(line) {
  const f = line.trim().split(/\s+/);
  if (f.length < 6) return null;
  let nameIdx = -1;
  for (let i = 1; i < f.length; i++) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(f[i])) { nameIdx = i + 2; break; }
  }
  if (nameIdx < 0) {
    for (let i = f.length - 1; i >= 1; i--) {
      if (/^\d{1,2}:\d{2}$/.test(f[i])) { nameIdx = i + 1; break; }
    }
  }
  if (nameIdx < 0) {
    for (let i = f.length - 1; i >= 1; i--) {
      if (/^\d{4}$/.test(f[i])) { nameIdx = i + 1; break; }
    }
  }
  if (nameIdx < 0 || nameIdx >= f.length) return null;
  const rest = f.slice(nameIdx).join(' ');
  // 链接目标单独摘出（硬链接 `<名> link to <目标>`、符号链接 `<名> -> <目标>`）：
  // 与插件侧 parseTarEntry 同语义，别把目标混进名字（#112）。
  let name = rest;
  let link = null;
  const hardAt = rest.indexOf(' link to ');
  if (hardAt >= 0) {
    name = rest.slice(0, hardAt);
    link = rest.slice(hardAt + ' link to '.length);
  } else {
    const symAt = rest.lastIndexOf(' -> ');
    if (symAt >= 0) {
      name = rest.slice(0, symAt);
      link = rest.slice(symAt + 4);
    }
  }
  return {
    type: f[0][0],
    name: name.replace(/\/$/, ''),
    link: link === null ? null : link.replace(/\/$/, ''),
  };
}

function safeEntries(listedText, base) {
  const entries = [];
  const bad = [];
  const insideBase = (p) => Boolean(p)
    && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)
    && !p.split('/').includes('..')
    && (p === base || p.startsWith(`${base}/`));
  for (const line of listedText.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    const parsed = parseTarEntry(s);
    const name = parsed ? parsed.name.replace(/\\/g, '/').replace(/\/$/, '') : null;
    const link = parsed && parsed.link ? parsed.link.replace(/\\/g, '/').replace(/\/$/, '') : null;
    // 与插件侧同语义：放行目标也在备份根内的硬链接 'h'（DSH 附件库的正常形态，
    // 见 issue #112），符号链接/设备等仍拒绝。救援台是宿主起不来时的唯一通路，
    // 这里漏判会让"插件写出的归档自己都恢复不了"。
    const plainOk = Boolean(parsed) && Boolean(name) && (parsed.type === '-' || parsed.type === 'd') && insideBase(name);
    const hardOk = Boolean(parsed) && parsed.type === 'h' && insideBase(name) && insideBase(link);
    if (!plainOk && !hardOk) {
      bad.push(parsed ? name : s);
    } else {
      entries.push(name);
    }
  }
  if (bad.length) throw new Error(`归档包含不安全条目（拒绝恢复）：${bad.slice(0, 3).join(', ')}`);
  return entries;
}

// ---------- 会话日志体检（与插件 doctor 同语义） ----------

function snippet(text, max = 60) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// BEGIN BOUNDED SESSION READER
// Mirrored into standalone rescue.mjs; regression-doctor.mjs checks exact parity.
const SESSION_LIMITS = Object.freeze({ input: 64 * 1024 * 1024, decoded: 64 * 1024 * 1024,
  frame: 16 * 1024 * 1024, line: 8 * 1024 * 1024, lines: 200000, frames: 200000 });
class SessionLimitError extends Error {
  constructor(limit) { super(`会话校验达到资源上限（${limit}），未验证；不代表文件损坏`); this.code = 'SESSION_VALIDATION_LIMIT'; }
}
class SessionCorruptError extends Error {}

// Bound the read itself, including a file growing after stat; never readFile then check.
async function readSessionBytes(file) {
  const handle = await openSessionFile(file, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error('不是普通会话文件，未验证');
    if (before.size > SESSION_LIMITS.input) throw new SessionLimitError('输入字节数');
    const chunks = [];
    let total = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(65536, SESSION_LIMITS.input + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > SESSION_LIMITS.input) throw new SessionLimitError('输入字节数');
      chunks.push(chunk.subarray(0, bytesRead));
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error('读取时会话发生变化，未验证');
    return Buffer.concat(chunks, total);
  } finally { await handle.close(); }
}

function sessionLineCollector() {
  const decoder = new StringDecoder('utf8');
  const lines = [];
  let pending = '', decoded = 0;
  function consume(text) {
    let start = 0, end;
    while ((end = text.indexOf('\n', start)) !== -1) {
      pending += text.slice(start, end);
      if (Buffer.byteLength(pending) > SESSION_LIMITS.line) throw new SessionLimitError('单行字节数');
      if (pending.length) {
        if (lines.length >= SESSION_LIMITS.lines) throw new SessionLimitError('逻辑行数');
        lines.push(pending);
      }
      pending = ''; start = end + 1;
    }
    pending += text.slice(start);
    if (Buffer.byteLength(pending) > SESSION_LIMITS.line) throw new SessionLimitError('单行字节数');
  }
  return {
    remaining: () => SESSION_LIMITS.decoded - decoded,
    push(out) {
      decoded += out.length;
      if (decoded > SESSION_LIMITS.decoded) throw new SessionLimitError('解压总字节数');
      consume(decoder.write(out));
    },
    finish() { consume(decoder.end() + '\n'); return lines; },
  };
}

function decompressSessionFrame(buf, maxOutputLength = SESSION_LIMITS.frame) {
  try {
    return zlib.zstdDecompressSync(buf, { maxOutputLength,
      params: { [zlib.constants.ZSTD_d_windowLogMax]: 26 } });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE' || err.code === 'ZSTD_error_frameParameter_windowTooLarge')
      throw new SessionLimitError('单帧/解压总字节数或解码窗口');
    // Only proven format/decompression defects are corruption. Capability, allocation,
    // I/O and unexpected runtime errors must never authorize destructive repair.
    if (['ZSTD_error_prefix_unknown', 'ZSTD_error_corruption_detected', 'ZSTD_error_checksum_wrong',
      'ZSTD_error_srcSize_wrong', 'ZSTD_error_literals_headerWrong'].includes(err.code))
      throw new SessionCorruptError(err.message);
    throw err;
  }
}

function walkZstdFrames(buf) {
  if (buf.length > SESSION_LIMITS.input) throw new SessionLimitError('输入字节数');
  const frames = [];
  let off = 0;
  while (off < buf.length) {
    if (frames.length >= SESSION_LIMITS.frames) throw new SessionLimitError('帧数');
    if (buf.length - off < 4) throw new SessionCorruptError(`尾部截断（余 ${buf.length - off} 字节不成帧）`);
    const magic = buf.readUInt32LE(off);
    if (magic === ZSTD_MAGIC) {
      let pos = off + 4;
      if (pos >= buf.length) throw new SessionCorruptError('帧头描述符缺失');
      const desc = buf[pos++];
      if (desc & 0x08) throw new SessionCorruptError('帧头保留位置位');
      const singleSegment = Boolean(desc & 0x20);
      const checksum = Boolean(desc & 0x04);
      const dictSize = [0, 1, 2, 4][desc & 0x03];
      const fcsSize = singleSegment ? [1, 2, 4, 8][desc >> 6] : [0, 2, 4, 8][desc >> 6];
      if (!singleSegment) pos += 1; // Window_Descriptor
      pos += dictSize + fcsSize;
      if (pos > buf.length) throw new SessionCorruptError('帧头越界');
      let last = false;
      while (!last) {
        if (buf.length - pos < 3) throw new SessionCorruptError('块头截断');
        const bh = buf.readUIntLE(pos, 3);
        last = Boolean(bh & 0x01);
        const btype = (bh >> 1) & 0x03;
        const bsize = bh >> 3;
        if (btype === 3) throw new SessionCorruptError('保留块类型');
        // Raw/Compressed 块占 bsize 字节；RLE 块只占 1 字节
        pos += 3 + (btype === 1 ? 1 : bsize);
        if (pos > buf.length) throw new SessionCorruptError('块数据越界');
      }
      if (checksum) {
        if (buf.length - pos < 4) throw new SessionCorruptError('帧校验和截断');
        pos += 4;
      }
      frames.push([off, pos]);
      off = pos;
    } else if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      throw new SessionCorruptError('遇 skippable 帧——宿主读端不支持任何非数据帧魔数，整个文件将被拒载');
    } else {
      throw new SessionCorruptError(`偏移 ${off} 处不是 zstd 帧魔数`);
    }
  }
  return frames;
}

// Migration/rewind callers historically inspect logical lines without enforcing the
// current container contract. Doctor opts into it; resource bounds apply to all callers.
function decodeZstdLog(buf, { checkHeaderFrame = false, checkHeader } = {}) {
  const collector = sessionLineCollector();
  let headerFrameOk;
  for (const [s, e] of walkZstdFrames(buf)) {
    if (!collector.remaining()) throw new SessionLimitError('解压总字节数');
    const out = decompressSessionFrame(buf.subarray(s, e), Math.min(SESSION_LIMITS.frame, collector.remaining()));
    if (headerFrameOk === undefined) {
      headerFrameOk = out.length > 0 && out.indexOf(10) === out.length - 1;
      if (checkHeaderFrame && !headerFrameOk) throw new SessionCorruptError('首帧不是恰好一行 header——违反容器契约');
    }
    collector.push(out);
    if (checkHeader && headerFrameOk !== undefined) {
      const defect = checkHeader(out.toString('utf8').replace(/\n$/, ''));
      if (defect) throw new SessionCorruptError(defect);
      checkHeader = undefined;
    }
  }
  return { lines: collector.finish(), headerFrameOk };
}

function decodePlainLog(buf) {
  const collector = sessionLineCollector();
  // Also limit temporary strings for uncompressed logs.
  for (let off = 0; off < buf.length; off += 65536) collector.push(buf.subarray(off, off + 65536));
  return collector.finish();
}
// END BOUNDED SESSION READER

function validateSessionLines(lines) {
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    return `首行不是 JSON（${snippet(String(lines[0]))}）`;
  }
  if (!header || typeof header !== 'object') return '首行不是对象';
  // 行级 SessionHeader 校验对齐宿主 isHeaderLine（0.1.2-rc.1 是 0.1.1-rc.2 的严格
  // 超集——多查 seedLength；以严格者为准覆盖双列车）。宿主读端 isHeaderLine 通过后，
  // fromHeaderLine 还会拒绝退役字段 sandboxMode/approvalPolicy——两者合并即"能否加载"，
  // 故 doctor 全检。字段语义取自 @deepseek-ai/dsh-session-persistence-jsonl format.ts。
  if (header.type !== 'session') return `首行 type 不是 "session"（${snippet(JSON.stringify(header.type) ?? String(header.type))}）`;
  if (typeof header.version !== 'number') return `首行 version 不是 number（${snippet(typeof header.version)}）`;
  if (typeof header.id !== 'string') return '首行 id 不是 string';
  if (typeof header.createdAt !== 'number' || !Number.isSafeInteger(header.createdAt) || header.createdAt < 0 || Object.is(header.createdAt, -0)) return `首行 createdAt 非法（须非负安全整数，实际 ${snippet(String(header.createdAt))}）`;
  if (typeof header.delegationDepth !== 'number' || !Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0 || Object.is(header.delegationDepth, -0)) return `首行 delegationDepth 非法（须非负安全整数，实际 ${snippet(String(header.delegationDepth))}）`;
  if (header.seedLength !== undefined && (typeof header.seedLength !== 'number' || !Number.isSafeInteger(header.seedLength) || header.seedLength < 0 || Object.is(header.seedLength, -0))) return '首行 seedLength 非法（须 undefined 或非负安全整数）';
  // #151: v4 gained rewind without a version bump. A downgrade is not corruption.
  const validOrigins = header.version >= 4 ? ['subagent', 'side', 'rewind'] : ['subagent'];
  if (header.origin !== undefined && !validOrigins.includes(header.origin)) return `首行 origin 非法（须 undefined 或 ${validOrigins.join(' / ')}）`;
  if (header.agentPreset !== undefined && typeof header.agentPreset !== 'string') return '首行 agentPreset 非法（须 undefined 或 string）';
  if (Object.hasOwn(header, 'sandboxMode') || Object.hasOwn(header, 'approvalPolicy')) return '首行含退役字段 sandboxMode/approvalPolicy——宿主读端拒绝';
  let nextSeq = 0;
  for (let i = 1; i < lines.length; i++) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      return `第 ${i + 1} 行不是合法 JSON（${snippet(String(lines[i]))}）`;
    }
    if (!rec || typeof rec !== 'object') return `第 ${i + 1} 行记录不是对象`;
    if (rec.type === 'text-chunks' || rec.type === 'reasoning-chunks' || rec.type === 'tool-call-chunks') {
      const data = rec.data ?? {};
      const members = Array.isArray(data.texts) ? data.texts.length : Array.isArray(data.args) ? data.args.length : 0;
      if (!Number.isSafeInteger(rec.seq0) || members <= 0) return `第 ${i + 1} 行 packed 行缺少 seq0 或成员列表`;
      if (rec.seq0 !== nextSeq) return `第 ${i + 1} 行 packed 行 seq0=${rec.seq0} 与游标 ${nextSeq} 不接续`;
      nextSeq += members;
    } else if (typeof rec.seq === 'number') {
      if (rec.seq !== nextSeq) return `第 ${i + 1} 行 seq=${rec.seq} 撞号/跳号（期望 ${nextSeq}）`;
      nextSeq = rec.seq + 1;
    }
  }
  return null;
}

async function collectSessionLogs(dir, relPrefix, depth, out, coverage = {}) {
  if (depth > SCAN_MAX_DEPTH || out.length >= SCAN_MAX_FILES) { coverage.incomplete = true; return; }
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    coverage.incomplete = true;
    return;
  }
  for (const d of dirents) {
    const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
    if (d.isDirectory()) {
      if (SCAN_SKIP_DIRS.has(d.name)) continue;
      await collectSessionLogs(`${dir}/${d.name}`, rel, depth + 1, out, coverage);
    } else if (isSessionLogName(d.name)) {
      if (out.length >= SCAN_MAX_FILES) { coverage.incomplete = true; return; }
      out.push({ abs: `${dir}/${d.name}`, rel });
    }
  }
}

async function validateSessionFile(f) {
  try {
    const info = await fs.stat(f.abs);
    if (info.size === 0) return { state: 'bad', reason: '空文件（0 字节）' };
    if (f.abs.endsWith('.zstd') && !HAS_NODE_ZSTD) {
      return { state: 'skipped', reason: `运行时 Node（${process.version}）无内置 zstd 解码，跳过深度校验` };
    }
    if (info.size > SESSION_LIMITS.input) {
      return { state: 'skipped', reason: `文件 ${Math.floor(info.size / 1048576)}MB 超过深度校验上限` };
    }
    let lines;
    let headerFrameOk;
    if (f.abs.endsWith('.zstd')) {
      ({ lines, headerFrameOk } = decodeZstdLog(await readSessionBytes(f.abs), { checkHeaderFrame: true, checkHeader: (line) => validateSessionLines([line]) }));
      // 容器契约（#66/#1047）：首帧必须解出「恰好一行 header、单个换行结尾」
      if (headerFrameOk === false) {
        return { state: 'bad', reason: '首帧不是恰好一行 header——违反容器契约（首帧应解出一行 SessionHeader 且以单个换行结尾；单帧重写/多余空行/缺行尾的典型形态，宿主读端会拒载）' };
      }
    } else {
      lines = decodePlainLog(await readSessionBytes(f.abs));
    }
    if (!lines.length) return { state: 'bad', reason: '解出的逻辑行为空' };
    const defect = validateSessionLines(lines);
    return defect === null ? { state: 'ok' } : { state: 'bad', reason: defect };
  } catch (err) {
    return { state: err instanceof SessionCorruptError ? 'bad' : 'skipped', reason: String(err && err.message ? err.message : err) };
  }
}

async function runDoctorScan(dshHome) {
  const found = [];
  const coverage = {};
  await collectSessionLogs(dshHome, '', 0, found, coverage);
  const files = [];
  for (const f of found) {
    const verdict = await validateSessionFile(f);
    files.push({ rel: f.rel, ok: verdict.state === 'ok', skipped: verdict.state === 'skipped', reason: verdict.reason });
  }
  const corrupt = files.filter((x) => !x.ok && !x.skipped);
  return { incomplete: Boolean(coverage.incomplete), scanned: files.length, files, corrupt, corruptCount: corrupt.length, skippedCount: files.filter((x) => x.skipped).length };
}

function summarizeDoctorScan(r) {
  if (!r.files.length) return r.incomplete ? '⚠️ 会话扫描未完成，不能确认健康状态。' : '未找到任何会话日志。';
  const healthy = r.scanned - r.corruptCount - r.skippedCount;
  let head = `扫描 ${r.scanned} 个会话日志：${healthy} 健康、${r.corruptCount} 损坏`;
  if (r.incomplete) head += '（扫描未覆盖全部目录/文件）';
  if (r.skippedCount) head += `、${r.skippedCount} 个未能深度校验`;
  if (r.skippedCount) head += '\n' + r.files.filter((f) => f.skipped).slice(0, 15).map((f) => `  ⚠️ ${f.rel}: ${f.reason}`).join('\n');
  if (!r.corruptCount) return `${r.skippedCount || r.incomplete ? '⚠️' : '✅'} ${head}`;
  const shown = r.corrupt.slice(0, 15);
  const more = r.corrupt.length > shown.length ? `\n  …另有 ${r.corrupt.length - shown.length} 个` : '';
  return `${head}\n${shown.map((c) => `  ❌ ${c.rel}\n     ${c.reason}`).join('\n')}${more}`;
}

// ---------- 定点修复（与插件 runDoctorRepair 同语义，含失败回滚） ----------

async function doctorRepair(root, dshHome, selector) {
  const scan = await runDoctorScan(dshHome);
  if (!scan.corruptCount) return { repaired: [], unrecoverable: [], stillBad: [], summary: summarizeDoctorScan(scan) };
  const picked = await pickArchive(root, selector || 'latest');
  const v = await verifyOne(root, picked.name);
  if (!v.ok) throw new Error(`归档校验未通过（${v.note}），定点修复已中止`);
  const base = dshHome.split('/').pop();
  const parent = dshHome.slice(0, -(base.length + 1)) || '/';
  const entries = safeEntries(run(['tar', '-tvzf', picked.name], root), base);
  const entrySet = new Set(entries);
  const targets = [];
  const unrecoverable = [];
  for (const c of scan.corrupt) {
    const entry = `${base}/${c.rel}`;
    if (entrySet.has(entry)) targets.push({ ...c, entry });
    else unrecoverable.push(c.rel);
  }
  const stamp = stampNow();
  const kept = [];
  for (const t of targets) {
    const keep = `${dshHome}/${t.rel}.corrupt-${stamp}`;
    await fs.mkdir(path.dirname(keep), { recursive: true });
    await fs.copyFile(`${dshHome}/${t.rel}`, keep);
    kept.push(keep);
  }
  try {
    run(['tar', '-xzf', picked.name, '-C', parentTar(parent), ...targets.map((t) => t.entry)], root);
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    const restored = new Set();
    for (let i = 0; i < targets.length; i++) {
      try {
        await fs.copyFile(kept[i], `${dshHome}/${targets[i].rel}`);
        restored.add(targets[i].rel);
      } catch { /* 如实报告 */ }
    }
    if (restored.size === targets.length) throw new Error(`定点修复失败（${reason}）。已从留档还原全部损坏现场，数据保持修复前状态`);
    const missing = targets.filter((t) => !restored.has(t.rel)).map((t) => t.rel);
    throw new Error(`定点修复失败（${reason}），且部分现场未自动还原: ${missing.join(', ')}；*.corrupt-${stamp} 留档在原目录旁，可手工拷回`);
  }
  const stillBad = [];
  const unverified = [];
  for (const t of targets) {
    const verdict = await validateSessionFile({ abs: `${dshHome}/${t.rel}`, rel: t.rel });
    if (verdict.state === 'skipped') unverified.push(t.rel);
    if (verdict.state === 'bad') stillBad.push(`${t.rel}（${verdict.reason}）`);
  }
  const lines = [`🩹 定点修复完成（来源: ${picked.name}）`, `  已恢复 ${targets.length} 个文件${stillBad.length || unverified.length ? '' : '，复检全部健康'}`];
  for (const k of kept) lines.push(`  损坏现场已留档: ${k}`);
  if (unrecoverable.length) lines.push(`  ⚠️ 归档中无对应副本: ${unrecoverable.join(', ')}（改用 restore 全量恢复）`);
  if (unverified.length) lines.push(`  ⚠️ 恢复后未验证（不代表损坏）: ${unverified.join(', ')}`);
  if (stillBad.length) lines.push(`  ❌ 修复后复检仍异常: ${stillBad.join('; ')}`);
  return { repaired: targets.map((t) => t.rel), unrecoverable, stillBad, summary: lines.join('\n') };
}

// ---------- 恢复（与插件 restoreArchive 同语义：快照/挪旁/回滚/vault） ----------

// Standalone counterpart of the plugin's vault copy. No directory links,
// absolute paths, reserved history or replacement of an extracted file.
function checkCredentialPath(rel) {
  if (typeof rel !== 'string' || !rel || /[\\:\x00-\x1f\x7f]/.test(rel)
      || /^preserved(?:\/|$)/i.test(rel)
      || rel.split('/').some(part => !part || /[. ]$/.test(part)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('脱敏清单含无效的凭据路径');
  }
}

async function copyCredential(from, to, rel) {
  checkCredentialPath(rel);
  let src = from;
  for (const part of ['', ...rel.split('/')]) {
    src = path.join(src, part);
    const entry = await fs.lstat(src).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
    if (!entry) return false;
    if (entry.isSymbolicLink()) throw new Error('凭据路径含符号链接');
    if (src === path.join(from, rel) && !entry.isFile()) throw new Error('凭据源不是普通文件');
  }
  const dst = path.join(to, rel);
  await fs.mkdir(path.dirname(dst), { recursive: true, mode: 0o700 });
  const fd = await fs.open(dst, 'wx', 0o600);
  try { await fd.writeFile(createReadStream(src)); }
  finally { await fd.close(); }
  return true;
}

async function restoreArchive(root, selector, apply, expectedIdentity) {
  const dshHome = resolveDshHome();
  const picked = await pickArchive(root, selector);
  const v = await verifyOne(root, picked.name);
  if (!v.ok) throw new Error(`校验未通过（${v.note}），恢复已中止`);
  const base = dshHome.split('/').pop();
  const parent = dshHome.slice(0, -(base.length + 1)) || '/';
  const { meta, redactedFiles } = await readArchiveMeta(root, picked.name);
  const encryptedSidecar = await fs.lstat(`${root}/${picked.name}.encrypted.json`).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (meta?.encrypted || encryptedSidecar) {
    throw new Error('离线救援台不能解密这份备份；请保留归档和同名配套文件，在可启动的 DSH 中通过插件面板恢复。');
  }
  const target = await fs.lstat(dshHome).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  const targetExists = target !== null;
  const identity = createHash('sha256').update(JSON.stringify([
    root, picked.name, v.digest, meta, redactedFiles, dshHome, target ? [target.dev, target.ino] : null,
  ])).digest('hex');
  if (expectedIdentity !== undefined && expectedIdentity !== identity) {
    throw new Error('归档、配套文件或恢复目标已变化，请重新预览。');
  }
  const entries = safeEntries(run(['tar', '-tvzf', picked.name], root), base);
  // 分类型归档是子集，整包恢复会挪旁 ~/.dsh 后只解压子集 → 丢失未包含的类型
  // 数据。灾时请用全量归档（dsh-）整包恢复；分类型恢复走 dsh 的 --types。
  if (picked.name.startsWith('dsh-t-') || meta?.types != null) {
    if (!Array.isArray(meta?.types) || !meta.types.length) throw new Error('分类型清单无效，不能整包恢复');
    throw new Error(`${picked.name} 是分类型归档（${meta.types.join(', ')}），整包恢复会丢失其他类型数据。请选一份全量归档（dsh- 开头）整包恢复，或用 dsh 的「/backup restore ${picked.name} --types ${meta.types.join(',')}」分类型恢复。`);
  }
  const home = userHome();
  const preflight = [];
  if (meta?.validation?.unverified?.length || meta?.validation?.scanIncomplete) preflight.push('⚠️ 此归档的会话未全部验证，不代表损坏，恢复后需在宿主确认可加载');
  if (meta?.quarantined?.length) preflight.push(`⚠️ 归档不完整：备份时隔离了 ${meta.quarantined.length} 个损坏会话文件（未入档）`);
  if (meta && typeof meta.home === 'string' && home && meta.home !== home) {
    preflight.push(`⚠️ 备份来自另一台机器/用户目录（${meta.host ?? '未知'}，${meta.home}），settings 内的绝对路径可能需要调整`);
  }
  const localOnly = new Set();
  if (Array.isArray(redactedFiles)) {
    const covered = new Set(entries);
    for (const rel of redactedFiles) {
      checkCredentialPath(rel);
      if (covered.has(`${base}/${rel}`)) throw new Error('脱敏清单含重复路径或与归档条目冲突');
      const mirror = await fs.lstat(path.join(root, VAULT_DIR, rel)).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
      if (mirror) covered.add(`${base}/${rel}`);
    }
    // The offline tool cannot read the live plugin's additional glob settings.
    // Keep default credential names at any depth, plus paths in this manifest.
    const listed = new Set(redactedFiles);
    const backup = path.relative(dshHome, root).split(path.sep).join('/');
    async function findLocal(dir, prefix) {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const rel = prefix + entry.name;
        if (rel === backup || entry.name.includes('node_modules') || entry.name === '.system') continue;
        if (entry.isDirectory()) await findLocal(path.join(dir, entry.name), rel + '/');
        if (!entry.isFile() || covered.has(`${base}/${rel}`)) continue;
        if (listed.has(rel) || SENSITIVE_DEFAULTS.some(name => rel === name || rel.endsWith('/' + name))) {
          checkCredentialPath(rel);
          localOnly.add(rel);
        }
      }
    }
    if (target?.isDirectory()) await findLocal(dshHome, '');
    if (localOnly.size) preflight.push(`🔐 将保留本机已有且归档和 vault 未提供的 ${localOnly.size} 个凭据文件。`);
    preflight.push(`🔐 该归档已脱敏：${redactedFiles.length} 个凭据文件恢复时从本机 vault 还原（跨机需重填）`);
  }
  const profileDirs = [...new Set(entries
    .filter((n) => n.startsWith(`${base}/profiles/`) && n.endsWith('/package.json'))
    .map((n) => n.slice(`${base}/profiles/`.length).split('/')[0]))];

  if (!apply) {
    return { dryRun: true, archive: picked.name, files: entries.length, sample: entries.slice(0, 12), preflight, profileDirs, targetExists, identity };
  }

  // Keep this standalone rescue script dependency-free. A nested backup root
  // would disappear when the source tree is moved aside during replacement.
  const sourceReal = await fs.realpath(dshHome).catch((err) => {
    if (err.code === 'ENOENT') return path.resolve(dshHome);
    throw err;
  });
  const backupRel = path.relative(sourceReal, await fs.realpath(root));
  if (!backupRel || (backupRel !== '..' && !backupRel.startsWith(`..${path.sep}`) && !path.isAbsolute(backupRel))) {
    throw new Error('整包恢复前请把整个备份目录（含 vault）移到 DSH_HOME 外，并更新备份路径；当前备份目录位于待替换的数据目录内');
  }

  // 现有数据：快照 + 挪旁；缺失（新机/全失）则直接解压
  let snapshotName = null;
  if (targetExists) {
    snapshotName = `dsh-pre-restore-${stampNow()}.tar.gz`;
    // 快照排除与插件一致：可重装的 node_modules/.system + 敏感文件（明文留本机 vault）
    const sensitiveNow = new Set(SENSITIVE_DEFAULTS);
    if (Array.isArray(redactedFiles)) for (const rel of redactedFiles) sensitiveNow.add(rel);
    const redactFlags = [...sensitiveNow].flatMap((rel) => [`--exclude=${base}/${rel}`, `--exclude=*/${rel}`]);
    try {
      run(['tar', '--exclude=*node_modules*', '--exclude=.system', ...redactFlags, '-czf', snapshotName, '-C', parentTar(parent), base], root);
    } catch (err) {
      // tar 失败留下的空壳快照不能留在恢复点列表里冒充可用备份（#88）
      await fs.rm(`${root}/${snapshotName}`, { force: true }).catch(() => {});
      throw err;
    }
    // 清掉上一次的 pre-restore 快照（只保留本次），防累积
    for (const name of await fs.readdir(root)) {
      if (name.startsWith('dsh-pre-restore-') && name !== snapshotName) {
        await fs.rm(`${root}/${name}`, { force: true });
      }
    }
    const sha = await sha256File(`${root}/${snapshotName}`);
    await fs.writeFile(`${root}/${snapshotName}.sha256`, `${sha}  ${root}/${snapshotName}\n`, 'utf8');
  }
  const asideName = `${base}.pre-restore-${stampNow()}`;
  let aside = null;
  if (targetExists) {
    await fs.rename(dshHome, `${parent}/${asideName}`);
    aside = `${parent}/${asideName}`;
  }
  const vaultRestored = [];
  const vaultMissing = [];
  let phase = '解压归档';
  try {
    run(['tar', '-xzf', picked.name, '-C', parentTar(parent)], root);
    phase = '还原凭据';
    if (Array.isArray(redactedFiles)) {
      for (const rel of redactedFiles) {
        if (localOnly.has(rel)) continue;
        const copied = await copyCredential(path.join(root, VAULT_DIR), dshHome, rel);
        (copied ? vaultRestored : vaultMissing).push(rel);
      }
      for (const rel of localOnly) {
        if (!await copyCredential(aside, dshHome, rel)) throw new Error('本机凭据已变化');
      }
    }
  } catch (err) {
    const reason = `${phase}失败（${err.message || err}）`;
    try {
      await fs.rm(dshHome, { recursive: true, force: true });
      if (targetExists) await fs.rename(aside, dshHome);
    } catch {
      throw new Error(aside
        ? `${reason}，且自动还原未成功。原数据在 ${aside}，改名回 "${dshHome}" 即可`
        : `${reason}，且清理未成功。半截产物在 ${dshHome}，删除后重试`);
    }
    throw new Error(`${reason}。已自动还原到恢复前状态，数据未丢失`);
  }

  const lines = ['✅ 恢复完成', `  已替换: .dsh 全部内容 ← ${picked.name}（${entries.length} 项）`];
  if (aside) lines.push(`  旧数据没丢: 在 ${aside}（确认正常后可自行删除）`);
  if (snapshotName) lines.push(`  保险快照: ${snapshotName}（只保留最近一次）`);
  for (const p of preflight) if (p.startsWith('⚠️')) lines.push(`  ${p}`);
  if (vaultRestored.length) lines.push(`  凭据: 已从本机 vault 补回 ${vaultRestored.length} 个`);
  if (vaultMissing.length) lines.push(`  ⚠️ 凭据缺失需手动重填: ${vaultMissing.join(', ')}`);
  if (profileDirs.length) lines.push(`  插件依赖: 进各 profile 目录手动 pnpm install（或宿主内用 --sync-deps）`);
  lines.push('  ⏸️ 待办: 重启 dsh，会话和配置才会切换到恢复的内容');
  return { dryRun: false, archive: picked.name, files: entries.length, aside, snapshotName, vaultRestored, vaultMissing, summary: lines.join('\n') };
}

// ---------- 救援网页（loopback + 自定义头防 CSRF） ----------

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>dsh-rescue · 救援控制台</title><style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#1f2937}
h1{font-size:22px}h1 small{font-weight:400;color:#6b7280;font-size:14px}
table{border-collapse:collapse;width:100%;margin-top:12px}th,td{text-align:left;padding:8px;border-bottom:1px solid #e5e7eb;font-size:14px}
button{margin:2px;padding:5px 12px;border:1px solid #d1d5db;border-radius:6px;background:#fff;cursor:pointer;font-size:13px}
button:hover{background:#f3f4f6}button.danger{background:#dc2626;color:#fff;border-color:#dc2626}
#log{white-space:pre-wrap;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:12px;margin-top:16px;font:12px/1.6 ui-monospace,monospace;min-height:80px}
.bar{display:flex;gap:8px;margin-top:16px}
.note{color:#6b7280;font-size:13px;margin-top:8px}
dialog{border:1px solid #d1d5db;border-radius:10px;padding:20px;max-width:420px}
dialog::backdrop{background:rgba(0,0,0,.4)}
</style></head><body>
<h1>🩺 dsh-rescue <small>进程外救援控制台——不依赖 DSH 运行状态</small></h1>
<div class="bar">
  <button onclick="api('list')">刷新备份列表</button>
  <button onclick="doctor(false)">会话体检</button>
  <button onclick="doctor(true)" class="danger">体检并修复</button>
</div>
<div id="list"></div>
<div id="log">（操作结果会显示在这里）</div>
<dialog id="confirm"><p id="confirmText"></p>
  <div class="bar"><button onclick="dlg.close(false)">取消</button>
  <button class="danger" id="confirmGo">确认恢复</button></div></dialog>
<p class="note">恢复是整体替换：现有数据会先自动快照再挪到一旁（.dsh.pre-restore-*），凭据从本机 vault 补回。只监听本机回环地址。</p>
<script>
const ERR_TEXT = {
  'not-found': '接口不存在（可能是浏览器缓存了旧页面），请刷新后重试',
  'missing-rescue-header': '页面安全校验未通过，请刷新页面后重试',
  'confirm-required': '该操作需要先在确认框里确认',
  'unknown-op': '未知的操作类型，请刷新页面后重试',
  'bad-json': '请求内容无法解析，请刷新页面后重试',
  'too-large': '请求内容过大',
  'no-archive': '备份目录里没有可用的归档，请先确认备份目录位置',
};
// 失败结果按"出了什么问题 + 怎么办"展示；未知错误再回退 JSON 细节
const show = (r) => {
  if (r.ok !== false) return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
  // 校验类失败（verify/restore 拦截）没有 error 码，note/summary 本身就是人话主文案
  const note = typeof (r.note || r.summary) === 'string' ? (r.note || r.summary) : null;
  const human = ERR_TEXT[r.error] || note || '操作失败';
  const detail = r.summary || r.note || r.error;
  return '❌ ' + human + (detail && detail !== r.error && detail !== human ? '\\n技术细节: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '');
};
const log = (t) => { document.getElementById('log').textContent = typeof t === 'string' ? t : show(t); };
const dlg = document.getElementById('confirm');
const fmtSize = (n) => typeof n !== 'number' ? '?' : n >= 1048576 ? (n/1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n/1024)) + 'KB';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function api(op, body) {
  const res = await fetch('/api/' + op, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dsh-Rescue': '1' }, body: JSON.stringify(body || {}) });
  return res.json();
}
let listNames = [];
async function renderList() {
  const r = await api('list');
  if (!r.ok) { log(r); return; }
  listNames = r.backups.map(b => b.name);
  const rows = r.backups.map((b, i) => '<tr><td>' + esc(b.name) + '</td><td>' + fmtSize(b.size) +
    '</td><td><button onclick="verify(' + i + ')">校验</button> ' +
    '<button class="danger" onclick="restore(' + i + ')">恢复…</button></td></tr>').join('');
  document.getElementById('list').innerHTML = r.backups.length
    ? '<table><tr><th>备份</th><th>大小</th><th></th></tr>' + rows + '</table>'
    : '<p>备份目录里没有找到归档。</p>';
  log(r.summary || '');
}
async function verify(i) { log(await api('verify', { selector: listNames[i] })); }
async function restore(i) {
  const name = listNames[i];
  const pre = await api('restore', { selector: name, dryRun: true });
  log(pre);
  if (!pre.ok) return;
  document.getElementById('confirmText').textContent = pre.summary + '\\n\\n确认用这份归档整体替换 ' + (pre.targetExists === false ? '（目标不存在，直接写入）' : '当前 .dsh？');
  document.getElementById('confirmGo').onclick = async () => { dlg.close(true); log(await api('restore', { selector: pre.archive, confirm: true, token: pre.token })); renderList(); };
  dlg.showModal();
}
async function doctor(repair) {
  if (repair) {
    if (!confirm('将对损坏的会话日志执行定点修复（损坏文件会留档 *.corrupt-*）。继续？')) return;
  }
  log(await api('doctor', { repair }));
}
renderList();
</script></body></html>`;

/** 跨平台尽力打开浏览器（serve --open）：失败静默——URL 已打印在终端。 */
function openBrowser(url) {
  try {
    const cmd = IS_WIN ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = IS_WIN ? ['/c', 'start', '', url] : [url];
    spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  } catch { /* 打不开就手输 URL */ }
}

function serve(root, port, autoOpen) {
  const previews = new Map();
  let restoring = false;
  const ttl = 5 * 60_000;
  const server = http.createServer(async (req, res) => {
    const send = (status, data, type = 'application/json') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(typeof data === 'string' && type === 'text/html' ? data : JSON.stringify(data));
    };
    try {
      if (req.method === 'GET' || req.method === 'HEAD') return send(200, PAGE, 'text/html');
      if (req.method !== 'POST' || !req.url.startsWith('/api/')) return send(404, { ok: false, error: 'not-found' });
      // 防 CSRF：浏览器跨站表单/简单请求带不了自定义头；页面内 fetch 一律带
      if (req.headers['x-dsh-rescue'] !== '1') return send(403, { ok: false, error: 'missing-rescue-header' });
      const op = req.url.slice(5);
      const body = await new Promise((resolve) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
      });
      const dshHome = resolveDshHome();
      if (op === 'list') {
        const backups = await listBackups(root);
        return send(200, { ok: true, backups, dshHome, root, node: process.version, zstd: HAS_NODE_ZSTD });
      }
      if (op === 'verify') {
        const sel = body.selector || 'latest';
        const names = sel === 'all' ? (await listBackups(root)).map((b) => b.name) : [(await pickArchive(root, sel)).name];
        const results = [];
        for (const n of names) results.push(await verifyOne(root, n));
        return send(200, { ok: results.every((r) => r.ok), summary: results.map((r) => `${r.ok ? '✅' : '❌'} ${r.name} — ${r.note}`).join('\n') || '暂无备份。', results });
      }
      if (op === 'restore') {
        if (body.dryRun) {
          if (restoring) return send(409, { ok: false, error: '恢复正在进行，请稍后重新预览' });
          const { identity, ...r } = await restoreArchive(root, body.selector || 'latest', false);
          const token = randomUUID();
          if (previews.size >= 32) previews.delete(previews.keys().next().value);
          previews.set(token, { name: r.archive, identity, expires: Date.now() + ttl });
          return send(200, { ok: true, ...r, token, summary: r.summary ?? `📦 恢复预览：${r.files} 项\n${(r.preflight || []).join('\n')}` });
        }
        if (body.confirm !== true) return send(400, { ok: false, error: 'confirm-required' });
        if (restoring) return send(409, { ok: false, error: '恢复正在进行，请稍后重新预览' });
        const permitted = previews.get(body.token);
        previews.delete(body.token);
        if (!permitted || body.selector !== permitted.name || permitted.expires <= Date.now()) {
          return send(409, { ok: false, error: '请重新预览这份备份，然后再确认恢复。' });
        }
        previews.clear();
        restoring = true;
        try {
          const result = await restoreArchive(root, permitted.name, true, permitted.identity);
          return send(200, { ok: true, ...result });
        } finally {
          restoring = false;
          previews.clear();
        }
      }
      if (op === 'doctor') {
        if (body.repair) {
          const r = await doctorRepair(root, dshHome, body.selector);
          return send(200, { ok: r.stillBad.length === 0 && r.unrecoverable.length === 0, ...r });
        }
        const r = await runDoctorScan(dshHome);
        return send(200, { ok: r.corruptCount === 0, corruptCount: r.corruptCount, skippedCount: r.skippedCount, scanned: r.scanned, summary: summarizeDoctorScan(r), corrupt: r.corrupt });
      }
      return send(404, { ok: false, error: 'unknown-op' });
    } catch (err) {
      return send(500, { ok: false, error: String(err && err.message ? err.message : err) });
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`🩺 dsh-rescue 救援控制台已启动: http://127.0.0.1:${port}`);
    console.log(`   备份目录: ${root}`);
    console.log(`   DSH_HOME: ${resolveDshHome()}   (Ctrl+C 退出)`);
    if (autoOpen) openBrowser(`http://127.0.0.1:${port}`);
  });
  return server;
}

// ---------- 离线 CLI 补全（P4：reinstall / sessions repair / recover-stale-lock） ----------

const LOCK_FILE = '.oplock.json';
const REINSTALL_CODE_FILE = '.reinstall-code';

/** 与 lib/oplock.js 同语义：仅 ESRCH 判死，EPERM/存活/僵尸一律判活（绝不误踢）。 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/** 回收残留死锁（owner 证明已死才回收）。 */
async function recoverStaleLock(root) {
  // Use the host's same exclusive transaction guard: never remove a lock while
  // a live host is publishing a new owner or heartbeat.
  const guard = `${root}/${LOCK_FILE}.guard`;
  await fs.mkdir(root, { recursive: true });
  try { await fs.mkdir(guard, { mode: 0o700 }); }
  catch (err) {
    if (err.code === 'EEXIST') throw new Error(`锁元数据正在更新（${guard}），请稍后重试`);
    throw err;
  }
  try {
    await fs.writeFile(`${guard}/owner.json`, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    return await recoverStaleLockInner(root);
  } finally {
    await fs.rm(guard, { recursive: true, force: true });
  }
}

async function recoverStaleLockInner(root) {
  const lockPath = `${root}/${LOCK_FILE}`;
  let lock;
  try {
    lock = JSON.parse(await fs.readFile(lockPath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') { console.log('没有操作锁。'); return; }
    throw new Error(`操作锁读取失败: ${String(err && err.message ? err.message : err)}`);
  }
  const pid = Number(lock.pid);
  if (isPidAlive(pid)) {
    console.log(`❌ 锁持有进程仍在运行（pid=${pid}, operation=${lock.operation}）——未回收，避免误踢活锁。`);
    process.exitCode = 1;
    return;
  }
  await fs.rm(lockPath, { force: true });
  console.log(`✅ 已回收死锁（原 pid=${pid}, operation=${lock.operation}）。`);
}

/** 重装全局 CLI：卸载 + 重装，6 位确认码门禁（先打印，--code 校验后才执行）。 */
async function reinstall(root, argv) {
  const pkgIdx = argv.indexOf('--package');
  const pkg = pkgIdx >= 0 && argv[pkgIdx + 1] ? argv[pkgIdx + 1] : '@deepseek-ai/dsh';
  const codeIdx = argv.indexOf('--code');
  const codeArg = codeIdx >= 0 ? argv[codeIdx + 1] : undefined;
  const codeFile = `${root}/${REINSTALL_CODE_FILE}`;
  const npmBin = IS_WIN ? 'npm.cmd' : 'npm';
  if (!codeArg) {
    const code = String(randomInt(0, 1000000)).padStart(6, '0');
    await fs.writeFile(codeFile, `${code}\n`, 'utf8');
    console.log(`⚠️ 即将重装全局 CLI（${pkg}）：`);
    console.log(`   1) ${npmBin} uninstall -g ${pkg}`);
    console.log(`   2) ${npmBin} install -g ${pkg}`);
    console.log(`   确认码: ${code}`);
    console.log(`   确认执行: node rescue.mjs reinstall --package ${pkg} --code ${code}`);
    return;
  }
  let expected = '';
  try { expected = (await fs.readFile(codeFile, 'utf8')).trim(); } catch { expected = ''; }
  if (!expected || codeArg !== expected) {
    throw new Error('确认码不匹配或已过期——请重新运行 reinstall 获取新确认码');
  }
  await fs.rm(codeFile, { force: true });
  run([npmBin, 'uninstall', '-g', pkg]);
  run([npmBin, 'install', '-g', pkg]);
  console.log(`✅ 已重装全局 CLI: ${pkg}`);
}

/**
 * 会话日志首帧 cwd 重定位（P4）：默认 dry-run 只出计划；--fix 才动。
 *  - --map old=new（可多个）：对 header JSON 的 `cwd` 字段做前缀重写
 *  - --keep <id>：去重选择器——只处理 header.id === <id> 的会话，重复 id 跳过
 *  - 原地原子写（临时文件 + rename，目标即原文件，不存在「目标已存在」的覆盖）
 *  - 失败回滚：写前留档 *.repair-<时间戳>，失败从留档还原
 * zstd 文件只重写首帧（保持「首帧恰好一行 header」容器契约），其余帧原样保留。
 */
async function sessionsRepair(root, dshHome, argv) {
  const fix = argv.includes('--fix');
  const keepIdx = argv.indexOf('--keep');
  const keep = keepIdx >= 0 && argv[keepIdx + 1] ? argv[keepIdx + 1] : undefined;
  const maps = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--map') {
      const spec = argv[i + 1] || '';
      const eq = spec.indexOf('=');
      if (eq < 0) throw new Error(`--map 需为 old=new 形式，收到 ${spec || '（缺值）'}`);
      maps.push({ from: spec.slice(0, eq), to: spec.slice(eq + 1) });
    }
  }
  if (!maps.length && keep === undefined) throw new Error('sessions repair 至少需要 --map old=new 或 --keep <id>');
  // --map 会**改写会话 header 里的 cwd**（动用户自己的日志），必须显式确认。
  if (fix && maps.length && !argv.includes('--yes')) {
    throw new Error('sessions repair --fix --map 会原地改写会话 header 的 cwd（动用户日志）——确认请加 --yes；不加 --fix 时仅预览');
  }

  const files = [];
  await collectSessionLogs(`${dshHome}/sessions`, '', 0, files);
  const plans = [];
  const seenIds = new Set();
  for (const f of files) {
    let header = null;
    let lines = null;
    try {
      if (f.abs.endsWith('.zstd')) {
        ({ lines } = decodeZstdLog(await readSessionBytes(f.abs)));
      } else {
        lines = decodePlainLog(await readSessionBytes(f.abs));
      }
      if (lines && lines.length) header = JSON.parse(lines[0]);
    } catch { header = null; }
    if (!header || typeof header !== 'object') { plans.push({ rel: f.rel, id: null, status: 'skip', reason: 'header 不可解析' }); continue; }
    const id = typeof header.id === 'string' ? header.id : null;
    if (keep !== undefined) {
      if (id !== keep) { plans.push({ rel: f.rel, id, status: 'skip', reason: `--keep ${keep} 未选中` }); continue; }
      if (seenIds.has(id)) { plans.push({ rel: f.rel, id, status: 'duplicate', reason: '重复 id（保留首个，跳过）' }); continue; }
    }
    seenIds.add(id);
    const cwd = typeof header.cwd === 'string' ? header.cwd : null;
    let newCwd = cwd;
    let changed = false;
    if (cwd) {
      for (const m of maps) {
        if (newCwd.startsWith(m.from)) { newCwd = m.to + newCwd.slice(m.from.length); changed = true; }
      }
    }
    if (changed) plans.push({ rel: f.rel, id, status: 'fix', cwd, newCwd, file: f, lines });
    else plans.push({ rel: f.rel, id, status: 'unchanged', cwd });
  }

  const fixable = plans.filter((p) => p.status === 'fix');
  if (!fix) {
    console.log(`sessions repair（dry-run，未写入）——扫描 ${files.length} 个会话日志`);
    for (const p of plans) {
      if (p.status === 'fix') console.log(`  🔧 ${p.rel}\n     ${p.cwd}\n  →  ${p.newCwd}`);
      else if (p.status === 'skip') console.log(`  ⏭️ ${p.rel}（${p.reason}）`);
      else if (p.status === 'duplicate') console.log(`  ⏭️ ${p.rel}（${p.reason}）`);
      else if (p.status === 'unchanged' && !keep) console.log(`  ✓ ${p.rel}（无变化${p.cwd ? `，cwd=${p.cwd}` : ''}）`);
    }
    console.log(fixable.length
      ? `\n确认后执行: node rescue.mjs sessions repair --fix ${argv.filter((a) => a !== '--fix').join(' ')}`
      : '\n没有需要修复的 cwd。');
    return;
  }

  const stamp = stampNow();
  const repaired = [];
  const failed = [];
  for (const p of fixable) {
    const backup = `${p.file.abs}.repair-${stamp}`;
    try {
      await fs.copyFile(p.file.abs, backup);
      const newHeaderLine = JSON.stringify({ ...JSON.parse(p.lines[0]), cwd: p.newCwd });
      let outBuf;
      if (p.file.abs.endsWith('.zstd')) {
        const raw = await readSessionBytes(p.file.abs);
        const frames = walkZstdFrames(raw);
        if (!frames.length) throw new Error('无 zstd 帧');
        const newHead = zlib.zstdCompressSync(`${newHeaderLine}\n`);
        outBuf = Buffer.concat([newHead, raw.subarray(frames[0][1])]);
      } else {
        const lines = p.lines.slice();
        lines[0] = newHeaderLine;
        outBuf = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      }
      const tmp = `${p.file.abs}.tmp-${stampNow()}`;
      await fs.writeFile(tmp, outBuf);
      await fs.rename(tmp, p.file.abs);
      repaired.push(p.rel);
    } catch (err) {
      failed.push(`${p.rel}（${String(err && err.message ? err.message : err)}）`);
      await fs.copyFile(backup, p.file.abs).catch(() => {});
    }
  }
  console.log(repaired.length ? `✅ 已修复 ${repaired.length} 个会话日志的 cwd${failed.length ? `；${failed.length} 个失败已回滚` : ''}` : '没有可修复的 cwd。');
  if (failed.length) { console.log(`❌ 失败: ${failed.join('; ')}`); process.exitCode = 1; }
}

// ---------- CLI ----------

const HELP = `dsh-rescue —— dsh-backup 的进程外救援通道（零依赖）

用法:
  node rescue.mjs                       启动救援网页（本机回环）
  node rescue.mjs list                  列出备份
  node rescue.mjs verify [前缀|all]     校验完整性（缺省最新一份）
  node rescue.mjs restore <前缀|latest> 恢复预览；用完整归档名加 --yes 执行
  node rescue.mjs doctor                会话日志体检
  node rescue.mjs doctor --repair [前缀] 从备份定点修复损坏的会话日志
  node rescue.mjs reinstall [--package <名>] [--code <6位>]  重装全局 CLI（确认码门禁）
  node rescue.mjs sessions repair [--fix] [--map old=new]... [--keep <id>]  会话首帧 cwd 重定位
  node rescue.mjs recover-stale-lock    回收残留死锁（owner 已死才回收，不误踢活锁）
  node rescue.mjs serve [--port N]      同无参数：启动救援网页

选项:
  --root <目录>    备份目录（缺省 = 本文件所在目录）
  --yes            restore 的执行确认
  --port N         网页端口（缺省 13190）`;

async function main() {
  const argv = process.argv.slice(2);
  const rootArgIdx = argv.indexOf('--root');
  const root = resolveRoot(rootArgIdx >= 0 ? argv[rootArgIdx + 1] : undefined);
  const portIdx = argv.indexOf('--port');
  const port = Number(portIdx >= 0 ? argv[portIdx + 1] : 13190);
  // 只剔除选项及其取值位置；--root/--port 缺席时 indexOf 返回 -1，
  // 若直接用 i !== idx+1 会把第 0 位误删（首命令变 serve）
  const skipIdx = new Set();
  if (rootArgIdx >= 0) { skipIdx.add(rootArgIdx); skipIdx.add(rootArgIdx + 1); }
  if (portIdx >= 0) { skipIdx.add(portIdx); skipIdx.add(portIdx + 1); }
  const pos = argv.filter((a, i) => !skipIdx.has(i) && a !== '--yes' && a !== '--repair');
  const cmd = pos[0] || 'serve';
  const dshHome = resolveDshHome();
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') return console.log(HELP);
  if (cmd === 'serve') return serve(root, port, argv.includes('--open'));
  if (cmd === 'list') {
    const all = await listBackups(root);
    const total = all.reduce((s, b) => s + (b.size || 0), 0);
    console.log(all.length ? `备份目录 ${root}（${all.length} 份，共 ${(total / 1048576).toFixed(1)}MB）:\n${all.map((b) => `  ${b.name}${b.size !== undefined ? `  ${(b.size / 1048576).toFixed(1)}MB` : ''}`).join('\n')}` : `备份目录 ${root} 里没有归档。`);
    return;
  }
  if (cmd === 'verify') {
    const sel = pos[1] || 'latest';
    const names = sel === 'all' ? (await listBackups(root)).map((b) => b.name) : [(await pickArchive(root, sel)).name];
    const results = [];
    for (const n of names) results.push(await verifyOne(root, n));
    console.log(results.map((r) => `${r.ok ? '✅' : '❌'} ${r.name} — ${r.note}`).join('\n') || '暂无备份可校验。');
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (cmd === 'restore') {
    const apply = argv.includes('--yes');
    if (apply) {
      const exact = (await listBackups(root)).some((backup) => backup.name === pos[1]);
      if (!exact) throw new Error('请先预览，再用完整归档文件名执行恢复；不能确认 latest 或前缀。');
    }
    const r = await restoreArchive(root, pos[1] || 'latest', apply);
    console.log(r.summary ?? `📦 恢复预览（未写入）\n  归档: ${r.archive}\n  条目: ${r.files} 项\n${(r.preflight || []).join('\n')}\n${(r.sample || []).map((s) => `    ${s}`).join('\n')}`);
    if (!apply) console.log(`\n确认无误后执行: node rescue.mjs restore ${JSON.stringify(r.archive)} --yes`);
    return;
  }
  if (cmd === 'doctor') {
    if (argv.includes('--repair')) {
      const r = await doctorRepair(root, dshHome, pos[1]);
      console.log(r.summary);
      return;
    }
    const r = await runDoctorScan(dshHome);
    console.log(summarizeDoctorScan(r));
    if (r.corruptCount) console.log('\n修复: node rescue.mjs doctor --repair [前缀|latest]');
    if (r.corruptCount) process.exitCode = 1;
    return;
  }
  if (cmd === 'reinstall') return reinstall(root, argv);
  if (cmd === 'sessions') {
    const sub = pos[1];
    if (sub !== 'repair') return console.error(`未知 sessions 子命令: ${sub || '（缺省）'}（支持 repair）\n\n${HELP}`), void (process.exitCode = 1);
    return sessionsRepair(root, dshHome, argv);
  }
  if (cmd === 'recover-stale-lock') return recoverStaleLock(root);
  console.error(`未知命令: ${cmd}\n\n${HELP}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`❌ ${err && err.message ? err.message : err}`);
  process.exitCode = 1;
});
