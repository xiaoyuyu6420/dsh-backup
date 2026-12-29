#!/usr/bin/env node
/**
 * 真实宿主 e2e：隔离 DSH_HOME + 插件打包安装 + boot + HTTP 断言。
 *
 * 用法：node scripts/e2e-host.mjs
 * 前提：npm 全局安装 DSH，或 DSH_E2E_HOST_ROOT 指向本地 DSH 包目录。
 *
 * 覆盖（对应 docs/compatibility.md 验收判据第 2/3 条）：
 *   1. cordis 全有或全无：boot 成功 + webserver HTTP 200 = 插件 peer/API 兼容
 *   2. 客户端列车陷阱：HTML 必须预加载官方 client 包（0.1.1-rc+ webserver 行为）
 *   3. settings seam：GET/POST/409/400/重启持久化/reset（<0.8.0 无此路由时自动跳过）
 *   4. doctor RPC 往返：备份 → 弄坏会话日志 → 扫描检出 → 定点修复 → 复扫全绿；
 *      老归档（删 meta/redacted 边车）dry-run 恢复静默降级
 *
 * 零依赖；退出码 0=全过，1=有失败。
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { hostInstallation } from './host-installation.mjs';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 13131);
const BASE = `http://127.0.0.1:${PORT}`;
const BOOT_TIMEOUT_MS = 90_000;
let host;
// 0.1.2-rc.1 起 web 根路径与 API 强制认证：GET /?token=xxx 会 303 并下发
// HttpOnly cookie（dsh-auth-*），之后的页面与 API 请求都凭 cookie（query token
// 对 /api 不生效）。waitBoot 负责解析 token 并换 cookie，req() 统一带上。
let bootToken = '';
let authCookie = '';
const CK = () => (authCookie ? { Cookie: authCookie } : {});
const req = (url, opts = {}) => fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...CK() } });

/**
 * 宿主自身的格式解码器 + 表面投影:用来独立验证「我们写出的会话」真能被宿主读取,
 * 而不是只过我们自己的容器校验。
 */
let hostModulesCache;
async function hostFormatModules() {
  if (hostModulesCache !== undefined) return hostModulesCache;
  const catalog = await import(pathToFileURL(host.catalog).href);
  const session = await import(pathToFileURL(host.session).href);
  // Newer hosts moved folding into session-store. Resolve lazily for older hosts.
  const foldSurface = session.foldSurface ?? (await import(pathToFileURL(host.resolveSessionStore()).href)).foldSurface;
  hostModulesCache = { catalog, session, foldSurface };
  return hostModulesCache;
}

/** 严格解码(宿主 recovery:'strict')+ 表面投影,返回 { events, roles, header }。 */
async function decodeWithHost(filePath) {
  const { catalog, session, foldSurface } = await hostFormatModules();
  const raw = fs.readFileSync(filePath);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const cuts = [];
  for (let at = raw.indexOf(magic, 0); at !== -1; at = raw.indexOf(magic, at + 4)) cuts.push(at);
  const frames = cuts.map((start, i) => raw.subarray(start, i + 1 < cuts.length ? cuts[i + 1] : raw.length));
  const lines = frames.flatMap((frame) => zstdDecompressSync(frame).toString('utf8').split('\n').filter((line) => line.length));
  const restore = catalog.sessionFormatCatalog.createRestore(JSON.parse(lines[0]), { recovery: 'strict', validation: 'transformed' });
  for (const line of lines.slice(1)) restore.decodeRow(JSON.parse(line));
  const artifact = restore.finish();
  const surface = foldSurface(artifact.events);
  const bySeq = new Map(artifact.events.map((event) => [event.seq, event]));
  const roles = surface.nodes
    .map((seq) => session.deriveEventMessage(bySeq.get(seq), surface.projectedMessages)?.role)
    .filter(Boolean);
  return { events: artifact.events.length, roles, header: artifact.header };
}

/** 读取设置的用户层落点：≤0.1.6 在 settings.yaml，0.1.7+ 在 profile 覆盖文件。 */
function readUserLayer() {
  const candidates = [
    path.join(home, 'settings.yaml'),
    path.join(home, 'profiles', 'web', 'cordis.patch.yml'),
  ];
  for (const p of candidates) {
    try {
      const text = fs.readFileSync(p, 'utf8');
      if (text.includes('dsh-backup')) return { file: p, text };
    } catch { /* 尚未创建 */ }
  }
  return { file: '(none)', text: candidates.map((p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }).join('\n') };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? '✅' : '❌'} ${name}${detail && !ok ? ` — ${detail}` : ''}`);
  return ok;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 180_000, ...opts });
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} 失败 (exit ${r.status}):\n${r.error?.message || ''}\n${r.stdout || ''}\n${r.stderr || ''}`);
  }
  return r.stdout;
}

let bootProc = null;
let home = null;
let packDir = null;
let userDir = null;
let bootLogPath = null;
let bootLogStream = null;

function startBoot() {
  bootLogPath = path.join(home, 'boot.log');
  bootLogStream = fs.createWriteStream(bootLogPath);
  bootProc = spawn(process.execPath, [host.cli, 'web', '--no-open'], {
    cwd: home,
    // HOME 一并隔离：默认备份目的地（~/Desktop/DSH Backups）与 auto.json 都
    // 派生自 HOME——不隔离会把启动钩子的状态写进开发者真实备份目录
    // （实测污染事故，见 PR #30 讨论）。
    env: { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home },
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bootProc.stdout.pipe(bootLogStream);
  bootProc.stderr.pipe(bootLogStream);
  bootProc.unref();
}

function dumpBootLog(reason) {
  try {
    const text = fs.readFileSync(bootLogPath, 'utf8').trim();
    console.error(`[e2e-host] boot 日志（${reason}）最后 40 行:\n${text.split('\n').slice(-40).join('\n')}`);
  } catch (e) {
    console.error(`[e2e-host] boot 日志不可读: ${e.message}`);
  }
}

async function stopBoot() {
  if (!bootProc) return;
  const p = bootProc;
  bootProc = null;
  try {
    if (process.platform !== 'win32') process.kill(-p.pid, 'SIGTERM');
    else p.kill();
  } catch { /* 已退出 */ }
  // 等端口释放，避免下一次 boot 撞 EADDRINUSE
  for (let i = 0; i < 20; i++) {
    try {
      await fetch(BASE, { signal: AbortSignal.timeout(500) });
      await new Promise((r) => setTimeout(r, 300));
    } catch {
      return; // 端口已无响应
    }
  }
}

async function waitBoot() {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (bootProc && bootProc.exitCode !== null) {
      dumpBootLog(`提前退出 code ${bootProc.exitCode}`);
      throw new Error(`dsh web 提前退出 (code ${bootProc.exitCode})——见上方 boot 日志`);
    }
    // 0.1.2-rc.1 起强制认证：从 boot 日志行 "dsh web: http://...?token=xxx" 解析，
    // GET /?token= 换取 303 + HttpOnly cookie；旧列车（无 token）直接 200。
    try {
      const log = fs.readFileSync(bootLogPath, 'utf8');
      const m = log.match(/dsh web: \S+\?token=(\S+)/);
      if (m) bootToken = m[1];
    } catch { /* 日志尚未写入 */ }
    try {
      const res = await fetch(bootToken ? `${BASE}/?token=${bootToken}` : BASE, {
        redirect: 'manual',
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) return res;
      if (res.status === 303 && bootToken) {
        const cookies = res.headers.getSetCookie?.() ?? [];
        authCookie = cookies.map((c) => c.split(';')[0]).join('; ');
        // 303 只是换 cookie 的一跳，调用方要的是真正的页面——再取一次
        const page = await req(BASE, { signal: AbortSignal.timeout(1500) });
        if (page.ok) return page;
      }
    } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  dumpBootLog('等待超时');
  throw new Error(`boot 超时（${BOOT_TIMEOUT_MS / 1000}s 内未在 ${BASE} 就绪）`);
}

async function main() {
  const hostRoot = process.env.DSH_E2E_HOST_ROOT || path.join(run('npm', ['root', '-g']).trim(), '@deepseek-ai', 'dsh');
  host = hostInstallation(hostRoot);
  console.log(`DSH installation: ${host.version} (${host.cli})`);
  console.log(`[e2e-host] repo=${repoRoot} port=${PORT}`);

  // ---------- 准备：隔离 DSH_HOME + tarball 安装 ----------
  // 不用 `dsh plugin add <repo>`（link 方式）：link 引导的 profile 里 panel RPC 报
  // `active Service "backupPanel" is unavailable`（宿主 link 路径的差异，npm/tarball 正常）。
  // tarball 安装 = 真实用户路径，且顺带验证发布物内容。
  run(process.execPath, [host.cli, '--version']);
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-user-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-'));
  let spec = process.env.DSH_E2E_PLUGIN_SPEC;
  if (!spec) {
    packDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-e2e-pack-'));
    run('npm', ['pack', '--pack-destination', packDir], { cwd: repoRoot });
    const tarball = fs.readdirSync(packDir).find((f) => f.endsWith('.tgz'));
    if (!tarball) throw new Error('npm pack 未产出 tarball');
    spec = path.join(packDir, tarball);
  }
  run(process.execPath, [host.cli, 'plugin', '--profile', 'web', 'add', spec], {
    env: { ...process.env, DSH_HOME: home, HOME: userDir, USERPROFILE: userDir,
      XDG_CACHE_HOME: path.join(userDir, '.cache'),
      XDG_DATA_HOME: path.join(userDir, '.data') },
    cwd: path.dirname(home),
  });

  const patchFile = path.join(home, 'profiles', 'web', 'cordis.patch.yml');
  fs.writeFileSync(patchFile, [
    '# e2e isolated profile: remap webserver port',
    '- id: webserver',
    '  config:',
    '    host: 127.0.0.1',
    `    port: ${PORT}`,
    '',
  ].join('\n'));

  // ---------- 第一轮 boot ----------
  startBoot();
  const indexHtml = await (await waitBoot()).text();

  check('boot 后 webserver 返回 200（cordis 全有或全无通过）', true);
  check(
    'HTML 预加载官方 client 包（客户端列车兼容）',
    // 0.1.2-rc.1 起预加载改为批量合并格式 /plugins/??pkg1,pkg2,...&rev=x，
    // client-modules 是列表中一项；旧列车是单包路径——两种形态都匹配。
    indexHtml.includes('@deepseek-ai/dsh-client-modules/client.js'),
    'HTML 缺少 dsh-client-modules/client.js 预加载——宿主可能是旧列车或插件树未进 web 组合',
  );

  // panel RPC 可用性（link 安装的 profile 会报 service-unavailable，tarball/npm 正常）
  let rpcDetail = '请求失败';
  let rpcOk = false;
  try {
    const rpcRes = await req(`${BASE}/api/backupPanel/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'backupPanel/status',
        payload: { args: {} },
      }),
    });
    const rpcText = await rpcRes.text();
    try {
      const rpc = JSON.parse(rpcText);
      rpcOk = rpc?.type === 'server-response' && rpc?.result?.ok === true;
      rpcDetail = `HTTP ${rpcRes.status} ${rpcText.slice(0, 200)}`;
    } catch {
      rpcDetail = `HTTP ${rpcRes.status} 非JSON: ${rpcText.slice(0, 120)}`;
    }
  } catch (err) {
    rpcDetail = `fetch 异常: ${err.message}`;
  }
  check('panel RPC backupPanel/status 可调用', rpcOk, rpcDetail);

  // ---------- settings seam ----------
  const settingsRes = await req(`${BASE}/dsh-backup/settings`).then((r) => r.json()).catch(() => null);
  const seamPresent = settingsRes && !settingsRes.error && settingsRes.revision !== undefined;

  if (!seamPresent) {
    console.log('  ⏭️  settings 路由不存在（<0.8.0），跳过 seam 断言');
  } else {
    check('settings GET 返回默认结构', typeof settingsRes.revision === 'number' && settingsRes.hasOverrides === false && Array.isArray(settingsRes.redact));

    let cur = settingsRes.revision;
    const saved = await req(`${BASE}/dsh-backup/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: cur, keep: 5, destination: path.join(home, 'dest') }),
    }).then((r) => r.json());
    check('POST 保存合并字段并递增 revision', saved.keep === 5 && saved.revision === cur + 1 && saved.hasOverrides === true);
    cur = saved.revision;

    const conflict = await req(`${BASE}/dsh-backup/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: settingsRes.revision, keep: 9 }),
    });
    const conflictBody = await conflict.json();
    check('过期 revision 重放返回 409 且带 actual revision', conflict.status === 409 && conflictBody.revision === cur);

    const invalid = await req(`${BASE}/dsh-backup/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: cur, keep: -3 }),
    });
    const invalidBody = await invalid.json();
    check('非法 keep 返回 400 invalid-field', invalid.status === 400 && Array.isArray(invalidBody.fields) && invalidBody.fields.includes('keep'));

    // 用户层落点随宿主列车不同：≤0.1.6 写 settings.yaml，0.1.7 起由宿主写
    // profile 覆盖文件（cordis.patch.yml）。两处都认，并报出实际落点。
    const userLayer = readUserLayer();
    check('保存后用户层落盘（settings.yaml 或 profile patch）', /keep:\s*5/.test(userLayer.text), `user layer = ${userLayer.file}`);

    // 重启验证持久化
    await stopBoot();
    startBoot();
    await waitBoot();
    const persisted = await req(`${BASE}/dsh-backup/settings`).then((r) => r.json());
    check('重启后用户层持久生效', persisted.keep === 5 && persisted.hasOverrides === true);

    const reset = await req(`${BASE}/dsh-backup/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true, revision: persisted.revision }),
    }).then((r) => r.json());
    check('reset 清空用户层回退默认值', reset.hasOverrides === false && reset.keep !== 5);
    check('reset 后用户层清空', !/keep:\s*5/.test(readUserLayer().text));
  }

  // ---------- doctor：体检/定点修复 RPC 往返 + 老归档静默降级 ----------
  if (!seamPresent) {
    console.log('  ⏭️  无 settings 路由（<0.8.0），跳过 doctor / 老归档断言');
  } else {
    const rpc = async (method, args = {}) => {
      try {
        const res = await req(`${BASE}/api/backupPanel/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: `backupPanel/${method}`, payload: { args } }),
        });
        const json = JSON.parse(await res.text());
        if (json?.type !== 'server-response') return { ok: false, raw: JSON.stringify(json).slice(0, 200) };
        // typert 直接调用把返回值包在 result.value 里
        return json.result?.value ?? json.result;
      } catch (err) {
        return { ok: false, raw: err.message, causeCode: err.cause?.code };
      }
    };

    const setTestDestination = async (destination) => {
      const cur = await req(`${BASE}/dsh-backup/settings`).then((r) => r.json());
      const saved = await req(`${BASE}/dsh-backup/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: cur.revision, destination }),
      });
      if (!saved.ok) throw new Error(`Failed to configure isolated test destination: HTTP ${saved.status}`);
    };

    // Exercise selective ZIP restore with registered native 0.4 workspaces and
    // a paired session. Keep these synthetic project dirs outside DSH_HOME.
    if (host.version === '0.4.0-rc.1') {
      // Keep this fixture’s archives out of the retention test’s daily tiers.
      await setTestDestination(path.join(userDir, 'workspace-backups'));
      const native = async (method, request) => {
        const res = await req(`${BASE}/api/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload: { args: { request } } }),
        });
        const json = await res.json();
        if (!res.ok || json.type !== 'server-response' || json.result?.ok === false) {
          throw new Error(`${method} HTTP ${res.status}: ${JSON.stringify(json).slice(0, 500)}`);
        }
        return json.result?.value ?? json.result;
      };
      const roots = ['workspace-main', 'workspace-secondary'].map(name => {
        const dir = path.join(userDir, name);
        fs.mkdirSync(dir);
        return fs.realpathSync(dir);
      });
      const resources = roots.map(dir => ({ kind: 'dir', path: dir }));
      const { workspace } = await native('workspace/create', { path: roots[0] });
      const workspaceId = workspace.workspaceId;
      const envId = workspace.defaultEnvironmentId;
      await native('workspace/updateEnvironment', { environmentId: envId, resources });
      const { sessionId } = await native('session/create', { workspaceId });
      // A blank session has no persisted log yet. A local title event
      // flushes a native header without contacting a model provider.
      await native('session/rename', { sessionId, title: 'Workspace backup fixture' });
      const logDir = path.join(home, 'sessions');
      const sessionLog = (id) => {
        const entry = fs.readdirSync(logDir, { recursive: true }).find(
          rel => path.basename(rel) === 'session.v4.jsonl.zstd' && path.basename(path.dirname(rel)) === id);
        if (!entry) throw new Error('No native v4 log written for the workspace fixture');
        return path.join(logDir, entry);
      };
      const registry = 'storages/workspace.json';
      const registryPath = path.join(home, registry);
      // The logger batches writes; wait for the title event to be on disk
      // before shutting down and appending synthetic history.
      const findCommittedLog = async (id) => {
        const deadline = Date.now() + 10_000;
        let last;
        while (Date.now() < deadline) {
          try {
            const file = sessionLog(id);
            if ((await decodeWithHost(file)).events > 0) return file;
          } catch (err) { last = err; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error(`Native workspace session log did not flush: ${last?.message ?? id}`);
      };
      const originalLog = await findCommittedLog(sessionId);
      await stopBoot();
      const { events: nextSeq } = await decodeWithHost(originalLog);
      const marker = 'workspace-e2e-restored-session';
      const rows = [
        { type: 'environment/change', seq: nextSeq, time: Date.now(), data: { id: envId } },
        { type: 'user/message', seq: nextSeq + 1, time: Date.now(), surfaceOp: 'append',
          data: { id: 'm-workspace-e2e', role: 'user', content: [{ type: 'text', text: marker }], source: { kind: 'user' } } },
      ];
      fs.appendFileSync(originalLog, zstdCompressSync(rows.map(r => JSON.stringify(r)).join('\n') + '\n'));
      fs.writeFileSync(path.join(roots[0], 'workspace-project-marker.txt'), 'Must not be archived');
      startBoot();
      await waitBoot();
      const address = { kind: 'session', sessionId };
      const before = await native('session/events', { address });
      check('0.4 source session resolves native environment and synthetic marker',
        JSON.stringify(before).includes(marker) && JSON.stringify(before).includes(envId));

      const relLog = path.relative(home, originalLog).split(path.sep).join('/');
      const contains = (archive, suffix) => run('tar', ['-tzf', archive]).trim().split('\n')
        .some(entry => entry === `${path.basename(home)}/${suffix}`);
      const all = await rpc('backup');
      const sessions = await rpc('backup', { types: ['sessions'] });
      check('0.4 full tar has workspace registry and session; sessions-only tar has only session data',
        all?.ok && sessions?.ok && contains(all.path, registry) && contains(all.path, relLog)
        && contains(sessions.path, relLog) && !contains(sessions.path, registry)
        && !run('tar', ['-tzf', all.path]).includes('workspace-project-marker.txt'));
      const exp = await rpc('exportConfig', { options: {} });
      check('0.4 native ZIP export names the workspace section',
        exp?.ok && exp.manifest.sections.some(s => s.key === 'workspaces' && s.files === 1));
      const sourcePath = exp.path;

      await stopBoot();
      fs.unlinkSync(originalLog);
      fs.unlinkSync(registryPath);
      fs.rmdirSync(roots[1]);
      startBoot();
      await waitBoot();
      const prev = await rpc('importPreview', { options: { sourcePath } });
      check('0.4 ZIP preview lists registry in Workspace',
        prev?.ok && prev.sections.some(s => s.key === 'workspaces' && s.files === 1));
      const workspaceOnly = await rpc('importApply', { options: {
        sourcePath, sections: ['workspaces'], decisions: { [registry]: 'overwrite' },
      } });
      check('0.4 Workspace-only import writes registry but not session or external dirs',
        workspaceOnly?.ok && workspaceOnly.applied === 1 && fs.existsSync(registryPath)
        && !fs.existsSync(originalLog) && !fs.existsSync(roots[1]));
      const sessionsOnly = await rpc('importApply', { options: { sourcePath, sections: ['sessions'] } });
      check('0.4 Session section restores the native v4 log', sessionsOnly?.ok && fs.existsSync(originalLog));

      await stopBoot();
      startBoot();
      await waitBoot();
      const reopened = await native('session/events', { address });
      const restoredRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      check('0.4 restart reopens old session and preserves workspace membership/root order',
        JSON.stringify(reopened).includes(marker) && JSON.stringify(reopened).includes(envId)
        && restoredRegistry.tables.workspaces[workspaceId].sessionIds.includes(sessionId)
        && JSON.stringify(restoredRegistry.tables.environments[envId].resources) === JSON.stringify(resources));
      const unavailable = await native('workspace/checkResources', { resources });
      check('0.4 missing secondary root stays a reference and remains absent',
        unavailable.unavailable.length === 1 && unavailable.unavailable[0].path === roots[1] && !fs.existsSync(roots[1]));
      const newSession = await native('session/create', { workspaceId });
      await native('session/rename', { sessionId: newSession.sessionId, title: 'Restored workspace cwd fixture' });
      const newLog = await findCommittedLog(newSession.sessionId);
      const { header: newHeader } = await decodeWithHost(newLog);
      check('0.4 new session after restore starts in the original main directory', newHeader.cwd === roots[0]);
      // Keep the existing doctor fixtures isolated from these additional sessions.
      await stopBoot();
      fs.rmSync(path.dirname(originalLog), { recursive: true, force: true });
      fs.rmSync(path.dirname(newLog), { recursive: true, force: true });
      fs.rmSync(registryPath, { force: true });
      startBoot();
      await waitBoot();
    }

    // 备份目的地指进隔离 home，避免污染开发机真实的备份目录
    await setTestDestination(path.join(home, 'bkdest'));

    // 会话日志布局对齐 @deepseek-ai/dsh-session-persistence-jsonl：
    // 两份都先写健康内容 → 备份（归档持健康副本）→ 再弄坏一份现场
    const sessRoot = path.join(home, 'sessions', '--e2e--');
    const headerLine = JSON.stringify({ type: 'session', version: 0, id: 'sess-e2e', createdAt: 1724544000000, delegationDepth: 0 });
    const healthy = Buffer.concat([
      zstdCompressSync(`${headerLine}\n`),
      zstdCompressSync(`${JSON.stringify({ type: 'user/message', seq: 0 })}\n${JSON.stringify({ type: 'user/message', seq: 1 })}\n`),
    ]);
    for (const dirName of ['enc-good', 'enc-bad']) {
      fs.mkdirSync(path.join(sessRoot, dirName), { recursive: true });
      fs.writeFileSync(path.join(sessRoot, dirName, 'session.jsonl.zstd'), healthy);
    }
    // #151: same v4 container, different allowed origins. Check with the actual host codec.
    const origins = new Map();
    for (const origin of ['side', 'rewind']) {
      const dir = path.join(sessRoot, 'origin-' + origin);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'session.v4.jsonl.zstd');
      const bytes = zstdCompressSync(JSON.stringify({ type: 'session', version: 4, id: 'origin-' + origin,
        createdAt: 1724544000000, delegationDepth: 0, isSeeded: false, parentSession: 'source', origin }) + '\n');
      fs.writeFileSync(file, bytes);
      origins.set(file, bytes);
      if (/^0\.[34]\.0-rc\./.test(host.version) || (origin === 'side' && host.version === '0.2.3-alpha.4')) {
        const { header } = await decodeWithHost(file);
        check('宿主严格解码 ' + origin, header.origin === origin && header.parentSession === 'source');
      }
    }
    const bk = await rpc('backup');
    check('RPC backup 成功', bk?.ok === true, JSON.stringify(bk).slice(0, 160));
    if (bk?.ok) {
      const entries = run('tar', ['-tzf', bk.path]).trim().split('\n');
      const backupPrefix = `${path.basename(home)}/bkdest`;
      check('内部备份目录及其 vault 不进入归档', entries.every((entry) => entry !== backupPrefix && !entry.startsWith(`${backupPrefix}/`)));
    }
    // #155: exercise manual expiry via authenticated RPC, using only this test's archives.
    if (bk?.ok) {
      const root = path.join(home, 'bkdest');
      const originalName = path.basename(bk.path);
      const prefix = originalName.match(/^dsh-\d{8}-/)[0];
      const keep = Number((await rpc('status')).keepDefault);
      if (!Number.isInteger(keep) || keep < 1 || keep > 100) throw new Error('unexpected fixture keep value');
      const stableArchive = fs.readFileSync(bk.path);
      const recent = Array.from({ length: keep - 1 }, (_, i) => `${prefix}235959${String(999 - i).padStart(3, '0')}.tar.gz`)
        .filter(name => name !== originalName);
      const redundant = `${prefix}000000000.tar.gz`;
      const older = 'dsh-20200101-000000000.tar.gz';
      const fixtureCopies = [...recent, redundant, older];
      const incompleteRoot = path.join(root, 'deep-output-fixture');
      const sidecar = path.join(root, redundant + '.sha256');
      const covers = name => {
        try { return fs.readFileSync(path.join(root, name)).equals(stableArchive); } catch { return false; }
      };
      try {
        for (const name of fixtureCopies) fs.writeFileSync(path.join(root, name), stableArchive, { flag: 'wx' });
        fs.writeFileSync(sidecar, 'synthetic marker', { flag: 'wx' });
        fs.mkdirSync(path.join(incompleteRoot, ...Array(9).fill('d')), { recursive: true });
        const scan = await rpc('doctorScan');
        check('#155 nested backup destination can leave Doctor incomplete without known corruption',
          scan?.incomplete === true && scan?.corruptCount === 0 && scan?.scanIssues?.join(',') === 'depth_limit'
          && /目录深度上限/.test(scan.summary) && !scan.summary.includes('deep-output-fixture'));
        const stopped = await rpc('cleanup', { scope: 'expired' });
        check('#155 incomplete scan blocks manual expiry on the real host',
          stopped?.ok === true && stopped?.removed === 0 && /未完成/.test(stopped?.summary ?? '') && covers(redundant) && fs.existsSync(sidecar),
          JSON.stringify(stopped).slice(0, 240));
        fs.rmSync(incompleteRoot, { recursive: true });
        const covered = await rpc('doctorScan');
        const cleaned = await rpc('cleanup', { scope: 'expired' });
        check('#155 restored coverage prunes only redundant same-day archive and preserves daily tier',
          covered?.incomplete === false && covered?.scanIssues?.length === 0 && cleaned?.ok === true && cleaned?.names?.length === 1 && cleaned.names[0] === redundant
          && !fs.existsSync(path.join(root, redundant)) && !fs.existsSync(sidecar)
          && [...recent, older, originalName].every(covers), JSON.stringify(cleaned).slice(0, 240));
        fs.mkdirSync(path.join(incompleteRoot, ...Array(9).fill('d')), { recursive: true });
        const partial = await rpc('backup');
        check('#155 real host backup shows path-free scan reason and preserves old archives',
          partial?.ok === true && partial?.retentionPaused === true
          && partial?.validation?.scanIssues?.join(',') === 'depth_limit'
          && /目录深度上限/.test(partial?.summary ?? '') && !partial.summary.includes('deep-output-fixture')
          && [...recent, older, originalName].every(covers));
      } finally {
        fs.rmSync(incompleteRoot, { recursive: true, force: true });
        for (const name of fixtureCopies) fs.rmSync(path.join(root, name), { force: true });
        fs.rmSync(sidecar, { force: true });
      }
    }
    // 0.14.0：备份目录根要落一份人话版使用说明——用户第一次打开文件夹时的入口
    check('备份目录写入 使用说明.txt（0.14.0）', (() => {
      try {
        return fs.readFileSync(path.join(home, 'bkdest', '使用说明.txt'), 'utf8').includes('【怎么恢复】');
      } catch {
        return false;
      }
    })());

    // 分类型备份：RPC 带 types → dsh-t- 子集归档 + status.typedBackups 可见
    fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(home, 'skills', 'e2e.md'), 'typed-e2e');
    const bkT = await rpc('backup', { types: ['skills'] });
    check('RPC 分类型备份(types=skills)成功', bkT?.ok === true && Array.isArray(bkT?.types) && bkT.types.includes('skills'), JSON.stringify(bkT).slice(0, 160));
    const typedName = path.basename(String(bkT?.path ?? ''));
    check('分类型归档用 dsh-t- 前缀', typedName.startsWith('dsh-t-') && typedName.endsWith('.tar.gz'), typedName);
    const stT = await rpc('status');
    check('status.typedBackups 列出分类型归档', Array.isArray(stT?.typedBackups) && stT.typedBackups.some((b) => b.name === typedName && (b.types ?? []).includes('skills')), JSON.stringify(stT?.typedBackups ?? []).slice(0, 160));
    check('全量列表不含分类型归档（旧版视角不可见）', Array.isArray(stT?.backups) && !stT.backups.some((b) => b.name.startsWith('dsh-t-')), JSON.stringify(stT?.backups ?? []).slice(0, 120));
    const rsT = await rpc('restore', { selector: typedName, dryRun: true, types: ['skills'] });
    check('分类型恢复 dry-run 返回 merge 预览', rsT?.ok === true && rsT?.dryRun === true && rsT?.merge === true, JSON.stringify(rsT).slice(0, 200));

    fs.writeFileSync(path.join(sessRoot, 'enc-bad', 'session.jsonl.zstd'), Buffer.from('corrupt payload, not zstd'));

    const scan = await rpc('doctorScan');
    check(
      'RPC doctorScan 检出损坏会话日志',
      scan?.ok === false && scan?.corruptCount === 1 && String(scan?.corrupt?.[0]?.path).includes('enc-bad'),
      JSON.stringify(scan).slice(0, 200),
    );

    const repair = await rpc('doctorRepair', { selector: 'latest' });
    let repairedBytesOk = false;
    try {
      repairedBytesOk = fs.readFileSync(path.join(sessRoot, 'enc-bad', 'session.jsonl.zstd')).equals(healthy);
    } catch { /* 文件缺失视为未修复 */ }
    check(
      'RPC doctorRepair 从归档定点还原损坏文件',
      repair?.ok === true && repair?.repaired?.length === 1 && repairedBytesOk,
      `${JSON.stringify(repair).slice(0, 160)} bytes=${repairedBytesOk}`,
    );

    check('定点修复保留 side / rewind 原始字节', [...origins].every(([file, bytes]) => fs.readFileSync(file).equals(bytes)));
    const rescan = await rpc('doctorScan');
    check('修复后复扫全绿', rescan?.ok === true && rescan?.corruptCount === 0, JSON.stringify(rescan).slice(0, 160));

    // ---------- 迁移预检：真宿主环境下的静态规则与环境探测 ----------
    // 两个坏样本（#6297/#6045 descriptor v2 + #6355 自定义 source kind）+ 一个
    // 健康 v3 对照；raw JSONL 与 zstd 同样对待，写 raw 即可。
    const migHdr = (v, id) => JSON.stringify({ type: 'session', version: v, id, createdAt: 1724544000000, delegationDepth: 0 });
    const migEv = (seq, type, data) => JSON.stringify({ type, seq, time: 1000, ...(data ? { data } : {}) });
    fs.mkdirSync(path.join(sessRoot, 'mig-desc2'), { recursive: true });
    fs.writeFileSync(
      path.join(sessRoot, 'mig-desc2', 'session.jsonl'),
      [migHdr(0, 's-desc2'), migEv(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } }), migEv(1, 'subagent/descriptor', { version: 2 })].join('\n') + '\n',
    );
    fs.mkdirSync(path.join(sessRoot, 'mig-kind'), { recursive: true });
    fs.writeFileSync(
      path.join(sessRoot, 'mig-kind', 'session.v2.jsonl'),
      [migHdr(2, 's-kind'), migEv(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'at-file-mention' } })].join('\n') + '\n',
    );
    fs.mkdirSync(path.join(sessRoot, 'mig-ok'), { recursive: true });
    fs.writeFileSync(
      path.join(sessRoot, 'mig-ok', 'session.v3.jsonl'),
      [migHdr(3, 's-ok'), migEv(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } })].join('\n') + '\n',
    );
    // #117：新代（v4）日志——真宿主 0.2.0 列车写的正是 session.v4.jsonl[.zstd]，
    // 文件名写死会在换代当天让体检/预检整体失明；这里锁住"新代必须被看见、且不误判"。
    fs.mkdirSync(path.join(sessRoot, 'mig-v4'), { recursive: true });
    fs.writeFileSync(
      path.join(sessRoot, 'mig-v4', 'session.v4.jsonl'),
      [migHdr(4, 's-v4'), migEv(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'runtime-context' } })].join('\n') + '\n',
    );
    const mig = await rpc('migrateCheck');
    check('rewind 降级风险仅提示', mig?.sessions?.some((s) => s.rel.includes('origin-rewind') && s.verdict === 'ok' && s.warnings?.some((w) => w.rule === 'rewind-downgrade')));
    check(
      'RPC migrateCheck 认出新代（v4）日志且不判 fail（#117）',
      mig?.sessions?.some((s) => s.rel.includes('mig-v4') && s.verdict !== 'fail' && s.version === 4) && mig?.scanned >= 4,
      JSON.stringify({ scanned: mig?.scanned, v4: (mig?.sessions || []).find((s) => s.rel.includes('mig-v4')) }).slice(0, 220),
    );
    check(
      'RPC migrateCheck 检出 v0 descriptor v2（硬伤）+ 未知 source.kind（提示，不判打不开）',
      // #113：kind 是开放集合，只能记 warnings；真正判"打不开"的是冻结清单等硬伤。
      mig?.failCount === 1
        && mig.sessions?.some((s) => s.rel.includes('mig-desc2') && s.findings?.some((f) => f.rule === 'descriptor-version'))
        && mig.sessions?.some((s) => s.rel.includes('mig-kind') && s.verdict !== 'fail' && s.warnings?.some((w) => w.rule === 'unknown-source-kind'))
        && mig?.warningCount >= 1,
      JSON.stringify(mig).slice(0, 300),
    );
    check(
      'RPC migrateCheck 环境探测：硬链接支持 + 摘要标注覆盖边界',
      mig?.env?.hardlink === true && String(mig?.summary).includes('静态规则'),
      JSON.stringify(mig?.env).slice(0, 160),
    );

    // ---------- GitHub token 面板直配：RPC 往返 ----------
    const tokSet = await rpc('setGithubToken', { token: `ghp_${'e2e'.repeat(18)}` });
    check('RPC setGithubToken 保存成功', tokSet?.ok === true && tokSet?.tokenSet === true, JSON.stringify(tokSet).slice(0, 160));
    const ghAfterSet = await rpc('githubStatus');
    check('保存后 githubStatus.tokenSet=true', ghAfterSet?.tokenSet === true, JSON.stringify(ghAfterSet).slice(0, 160));
    const tokClear = await rpc('setGithubToken', { token: 'off' });
    const ghAfterClear = await rpc('githubStatus');
    check(
      'RPC setGithubToken(off) 清除后 tokenSet=false',
      tokClear?.ok === true && ghAfterClear?.tokenSet === false,
      JSON.stringify({ tokClear, tokenSet: ghAfterClear?.tokenSet }).slice(0, 160),
    );

    // 老归档兼容：删 meta/redacted 边车（v0.6.x 形态）→ dry-run 静默降级仍可预览
    const bkdest = path.join(home, 'bkdest');
    const legacyName = fs.readdirSync(bkdest).filter((f) => /^dsh-\d.*\.tar\.gz$/.test(f)).sort().pop();
    for (const suffix of ['.meta.json', '.redacted.json']) fs.rmSync(path.join(bkdest, legacyName + suffix), { force: true });
    const legacyPre = await rpc('restore', { selector: legacyName.replace(/\.tar\.gz$/, ''), dryRun: true });
    check(
      '无边车老归档 dry-run 静默降级（无脱敏提示、有老格式提醒）',
      legacyPre?.ok === true && !String(legacyPre?.summary).includes('🔐') && String(legacyPre?.summary).includes('未携带脱敏清单'),
      JSON.stringify(legacyPre).slice(0, 220),
    );

    // ---------- 智能备份全流程：真宿主版本探测 + 模拟升级 + 体检隔离链路 ----------
    // 1) 启动即记录"正在运行的宿主版本"，且与 CLI 报告一致（argv 解析实证，
    //    覆盖全局/npm/npx 缓存安装形态）。auto.json 跟随生效备份目录：首次
    //    启动在默认目的地（HOME 已隔离），设置 destination 后迁移到 bkdest。
    const verOut = spawnSync(process.execPath, [host.cli, '--version'], { encoding: 'utf8' });
    const cliVersion = (verOut.stdout || '').trim();
    const defaultAuto = () => path.join(home, 'Desktop', 'DSH Backups', 'auto.json');
    const bkdestAuto = () => path.join(home, 'bkdest', 'auto.json');
    const readAuto = () => {
      for (const p of [defaultAuto(), bkdestAuto()]) {
        try {
          return JSON.parse(fs.readFileSync(p, 'utf8'));
        } catch { /* 尝试下一个位置 */ }
      }
      return null;
    };
    let bootedTrain = null;
    for (let i = 0; i < 20 && bootedTrain === null; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      const a = readAuto();
      if (a && typeof a.lastTrain === 'string') bootedTrain = a.lastTrain;
    }
    check('启动记录运行中宿主版本，与 dsh --version 一致', typeof bootedTrain === 'string' && bootedTrain === cliVersion, `auto=${bootedTrain} cli=${cliVersion}`);

    // 2) 模拟升级：改写全部已知 auto.json 的 lastTrain → 重启宿主 → 钩子自动拍快照
    for (const p of [defaultAuto(), bkdestAuto()]) {
      try {
        const o = JSON.parse(fs.readFileSync(p, 'utf8'));
        fs.writeFileSync(p, JSON.stringify({ ...o, lastTrain: '0.0.0-e2e-old' }));
      } catch { /* 该位置尚无文件 */ }
    }
    await stopBoot();
    startBoot();
    await waitBoot();
    let snapName = null;
    // 快照落在"生效备份目录"——seam 块的 reset 会把 destination 打回默认，
    // 两个候选目录都要扫
    // 快照自 #103 起被推迟到启动宽限（45s）之后才起跑，再加 tar/gzip 时间——
    // 这里必须等够（旧代码 delay=0 立即拍，10s 就够）。
    for (let i = 0; i < 400 && !snapName; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      for (const p of [defaultAuto(), bkdestAuto()]) {
        const dir = path.dirname(p);
        try {
          snapName = fs.readdirSync(dir).find((n) => n.startsWith('dsh-pre-upgrade-') && n.endsWith('.tar.gz')) || null;
        } catch { /* 目录尚不存在 */ }
        if (snapName) break;
      }
      if (snapName) break;
    }
    check('模拟升级后自动产生 dsh-pre-upgrade- 快照', Boolean(snapName), `snap=${snapName}`);
    if (!snapName) {
      // 现场转储：两个候选备份目录的内容 + 本次 boot 日志中本插件相关行
      const dumpDir = (p) => {
        try {
          return `${p} → ${fs.readdirSync(p).join(', ')}`;
        } catch (e) {
          return `${p} → (${e.code})`;
        }
      };
      console.error(`[e2e-host][debug] ${dumpDir(path.join(home, 'Desktop', 'DSH Backups'))}`);
      console.error(`[e2e-host][debug] ${dumpDir(bkdest)}`);
      try {
        const hits = fs.readFileSync(path.join(home, 'boot.log'), 'utf8')
          .split('\n')
          .filter((l) => l.includes('dsh-backup') || /error|异常|失败/i.test(l))
          .slice(-15);
        console.error(`[e2e-host][debug] boot.log 相关行:\n${hits.join('\n')}`);
      } catch { /* 日志不可读 */ }
    }
    // 钩子在快照文件落盘后还有 prune/回写 lastTrain 的尾巴，且回写目标是
    // "生效备份目录"的 auto.json——两个候选任一回写为真实版本即通过
    let trainOk = false;
    for (let i = 0; i < 20 && !trainOk; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      trainOk = [defaultAuto(), bkdestAuto()].some((p) => {
        try {
          return JSON.parse(fs.readFileSync(p, 'utf8')).lastTrain === cliVersion;
        } catch {
          return false;
        }
      });
    }
    const rawAutos = [defaultAuto(), bkdestAuto()].map((p) => {
      try {
        return `${path.basename(path.dirname(path.dirname(p)))}:${JSON.parse(fs.readFileSync(p, 'utf8')).lastTrain}`;
      } catch {
        return `${path.basename(path.dirname(p))}:(-)`;
      }
    }).join(' | ');
    check('快照后 lastTrain 回写为真实宿主版本', trainOk, `raw[${rawAutos}]`);
    const stSnap = await rpc('status');
    console.log(`[e2e-host][info] rpcDestination=${stSnap?.destination} backups=${JSON.stringify((stSnap?.backups ?? []).map((b) => b.name))}`);
    console.log(`[e2e-host][info] defaultAuto exists=${fs.existsSync(defaultAuto())} bkdestAuto exists=${fs.existsSync(bkdestAuto())}`);
    check(
      '内部快照不进用户备份列表',
      Array.isArray(stSnap?.backups) && stSnap.backups.length > 0 && !stSnap.backups.some((b) => b.name.startsWith('dsh-pre-upgrade-')),
      `rpcDestination=${stSnap?.destination} backups=${JSON.stringify(stSnap?.backups?.slice(0, 2))}`,
    );
    if (snapName) {
      const preDry = await rpc('restore', { selector: snapName.replace(/\.tar\.gz$/, ''), dryRun: true });
      check('显式前缀可恢复升级前快照（dry-run）', preDry?.ok === true, JSON.stringify(preDry).slice(0, 160));
    }

    // 3) 体检隔离全流程：好文件入档(A) → 弄坏 → 再备份(B)被隔离 → 从 A 定点修复
    const qDir = path.join(home, 'sessions', '--e2e-q--', 'raw-x');
    fs.mkdirSync(qDir, { recursive: true });
    const healthyText = [
      JSON.stringify({ type: 'session', version: 0, id: 'sess-q', createdAt: 1724630400000, delegationDepth: 0 }),
      JSON.stringify({ type: 'user/message', seq: 0 }),
      JSON.stringify({ type: 'user/message', seq: 1 }),
    ].join('\n');
    fs.writeFileSync(path.join(qDir, 'session.jsonl'), healthyText);
    await rpc('backup');
    const nameA = (await rpc('status')).backups[0].name;
    fs.writeFileSync(path.join(qDir, 'session.jsonl'), `${healthyText}\n${JSON.stringify({ type: 'user/message', seq: 7 })}`);
    const bkB = await rpc('backup');
    check('隔离备份回执出现警告', bkB?.ok === true && String(bkB?.summary).includes('未入档'), JSON.stringify(bkB).slice(0, 160));
    const nameB = (await rpc('status')).backups[0].name;
    const bTar = spawnSync('tar', ['-tzf', path.join(bkdest, nameB)], { encoding: 'utf8' }).stdout;
    check('损坏会话文件不入档 B', !bTar.includes('raw-x/session.jsonl'), bTar.split('\n').filter((l) => l.includes('raw-x')).join(','));
    const metaB = JSON.parse(fs.readFileSync(path.join(bkdest, `${nameB}.meta.json`), 'utf8'));
    check('B 的 meta.quarantined 记录隔离清单', Array.isArray(metaB.quarantined) && metaB.quarantined.some((p) => p.includes('raw-x')), JSON.stringify(metaB.quarantined));
    const scanQ = await rpc('doctorScan');
    check('doctorScan 检出该损坏文件', scanQ?.corruptCount === 1 && String(scanQ?.corrupt?.[0]?.path).includes('--e2e-q--'), JSON.stringify(scanQ).slice(0, 160));
    const repQ = await rpc('doctorRepair', { selector: nameA.replace(/\.tar\.gz$/, '') });
    let bytesOk = false;
    try {
      bytesOk = fs.readFileSync(path.join(qDir, 'session.jsonl'), 'utf8') === healthyText;
    } catch { /* 缺失即失败 */ }
    check('从更早归档 A 定点修复且字节一致', repQ?.ok === true && repQ?.repaired?.length === 1 && bytesOk, `${JSON.stringify(repQ).slice(0, 160)} bytes=${bytesOk}`);
    const rescanQ = await rpc('doctorScan');
    check('修复后复扫全绿', rescanQ?.ok === true && rescanQ?.corruptCount === 0, JSON.stringify(rescanQ).slice(0, 120));

    // #143: a tiny compressed fixture exceeds the decoded budget in the real host.
    const limitDir = path.join(home, 'sessions', '--e2e-limit--');
    fs.mkdirSync(limitDir, { recursive: true });
    const limitFile = path.join(limitDir, 'session.v4.jsonl.zstd');
    const limitHeader = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, id: 'limit-143', createdAt: 0, delegationDepth: 0 }) + '\n'));
    const limitFrame = zstdCompressSync(Buffer.from(JSON.stringify({ type: 'future', data: 'x'.repeat(1024 * 1024) }) + '\n'));
    const limitBytes = Buffer.concat([limitHeader, ...Array(65).fill(limitFrame)]);
    fs.writeFileSync(limitFile, limitBytes);
    const limitScan = await rpc('doctorScan');
    check('真实宿主 Doctor 将解压超限标为未验证', limitScan?.corruptCount === 0 && limitScan?.skippedCount === 1, JSON.stringify(limitScan).slice(0, 180));
    const limitBackup = await rpc('backup');
    check('真实宿主超限备份仍完成且不暂停轮换', limitBackup?.ok === true && limitBackup?.archiveStatus === 'unverified' && limitBackup?.retentionPaused === false, JSON.stringify(limitBackup).slice(0, 180));
    const limitTar = spawnSync('tar', ['-xOzf', limitBackup.path, `${path.basename(home)}/sessions/--e2e-limit--/session.v4.jsonl.zstd`]);
    check('真实宿主归档保留超限会话原始字节', limitTar.status === 0 && limitTar.stdout.equals(limitBytes));
    const limitRepair = await rpc('doctorRepair', { selector: 'latest' });
    check('真实宿主 Doctor 不修复未验证日志', limitRepair?.repaired?.length === 0 && fs.readFileSync(limitFile).equals(limitBytes), JSON.stringify(limitRepair).slice(0, 180));
    fs.rmSync(limitDir, { recursive: true });

    // ---------- #119：清单超过 collect spill 上限的大归档（真宿主） ----------
    // 宿主 collect 的 spill 有上限，超限即**丢弃 spill 文件**、只留 8 KB 内存尾窗——
    // 校验器若把尾窗当清单，会把"断在文件名中间的碎片"判成不安全条目、拒绝整包
    // （备份成功、verify 通过、面板正常列出，只在恢复时炸）。故清单改走原始流逐行
    // 校验；这里在真宿主上造一份清单 > 1 MiB 的备份，dry-run 恢复必须成功。
    {
      const bigRoot = path.join(home, 'aux-big');
      for (let d = 0; d < 50; d += 1) fs.mkdirSync(path.join(bigRoot, `d${String(d).padStart(2, '0')}`), { recursive: true });
      for (let i = 0; i < 20000; i += 1) {
        // Let the HTTP client process idle socket closes while creating fixtures.
        if (i % 200 === 0) await new Promise(resolve => setImmediate(resolve));
        fs.writeFileSync(path.join(bigRoot, `d${String(i % 50).padStart(2, '0')}`, `blob-${String(i).padStart(5, '0')}-${'a'.repeat(40)}.bin`), '');
      }
      const bkBig = await rpc('backup');
      const bigPath = bkBig?.path;
      const created = bkBig?.ok === true && typeof bigPath === 'string' && !!bigPath && fs.existsSync(bigPath);
      check('大清单夹具备份成功（#119）', created, JSON.stringify(bkBig).slice(0, 140));
      // An empty selector resolves to "latest", potentially a different archive.
      if (created) {
        const listBig = spawnSync('tar', ['-tvzf', bigPath], { encoding: 'utf8', maxBuffer: 128 << 20 });
        const bytes = Buffer.byteLength(listBig.stdout || '');
        check('该归档清单超过 1 MiB（否则本段失去意义）', listBig.status === 0 && bytes > (1 << 20), `listing=${bytes}`);
        const rsBig = await rpc('restore', { selector: path.basename(bigPath), dryRun: true });
        check('大清单归档 dry-run 恢复通过（#119）', rsBig?.ok === true && rsBig.dryRun === true
          && path.resolve(rsBig.archive || '') === path.resolve(bigPath), JSON.stringify(rsBig).slice(0, 200));
      }
    }

    // ---------- P2/P4：加密备份 / 会话 Rewind / 外部 agent 导入（真宿主） ----------
    // 单参数方法（options）在 wire 上按参数名传：{ options: {...} }。
    {
      // 1) 加密备份：口令只经 RPC；list 标加密、verify 免口令、restore 错口令拒绝、对口令 dry-run 通过
      const bkEnc = await rpc('backup', { password: 'e2e-pass-123' });
      check('加密备份成功（encrypted=true）', bkEnc?.ok === true && bkEnc?.encrypted === true, JSON.stringify(bkEnc).slice(0, 160));
      if (!bkEnc?.ok || !bkEnc.path) throw new Error(`加密备份失败，停止依赖此归档的断言: ${JSON.stringify(bkEnc)}`);
      const encName = path.basename(String(bkEnc?.path ?? ''));
      check('加密边车落盘', fs.existsSync(path.join(bkdest, `${encName}.encrypted.json`)));
      const stEnc = await rpc('status');
      check('status 列表标记 encrypted', (stEnc?.backups ?? []).some((b) => b.name === encName && b.encrypted === true), JSON.stringify(stEnc?.backups ?? []).slice(0, 200));
      const vEnc = await rpc('verify', { selector: encName });
      check('加密归档 verify 免口令可用', vEnc?.ok === true, JSON.stringify(vEnc).slice(0, 160));
      const rNoPwd = await rpc('restore', { selector: encName, dryRun: true });
      check('加密归档缺口令拒绝', rNoPwd?.ok === false && String(rNoPwd?.summary).includes('口令'), JSON.stringify(rNoPwd).slice(0, 160));
      const rBadPwd = await rpc('restore', { selector: encName, dryRun: true, password: 'wrong' });
      check('加密归档错口令拒绝（人话）', rBadPwd?.ok === false && String(rBadPwd?.summary).includes('口令错误'), JSON.stringify(rBadPwd).slice(0, 160));
      const rOkPwd = await rpc('restore', { selector: encName, dryRun: true, password: 'e2e-pass-123' });
      check('加密归档对口令 dry-run 通过', rOkPwd?.ok === true && rOkPwd?.dryRun === true, JSON.stringify(rOkPwd).slice(0, 160));

      // 2) 会话 Rewind：造 v4 会话日志 → 预览 → 分叉 → 原会话零改动
      const rwProject = path.join(home, 'sessions', '--e2e-rw--');
      const rwDir = path.join(rwProject, 'sess-e2e-rw');
      fs.mkdirSync(rwDir, { recursive: true });
      const rwHeader = JSON.stringify({ type: 'session', version: 4, id: 'sess-e2e-rw', createdAt: 1724544000000, cwd: '/e2e-rw', delegationDepth: 0, isSeeded: true });
      const rwRecs = [
        JSON.stringify({ type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } }),
        JSON.stringify({ type: 'step/start', seq: 1, time: 1000, data: { turn: 1, step: 1 } }),
        JSON.stringify({ type: 'user/message', seq: 2, time: 1000, surfaceOp: 'append', data: { id: 'r0', role: 'user', content: [{ type: 'text', text: 'a' }], source: { kind: 'user' } } }),
        JSON.stringify({ type: 'assistant/message', seq: 3, time: 2000, surfaceOp: 'append', data: { turn: 1, step: 1, message: { id: 'r1', role: 'assistant', content: [{ type: 'text', text: 'b' }], source: { kind: 'model', provider: 'e2e', model: 'e2e' } }, stream: [] } }),
        JSON.stringify({ type: 'user/message', seq: 4, time: 3000, surfaceOp: 'append', data: { id: 'r2', role: 'user', content: [{ type: 'text', text: 'c' }], source: { kind: 'user' } } }),
      ];
      const rwPath = path.join(rwDir, 'session.v4.jsonl.zstd');
      const rwBuf = Buffer.concat([zstdCompressSync(`${rwHeader}\n`), zstdCompressSync(`${rwRecs.join('\n')}\n`)]);
      fs.writeFileSync(rwPath, rwBuf);
      const rwList = await rpc('sessionRewindList');
      check('sessionRewindList 列出会话', (rwList?.sessions ?? []).some((s) => s.id === 'sess-e2e-rw'), JSON.stringify(rwList?.sessions ?? []).slice(0, 200));
      const rwPrev = await rpc('sessionRewindPreview', { session: 'sess-e2e-rw', seq: 5 });
      check('Rewind preview seq=5 (keep 5 drop 0)', rwPrev?.ok === true && rwPrev?.keepRecords === 5 && rwPrev?.dropRecords === 0, JSON.stringify(rwPrev).slice(0, 200));
      const rwApply = await rpc('sessionRewindApply', { options: { session: 'sess-e2e-rw', seq: 5, confirm: true } });
      check('Rewind 分叉执行', rwApply?.ok === true && typeof rwApply?.newId === 'string', JSON.stringify(rwApply).slice(0, 200));
      check('Rewind 原会话字节零改动', fs.readFileSync(rwPath).equals(rwBuf));
      check('Rewind 新会话目录存在', fs.existsSync(path.join(rwProject, String(rwApply?.newId ?? '__x__'))));
      // 原会话 header 是 isSeeded 却缺 inherited 标记(旧数据常见):分叉必须被降级为普通会话,
      // 否则宿主解码器 finish() 会直接判定会话打不开。
      const rwHost = rwApply?.ok === true
        ? await decodeWithHost(path.join(rwProject, String(rwApply.newId), 'session.v4.jsonl.zstd'))
        : { events: -1, header: {} };
      check('isSeeded 缺标记的分叉被降级且可被宿主解码', rwHost.events === 5 && rwHost.header?.isSeeded === false && rwHost.roles.join(',') === 'user,assistant,user', JSON.stringify(rwHost).slice(0, 200));

      // 3) 外部 agent 导入：Claude Code 技能 + 全局指令（MCP 只报告）
      const claudeDir = path.join(home, '.claude');
      fs.mkdirSync(path.join(claudeDir, 'skills', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(claudeDir, 'skills', 'demo', 'SKILL.md'), '# e2e skill');
      fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), '# e2e instructions');
      fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ mcpServers: { 'e2e-mcp': { command: 'node' } } }));
      const fsList = await rpc('foreignSources');
      check('foreignSources 检测到 Claude Code', (fsList?.sources ?? []).some((s) => s.id === 'claude-code' && s.detected === true && s.skills === 1), JSON.stringify(fsList?.sources ?? []).slice(0, 200));
      const fsPrev = await rpc('foreignPreview', { options: { source: 'claude-code' } });
      check('外部导入预览不写盘（demo 技能尚未落盘）', fsPrev?.ok === true && !fs.existsSync(path.join(home, 'skills', 'demo', 'SKILL.md')), JSON.stringify(fsPrev).slice(0, 160));
      const fsApply = await rpc('foreignImport', { options: { source: 'claude-code', confirm: true } });
      check('外部导入执行', fsApply?.ok === true, JSON.stringify(fsApply).slice(0, 160));
      check('外部技能写入 ~/.dsh/skills', fs.existsSync(path.join(home, 'skills', 'demo', 'SKILL.md')));
      check('外部全局指令写入 AGENTS.md', fs.existsSync(path.join(home, 'AGENTS.md')));

      // 4) Claude Code 聊天记录导入 → 产物必须能被宿主解码器严格解码
      const chatProj = path.join(home, '.claude', 'projects', '-e2e-chat');
      fs.mkdirSync(chatProj, { recursive: true });
      fs.writeFileSync(path.join(chatProj, 'chat-1.jsonl'), [
        JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '你好！' }, { type: 'tool_use', id: 'toolu_e2e', name: 'Read', input: { file_path: '/tmp/x' } }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_e2e', content: 'body' }] } }),
      ].join('\n'));
      const cSrc = await rpc('chatSources');
      check('chatSources 检测到 Claude Code 会话', (cSrc?.sessions ?? []).length === 1 && cSrc?.sessions?.[0]?.messages === 3, JSON.stringify(cSrc).slice(0, 200));
      const cPrev = await rpc('chatPreview', { options: { session: cSrc.sessions[0].id } });
      check('chatPreview 预览 15 事件且不写盘', cPrev?.ok === true && cPrev?.events === 15 && cPrev?.dryRun === true, JSON.stringify(cPrev).slice(0, 200));
      const cApply = await rpc('chatApply', { options: { session: cSrc.sessions[0].id, confirm: true } });
      check('chatApply 导入为新会话', cApply?.ok === true && fs.existsSync(String(cApply?.path ?? '')), JSON.stringify(cApply).slice(0, 200));
      const cHost = cApply?.ok === true ? await decodeWithHost(cApply.path) : { events: -1, roles: [] };
      check('宿主解码器严格解码导入会话(15 事件)', cHost.events === 15, JSON.stringify(cHost).slice(0, 200));
      check('宿主表面投影为 user/assistant/tool', cHost.roles.join(',') === 'user,assistant,tool', JSON.stringify(cHost.roles).slice(0, 160));

      // 4b) Codex rollout → 新会话
      const codexDir = path.join(home, '.codex', 'sessions', '2026', '10', '27');
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(path.join(codexDir, 'rollout-2026-10-27T10-00-00-01a17b45-7a56-71c1-89ec-b09cb3b7bbd7.jsonl'), [
        JSON.stringify({ timestamp: '2026-10-27T02:00:00.000Z', type: 'session_meta', payload: { id: 'x', cwd: '/tmp/codex-proj' } }),
        JSON.stringify({ timestamp: '2026-10-27T02:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look at dir' }] } }),
        JSON.stringify({ timestamp: '2026-10-27T02:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } }),
        JSON.stringify({ timestamp: '2026-10-27T02:00:03.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":["ls"]}', call_id: 'call_1' } }),
        JSON.stringify({ timestamp: '2026-10-27T02:00:04.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' } }),
      ].join('\n'));
      const cSrc2 = await rpc('chatSources');
      const codexMeta = (cSrc2?.sources ?? []).find((s) => s.id === 'codex');
      check('chatSources 检出 Codex 会话', codexMeta?.detected === true && codexMeta?.count === 1, JSON.stringify(cSrc2?.sources ?? []).slice(0, 200));
      const codexEntry = (cSrc2?.sessions ?? []).find((s) => s.source === 'codex');
      const cApply2 = await rpc('chatApply', { options: { source: 'codex', session: codexEntry?.id, confirm: true } });
      check('Codex 会话导入为新会话', cApply2?.ok === true && fs.existsSync(String(cApply2?.path ?? '')), JSON.stringify(cApply2).slice(0, 200));
      const cHost2 = cApply2?.ok === true ? await decodeWithHost(cApply2.path) : { events: -1, roles: [] };
      check('宿主严格解码 Codex 导入(16 事件)', cHost2.events === 16, JSON.stringify(cHost2).slice(0, 200));
      check('宿主表面投影 Codex 消息', cHost2.roles.join(',') === 'user,assistant,tool', JSON.stringify(cHost2.roles).slice(0, 160));

      // 5) seeded 会话分叉:修正 isSeeded 不变量后必须仍能被宿主打开
      const seedDir = path.join(home, 'sessions', '--e2e-seed--', 'sess-seed');
      fs.mkdirSync(seedDir, { recursive: true });
      const seedHeader = JSON.stringify({ type: 'session', version: 4, id: 'sess-seed', createdAt: 1724544000000, cwd: '/e2e-seed', delegationDepth: 1, isSeeded: true });
      const seedRows = [
        JSON.stringify({ type: 'session/end-seed', seq: 0, time: 1000, data: { inherited: true } }),
        JSON.stringify({ type: 'user/message', seq: 1, time: 2000, surfaceOp: 'append', data: { id: 's1', role: 'user', content: [{ type: 'text', text: 'seed' }], source: { kind: 'user' } } }),
      ];
      fs.writeFileSync(path.join(seedDir, 'session.v4.jsonl.zstd'), Buffer.concat([zstdCompressSync(`${seedHeader}\n`), zstdCompressSync(`${seedRows.join('\n')}\n`)]));
      const seedFork = await rpc('sessionRewindApply', { options: { session: 'sess-seed', seq: 2, confirm: true } });
      const seedHost = seedFork?.ok === true ? await decodeWithHost(seedFork.newPath) : { events: -1, roles: [] };
      check('seeded 会话分叉保留标记且可被宿主严格解码', seedHost.events === 2 && seedHost.roles.join(',') === 'user' && seedHost.header?.isSeeded === true, JSON.stringify({ ok: seedFork?.ok, seedHost }).slice(0, 240));
    }
  }

  // ---------- 总结 ----------
  const failed = results.filter((r) => !r.ok);
  console.log(`\n[e2e-host] 结果: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    for (const f of failed) console.log(`  ❌ ${f.name}${f.detail ? `\n     ${f.detail}` : ''}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (err) {
  console.error(`[e2e-host] 致命错误: ${err.message}`);
  process.exitCode = 1;
} finally {
  await stopBoot();
  if (home) fs.rmSync(home, { recursive: true, force: true });
  if (packDir) fs.rmSync(packDir, { recursive: true, force: true });
  if (userDir) fs.rmSync(userDir, { recursive: true, force: true });
}
