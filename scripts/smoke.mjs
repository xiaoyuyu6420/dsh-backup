/**
 * dsh-backup 冒烟测试（零依赖，跨平台）。
 *
 * 用 node:fs + node:child_process 模拟 DSH 的 fs / subprocess / commands /
 * tools / timer 服务接口，在临时目录中对 lib/index.js 跑完整场景：
 * 备份 → 列表/校验 → 篡改数据 → 预览/恢复 → 损坏检测 → 恢复拒绝 →
 * 恶意归档拒绝（.. 段 / symlink 逃逸）→ 取消分类 → 定时持久化续跑
 * （按上次执行时间锚定）→ 轮换 → GitHub 凭据保留 → auto keep 可配 →
 * doctor 体检/定点修复 → 老归档无边车兼容 → 空目标机恢复。
 * 在 Windows 上运行即验证 win32 分支
 * （fs.unlink/rename、tar.exe、crypto 哈希回退）。
 *
 * 用法：node scripts/smoke.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
// 命名空间导入：zstd 系导出在 Node <22.15/23.8 不存在，具名导入会让整个
// 套件加载失败——套件本身要能跨运行时启动才能测插件的降级路径。
import * as zlib from 'node:zlib';

const IS_WIN = process.platform === 'win32';
let failures = 0;
let checks = 0;

function ok(cond, msg) {
  checks += 1;
  if (cond) {
    console.log(`  ✅ ${msg}`);
  } else {
    failures += 1;
    console.error(`  ❌ ${msg}`);
  }
}

async function mkTmpHome() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-backup-smoke-'));
  const home = path.join(dir, 'home');
  const root = `${home}${path.sep}Desktop${path.sep}DSH Backups`;
  const dsh = path.join(home, '.dsh');
  await fs.mkdir(path.join(dsh, 'sessions'), { recursive: true });
  await fs.mkdir(path.join(dsh, 'node_modules', 'some-pkg'), { recursive: true });
  await fs.mkdir(path.join(dsh, '.system'), { recursive: true });
  await fs.writeFile(path.join(dsh, 'settings.json'), '{"a":1}');
  await fs.writeFile(path.join(dsh, '.credentials.yaml'), 'api-key: secret');
  await fs.writeFile(path.join(dsh, 'sessions', 's1.log'), 'session one');
  await fs.writeFile(path.join(dsh, 'node_modules', 'some-pkg', 'junk.js'), 'junk');
  await fs.writeFile(path.join(dsh, '.system', 'cache.bin'), 'cache');
  return { dir, home, root: root.split(path.sep).join('/'), dsh };
}

// ---------- RPC 方法名保留字（issue #9） ----------
// 镜像宿主 dsh-api-gateway 的 RemoteNamespaceService.assertMethodAvailable 语义：
// REMOTE_NAMESPACE_FIELDS ∪ 原型链成员（含 Object.prototype，`in` 检查会命中）。
// 提取自 @deepseek-ai/dsh-api-gateway@0.1.1-rc.2 的 client.js；宿主升级若
// 新增成员，需同步此清单。
const REMOTE_NAMESPACE_FIELDS = new Set(['ctx', 'empty', 'invokeRemote', 'methods', 'name', 'namespace']);
const REMOTE_NAMESPACE_PROTOTYPE = new Set([
  'assertMethodAvailable', 'constructor', 'empty', 'has', 'install',
  'installDirect', 'installScoped', 'remove',
]);
const OBJECT_PROTOTYPE_MEMBERS = new Set([
  'toString', 'toLocaleString', 'valueOf', 'hasOwnProperty',
  'isPrototypeOf', 'propertyIsEnumerable',
]);
function assertPanelMethodAvailable(namespace, method) {
  if (REMOTE_NAMESPACE_FIELDS.has(method) || REMOTE_NAMESPACE_PROTOTYPE.has(method) || OBJECT_PROTOTYPE_MEMBERS.has(method)) {
    throw new Error(`client api: method ${JSON.stringify(`${namespace}/${method}`)} conflicts with its namespace service`);
  }
}

// ---------- DSH 服务桩 ----------
function makeCtx({ home, dsh, env, fake, missing, settingsMode }) {
  const intervals = [];
  const timeouts = [];
  const handlers = new Map();
  const typertContribs = [];
  const services = [];
  const routes = [];
  // P4：宿主现在注册多个 agent 工具（backup_dsh + config_* 4 个）。按名存 Map，
  // tool() 固定返回原始 backup_dsh——各场景的 execute({mode:...}) 都是它的契约。
  const toolsByName = new Map();

  async function resolveExecutable(name) {
    // missing：模拟该外部命令不存在（Windows 无 sha256sum/shasum 的场景）
    if (missing && missing.includes(name)) throw new Error(`mock: ${name} not found`);
    // fake：场景注入的假外部命令（如 dsh CLI），优先于真实 PATH
    if (fake && fake[name]) return `__fake__:${name}`;
    if (IS_WIN) {
      if (name === 'tar') return 'tar'; // Windows 10+ 自带 System32\tar.exe
      if (name === 'git') return 'git'; // Git Bash / Git for Windows
      throw new Error(`mock: ${name} not found on win32`);
    }
    return name; // POSIX 依赖 PATH
  }

  /**
   * 假 subprocess：真跑子进程，并**如实复刻宿主 dsh-subprocess 的收集语义**。
   *
   * #119 的教训：旧桩无条件返回全量输出，于是"输出超过 spill 上限被截断"这条真机
   * 故障在冒烟里永远看不见（tar 清单 1.3 MB > 1 MB 上限 → 宿主丢弃 spill → 校验器
   * 只看到 8 KB 尾窗碎片 → 误判"不安全条目"拒绝整包）。现在：
   *   - `stdout: 'pipe'` → 暴露原始 Readable（宿主契约：present iff 'pipe'）；
   *   - collect：超过 maxBytes 只留**尾部**且 lossy；有 spill 且未超 spill 上限时
   *     写一份完整输出并给 spillPath；**超过 spill 上限则不给 spillPath**（宿主
   *     discardSpill() 的等价物——这正是 #119 的现场）。
   */
  function spawnProc(spec) {
    const abortedHandle = () => ({
      done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
      terminate: () => {},
      collected: {
        stdout: { readFrom: () => ({ get text() { return ''; } }) },
        stderr: { readFrom: () => ({ get text() { return ''; } }) },
      },
    });
    if (spec.signal?.aborted) {
      // 已取消的调用不再启动子进程：立即按被终止分类返回
      return abortedHandle();
    }
    // 假命令替换：argv[0] 形如 `__fake__:dsh` 时换成 fake.dsh 的启动数组
    let argv = spec.argv;
    if (typeof argv[0] === 'string' && argv[0].startsWith('__fake__:')) {
      const key = argv[0].slice('__fake__:'.length);
      const base = fake && fake[key];
      if (base) argv = [...base, ...argv.slice(1)];
    }
    const child = spawn(argv[0], argv.slice(1), { cwd: spec.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const pipes = {
      stdout: spec.stdio?.stdout === 'pipe' ? new PassThrough() : null,
      stderr: spec.stdio?.stderr === 'pipe' ? new PassThrough() : null,
    };
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; pipes.stdout?.write(d); });
    child.stderr.on('data', (d) => { err += d; pipes.stderr?.write(d); });
    const onAbort = () => child.kill();
    spec.signal?.addEventListener('abort', onAbort, { once: true });
    const done = new Promise((resolve) => {
      child.on('close', (code) => {
        spec.signal?.removeEventListener('abort', onAbort);
        pipes.stdout?.end();
        pipes.stderr?.end();
        resolve(code === null ? { exitCode: null, signal: 'SIGTERM' } : { exitCode: code, signal: null });
      });
    });
    // 收集读取器：offset 语义按宿主的 readFrom（这里测试只从 0 读）
    const reader = (getText, mode) => ({
      readFrom: () => {
        const text = getText();
        const bytes = Buffer.from(text, 'utf8');
        if (typeof mode !== 'object' || mode === null) return { text, nextOffset: bytes.length, lossy: false };
        const maxBytes = Number(mode.maxBytes) || 0;
        if (bytes.length <= maxBytes) return { text, nextOffset: bytes.length, lossy: false };
        const tail = bytes.subarray(bytes.length - maxBytes).toString('utf8');
        const spillMax = mode.spill?.maxBytes;
        if (typeof spillMax === 'number' && bytes.length <= spillMax) {
          const p = path.join(os.tmpdir(), `smoke-spill-${randomBytes(6).toString('hex')}.log`);
          try { writeFileSync(p, bytes); } catch { return { text: tail, nextOffset: bytes.length, lossy: true }; }
          return { text: tail, nextOffset: bytes.length, lossy: true, spillPath: p };
        }
        // 超过 spill 上限：宿主丢弃 spill 文件 → lossy 且**没有** spillPath（#119 现场）
        return { text: tail, nextOffset: bytes.length, lossy: true };
      },
    });
    return {
      done,
      // 宿主 handle 的终止动词（#119：流式校验一旦发现违规条目就提前 terminate）
      terminate: () => { try { child.kill(); } catch { /* 可能已自然退出 */ } },
      ...(pipes.stdout ? { stdout: pipes.stdout } : {}),
      ...(pipes.stderr ? { stderr: pipes.stderr } : {}),
      collected: { stdout: reader(() => out, spec.stdio?.stdout), stderr: reader(() => err, spec.stdio?.stderr) },
    };
  }

  const ctx = {
    get: (key) => {
      if (key === 'launchEnvironment') {
        return {
          get: (name) => {
            if (name === 'HOME') return { value: home };
            if (env && name in env) return { value: env[name] };
            if (name === 'DSH_HOME') return { value: `${home}/.dsh` };
            return undefined;
          },
        };
      }
      return undefined;
    },
    subprocess: { resolveExecutable, spawn: spawnProc },
    commands: { register: (cmd) => handlers.set(cmd.name, cmd.handler) },
    tools: { register: (t) => { toolsByName.set(t.name, t); } },
    interval: (fn, ms) => {
      intervals.push({ fn, ms });
      return () => {};
    },
    timeout: (fn, ms) => {
      timeouts.push({ fn, ms });
      return () => {};
    },
    // cordis Context.inject 的桩：typert / webServer / settings 存在时立即激活
    // 作用域回调。settings 桩模拟"已装载"状态（describe 立即给出 revision），
    // 让启动钩子的 waitForSettingsReady 第一拍就通过——与真实 Web profile 的
    // 稳态一致；headless 无 settings 的慢路径由 cap 兜底。
    inject: (names, callback) => {
      if (names.includes('typert')) {
        const scope = {
          typert: { register: (c) => { typertContribs.push(c); return () => {}; } },
          effect: (fn) => { const dispose = fn(); return () => dispose?.(); },
          plugin: (Class, opts) => { const instance = new Class(scope, opts); services.push(instance); return instance; },
        };
        callback(scope);
      }
      if (names.includes('webServer')) {
        const scope = {
          webServer: { register: (route) => { routes.push(route); return () => {}; } },
          effect: (fn) => { const dispose = fn(); return () => dispose?.(); },
        };
        callback(scope);
      }
      if (names.includes('settings')) {
        // 模拟真实 settings 服务的合并语义：register 收到的 base 即
        // resolveBase(pluginConfig)，describe.value 返回合并结果——否则
        // value:{} 会遮蔽 pluginConfig（githubRepo/keep 等全部丢失）
        //
        // settingsMode 复刻两代宿主模型：
        //  legacy（默认）：≤0.1.6，有 register，describe 含插件自注册的 ns；
        //  new   ：≥0.1.7，无 register，descriptor 由条目 Config 派生（值同 base）；
        //  empty ：≥0.1.7 且宿主没能派生我们的条目（无 register、describe 为空）
        //          ——路由必须显式降级，而不是抛 TypeError。
        let registeredBase = {};
        const mode = settingsMode || 'legacy';
        const base = {
          update: () => {},
          replace: () => {},
        };
        const scope = {
          settings: mode === 'legacy'
            ? {
              ...base,
              register: (_ns, _schema, opts) => { registeredBase = (opts && opts.base) || {}; },
              describe: () => [{ ns: 'dsh-backup', revision: 0, value: { ...registeredBase } }],
            }
            : {
              ...base,
              describe: () => (mode === 'new' ? [{ ns: 'dsh-backup', revision: 0, value: { ...registeredBase } }] : []),
            },
        };
        callback(scope);
      }
    },
  };
  return { ctx, intervals, timeouts, typertContribs, services, routes, handler: (raw, signal) => handlers.get('backup')({ rawInput: raw, signal }), tool: () => toolsByName.get('backup_dsh'), toolByName: (name) => toolsByName.get(name) };
}

/** 启动宽限（AUTO_BOOT_GRACE_MS）：启动期的重活被有意推迟到 boot 窗口之外。
 * 场景里"重启"= 再 plugin(ctx) 一次，再手动触发这个延迟任务，等价于宿主熬过
 * 45 秒把重活放行（#103 后列车快照与自动补跑都走这条路）。 */
const BOOT_GRACE_MS = 45_000;
async function fireBootGrace(mock, waitMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < waitMs) {
    const job = mock.timeouts.find((t) => t.ms === BOOT_GRACE_MS);
    if (job) { await job.fn(); return true; }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/** 临时目录清理：插件的启动钩子（凭据存底写 vault）可能与 rm 抢跑 → ENOTEMPTY，
 * 重试几次；清不掉也不该让整套用例失败。 */
async function rmTemp(dir) {
  for (let i = 0; i < 6; i += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

async function listArchives(root) {
  try {
    const names = await fs.readdir(root);
    // 与插件 listBackups 一致：排除全部内部快照（pre-restore/pre-upgrade/pre-import），只数用户可见备份
    return names.filter((n) => n.startsWith('dsh-') && !n.startsWith('dsh-pre-restore-') && !n.startsWith('dsh-pre-upgrade-') && !n.startsWith('dsh-pre-import-') && n.endsWith('.tar.gz')).sort().reverse();
  } catch {
    return [];
  }
}

async function tarList(root, name) {
  // 与插件一致：cwd 为备份目录 + 纯文件名，规避 msys GNU tar 的盘符冒号问题。
  const out = await new Promise((resolve) => {
    const c = spawn('tar', ['-tzf', name], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    c.stdout.on('data', (d) => { buf += d; });
    c.on('close', () => resolve(buf));
  });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

/**
 * 零依赖 UStar tar 生成器（node:zlib gzip 压缩）：smoke 用它制造真实
 * tar 工具能读取的恶意归档（.. 段 / symlink 逃逸），restore 的
 * tar -tvzf 校验必须拒绝。entries: [{ name, type: 'file'|'symlink'|'dir',
 * content?, linkName? }]。
 */
function makeTarGz(entries) {
  const blocks = [];
  for (const e of entries) {
    const isFile = e.type === 'file';
    const isLink = e.type === 'symlink';
    const isHard = e.type === 'hardlink';
    const isDir = e.type === 'dir';
    const content = isFile ? Buffer.from(e.content ?? '', 'utf8') : Buffer.alloc(0);
    const header = Buffer.alloc(512);
    const name = Buffer.from(e.name, 'utf8');
    name.copy(header, 0, 0, Math.min(name.length, 100));
    header.write('0000644\0', 100, 'ascii');
    header.write('0000000\0', 108, 'ascii');
    header.write('0000000\0', 116, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 'ascii');
    header.fill(0x20, 148, 156); // chksum 占位：8 个空格
    header.write(isLink ? '2' : isHard ? '1' : isDir ? '5' : '0', 156, 'ascii');
    if (isLink || isHard) {
      const link = Buffer.from(e.linkName ?? '', 'utf8');
      link.copy(header, 157, 0, Math.min(link.length, 100));
    }
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(header);
    if (content.length) blocks.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(512), Buffer.alloc(512)); // 结尾两个零块
  return zlib.gzipSync(Buffer.concat(blocks));
}

/**
 * 构造健康的会话日志（zstd 拼接帧或 raw 文本），布局对齐
 * @deepseek-ai/dsh-session-persistence-jsonl：首帧 SessionHeader，
 * 其后每批一帧；packed 行（text-chunks）横跨 seq2..4，随后裸事件接续。
 */
function makeSessionLogLines(id) {
  const header = JSON.stringify({ type: 'session', version: 0, id, createdAt: 1724544000000, delegationDepth: 0 });
  const ev = (seq) => JSON.stringify({ type: 'user/message', seq });
  const packedRow = JSON.stringify({ type: 'text-chunks', seq0: 2, time0: 1000, data: { turn: 0, step: 0, index: 0, dt: [5, 7], texts: ['a', 'b', 'c'] } });
  return [header, ev(0), ev(1), packedRow, ev(5), ev(6)];
}

function makeZstdSessionLog(id) {
  // 无 zstd 运行时（Node <22.15/23.8）：内容无所谓——体检对这些文件走 skipped
  if (typeof zlib.zstdCompressSync !== 'function') {
    return Buffer.from(`placeholder-zstd-log-${id}`);
  }
  // 三帧：header / 裸事件两行 / packed 行 + 后续裸事件
  return Buffer.concat([
    zlib.zstdCompressSync(`${makeSessionLogLines(id).slice(0, 1).join('\n')}\n`),
    zlib.zstdCompressSync(`${makeSessionLogLines(id).slice(1, 3).join('\n')}\n`),
    zlib.zstdCompressSync(`${makeSessionLogLines(id).slice(3).join('\n')}\n`),
  ]);
}

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const REPO = path.resolve(HERE, '..');

async function installSmokeStubs() {
  // 提供 @deepseek-ai/dsh-tools 与 dsh-typert-protocol 桩（插件的运行时导入）。
  const stubRoot = path.join(REPO, 'node_modules', '@deepseek-ai');
  for (const pkg of ['dsh-tools', 'dsh-typert-protocol']) {
    const stubDir = path.join(stubRoot, pkg);
    await fs.mkdir(stubDir, { recursive: true });
    const fixture = path.join(REPO, 'scripts', 'fixtures', pkg);
    await fs.copyFile(path.join(fixture, 'package.json'), path.join(stubDir, 'package.json'));
    await fs.copyFile(path.join(fixture, 'index.js'), path.join(stubDir, 'index.js'));
  }

}

async function main() {
  await installSmokeStubs();
  const plugin = (await import(new URL('../lib/index.js', import.meta.url).href)).apply;

  const { dir, home, root, dsh } = await mkTmpHome();
  try {
    const config = { destination: `~/Desktop/DSH Backups`, keep: 7 };
    const mock = makeCtx({ home, dsh });
    plugin(mock.ctx, config);
    const run = mock.handler;

    console.log('1) 手动备份');
    const r1 = await run('');
    ok(r1.kind === 'success', `/backup 成功: ${r1.kind === 'success' ? r1.text.split('\n')[0] : r1.text}`);
    // 增长提示的骚扰边界：首次手动备份回执带一次 star 提示，第二次起永不再现
    ok(r1.text.includes('给个 Star'), '首次手动备份回执含一次性 star 提示');
    ok(await fs.readFile(`${root}/auto.json`, 'utf8').then((t) => JSON.parse(t).starHinted === true, () => false), 'starHinted 已持久化（重启不重复提示）');
    const r1b = await run('');
    ok(!r1b.text.includes('给个 Star'), '第二次备份回执不再出现 star 提示（一次性，不骚扰）');
    const archives1 = await listArchives(root);
    ok(archives1.length === 2, `生成 2 份归档（实际 ${archives1.length}）`);
    const first = archives1[0];
    ok(await fs.stat(`${root}/${first}.sha256`).then(() => true, () => false), '边车 .sha256 存在');
    const entries1 = await tarList(root, first);
    ok(entries1.some((e) => e.includes('settings.json')), '归档含 settings.json');
    ok(!entries1.some((e) => e.includes('node_modules')), '归档排除 node_modules');
    ok(!entries1.some((e) => e.includes('.system')), '归档排除 .system');
    ok(await fs.readFile(`${root}/auto.json`, 'utf8').then((t) => JSON.parse(t).hours === 0), 'auto.json 已写入（hours=0）');

    console.log('2) 列表 + 校验');
    const r2 = await run('list');
    ok(r2.kind === 'success' && r2.text.includes(first) && r2.text.includes('MB'), 'list 显示名称与大小');
    const r3 = await run('verify all');
    ok(r3.kind === 'success' && r3.text.includes('✅'), `verify all 通过: ${r3.text.replace(/\n/g, ' | ')}`);
    const t3 = await mock.tool().execute({ mode: 'verify', selector: 'all' }, {});
    ok(t3.ok === true, '工具 mode=verify ok');

    console.log('3) 恢复（dry-run + 实恢复）');
    await fs.writeFile(path.join(dsh, 'settings.json'), '{"a":2}');
    await fs.rm(path.join(dsh, 'sessions', 's1.log'));
    const r4 = await run('restore latest --dry-run');
    ok(r4.kind === 'success' && r4.text.includes('预览') && !r4.text.includes('恢复完成'), 'dry-run 只预览');
    const r5 = await run('restore latest');
    ok(r5.kind === 'success', `恢复成功: ${r5.kind === 'success' ? '' : r5.text}`);
    ok(await fs.readFile(path.join(dsh, 'settings.json'), 'utf8') === '{"a":1}', 'settings.json 恢复为原始内容');
    ok(await fs.stat(path.join(dsh, 'sessions', 's1.log')).then(() => true, () => false), 'sessions/s1.log 恢复');
    ok(!await fs.stat(path.join(dsh, 'node_modules')).then(() => true, () => false), 'node_modules 保持排除');
    const homeEntries = await fs.readdir(home);
    const aside = homeEntries.find((n) => n.startsWith('.dsh.pre-restore-'));
    ok(Boolean(aside), '旧数据移至 .dsh.pre-restore-*');
    if (aside) {
      ok(await fs.readFile(path.join(home, aside, 'settings.json'), 'utf8') === '{"a":2}', '旧数据保留了篡改后的内容');
    }

    console.log('4) 路径穿越防护');
    const evilDir = path.join(dir, 'evil');
    await fs.mkdir(evilDir, { recursive: true });
    await fs.writeFile(path.join(evilDir, 'evil.txt'), 'pwned');
    await new Promise((resolve) => {
      const c = spawn('tar', ['-czf', 'dsh-0000evil.tar.gz', '-C', evilDir, 'evil.txt'], { cwd: root, stdio: 'ignore' });
      c.on('close', resolve);
    });
    const evilBytes = await fs.readFile(`${root}/dsh-0000evil.tar.gz`);
    const evilSha = createHash('sha256').update(evilBytes).digest('hex');
    await fs.writeFile(`${root}/dsh-0000evil.tar.gz.sha256`, `${evilSha}  evil\n`);
    const r6 = await run('restore dsh-0000evil');
    // 根外条目：旧实现报「之外」，统一后的实现并入「不安全条目」——两者都算拒绝
    ok(r6.kind === 'error' && (r6.text.includes('之外') || r6.text.includes('不安全条目')), `拒绝归档外条目: ${r6.text.replace(/\n/g, ' ').slice(0, 80)}`);
    ok(await fs.readFile(path.join(dsh, 'settings.json'), 'utf8') === '{"a":1}', '现有数据未被 evil 归档触碰');

    console.log('4b) 恶意归档拒绝（.. 段条目 / symlink 逃逸）');
    const dotdotArchive = makeTarGz([
      { name: '.dsh/../../evil.txt', type: 'file', content: 'pwned' },
    ]);
    await fs.writeFile(`${root}/dsh-0000dotdot.tar.gz`, dotdotArchive);
    const dotdotSha = createHash('sha256').update(dotdotArchive).digest('hex');
    await fs.writeFile(`${root}/dsh-0000dotdot.tar.gz.sha256`, `${dotdotSha}  dsh-0000dotdot.tar.gz\n`);
    const rDot = await run('restore dsh-0000dotdot');
    ok(rDot.kind === 'error' && rDot.text.includes('不安全条目'), `拒绝 .. 段条目: ${rDot.text.replace(/\n/g, ' ').slice(0, 80)}`);
    const backslashArchive = makeTarGz([
      { name: '.dsh/..\\..\\evil.txt', type: 'file', content: 'pwned' },
    ]);
    await fs.writeFile(`${root}/dsh-0000backslash.tar.gz`, backslashArchive);
    const backslashSha = createHash('sha256').update(backslashArchive).digest('hex');
    await fs.writeFile(`${root}/dsh-0000backslash.tar.gz.sha256`, `${backslashSha}  dsh-0000backslash.tar.gz\n`);
    const rBackslash = await run('restore dsh-0000backslash');
    ok(rBackslash.kind === 'error' && rBackslash.text.includes('不安全条目'), `拒绝 ..\\ 反斜杠变体: ${rBackslash.text.replace(/\n/g, ' ').slice(0, 80)}`);
    const linkArchive = makeTarGz([
      { name: '.dsh/ln', type: 'symlink', linkName: '/etc/passwd' },
      { name: '.dsh/ln/x', type: 'file', content: 'x' },
    ]);
    await fs.writeFile(`${root}/dsh-0000link.tar.gz`, linkArchive);
    const linkSha = createHash('sha256').update(linkArchive).digest('hex');
    await fs.writeFile(`${root}/dsh-0000link.tar.gz.sha256`, `${linkSha}  dsh-0000link.tar.gz\n`);
    const rLink = await run('restore dsh-0000link');
    ok(rLink.kind === 'error' && rLink.text.includes('不安全条目'), `拒绝 symlink 逃逸: ${rLink.text.replace(/\n/g, ' ').slice(0, 80)}`);

    console.log('4c) 用户取消分类（不报命令失败）');
    const ac = new AbortController();
    ac.abort();
    const rCancel = await run('', ac.signal);
    ok(rCancel.kind === 'error' && rCancel.text.includes('已取消') && !rCancel.text.includes('命令失败'), `取消报已取消而非命令失败: ${rCancel.text.replace(/\n/g, ' ').slice(0, 80)}`);

    console.log('5) 损坏检测');
    // 再建一份用户可见备份，使「最新」与「首份」区分开（pre-restore 快照已排除在 listArchives 外）
    await run('');
    const archives5 = await listArchives(root);
    const newest = archives5[0]; // 最新用户可见备份
    const fh = await fs.open(`${root}/${newest}`, 'r+');
    const stat = await fh.stat();
    await fh.write(Buffer.from('X'), 0, 1, Math.max(0, Math.floor(stat.size / 2)));
    await fh.close();
    const r7 = await run('verify all');
    ok(r7.kind === 'error' && r7.text.includes('❌'), `损坏被检出: ${r7.text.replace(/\n/g, ' | ').slice(0, 100)}`);
    const r8 = await run('restore latest');
    ok(r8.kind === 'error' && r8.text.includes('校验未通过'), '恢复损坏归档被拒绝（latest=损坏的最新份）');
    const r9 = await run(`restore ${first}`);
    ok(r9.kind === 'success', `按前缀恢复完好的首份归档: ${r9.kind === 'success' ? '' : r9.text}`);

    console.log('6) 定时备份持久化（链式 timeout + 时间戳续跑）');
    const t0 = mock.timeouts.length; // 基线：只认本次开启注册的调度，不依赖全局末尾
    const r10 = await run('auto 2');
    ok(r10.kind === 'success' && r10.text.includes('持久化'), '开启 auto 2');
    ok(await fs.readFile(`${root}/auto.json`, 'utf8').then((t) => JSON.parse(t).hours === 2), 'auto.json hours=2');
    // 开启即立即调度（delay=0，新计划锚点=now）为当前实现行为，非契约承诺
    ok(mock.timeouts[t0]?.ms === 0, 'auto 2 注册链式调度（新计划锚点=now）');

    // 触发一次自动备份：lastAutoAt 落盘，重启后按上次执行时间推算下次触发（不重置节奏）
    await mock.timeouts[t0].fn();
    ok(await fs.readFile(`${root}/auto.json`, 'utf8').then((t) => typeof JSON.parse(t).lastAutoAt === 'string'), '自动备份后持久化 lastAutoAt');

    const mock2 = makeCtx({ home, dsh });
    plugin(mock2.ctx, config);
    await new Promise((resolve) => setTimeout(resolve, 50)); // 等待启动恢复的异步读取
    // mock2 是全新 ctx：重启注册的调度从索引 0 起（基线相对，无全局末尾依赖）
    const delayMs = mock2.timeouts[0]?.ms;
    ok(mock2.timeouts.length === 1 && delayMs > 2 * 3600 * 1000 - 5000 && delayMs <= 2 * 3600 * 1000, `重启后按 上次执行+2h 续跑（${Math.round((delayMs ?? 0) / 1000)}s，期望 ≈7200s）`);
    const r11 = await mock2.handler('auto status');
    ok(r11.text.includes('每 2 小时'), `重启后状态正确: ${r11.text}`);

    console.log('7) 轮换');
    for (let i = 0; i < 12; i += 1) {
      const rr = await mock2.handler('--keep 3');
      if (rr.kind !== 'success') { ok(false, `第 ${i} 次备份失败: ${rr.text}`); break; }
    }
    const archives7 = await listArchives(root);
    ok(archives7.length === 3, `轮换后剩 3 份（实际 ${archives7.length}）`);
    ok(await fs.stat(`${root}/auto.json`).then(() => true, () => false), 'auto.json 未被轮换删除');
    const sidecars = (await fs.readdir(root)).filter((n) => n.endsWith('.sha256') && !n.startsWith('dsh-pre-restore-'));
    ok(sidecars.length === archives7.length, `边车与归档同数（${sidecars.length}/${archives7.length}）`);

    console.log('8) Settings 面板服务（backupPanel Remote）');
    const contrib = mock.typertContribs[0];
    ok(contrib !== undefined && contrib.package === 'dsh-backup' && contrib.face === 'host', 'typert 贡献已注册（host 面）');
    const endpoints = contrib ? contrib.invocations.map((d) => `${d.namespace}/${d.method}`) : [];
    ok(JSON.stringify(endpoints) === JSON.stringify(['backupPanel/status', 'backupPanel/backup', 'backupPanel/verify', 'backupPanel/restore', 'backupPanel/setAuto', 'backupPanel/githubStatus', 'backupPanel/githubSyncNow', 'backupPanel/githubPull', 'backupPanel/removeEntry', 'backupPanel/setGithubRepo', 'backupPanel/doctorScan', 'backupPanel/doctorRepair', 'backupPanel/migrateCheck', 'backupPanel/setGithubToken', 'backupPanel/checkUpdate', 'backupPanel/update', 'backupPanel/exportConfig', 'backupPanel/importPreview', 'backupPanel/importApply', 'backupPanel/syncStatus', 'backupPanel/syncNow', 'backupPanel/setSyncChannel', 'backupPanel/removeSyncChannel', 'backupPanel/lockStatus', 'backupPanel/reclaimLock', 'backupPanel/diskUsage', 'backupPanel/cleanup', 'backupPanel/setWeekly', 'backupPanel/about', 'backupPanel/profilesList', 'backupPanel/profileCreate', 'backupPanel/profileRename', 'backupPanel/profileDelete', 'backupPanel/profileLaunch', 'backupPanel/profileStop', 'backupPanel/marketList', 'backupPanel/marketSearch', 'backupPanel/marketInstall', 'backupPanel/foreignSources', 'backupPanel/foreignPreview', 'backupPanel/foreignImport', 'backupPanel/sessionRewindList', 'backupPanel/sessionRewindPreview', 'backupPanel/sessionRewindApply', 'backupPanel/chatSources', 'backupPanel/chatPreview', 'backupPanel/chatApply']), `47 个端点齐全: ${endpoints.join(', ')}`);
    ok(contrib && contrib.invocations.every((d) => d.service === 'backupPanel' && d.result.mode === 'src-json'), '描述符 service/result codec 正确');
    const panel = mock.services.find((s) => s.name === 'backupPanel');
    ok(panel !== undefined, 'backupPanel 服务已挂载');
    if (panel) {
      const snap = await panel.status();
      ok(snap.destination.includes('Desktop/DSH Backups') && snap.dshHome.endsWith('/.dsh') && Number.isInteger(snap.keepDefault), `status 快照: dest=${snap.destination}`);
      ok(Array.isArray(snap.backups) && snap.backups.length === 3 && typeof snap.backups[0].size === 'number', `快照含 ${snap.backups.length} 份备份与大小`);
      const vb = await panel.backup(undefined, undefined);
      ok(vb.ok === true && typeof vb.path === 'string' && vb.path.endsWith('.tar.gz'), `面板 backup 成功: ${vb.path.split('/').pop()}`);
      const vv = await panel.verify('all', undefined);
      ok(vv.ok === true && vv.results.every((r) => r.ok), `面板 verify all 全部通过（${vv.results.length} 份）`);
      const vr = await panel.restore(undefined, true, undefined);
      ok(vr.ok === true && vr.dryRun === true && Number.isInteger(vr.files), `面板 restore dry-run 预览: ${vr.files} 项`);
      const va0 = await panel.setAuto(0);
      const va3 = await panel.setAuto(3);
      ok(va0.ok === true && va3.ok === true && va3.hours === 3 && (await fs.readFile(`${root}/auto.json`, 'utf8')).includes('"hours":3'), '面板 setAuto 0/3 生效并持久化');
      const bad = await panel.setAuto(999);
      ok(bad.ok === false, '面板 setAuto 越界被拒');
    }

    console.log('9) Web 下载路由');
    const route = mock.routes.find((r) => r.path === '/backup-download');
    ok(route !== undefined && route.kind === 'prefix', '下载路由已注册（prefix）');
    const mkRes = () => {
      const chunks = [];
      return {
        status: 200, headers: null, done: false, body: null, destroyed: false,
        writeHead(s, h) { this.status = s; this.headers = h; },
        write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); return true; },
        end(b) { if (b !== undefined) chunks.push(Buffer.isBuffer(b) ? b : Buffer.from(b)); this.done = true; this.body = Buffer.concat(chunks); },
        destroy() { this.destroyed = true; this.done = true; this.body = Buffer.concat(chunks); },
        // pipe() 需要目标具备事件接口（真实 http.ServerResponse 有）
        on() {}, once() {}, removeListener() {}, emit() { return false; },
      };
    };
    const waitDone = async (res) => {
      const t0 = Date.now();
      while (!res.done && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    };
    if (route) {
      const target = (await listArchives(root))[0];
      const good = mkRes();
      await route.handler({ url: `/backup-download/${target}`, headers: { host: '127.0.0.1:3081' } }, good);
      await waitDone(good);
      ok(good.status === 200 && good.body !== null && good.body.length > 0 && String(good.headers['Content-Disposition']).includes(target), `下载 200（${good.body ? good.body.length : 0} 字节，attachment）`);
      const evil = mkRes();
      await route.handler({ url: '/backup-download/..%2F..%2Fevil.tar.gz', headers: { host: '127.0.0.1:3081' } }, evil);
      await waitDone(evil);
      ok(evil.status === 400, '路径穿越名被拒（400）');
      const foreign = mkRes();
      await route.handler({ url: `/backup-download/${target}`, headers: { host: 'evil.example' } }, foreign);
      await waitDone(foreign);
      ok(foreign.status === 403, '非 loopback Host 被拒（403）');
    }

    console.log('10) GitHub 同步（本地 bare 仓库端到端）');
    const ghBare = path.join(dir, 'gh-bare.git');
    await new Promise((resolve) => {
      // -b main：与插件推送的分支一致，便于用 git log/ls-tree 直接检查
      const c = spawn('git', ['init', '--bare', '-b', 'main', ghBare], { stdio: 'ignore' });
      c.on('close', resolve);
    });
    const gitOut = (args) => new Promise((resolve) => {
      const c = spawn('git', args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.on('close', () => resolve(out.trim()));
    });
    const mock3 = makeCtx({ home, dsh });
    plugin(mock3.ctx, { destination: config.destination, githubRepo: ghBare.split(path.sep).join('/') });
    const rSync1 = await mock3.handler('');
    ok(rSync1.kind === 'success' && rSync1.text.includes('备份完成'), `备份成功（githubRepo 已配置）: ${rSync1.kind === 'success' ? '' : rSync1.text.replace(/\n/g, ' ').slice(0, 200)}`);
    const syncDir2 = path.join(home, 'Desktop', 'DSH Backups', '.github-sync');
    ok(await fs.stat(path.join(syncDir2, '.git')).then(() => true, () => false), '同步工作树已初始化');
    const bareLog = await gitOut(['--git-dir', ghBare, 'log', '--oneline', '-1']);
    ok(bareLog.includes('backup'), `bare 仓库存在同步提交: ${bareLog}`);
    const bareFiles = await gitOut(['--git-dir', ghBare, 'ls-tree', '-r', '--name-only', 'HEAD']).then((s) => s.split('\n').filter(Boolean));
    ok(bareFiles.some((f) => f.endsWith('.tar.gz')) && bareFiles.some((f) => f.endsWith('.sha256')), `归档与边车已推送（${bareFiles.length} 个文件）`);
    ok(!bareFiles.includes('.git-credentials'), '凭据文件未被推送');
    ok(await fs.readFile(path.join(syncDir2, '.gitignore'), 'utf8').then((t) => t.includes('.git-credentials'), () => false), '.gitignore 排除凭据文件');
    await fs.writeFile(path.join(syncDir2, 'junk-file.txt'), 'junk');
    await mock3.handler('github sync');
    ok(await fs.stat(path.join(syncDir2, 'junk-file.txt')).then(() => false, () => true), '工作树杂物被镜像清理');
    ok(!(await gitOut(['--git-dir', ghBare, 'ls-tree', '-r', '--name-only', 'HEAD'])).includes('junk-file.txt'), '杂物未进入远端');
    const st10 = JSON.parse(await fs.readFile(path.join(root, 'auto.json'), 'utf8'));
    ok(st10.github && st10.github.lastPush, 'auto.json 记录 github.lastPush');
    const stCmd = await mock3.handler('github status');
    ok(stCmd.kind === 'success' && stCmd.text.includes('gh-bare.git'), 'github status 显示仓库');
    const panel2 = mock3.services.find((s) => s.name === 'backupPanel');
    const ghStatus = await panel2.githubStatus();
    ok(ghStatus.repo && ghStatus.lastPush !== null && ghStatus.syncDir.includes('.github-sync'), '面板 githubStatus 正常');
    const ghNow = await panel2.githubSyncNow(undefined);
    ok(ghNow.ok === true && ghNow.pushed === false, '面板 githubSyncNow（无变更）ok');
    for (let i = 0; i < 3; i += 1) await mock3.handler('--keep 1');
    const bareFiles2 = await gitOut(['--git-dir', ghBare, 'ls-tree', '-r', '--name-only', 'HEAD']).then((s) => s.split('\n').filter(Boolean));
    ok(bareFiles2.filter((f) => f.endsWith('.tar.gz')).length === 1, `轮换删除已同步（bare 仓库剩 1 份归档，实际 ${bareFiles2.filter((f) => f.endsWith('.tar.gz')).length}）`);

    console.log('10b) GitHub 凭据保留（token 写入 .git-credentials，镜像清理不删）');
    const mockCred = makeCtx({ home, dsh, env: { DSH_BACKUP_GITHUB_TOKEN: 'test-token' } });
    plugin(mockCred.ctx, { destination: config.destination, githubRepo: ghBare.split(path.sep).join('/') });
    const rCred = await mockCred.handler('');
    ok(rCred.kind === 'success', `带 token 的备份成功（https 远端检查通过）: ${rCred.kind === 'success' ? '' : rCred.text.replace(/\n/g, ' ').slice(0, 200)}`);
    const credsPath = `${root}/.github-sync/.git-credentials`;
    ok(await fs.readFile(credsPath, 'utf8').then((t) => t.includes('test-token'), () => false), '.git-credentials 存在且含 test-token');
    if (!IS_WIN) {
      const credMode = (await fs.stat(credsPath).catch(() => ({ mode: 0 }))).mode & 0o777;
      ok(credMode === 0o600, `.git-credentials 权限 0600（实际 ${credMode.toString(8)}）`);
    }
    await fs.writeFile(`${root}/.github-sync/junk-cred-test.txt`, 'junk');
    await mockCred.handler('github sync');
    ok(await fs.readFile(credsPath, 'utf8').then((t) => t.includes('test-token'), () => false), '镜像清理后凭据文件仍在（keep 集保留）');
    const bareFilesCred = await gitOut(['--git-dir', ghBare, 'ls-tree', '-r', '--name-only', 'HEAD']).then((s) => s.split('\n').filter(Boolean));
    ok(!bareFilesCred.includes('.git-credentials'), 'bare 仓库不含 .git-credentials');

    console.log('10c) GitHub token 面板/聊天直配（本机存储，不进归档不进同步）');
    {
      const bad = await panel2.setGithubToken('this is a pasted sentence with spaces');
      ok(bad.ok === false && bad.summary.includes('形状不对'), '形状非法的 token 被拒');
      const good = await panel2.setGithubToken(`ghp_${'a'.repeat(36)}`);
      ok(good.ok === true && good.tokenSet === true, '面板 setGithubToken 保存成功');
      const tokenFile = `${root}/github.token`;
      ok(await fs.readFile(tokenFile, 'utf8').then((t) => t.trim() === `ghp_${'a'.repeat(36)}`, () => false), 'token 落盘 github.token');
      if (!IS_WIN) {
        const tokMode = (await fs.stat(tokenFile)).mode & 0o777;
        ok(tokMode === 0o600, `github.token 权限 0600（实际 ${tokMode.toString(8)}）`);
      }
      ok((await panel2.githubStatus()).tokenSet === true, 'githubStatus.tokenSet 反映面板 token');
      const off = await mock3.handler('github token off');
      ok(off.kind === 'success' && off.text.includes('已清除'), '聊天 github token off 清除');
      ok(await fs.stat(tokenFile).then(() => false, () => true), 'github.token 文件已删除');
      ok((await panel2.githubStatus()).tokenSet === false, '清除后 tokenSet=false（无环境变量兜底）');
      const chat = await mock3.handler('github token github_pat_' + 'B'.repeat(70));
      ok(chat.kind === 'success' && chat.text.includes('已保存'), '聊天 github token 保存成功');
      ok((await panel2.githubStatus()).tokenSet === true, '聊天保存后 tokenSet=true');
      await mock3.handler('github token off');
    }

    console.log('11) 删除备份 + GitHub 地址运行时修改');
    for (let i = 0; i < 2; i += 1) await mock3.handler('--keep 2');
    const before = (await listArchives(root)).length;
    const del = await panel2.removeEntry(undefined, undefined);
    ok(del.ok === true && del.summary.includes('已删除'), `面板 remove 成功: ${del.summary}`);
    ok((await listArchives(root)).length === before - 1, `归档已从磁盘删除（${before - 1} 份剩余）`);
    const delBad = await panel2.removeEntry('no-such-archive', undefined);
    ok(delBad.ok === false, '删除不存在的备份被拒');
    const rmCmd = await mock3.handler('delete latest');
    ok(rmCmd.kind === 'success' && rmCmd.text.includes('🗑️'), `命令删除: ${rmCmd.text}`);
    const repoSet = await panel2.setGithubRepo('other-user/some-backups');
    ok(repoSet.ok === true, 'setGithubRepo 设置成功');
    const ghAfter = await panel2.githubStatus();
    ok(ghAfter.repoRaw === 'other-user/some-backups' && ghAfter.repo === 'https://github.com/other-user/some-backups.git', '运行时地址优先并生效');
    ok(JSON.parse(await fs.readFile(path.join(root, 'auto.json'), 'utf8')).github.repo === 'other-user/some-backups', 'auto.json 持久化运行时地址');
    const repoBad = await panel2.setGithubRepo('no-slashes-here');
    ok(repoBad.ok === false, '非法仓库格式被拒');
    const repoClear = await panel2.setGithubRepo('');
    const ghAfterClear = await panel2.githubStatus();
    ok(repoClear.ok === true && ghAfterClear.repoRaw === ghBare.split(path.sep).join('/'), '清除后回退到 config 默认仓库');

    console.log('12) auto keep 可配（config.keep 覆盖自动备份保留数）');
    const mock6 = makeCtx({ home, dsh });
    plugin(mock6.ctx, { destination: config.destination, keep: 10 });
    // 基线：auto 6 注册的调度索引（启动恢复可能已注册 hours=3 的调度）
    const t6 = mock6.timeouts.length;
    const rKeepAuto = await mock6.handler('auto 6');
    ok(rKeepAuto.kind === 'success' && rKeepAuto.text.includes('保留 10 份'), `auto 文案按 config.keep 显示保留数: ${rKeepAuto.text.replace(/\n/g, ' ').slice(0, 60)}`);
    for (let i = 0; i < 5; i += 1) {
      const rr = await mock6.handler('--keep 3');
      if (rr.kind !== 'success') { ok(false, `第 ${i} 次手动备份失败: ${rr.text}`); break; }
    }
    ok((await listArchives(root)).length === 3, '手动 --keep 3 轮换后剩 3 份');
    await mock6.timeouts[t6].fn(); // 触发自动备份：保留数应取 config.keep=10 而非 <24h 默认 3
    const archivesKeep = await listArchives(root);
    ok(archivesKeep.length === 4, `auto 备份按 config.keep=10 保留 ${archivesKeep.length} 份（旧逻辑会截到 3）`);

    console.log('13) F1 — GitHub token 嵌入 URL 不泄露');
    {
      const mockT = makeCtx({ home, dsh });
      plugin(mockT.ctx, config);
      const panelT = mockT.services[0]?.panel ?? null;
      const runT = mockT.handler;
      const secret = 'ghp_SECRETOKEN_0123456789';
      const repoUrl = `https://x-access-token:${secret}@github.com/me/private-backups.git`;
      // 命令路径
      const setC = await runT(`github repo ${repoUrl}`);
      ok(setC.kind === 'success' && !setC.text.includes(secret), `命令回显不含 token: ${setC.text.replace(/\n/g, ' ').slice(0, 60)}`);
      const autoC = JSON.parse(await fs.readFile(`${root}/auto.json`, 'utf8'));
      ok(typeof autoC.github.repo === 'string' && !autoC.github.repo.includes(secret), `auto.json 不含 token（${autoC.github.repo}）`);
      const stC = await runT('github status');
      ok(stC.kind === 'success' && !stC.text.includes(secret), `/backup github status 不回显 token`);
      ok(autoC.github.repo === 'https://github.com/me/private-backups.git', `repo 已剥离 userinfo（${autoC.github.repo}）`);
      // 面板路径 + repoRaw 不泄露
      if (panelT) {
        const setP = await panelT.setGithubRepo(repoUrl);
        ok(setP.ok === true && !setP.summary.includes(secret) && !setP.repo.includes(secret), `面板 setGithubRepo 不回显 token`);
        const stP = await panelT.githubStatus();
        ok(typeof stP.repoRaw === 'string' && !stP.repoRaw.includes(secret), `面板 repoRaw 不含 token（${stP.repoRaw}）`);
      }
      // 非法/无 userinfo 输入不被 strip 破坏
      const setOwner = await runT('github repo me/backups');
      ok(setOwner.kind === 'success' && setOwner.text.includes('me/backups'), 'owner/repo 不受 strip 影响');
      // ssh://git@ 不被 strip（保留 git 用户名，避免破坏 SSH 同步）
      const setSsh = await runT('github repo ssh://git@github.com/me/backups.git');
      ok(setSsh.kind === 'success' && setSsh.text.includes('git@github.com'), `ssh://git@ 保持原样（${setSsh.text.replace(/\n/g, ' ').slice(0, 50)}）`);
      await runT('github repo off');
      // F4：cordis.yml config.githubRepo 内嵌 token 时，面板 repoRaw 回退到 config 也须 strip
      const cfgSecret = 'ghp_CFGTOKEN_9876543210';
      const mockCfg = makeCtx({ home, dsh });
      plugin(mockCfg.ctx, { destination: config.destination, githubRepo: `https://x-access-token:${cfgSecret}@github.com/me/cfg-backups.git` });
      const panelCfg = mockCfg.services[0]?.panel ?? null;
      if (panelCfg) {
        const stCfg = await panelCfg.githubStatus();
        ok(typeof stCfg.repoRaw === 'string' && !stCfg.repoRaw.includes(cfgSecret), `config.githubRepo 回退的 repoRaw 不含 token（${stCfg.repoRaw}）`);
        ok(stCfg.repo === 'https://github.com/me/cfg-backups.git', `config 回退的 canonical repo 已剥离（${stCfg.repo}）`);
      }
    }


  // 原子写：测试注入的 auto.json 与前序用例仍在跑的 saveAutoState(rename)
  // 竞争时，非原子 writeFile 会被 truncate+write 交错出空文件（CI 实测 flaky）
  const atomicWriteJson = async (p, obj) => {
    const tmp = `${p}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(obj));
    await fs.rename(tmp, p);
  };

    console.log('14) F2 — lastAutoAt 未来日期被拒（不静默失效）');
    {
      // 写入未来日期 lastAutoAt（auto 已开启 hours=2 的场景下注入）
      const future = '2525-01-01T00:00:00.000Z';
      await atomicWriteJson(`${root}/auto.json`, { hours: 2, lastAutoAt: future, github: {} });
      const mockF2 = makeCtx({ home, dsh });
      plugin(mockF2.ctx, config);
      await new Promise((r) => setTimeout(r, 50));
      // 未来日期必须被拒 → 视为无锚点 → 从 now 起算，delay 应在 0 ~ 2h 之间，而非 500 年
      const delayMs = mockF2.timeouts[0]?.ms ?? -1;
      ok(delayMs >= 0 && delayMs <= 2 * 3600 * 1000, `未来日期被拒，delay 合理（${Math.round((delayMs) / 1000)}s，期望 ≤7200s）`);
      const stF = await mockF2.handler('auto status');
      ok(stF.text.includes('每 2 小时'), `auto 状态正常: ${stF.text.replace(/\n/g, ' ').slice(0, 60)}`);
      // 损坏的旧 auto.json（合法过去日期）仍能续跑
      const past = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
      await atomicWriteJson(`${root}/auto.json`, { hours: 2, lastAutoAt: past, github: {} });
      const mockF3 = makeCtx({ home, dsh });
      plugin(mockF3.ctx, config);
      await new Promise((r) => setTimeout(r, 50));
      const delayPast = mockF3.timeouts[0]?.ms ?? -1;
      ok(delayPast >= 0 && delayPast <= 2 * 3600 * 1000, `过去合法 lastAutoAt 触发 catch-up（${Math.round(delayPast / 1000)}s）`);
    }

    console.log('15) F3 — 恢复前快照隔离（不进 list / latest 不误选 / 旧快照清理）');
    {
      const mockR = makeCtx({ home, dsh });
      plugin(mockR.ctx, config);
      const runR = mockR.handler;
      const beforeList = (await listArchives(root)).length;
      // 造一份干净备份用于恢复
      await runR('');
      const goodList = await listArchives(root);
      const good = goodList[0];
      await fs.writeFile(path.join(dsh, 'marker-f3.txt'), 'before-restore');
      // 实恢复（会生成 dsh-pre-restore-* 快照）
      const rR = await runR(`restore ${good}`);
      ok(rR.kind === 'success', `恢复成功（用于触发 pre-restore 快照）`);
      // (a) /backup list 不把它混进用户备份区，但在「内部快照」分区展示（可前缀选用）
      const listOut = await runR('list');
      ok(!listOut.text.includes(`已有备份`) || !/已有备份[^\n]*\n[^\n]*dsh-pre-restore-/.test(listOut.text), '用户备份区不含 pre-restore 快照');
      ok(listOut.text.includes('内部快照') && listOut.text.includes('dsh-pre-restore-') && listOut.text.includes('恢复前快照'), '内部快照分区展示 pre-restore');
      // (b) 磁盘上确实存在 pre-restore 快照（证明快照仍被创建，只是隔离）
      const diskAll = (await fs.readdir(root)).filter((n) => n.startsWith('dsh-pre-restore-') && n.endsWith('.tar.gz'));
      ok(diskAll.length === 1, `磁盘有 1 份 pre-restore 快照（实际 ${diskAll.length}）`);
      // (c) pre-restore 快照不在 listArchives → latest/前缀选择域不会误选快照
      const preName = diskAll[0];
      ok(!(await listArchives(root)).some((n) => n === preName), `pre-restore 快照不在 listArchives（${preName}）`);
      // (d) 再恢复一次 → 旧 pre-restore 快照被清理（仅留最新一份）
      await fs.writeFile(path.join(dsh, 'marker-f3b.txt'), 'second-restore');
      await runR(`restore ${good}`);
      const diskAll2 = (await fs.readdir(root)).filter((n) => n.startsWith('dsh-pre-restore-') && n.endsWith('.tar.gz'));
      ok(diskAll2.length === 1, `二次恢复后旧 pre-restore 快照已清理（仅留 1 份，实际 ${diskAll2.length}）`);
    }

    console.log('16) 凭据脱敏 + 本机 vault（P0）');
    {
      // 干净环境：新 home + 新 root，验证默认脱敏全链路
      const env16 = await mkTmpHome();
      try {
        const mock16 = makeCtx({ home: env16.home, dsh: env16.dsh });
        plugin(mock16.ctx, { destination: `~/Desktop/DSH Backups` });
        const r16 = await mock16.handler('');
        ok(r16.kind === 'success', '脱敏备份成功');
        const arch16 = (await listArchives(env16.root))[0];
        const list16 = await tarList(env16.root, arch16);
        ok(!list16.some((e) => e.includes('.credentials.yaml')), '归档不含 .credentials.yaml（脱敏生效）');
        const vaultFile = `${env16.root}/vault/.credentials.yaml`;
        ok(await fs.readFile(vaultFile, 'utf8').then((t) => t === 'api-key: secret', () => false), 'vault 保存明文凭据');
        // 凭据存底（启动钩子写的 vault/preserved/）必须活过后续的备份刷新——它是
        // "升级后想回退"的后路。旧实现整目录 rm -rf 会连它一起删，且与刷新抢跑时
        // 在 Linux 上直接 ENOTEMPTY 让整个备份失败（CI 稳定复现）。
        const presFiles = () => fs.readdir(`${env16.root}/vault/preserved`).catch(() => []);
        let pres16 = [];
        for (let i = 0; i < 40 && !(pres16 = await presFiles()).length; i += 1) await new Promise((r) => setTimeout(r, 50));
        ok(pres16.length === 1, `凭据哨兵已存底 vault/preserved（${pres16.length} 份）`);
        await mock16.handler('');
        ok((await presFiles()).length === 1, '备份刷新后凭据哨兵仍在（vault 刷新不整目录删除）');
        ok(await fs.readFile(vaultFile, 'utf8').then((t) => t === 'api-key: secret', () => false), '刷新后 vault 镜像仍是最新明文');
        const redacted16 = JSON.parse(await fs.readFile(`${env16.root}/${arch16}.redacted.json`, 'utf8'));
        ok(Array.isArray(redacted16.files) && redacted16.files.includes('.credentials.yaml'), '.redacted.json 边车记录脱敏清单');
        const meta16 = JSON.parse(await fs.readFile(`${env16.root}/${arch16}.meta.json`, 'utf8'));
        ok(typeof meta16.home === 'string' && meta16.home === env16.home && typeof meta16.host === 'string', '.meta.json 边车含主机/家目录');
        // 恢复（本机）：vault 自动还原凭据
        await fs.rm(env16.dsh, { recursive: true, force: true });
        const r16r = await mock16.handler('restore latest');
        ok(r16r.kind === 'success' && r16r.text.includes('已从本机 vault 补回'), `恢复后 vault 自动还原: ${r16r.text.split('\n').filter((l) => l.includes('vault')).join(' ')}`);
        ok(await fs.readFile(`${env16.dsh}/.credentials.yaml`, 'utf8').then((t) => t === 'api-key: secret', () => false), '~/.dsh 凭据从 vault 还原（内容一致）');
        // 跨机模拟：vault 清空后恢复 → 提示重填而非静默缺失
        await fs.rm(env16.dsh, { recursive: true, force: true });
        await fs.rm(`${env16.root}/vault`, { recursive: true, force: true });
        const r16x = await mock16.handler('restore latest');
        ok(r16x.kind === 'success' && r16x.text.includes('重填') && r16x.text.includes('.credentials.yaml'), `跨机恢复提示重填: ${r16x.text.split('\n').filter((l) => l.includes('重填')).join(' ')}`);
      } finally {
        await fs.rm(env16.dir, { recursive: true, force: true });
      }
    }

    console.log('17) 恢复预检：跨机 home 提示 + 脱敏/依赖提示（P1）');
    {
      const env17 = await mkTmpHome();
      try {
        await fs.mkdir(path.join(env17.dsh, 'profiles', 'web'), { recursive: true });
        await fs.writeFile(path.join(env17.dsh, 'profiles', 'web', 'package.json'), '{"dependencies":{"some-plugin":"^1.0.0"}}');
        const mockA = makeCtx({ home: env17.home, dsh: env17.dsh });
        plugin(mockA.ctx, { destination: `~/Desktop/DSH Backups` });
        await mockA.handler('');
        // “新机器”：同一备份目录，不同 home —— meta.home 不一致触发跨机提示
        const homeB = path.join(env17.dir, 'home-b');
        await fs.mkdir(homeB, { recursive: true });
        const mockB = makeCtx({ home: homeB, dsh: path.join(homeB, '.dsh') });
        plugin(mockB.ctx, { destination: env17.root });
        const pre = await mockB.handler('restore latest --dry-run');
        ok(pre.kind === 'success' && pre.text.includes('另一台机器'), `跨机 home 提示: ${pre.text.split('\n').filter((l) => l.includes('另一台')).join(' ')}`);
        ok(pre.text.includes('脱敏'), '预览提示归档已脱敏');
        ok(pre.text.includes('profile') && pre.text.includes('sync-deps'), '预览提示依赖需重装（--sync-deps）');
      } finally {
        await fs.rm(env17.dir, { recursive: true, force: true });
      }
    }

    console.log('18) github pull：新机拉取 + 校验转正（P1）');
    {
      const env18 = await mkTmpHome();
      try {
        // “旧机器”推送到 bare 远端
        const ghBare18 = path.join(env18.dir, 'bare.git');
        await new Promise((resolve) => {
          const c = spawn('git', ['init', '--bare', '-b', 'main', ghBare18], { stdio: 'ignore' });
          c.on('close', resolve);
        });
        const mockOld = makeCtx({ home: env18.home, dsh: env18.dsh });
        plugin(mockOld.ctx, { destination: `~/Desktop/DSH Backups`, githubRepo: ghBare18.split(path.sep).join('/') });
        await mockOld.handler('');
        const pushed18 = (await listArchives(env18.root)).slice();
        ok(pushed18.length === 1, '旧机器已推送 1 份');
        // “新机器”：同 root 但清空本地归档（模拟新机无备份），pull 拉回
        for (const n of pushed18) {
          await fs.rm(`${env18.root}/${n}`, { force: true });
          await fs.rm(`${env18.root}/${n}.sha256`, { force: true });
          await fs.rm(`${env18.root}/${n}.meta.json`, { force: true });
          await fs.rm(`${env18.root}/${n}.redacted.json`, { force: true });
        }
        const pullR = await mockOld.handler('github pull');
        ok(pullR.kind === 'success' && pullR.text.includes('已拉取 1 份'), `pull 拉回备份: ${pullR.text.split('\n')[0]}`);
        ok((await listArchives(env18.root)).length === 1, '拉回的归档已入列表');
        const ver18 = await mockOld.handler('verify');
        ok(ver18.kind === 'success', '拉回的归档校验通过');
        // 重复 pull：本地均已存在
        const pullR2 = await mockOld.handler('github pull');
        ok(pullR2.kind === 'success' && pullR2.text.includes('均已存在'), `重复 pull 幂等: ${pullR2.text.split('\n')[0]}`);
      } finally {
        await fs.rm(env18.dir, { recursive: true, force: true });
      }
    }

    console.log('19) RPC 方法名保留字预检（#2 事故防复发，issue #9）');
    const contrib19 = mock.typertContribs[0];
    const methods19 = contrib19 ? contrib19.invocations.map((d) => d.method) : [];
    ok(methods19.length === 47, `注册了 ${methods19.length} 个 RPC 方法（期望 47）`);
    let reservedHit = null;
    for (const name of methods19) {
      try { assertPanelMethodAvailable('backupPanel', name); } catch { reservedHit = name; }
    }
    ok(reservedHit === null, `现有方法名全部避开保留字${reservedHit ? `（撞上 ${reservedHit}）` : ''}`);
    let removeRejected = false;
    try { assertPanelMethodAvailable('backupPanel', 'remove'); } catch { removeRejected = true; }
    ok(removeRejected, '保留名 remove 会被预检拒绝');
    let toStringRejected = false;
    try { assertPanelMethodAvailable('backupPanel', 'toString'); } catch { toStringRejected = true; }
    ok(toStringRejected, 'Object.prototype 名 toString 会被预检拒绝');

    console.log('20) doctor：会话日志体检 + 定点修复');
    {
      const env20 = await mkTmpHome();
      try {
        const mock20 = makeCtx({ home: env20.home, dsh: env20.dsh });
        plugin(mock20.ctx, {});
        const sessDir = path.join(env20.dsh, 'sessions', '--proj--');
        // 五个会话目录先全部写入健康内容，再备份（归档持健康副本），最后弄坏四个现场
        const good = makeZstdSessionLog('sess-good');
        const rawLines = makeSessionLogLines('sess-raw');
        // raw 样本只取 header + 两条裸事件（packed 行属 zstd 帧布局，raw 版不带）
        const rawGood = Buffer.from(rawLines.slice(0, 3).join('\n'), 'utf8');
        // #1047 形态备用：整份合法日志压成单帧（无 zstd 运行时的占位内容无所谓）
        const singleFrame = typeof zlib.zstdCompressSync === 'function'
          ? zlib.zstdCompressSync(`${makeSessionLogLines('sess-single').join('\n')}\n`)
          : Buffer.from('placeholder-zstd-log-sess-single');
        // review 抓出的边界负样本（宿主 assertZstdHeaderFrame 字节精确拒载、
        // 内容完整可解的四族形态；无 zstd 运行时用占位，走 skipped 路径）
        const zstdC = typeof zlib.zstdCompressSync === 'function' ? (t) => zlib.zstdCompressSync(t) : () => Buffer.from('placeholder');
        const hdrTxt = `${makeSessionLogLines('sess-hdr')[0]}\n`;
        const evTxt = `${makeSessionLogLines('sess-hdr')[1]}\n`;
        const skipFrame = () => {
          const b = Buffer.alloc(16);
          b.writeUInt32LE(0x184d2a50, 0);
          b.writeUInt32LE(8, 4); // magic + size + 8B junk
          return b;
        };
        const files = [
          ['enc-good', 'session.jsonl.zstd', good],
          ['raw-good', 'session.jsonl', rawGood],
          ['enc-magic', 'session.jsonl.zstd', good],
          ['enc-trunc', 'session.jsonl.zstd', makeZstdSessionLog('sess-trunc')],
          ['enc-single', 'session.jsonl.zstd', good],
          ['enc-trail', 'session.jsonl.zstd', good],
          ['enc-lead', 'session.jsonl.zstd', good],
          ['enc-notail', 'session.jsonl.zstd', good],
          ['enc-skip', 'session.jsonl.zstd', good],
          ['raw-gap', 'session.jsonl', rawGood],
        ];
        for (const [dirName, fileName, content] of files) {
          await fs.mkdir(path.join(sessDir, dirName), { recursive: true });
          await fs.writeFile(path.join(sessDir, dirName, fileName), content);
        }
        // #131 回归：归档里也有一份「附件对象」，活树里同名文件内容不同——
        // 定点修复只能替换会话目标文件，绝不能把附件对象一起覆盖（Windows
        // bsdtar 还会因同名对象直接拒绝提取）。
        const attachRel = 'attachments/v1/objects/aa/deadbeef';
        await fs.mkdir(path.join(env20.dsh, 'attachments', 'v1', 'objects', 'aa'), { recursive: true });
        await fs.writeFile(path.join(env20.dsh, attachRel), 'ARCHIVE-ORIGINAL');
        ok((await mock20.tool().execute({ mode: 'backup' }, {})).ok === true, 'doctor 场景备份成功');
        await fs.writeFile(path.join(env20.dsh, attachRel), 'LIVE-VERSION');

        // 弄坏八个现场：坏魔数 / 截断帧 / 单帧重写（#1047 形态）/ 首帧尾随空行 /
        // 首帧前导空行 / 首帧缺行尾 / skippable 前导帧（宿主一律拒载）/ seq 跳号
        await fs.writeFile(path.join(sessDir, 'enc-magic', 'session.jsonl.zstd'), Buffer.from('definitely not zstd output!!'));
        await fs.writeFile(path.join(sessDir, 'enc-trunc', 'session.jsonl.zstd'), good.subarray(0, good.length - 4));
        await fs.writeFile(path.join(sessDir, 'enc-single', 'session.jsonl.zstd'), singleFrame);
        await fs.writeFile(path.join(sessDir, 'enc-trail', 'session.jsonl.zstd'), Buffer.concat([zstdC(`${hdrTxt}\n`), zstdC(evTxt)]));
        await fs.writeFile(path.join(sessDir, 'enc-lead', 'session.jsonl.zstd'), Buffer.concat([zstdC(`\n${hdrTxt}`), zstdC(evTxt)]));
        await fs.writeFile(path.join(sessDir, 'enc-notail', 'session.jsonl.zstd'), Buffer.concat([zstdC(hdrTxt.replace(/\n$/, '')), zstdC(evTxt)]));
        await fs.writeFile(path.join(sessDir, 'enc-skip', 'session.jsonl.zstd'), Buffer.concat([skipFrame(), zstdC(hdrTxt), zstdC(evTxt)]));
        await fs.writeFile(
          path.join(sessDir, 'raw-gap', 'session.jsonl'),
          [makeSessionLogLines('x')[0], JSON.stringify({ type: 'user/message', seq: 0 }), JSON.stringify({ type: 'user/message', seq: 2 })].join('\n'),
        );

        const scan = await mock20.tool().execute({ mode: 'doctor' }, {});
        // 运行时自适应：Node ≥22.15/23.8 才有内置 zstd 解码。有 → 8 个损坏全检出；
        // 无（如 Node 20）→ zstd 文件进 skipped、只有 raw 跳号可检出——这正是
        // HAS_NODE_ZSTD 降级路径的实测。
        const { zstdDecompressSync: probe } = await import('node:zlib');
        const zstdOk = typeof probe === 'function';
        const expectBad = zstdOk ? 8 : 1;
        const dump = scan.corrupt.map((c) => `${c.path} ← ${c.reason}`).join(' | ');
        ok(scan.ok === false && scan.corruptCount === expectBad, `扫描检出 ${expectBad} 个损坏（实际 ${scan.corruptCount}）`);
        if (zstdOk) {
          ok(scan.corrupt.some((c) => c.path.includes('enc-magic')), `坏魔数检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('enc-trunc')), '截断帧检出');
          ok(scan.corrupt.some((c) => c.path.includes('enc-single') && c.reason.includes('容器契约')), `单帧重写违反容器契约检出（#1047 形态）: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('enc-trail') && c.reason.includes('容器契约')), `首帧尾随空行检出（字节精确契约）: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('enc-lead') && c.reason.includes('容器契约')), '首帧前导空行检出');
          ok(scan.corrupt.some((c) => c.path.includes('enc-notail') && c.reason.includes('容器契约')), '首帧缺行尾检出');
          ok(scan.corrupt.some((c) => c.path.includes('enc-skip') && c.reason.includes('skippable')), `skippable 前导帧检出（宿主拒非数据帧）: ${dump}`);
        } else {
          ok(scan.skippedCount === 8, `无 zstd 运行时：8 个 .zstd 全部标记 skipped 而非损坏（实际 ${scan.skippedCount}）`);
          ok(scan.corrupt.every((c) => !c.path.endsWith('.zstd')), `损坏清单只含 raw 文件: ${dump}`);
          ok(scan.summary.includes('未能深度校验'), '扫描汇总提示 skipped');
        }
        ok(scan.corrupt.some((c) => c.path.includes('raw-gap') && c.reason.includes('期望 1')), 'seq 跳号检出');
        ok(!scan.corrupt.some((c) => c.path.includes('-good')), `健康文件零误报: ${dump}`);

        const cmdScan = await mock20.handler('doctor');
        ok(cmdScan.kind === 'error' && cmdScan.text.includes('/backup doctor --repair'), '命令面 doctor 报告损坏并提示修复用法');

        const repairTargets = zstdOk
          ? ['enc-magic', 'enc-trunc', 'enc-single', 'enc-trail', 'enc-lead', 'enc-notail', 'enc-skip', 'raw-gap']
          : ['raw-gap'];
        const repair = await mock20.tool().execute({ mode: 'doctor', selector: 'latest', repair: true }, {});
        ok(repair.ok === true && repair.repaired.length === expectBad, `定点修复 ${expectBad} 个（实际 ${repair.repaired.length}）`);
        if (zstdOk) {
          ok(await fs.readFile(path.join(sessDir, 'enc-magic', 'session.jsonl.zstd')).then((b) => b.equals(good)), '坏魔数文件已还原为健康字节');
          ok(await fs.readFile(path.join(sessDir, 'enc-single', 'session.jsonl.zstd')).then((b) => b.equals(good)), '单帧重写文件已还原为多帧健康字节');
          ok(await fs.readFile(path.join(sessDir, 'enc-skip', 'session.jsonl.zstd')).then((b) => b.equals(good)), 'skippable 前导文件已还原为健康字节');
        }
        ok(await fs.readFile(path.join(sessDir, 'raw-gap', 'session.jsonl'), 'utf8').then((t) => t === rawGood.toString('utf8')), 'seq 跳号文件已还原');
        ok(await fs.readFile(path.join(env20.dsh, attachRel), 'utf8').then((t) => t === 'LIVE-VERSION', () => false), '#131 定点修复不覆盖非目标文件（附件对象保持活树内容）');
        const stageLeft = (await fs.readdir(env20.root)).filter((n) => n.startsWith('.repair-stage-'));
        ok(stageLeft.length === 0, `#131 修复暂存目录已清理（无 .repair-stage-* 残留，实际 ${stageLeft.length}）`);
        let keptCount = 0;
        for (const dirName of repairTargets) {
          const names = await fs.readdir(path.join(sessDir, dirName));
          keptCount += names.filter((n) => n.includes('.corrupt-')).length;
        }
        ok(keptCount === expectBad, `损坏现场留档 *.corrupt-* ×${expectBad}（实际 ${keptCount}）`);

        const rescanCmd = await mock20.handler('doctor');
        ok(rescanCmd.kind === 'success', `修复后复扫全绿: ${rescanCmd.kind === 'error' ? rescanCmd.text.split('\n')[0] : ''}`);
      } finally {
        await fs.rm(env20.dir, { recursive: true, force: true });
      }
    }

    console.log('21) 老归档兼容：缺 meta/redacted 边车（v0.6.x 形态）');
    {
      const env21 = await mkTmpHome();
      try {
        const mock21 = makeCtx({ home: env21.home, dsh: env21.dsh });
        plugin(mock21.ctx, {});
        await mock21.handler('');
        const arch21 = (await listArchives(env21.root))[0];
        await fs.rm(`${env21.root}/${arch21}.meta.json`, { force: true });
        await fs.rm(`${env21.root}/${arch21}.redacted.json`, { force: true });
        const ver21 = await mock21.handler('verify');
        ok(ver21.kind === 'success', '无边车老归档 verify 通过（.sha256 自首版就有）');
        await fs.writeFile(path.join(env21.dsh, 'settings.json'), '{"a":9}');
        const pre21 = await mock21.handler('restore latest --dry-run');
        ok(pre21.kind === 'success', 'dry-run 预览成功');
        ok(!pre21.text.includes('🔐'), '不再出现脱敏预检行（静默降级）');
        ok(pre21.text.includes('未携带脱敏清单'), '提示老归档无凭据保障');
        const res21 = await mock21.handler('restore latest');
        ok(res21.kind === 'success', `全量恢复成功: ${res21.kind === 'success' ? '' : res21.text}`);
        ok(await fs.readFile(path.join(env21.dsh, 'settings.json'), 'utf8') === '{"a":1}', '内容回到备份时点');
      } finally {
        await fs.rm(env21.dir, { recursive: true, force: true });
      }
    }

    console.log('22) 空目标机恢复：~/.dsh 整个不存在');
    {
      const env22 = await mkTmpHome();
      const outside22 = path.join(env22.dir, 'outside-backups').split(path.sep).join('/');
      try {
        const mock22 = makeCtx({ home: env22.home, dsh: env22.dsh });
        plugin(mock22.ctx, { destination: outside22 });
        await mock22.handler('');
        await fs.rm(env22.dsh, { recursive: true, force: true });
        const res22 = await mock22.handler('restore latest');
        ok(res22.kind === 'success', `目标缺失时恢复成功: ${res22.kind === 'success' ? '' : res22.text}`);
        ok(!res22.text.includes('旧数据没丢') && !res22.text.includes('保险快照'), '无现有数据时不快照、不 aside');
        ok(await fs.readFile(path.join(env22.dsh, 'settings.json'), 'utf8') === '{"a":1}', '数据已解回 ~/.dsh');
        ok(await fs.readFile(path.join(env22.dsh, '.credentials.yaml'), 'utf8').then(() => true, () => false), '凭据从 vault 自动还原');
      } finally {
        await fs.rm(env22.dir, { recursive: true, force: true });
      }
    }

    console.log('23) 救援通道：进程外 rescue.mjs 实弹（CLI + webui HTTP）');
    {
      const env23 = await mkTmpHome();
      try {
        const mock23 = makeCtx({ home: env23.home, dsh: env23.dsh });
        plugin(mock23.ctx, {});
        const sessDir = path.join(env23.dsh, 'sessions', '--proj--');
        const good = makeZstdSessionLog('sess-r');
        const rawLines = makeSessionLogLines('sess-raw');
        const rawGood = Buffer.from(rawLines.slice(0, 3).join('\n'), 'utf8');
        await fs.mkdir(path.join(sessDir, 'enc-a'), { recursive: true });
        await fs.writeFile(path.join(sessDir, 'enc-a', 'session.jsonl.zstd'), good);
        // enc-single/enc-trail/enc-skip：先写健康多帧（进归档，供 doctor --repair 定点还原），弄坏动作在 doctor 段
        const { zstdDecompressSync: probe23 } = await import('node:zlib');
        const zstd23 = typeof probe23 === 'function';
        if (zstd23) {
          for (const d of ['enc-single', 'enc-trail', 'enc-skip']) {
            await fs.mkdir(path.join(sessDir, d), { recursive: true });
            await fs.writeFile(path.join(sessDir, d, 'session.jsonl.zstd'), good);
          }
        }
        await fs.mkdir(path.join(sessDir, 'raw-b'), { recursive: true });
        await fs.writeFile(path.join(sessDir, 'raw-b', 'session.jsonl'), rawGood);
        await mock23.handler('');

        const rescueFile = path.join(env23.root, 'rescue.mjs');
        ok(await fs.stat(rescueFile).then(() => true, () => false), 'rescue.mjs 已随备份落盘');
        ok(await fs.readFile(path.join(env23.root, 'RESCUE.txt'), 'utf8').then((t) => t.includes('双击'), () => false), 'RESCUE.txt 引导双击');
        ok(await fs.readFile(path.join(env23.root, '使用说明.txt'), 'utf8').then((t) => t.includes('【怎么恢复】') && t.includes('【里面的文件都是什么】'), () => false), '使用说明.txt 人话版说明落盘（0.14.0）');
        const launcherName = process.platform === 'win32' ? '点我恢复.bat' : process.platform === 'darwin' ? '点我恢复.command' : '点我恢复.sh';
        ok(await fs.stat(path.join(env23.root, launcherName)).then(() => true, () => false), `双击启动器已生成（${launcherName}）`);

        const r = (args) => spawnSync(process.execPath, [rescueFile, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, DSH_HOME: env23.dsh } });
        const list = r(['list']);
        ok(list.status === 0 && list.stdout.includes('dsh-'), `rescue list: ${(list.stdout || list.stderr).split('\n')[0]}`);
        const ver = r(['verify']);
        ok(ver.status === 0 && ver.stdout.includes('✅'), 'rescue verify 通过');

        // #117：新代（v4）会话日志也要被救援台看见——救援台与 lib 共用同一「文件名代」
        // 判据，宿主起不来时它是唯一通道，换代当天失明的代价最大。差分断言：加一份
        // v4 日志，救援台 doctor 的扫描计数必须 +1（不依赖运行时是否有 zstd）。
        const preCount = Number((r(['doctor']).stdout.match(/扫描 (\d+) 个会话日志/) || [])[1] ?? -1);
        await fs.mkdir(path.join(sessDir, 'v4-live'), { recursive: true });
        await fs.writeFile(path.join(sessDir, 'v4-live', 'session.v4.jsonl'), `${[
          JSON.stringify({ type: 'session', version: 4, id: 'sess-v4r', createdAt: 1724544000000, delegationDepth: 0 }),
          JSON.stringify({ type: 'user/message', seq: 0, time: 1000, data: { id: 'm0', role: 'user', content: [], source: { kind: 'user' } } }),
        ].join('\n')}\n`);
        const postDoc23 = r(['doctor']);
        const postCount = Number((postDoc23.stdout.match(/扫描 (\d+) 个会话日志/) || [])[1] ?? -1);
        ok(preCount > 0 && postCount === preCount + 1, `救援台按世代形态认出 v4 日志（扫描计数 ${preCount} → ${postCount}）`);

        // webui HTTP：页面可访问、缺自定义头的写操作被 403（CSRF 防御）
        const srv = spawn(process.execPath, [rescueFile, 'serve', '--port', '13197'], { env: { ...process.env, DSH_HOME: env23.dsh }, stdio: 'ignore' });
        try {
          let up = false;
          for (let i = 0; i < 24 && !up; i++) {
            await new Promise((rr) => setTimeout(rr, 250));
            up = await fetch('http://127.0.0.1:13197/').then((x) => x.ok).catch(() => false);
          }
          ok(up, '救援网页 serve 启动并响应');
          if (up) {
            const page = await fetch('http://127.0.0.1:13197/').then((x) => x.text());
            ok(page.includes('dsh-rescue') && page.includes('恢复'), '页面渲染（标题/恢复入口）');
            const noHdr = await fetch('http://127.0.0.1:13197/api/list', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
            ok(noHdr.status === 403, `缺自定义头的 POST 被拒（实际 ${noHdr.status}）`);
            const withHdr = await fetch('http://127.0.0.1:13197/api/list', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dsh-Rescue': '1' }, body: '{}' }).then((x) => x.json());
            ok(withHdr.ok === true && Array.isArray(withHdr.backups), 'API list 正常返回备份');
          }
        } finally {
          srv.kill();
        }

        // doctor：弄坏 raw 文件 + 单帧重写/首帧尾随空行/skippable 前导（#1047/#66 形态，
        // rescue.mjs 的容器契约校验）→ rescue 检出并定点修复
        await fs.writeFile(path.join(sessDir, 'raw-b', 'session.jsonl'), [rawLines[0], JSON.stringify({ type: 'user/message', seq: 0 }), JSON.stringify({ type: 'user/message', seq: 5 })].join('\n'));
        if (zstd23) {
          await fs.writeFile(path.join(sessDir, 'enc-single', 'session.jsonl.zstd'), zlib.zstdCompressSync(`${makeSessionLogLines('sess-r2').join('\n')}\n`));
          await fs.writeFile(path.join(sessDir, 'enc-trail', 'session.jsonl.zstd'), Buffer.concat([zlib.zstdCompressSync(`${makeSessionLogLines('sess-r3')[0]}\n\n`), zlib.zstdCompressSync(`${makeSessionLogLines('sess-r3')[1]}\n`)]));
          const skipHead = Buffer.alloc(16);
          skipHead.writeUInt32LE(0x184d2a50, 0);
          skipHead.writeUInt32LE(8, 4);
          await fs.writeFile(path.join(sessDir, 'enc-skip', 'session.jsonl.zstd'), Buffer.concat([skipHead, zlib.zstdCompressSync(`${makeSessionLogLines('sess-r4')[0]}\n`), zlib.zstdCompressSync(`${makeSessionLogLines('sess-r4')[1]}\n`)]));
        }
        const doc = r(['doctor']);
        ok(doc.status === 1 && doc.stdout.includes('raw-b'), `rescue doctor 检出损坏: ${(doc.stdout.match(/❌[^\n]*/) || ['(无)']).join(' ')}`);
        if (zstd23) {
          ok(doc.stdout.includes('enc-single') && doc.stdout.includes('容器契约'), `rescue doctor 检出单帧重写（#66）: ${(doc.stdout.match(/❌[^\n]*/) || ['(无)']).join(' ')}`);
          ok(doc.stdout.includes('enc-trail') && doc.stdout.includes('容器契约'), 'rescue doctor 检出首帧尾随空行');
          ok(doc.stdout.includes('enc-skip') && doc.stdout.includes('skippable'), 'rescue doctor 检出 skippable 前导帧');
        }
        const rep = r(['doctor', '--repair']);
        ok(rep.status === 0 && rep.stdout.includes('复检全部健康'), `rescue doctor --repair: ${(rep.stdout || rep.stderr).split('\n')[0]}`);
        ok(await fs.readFile(path.join(sessDir, 'raw-b', 'session.jsonl'), 'utf8').then((t) => t === rawGood.toString('utf8')), 'rescue 修复后字节一致');
        if (zstd23) {
          ok(await fs.readFile(path.join(sessDir, 'enc-single', 'session.jsonl.zstd')).then((b) => b.equals(good)), 'rescue 单帧重写已还原为多帧健康字节');
          ok(await fs.readFile(path.join(sessDir, 'enc-skip', 'session.jsonl.zstd')).then((b) => b.equals(good)), 'rescue skippable 前导已还原为健康字节');
        }

        // 空目标机恢复：整个 .dsh 删掉，rescue 独立拉回（vault 凭据还原）
        await fs.rm(env23.dsh, { recursive: true, force: true });
        const preview = r(['restore', 'latest']);
        const exact = preview.stdout.match(/归档: (.+)/)?.[1]?.trim();
        ok(preview.status === 0 && Boolean(exact), 'rescue previews the exact archive name');
        const legacyApply = r(['restore', 'latest', '--yes']);
        ok(legacyApply.status !== 0 && legacyApply.stderr.includes('完整归档文件名'), 'rescue refuses ambiguous latest confirmation');
        const res = r(['restore', exact, '--yes']);
        ok(res.status === 0 && res.stdout.includes('恢复完成'), `rescue restore --yes: ${(res.stdout || res.stderr).split('\n').slice(0, 2).join(' | ')}`);
        ok(await fs.readFile(path.join(env23.dsh, 'settings.json'), 'utf8') === '{"a":1}', 'rescue 恢复出 settings.json');
        ok(await fs.readFile(path.join(env23.dsh, '.credentials.yaml'), 'utf8').then(() => true, () => false), 'rescue 从 vault 还原凭据');
      } finally {
        await fs.rm(env23.dir, { recursive: true, force: true });
      }
    }

    console.log('24) 智能备份：升级前快照 + 备份前体检联动 + 分级轮换');
    {
      const env24 = await mkTmpHome();
      const pad24 = (v, w = 2) => String(v).padStart(w, '0');
      const dayStr = (d) => `${d.getFullYear()}-${pad24(d.getMonth() + 1)}-${pad24(d.getDate())}`;
      try {
        // ---- B1 升级前快照：首见列车只记录；篡改 lastTrain 后重启触发 ----
        const mock24 = makeCtx({ home: env24.home, dsh: env24.dsh });
        plugin(mock24.ctx, {});
        // 二次备份压轴：首备份的落盘可能与钩子的"列车记录"乱序到达（原子写
        // last-wins），再备一次让其以赋值后的闭包状态收尾——终态确定可断言
        await mock24.handler('');
        await new Promise((rr) => setTimeout(rr, 60));
        await mock24.handler('');
        const pre0 = (await fs.readdir(env24.root)).filter((n) => n.startsWith('dsh-pre-upgrade-') && n.endsWith('.tar.gz'));
        ok(pre0.length === 0, '首次启动只记录列车，不拍升级快照');
        const autoPath = path.join(env24.root, 'auto.json');
        // 升级前快照的首次记录由启动钩子异步落盘（与首次备份并发），轮询等待
        let auto1 = null;
        for (let i = 0; i < 16 && !(auto1 && typeof auto1.lastTrain === 'string'); i += 1) {
          await new Promise((rr) => setTimeout(rr, 250));
          try {
            auto1 = JSON.parse(await fs.readFile(autoPath, 'utf8'));
          } catch { /* 尚未落盘 */ }
        }
        ok(auto1 && typeof auto1.lastTrain === 'string' && auto1.lastTrain, `auto.json 已记录宿主列车: ${JSON.stringify(auto1)}`);
        await fs.writeFile(autoPath, JSON.stringify({ ...auto1, lastTrain: '0.0.1-test-old' }));
        const mock24b = makeCtx({ home: env24.home, dsh: env24.dsh });
        plugin(mock24b.ctx, {});
        await fireBootGrace(mock24b); // 升级前快照被推迟到 boot 窗口之外（#103）
        let preUpgrade = [];
        for (let i = 0; i < 40 && !(preUpgrade = (await fs.readdir(env24.root)).filter((n) => n.startsWith('dsh-pre-upgrade-') && n.endsWith('.tar.gz'))).length; i += 1) {
          await new Promise((rr) => setTimeout(rr, 250));
        }
        ok(preUpgrade.length === 1, `列车变化触发升级前快照（实际 ${preUpgrade.length}）`);
        // lastTrain 在快照落盘+剪枝之后才原子写回——归档可见的瞬间断言会与
        // 写盘竞争（实测偶发红），改为轮询等待
        let trainUpdated = false;
        for (let i = 0; i < 20 && !trainUpdated; i += 1) {
          trainUpdated = JSON.parse(await fs.readFile(autoPath, 'utf8')).lastTrain !== '0.0.1-test-old';
          if (!trainUpdated) await new Promise((rr) => setTimeout(rr, 100));
        }
        ok(trainUpdated, 'lastTrain 已更新');
        const l24 = await mock24.handler('list');
        ok(l24.text.includes('内部快照') && l24.text.includes('升级前快照'), 'list 分区展示内部快照');
        ok(!(await listArchives(env24.root)).some((n) => n.startsWith('dsh-pre-upgrade-')), '用户备份列表不含内部快照');
        const preRestore24 = await mock24.handler(`restore ${preUpgrade[0].replace('.tar.gz', '')} --dry-run`);
        ok(preRestore24.kind === 'success' && preRestore24.text.includes('恢复预览'), '显式前缀可选中升级前快照');
        if (auto1 && typeof auto1.lastTrain === 'string') {
          // 再触发两次列车变化：快照最多保留最近 2 份
          const trainReal = auto1.lastTrain;
          for (const fake of ['0.0.2-test-old', '0.0.3-test-old']) {
            const aObj = JSON.parse(await fs.readFile(autoPath, 'utf8'));
            await fs.writeFile(autoPath, JSON.stringify({ ...aObj, lastTrain: fake }));
            const mock24x = makeCtx({ home: env24.home, dsh: env24.dsh });
            plugin(mock24x.ctx, {});
            await fireBootGrace(mock24x);
            for (let i = 0; i < 40; i += 1) {
              await new Promise((rr) => setTimeout(rr, 250));
              try {
                if (JSON.parse(await fs.readFile(autoPath, 'utf8')).lastTrain === trainReal) break;
              } catch { /* 等待落盘 */ }
            }
          }
          const preAll = (await fs.readdir(env24.root)).filter((n) => n.startsWith('dsh-pre-upgrade-') && n.endsWith('.tar.gz'));
          ok(preAll.length === 2, `升级前快照至多保留 2 份（实际 ${preAll.length}）`);
        }

        // ---- B2 备份前体检联动：坏会话不入档 + meta 记录 + 恢复预检提示 ----
        const sessDir = path.join(env24.dsh, 'sessions', '--proj--');
        const rawLines = makeSessionLogLines('q-raw');
        const rawGood = Buffer.from(rawLines.slice(0, 3).join('\n'), 'utf8');
        await fs.mkdir(path.join(sessDir, 'raw-q'), { recursive: true });
        await fs.writeFile(path.join(sessDir, 'raw-q', 'session.jsonl'), rawGood);
        // 先备一份含健康副本的归档，作为后续 doctor 定点修复的来源
        await mock24.handler('');
        const goodBk = (await listArchives(env24.root))[0];
        await fs.writeFile(
          path.join(sessDir, 'raw-q', 'session.jsonl'),
          [rawLines[0], JSON.stringify({ type: 'user/message', seq: 0 }), JSON.stringify({ type: 'user/message', seq: 9 })].join('\n'),
        );
        const bkQ = await mock24.handler('');
        ok(bkQ.kind === 'success' && bkQ.text.includes('未入档'), `回执出现隔离警告: ${(bkQ.text.match(/⚠️[^\n]*/) || ['(无)']).join('')}`);
        const qArchive = (await listArchives(env24.root))[0];
        ok(!((await tarList(env24.root, qArchive)).some((e) => e.includes('raw-q/session.jsonl'))), '损坏会话文件不在归档内（目录壳可有）');
        const qMeta = JSON.parse(await fs.readFile(`${env24.root}/${qArchive}.meta.json`, 'utf8'));
        ok(Array.isArray(qMeta.quarantined) && qMeta.quarantined.some((p) => p.includes('raw-q')), 'meta.quarantined 记录隔离清单');
        const panelQ = mock24.services.find(s => s.name === 'backupPanel');
        const coverageQ = (await panelQ.status()).backups.find(b => b.name === qArchive);
        ok(coverageQ?.coverage === 'incomplete' && coverageQ.quarantinedCount === 1, '文件校验通过时，面板仍收到真实归档的会话隔离计数');
        const verifyQ = await panelQ.verify(qArchive);
        ok(verifyQ.ok && verifyQ.summary.includes('1 个损坏会话文件未入档'), '校验归档不再把缺少会话的归档称为完整');
        const preQ = await mock24.handler(`restore ${qArchive.replace('.tar.gz', '')} --dry-run`);
        ok(preQ.kind === 'success' && preQ.text.includes('体检隔离'), '恢复预检提示隔离文件');
        const repQ = await mock24.tool().execute({ mode: 'doctor', selector: goodBk.replace('.tar.gz', ''), repair: true }, {});
        ok(repQ.ok === true && repQ.repaired.length === 1, `doctor 从更早归档定点修复: ${repQ.summary.split('\n')[0]}`);

        // ---- B3 分级轮换：keep=1 之外，日级保 7 天、周级再保 4 周，其余删除 ----
        // 伪造旧归档（日期在名字里；内容复制现有归档，sha 边车同步复制仍有效）
        const srcArc = path.join(env24.root, qArchive);
        const fakeDays = [1, 2, 3, 4, 5, 6, 7, 30, 30, 37, 44, 51, 58];
        for (let i = 0; i < fakeDays.length; i += 1) {
          const dte = new Date(Date.now() - fakeDays[i] * 86400000);
          const name = `dsh-${dte.getFullYear()}${pad24(dte.getMonth() + 1)}${pad24(dte.getDate())}-${pad24(i % 24)}${pad24((i * 7) % 60)}${pad24((i * 13) % 60)}${pad24(i, 3)}.tar.gz`;
          for (const suf of ['', '.sha256', '.meta.json']) {
            await fs.copyFile(`${srcArc}${suf}`, `${env24.root}/${name}${suf}`);
          }
        }
        const bkT = await mock24.handler('--keep 1');
        ok(bkT.kind === 'success', `keep=1 备份成功: ${bkT.kind === 'success' ? '' : bkT.text}`);
        const afterNames = await listArchives(env24.root);
        const keptDays = new Set(afterNames.map((n) => { const m = /^dsh-(\d{4})(\d{2})(\d{2})-/.exec(n); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; }));
        for (let dd = 1; dd <= 7; dd += 1) {
          ok(keptDays.has(dayStr(new Date(Date.now() - dd * 86400000))), `D-${dd} 的每日首份被分级保留`);
        }
        for (const dd of [30, 37, 44, 51]) {
          ok(keptDays.has(dayStr(new Date(Date.now() - dd * 86400000))), `D-${dd}（周级）被保留`);
        }
        ok(!keptDays.has(dayStr(new Date(Date.now() - 58 * 86400000))), 'D-58 超出周级预算被删除');
        const d30Count = afterNames.filter((n) => n.includes(`-${dayStr(new Date(Date.now() - 30 * 86400000)).split('-').join('')}`)).length;
        ok(d30Count === 1, `同日冗余只留首份（D-30 留 ${d30Count} 份）`);
      } finally {
        await fs.rm(env24.dir, { recursive: true, force: true });
      }
    }

    console.log('25) 分类型备份（--types 子集 + dsh-t- 前缀 + 凭据明文 + 独立轮换）');
    {
      const tdir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-typed-'));
      const thome = path.join(tdir, 'home');
      const troot = `${thome}/Desktop/DSH Backups`;
      const tdsh = path.join(thome, '.dsh');
      await fs.mkdir(path.join(tdsh, 'skills'), { recursive: true });
      await fs.mkdir(path.join(tdsh, 'sessions'), { recursive: true });
      await fs.mkdir(path.join(tdsh, 'profiles', 'web'), { recursive: true });
      await fs.mkdir(path.join(tdsh, 'node_modules', 'x'), { recursive: true });
      await fs.writeFile(path.join(tdsh, 'skills', 'a.md'), 'skill-a');
      await fs.writeFile(path.join(tdsh, 'sessions', 's.log'), 'sess');
      await fs.writeFile(path.join(tdsh, 'settings.yaml'), 'k: v');
      await fs.writeFile(path.join(tdsh, '.credentials.yaml'), 'api-key: secret');
      await fs.writeFile(path.join(tdsh, 'cordis.patch.yml'), 'plugins: [mcp]');
      await fs.writeFile(path.join(tdsh, 'profiles', 'web', 'cordis.yml'), 'mcp: yes');
      await fs.writeFile(path.join(tdsh, 'profiles', 'web', 'package.json'), '{}');
      await fs.writeFile(path.join(tdsh, 'node_modules', 'x', 'j.js'), 'junk');
      try {
        const tmock = makeCtx({ home: thome, dsh: tdsh });
        plugin(tmock.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const trun = tmock.handler;
        const typedNames = async () => (await fs.readdir(troot)).filter((n) => n.startsWith('dsh-t-') && n.endsWith('.tar.gz')).sort();
        const fullNames = async () => (await fs.readdir(troot)).filter((n) => n.startsWith('dsh-') && !n.startsWith('dsh-t-') && !n.startsWith('dsh-pre-') && n.endsWith('.tar.gz')).sort();

        // skills 单类型：dsh-t- 前缀、只含 skills 子树
        const ts1 = await trun('--types skills');
        ok(ts1.kind === 'success', `--types skills 备份成功: ${ts1.text?.split('\n')[0] ?? ts1.text}`);
        const s1 = (await typedNames())[0];
        ok(Boolean(s1) && s1.startsWith('dsh-t-'), `类型归档用 dsh-t- 前缀（实际 ${s1}）`);
        const e1 = await tarList(troot, s1);
        ok(e1.some((e) => e.includes('skills/a.md')), 'skills 归档含 skills/a.md');
        ok(!e1.some((e) => e.includes('settings.yaml') || e.includes('.credentials.yaml') || e.includes('node_modules') || e.includes('sessions')), 'skills 归档只含 skills 子树');
        const m1 = JSON.parse(await fs.readFile(`${troot}/${s1}.meta.json`, 'utf8'));
        ok(Array.isArray(m1.types) && m1.types.length === 1 && m1.types[0] === 'skills' && m1.hasCredentials === false, 'meta.types=[skills], hasCredentials=false');

        // credentials 类型：凭据明文进归档（反转脱敏）
        const ts2 = await trun('--only credentials');
        ok(ts2.kind === 'success', `--only credentials 备份成功: ${ts2.text?.split('\n')[0] ?? ts2.text}`);
        const s2 = (await typedNames()).find((n) => n !== s1);
        const e2 = await tarList(troot, s2);
        ok(e2.some((e) => e.includes('.credentials.yaml')), 'credentials 归档含明文凭据文件');
        const credBody = await new Promise((resolve) => {
          const c = spawn('tar', ['-xzf', s2, '-O', '.dsh/.credentials.yaml'], { cwd: troot, stdio: ['ignore', 'pipe', 'ignore'] });
          let b = ''; c.stdout.on('data', (d) => { b += d; }); c.on('close', () => resolve(b));
        });
        ok(credBody === 'api-key: secret', `凭据明文进归档（实际: ${JSON.stringify(credBody)}`);
        const m2 = JSON.parse(await fs.readFile(`${troot}/${s2}.meta.json`, 'utf8'));
        ok(m2.hasCredentials === true, 'credentials 归档 hasCredentials=true（githubSync 据此跳过上云）');

        // mcp 类型：glob 展开承载文件
        const ts3 = await trun('--types mcp');
        ok(ts3.kind === 'success', `--types mcp 备份成功`);
        const s3 = (await typedNames()).find((n) => n !== s1 && n !== s2);
        const e3 = await tarList(troot, s3);
        ok(e3.some((e) => e.includes('cordis.patch.yml')) && e3.some((e) => e.includes('profiles/web/cordis.yml')), 'mcp 归档含家级 cordis.patch.yml 与 profiles/web/cordis.yml（glob 展开）');

        // listBackups 不含 dsh-t-（旧版/全量视角不可见——安全降级）
        const listR = await trun('list');
        ok(!listR.text.includes('dsh-t-'), `list 不显示类型归档（旧版不可见不误删）: ${listR.text.split('\n').slice(0, 2).join(' | ')}`);

        // 全量备份仍正常（dsh- 前缀，与 dsh-t- 分桶；凭据脱敏不含明文）
        const ts4 = await trun('');
        ok(ts4.kind === 'success', `全量备份仍成功`);
        const f4 = (await fullNames())[0];
        ok(Boolean(f4), `全量归档独立于类型归档（dsh- 前缀分桶）`);
        const e4 = await tarList(troot, f4);
        ok(e4.some((e) => e.includes('settings.yaml')) && e4.some((e) => e.includes('skills/a.md')) && e4.some((e) => e.includes('sessions/s.log')), '全量归档含全部内容');
        ok(!e4.some((e) => e.includes('.credentials.yaml')), '全量归档脱敏不含凭据明文（向后兼容现有行为）');
        const m4 = JSON.parse(await fs.readFile(`${troot}/${f4}.meta.json`, 'utf8'));
        ok(!('types' in m4), '全量归档 meta 无 types 字段（旧归档向后兼容）');
      } finally {
        await fs.rm(tdir, { recursive: true, force: true });
      }
    }

    console.log('26) 分类型恢复（merge：只恢复选中类型，其他类型不动 + 留档回滚）');
    {
      const mdir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-merge-'));
      const mhome = path.join(mdir, 'home');
      const mroot = `${mhome}/Desktop/DSH Backups`;
      const mdsh = path.join(mhome, '.dsh');
      await fs.mkdir(path.join(mdsh, 'skills'), { recursive: true });
      await fs.mkdir(path.join(mdsh, 'sessions'), { recursive: true });
      await fs.writeFile(path.join(mdsh, 'skills', 'a.md'), 'ORIG-skill');
      await fs.writeFile(path.join(mdsh, 'sessions', 's.log'), 'ORIG-sess');
      await fs.writeFile(path.join(mdsh, 'settings.yaml'), 'k: orig');
      try {
        const mmock = makeCtx({ home: mhome, dsh: mdsh });
        plugin(mmock.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const mrun = mmock.handler;
        await mrun('');
        const fullAr = (await fs.readdir(mroot)).find((n) => n.startsWith('dsh-') && !n.startsWith('dsh-t-') && !n.startsWith('dsh-pre-') && n.endsWith('.tar.gz'));
        // 篡改：skills 改、sessions 删、settings 改
        await fs.writeFile(path.join(mdsh, 'skills', 'a.md'), 'TAMPERED');
        await fs.rm(path.join(mdsh, 'sessions', 's.log'));
        await fs.writeFile(path.join(mdsh, 'settings.yaml'), 'k: tampered');
        // dry-run 预览 merge skills
        const dr = await mrun(`restore ${fullAr} --types skills --dry-run`);
        ok(dr.kind === 'success' && dr.text.includes('分类型恢复预览'), `merge dry-run 预览: ${dr.kind === 'success' ? dr.text.split('\n')[0] : dr.text}`);
        ok(dr.text.includes('覆盖现有 1 个'), `预览提示将覆盖 skills/a.md: ${dr.text.split('\n').find((l) => l.includes('覆盖')) ?? ''}`);
        // 真实 merge skills
        const rr = await mrun(`restore ${fullAr} --types skills`);
        ok(rr.kind === 'success' && rr.text.includes('分类型恢复完成'), `merge 成功: ${rr.kind === 'success' ? rr.text.split('\n')[0] : rr.text}`);
        // skills 恢复为归档内容（merge 命中）
        ok(await fs.readFile(path.join(mdsh, 'skills', 'a.md'), 'utf8') === 'ORIG-skill', 'skills/a.md 恢复为归档内容');
        // 其他类型不被触碰：sessions 仍删除、settings 仍篡改值
        ok(await fs.stat(path.join(mdsh, 'sessions', 's.log')).then(() => false, () => true), 'sessions/s.log 未被 merge 触碰（仍删除）');
        ok(await fs.readFile(path.join(mdsh, 'settings.yaml'), 'utf8') === 'k: tampered', 'settings.yaml 未被 merge 触碰（仍篡改值）');
        // 留档：被覆盖的 skills/a.md 留了 .pre-merge-*（内容是覆盖前的 TAMPERED）
        const skillDir = await fs.readdir(path.join(mdsh, 'skills'));
        const keep = skillDir.find((n) => n.startsWith('a.md.pre-merge-'));
        ok(Boolean(keep), '覆盖前留档 .pre-merge-* 存在');
        if (keep) ok(await fs.readFile(path.join(mdsh, 'skills', keep), 'utf8') === 'TAMPERED', '留档内容是覆盖前的篡改值');
      } finally {
        await fs.rm(mdir, { recursive: true, force: true });
      }
    }

    console.log('27) 迁移预检（migrate-check：v0 拒绝规则 / v2 白名单 / 文件名代际 / 凭据哨兵）');
    {
      const gdir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-migrate-'));
      const ghome = path.join(gdir, 'home');
      const groot = `${ghome}/Desktop/DSH Backups`;
      const gdsh = path.join(ghome, '.dsh');
      await fs.mkdir(path.join(gdsh, 'sessions', '--proj--'), { recursive: true });
      try {
        const gmock = makeCtx({ home: ghome, dsh: gdsh });
        plugin(gmock.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const sessDir = path.join(gdsh, 'sessions', '--proj--');
        const zc = typeof zlib.zstdCompressSync === 'function' ? (t) => zlib.zstdCompressSync(t) : () => Buffer.from('placeholder');
        const hdr = (v, id) => JSON.stringify({ type: 'session', version: v, id, createdAt: 1724544000000, delegationDepth: 0 });
        const ev = (seq, type, data) => JSON.stringify({ type, seq, time: 1000, ...(data ? { data } : {}) });
        const writeLog = async (dirName, fileName, lines) => {
          await fs.mkdir(path.join(sessDir, dirName), { recursive: true });
          const body = lines.map((l) => `${l}\n`).join('');
          await fs.writeFile(path.join(sessDir, dirName, fileName), fileName.endsWith('.zstd') ? zc(body) : Buffer.from(body, 'utf8'));
        };
        // ① v0 + descriptor version:2（#6297/#6045 主症状）
        await writeLog('mig-desc2', 'session.jsonl.zstd', [hdr(0, 's-desc2'), ev(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } }), ev(1, 'subagent/descriptor', { version: 2 })]);
        // ② v0 + permission/preset 混入 origin（#6297 主症状 B）
        await writeLog('mig-perm', 'session.jsonl', [hdr(0, 's-perm'), ev(0, 'permission/preset', { preset: 'std', origin: 'user' })]);
        // ③ v2 + 社区插件自定义 source kind（#6355）
        await writeLog('mig-kind', 'session.v2.jsonl.zstd', [hdr(2, 's-kind'), ev(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'at-file-mention' } })]);
        // ④ v2 + v3 保留 PTC 标签
        await writeLog('mig-ptc', 'session.v2.jsonl', [hdr(2, 's-ptc'), ev(0, 'tool/code-dispatch', {})]);
        // ⑤ 文件名代际与 header 不一致
        await writeLog('mig-name', 'session.v1.jsonl.zstd', [hdr(0, 's-name'), ev(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } })]);
        // ⑥⑦ 健康对照：旧代（migratable）与当前代（ok）
        await writeLog('mig-old', 'session.jsonl', [hdr(0, 's-old'), ev(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } })]);
        await writeLog('mig-v3', 'session.v3.jsonl', [hdr(3, 's-v3'), ev(0, 'user/message', { id: 'm0', role: 'user', content: [], source: { kind: 'user' } })]);
        // ⑧ 凭据扁平布局（哨兵应存底）
        await fs.writeFile(path.join(gdsh, '.credentials.yaml'), 'DEEPSEEK_KEY: sk-xxx\n');
        const mc = await gmock.tool().execute({ mode: 'migrate' }, {});
        // 无 zstd 运行时（Node <22.15/23.8，如 CI 的 20 矩阵）：三个 .zstd 样本
        // 按设计走 skipped——期望值按运行时能力分支
        const hasZstd = typeof zlib.zstdCompressSync === 'function';
        // #113 后：mig-kind（未知 source.kind）不再计入"打不开"，转为提示
        const expFail = hasZstd ? 4 : 2;
        const expSkip = hasZstd ? 0 : 3;
        ok(mc.scanned === 7, `迁移预检扫到 7 个会话日志（实际 ${mc.scanned} :: ${String(mc.summary).slice(0, 200)}）`);
        ok(mc.failCount === expFail && mc.skippedCount === expSkip, `静态拒绝 ${expFail} 个 + skipped ${expSkip} 个（实际 fail=${mc.failCount} skip=${mc.skippedCount}）`);
        const byDir = Object.fromEntries(mc.sessions.map((s) => [s.path.split('/').slice(-2)[0], s]));
        if (hasZstd) {
          ok(byDir['mig-desc2']?.findings.some((f) => f.rule === 'descriptor-version'), 'v0 descriptor version:2 被检出（#6297/#6045）');
          // #113：未知 kind 只提示、不判"打不开"——它是开放集合（可合并扩展的联合类型），
          // 硬编码清单天生补不全；旧行为在真机上把 81/82 份健康日志错误判为不可打开。
          ok(byDir['mig-kind']?.warnings?.some((w) => w.rule === 'unknown-source-kind'), '未知 source.kind 记入 warnings（提示，不判打不开）');
          ok(byDir['mig-kind']?.verdict !== 'fail', `带未知 kind 的日志不被判"打不开"（实际 ${byDir['mig-kind']?.verdict}）`);
          ok(byDir['mig-name']?.findings.some((f) => f.rule === 'name-version-mismatch'), '文件名代际不一致被检出');
        }
        ok(byDir['mig-perm']?.findings.some((f) => f.rule === 'permission-preset-members'), 'v0 permission/preset origin 被检出（#6297）');
        ok(byDir['mig-ptc']?.findings.some((f) => f.rule === 'ptc-reserved-v2'), 'v2 保留 PTC 标签被检出');
        // 工具面只回 fail 项；健康项由计数判定（校准代已是 v4，#117）：
        // zstd 可用 7 = 4 fail + 3 migratable（mig-kind/mig-old/mig-v3）+ 0 ok
        // 不可用   7 = 2 fail + 2 migratable（mig-old/mig-v3）+ 3 skipped
        const expMigratable = hasZstd ? 3 : 2;
        ok(mc.migratableCount === expMigratable && mc.scanned === 7, `健康旧代判 migratable（${mc.migratableCount}）、当前代判 ok（计数闭合）`);
        ok((mc.warningCount ?? 0) >= 0, `预检摘要带提示计数（warningCount=${mc.warningCount}）`);
        ok(mc.env.hardlink === true, '硬链接探测通过');
        ok(mc.env.credentialsFlat === true, '扁平凭据布局被识别');
        const presDir = path.join(groot, 'vault', 'preserved');
        ok((await fs.readdir(presDir).catch(() => [])).length === 1, '凭据哨兵已存底 vault/preserved');
        ok(mc.summary.includes('静态规则'), '摘要如实标注静态规则覆盖边界');
        const chat = await gmock.handler('migrate-check');
        ok(chat.kind === 'error' && chat.text.includes('打不开'), '聊天 migrate-check 对有问题的库报 error 档');
      } finally {
        await fs.rm(gdir, { recursive: true, force: true });
      }
    }
    // doctor 行级 SessionHeader 校验对齐宿主 isHeaderLine（0.1.2-rc.1 严格超集）：
    // 八种坏 header 形态各一例 + 一例健康对照，全走多帧 zstd 容器。
    console.log('21) doctor：SessionHeader 形态负样本（对齐宿主 isHeaderLine）');
    {
      const envH = await mkTmpHome();
      try {
        const mockH = makeCtx({ home: envH.home, dsh: envH.dsh });
        plugin(mockH.ctx, {});
        const sessDir = path.join(envH.dsh, 'sessions', '--hdr--');
        const { zstdCompressSync: zC } = await import('node:zlib');
        const zstdOk = typeof zC === 'function';
        const goodHeader = JSON.stringify({ type: 'session', version: 0, id: 'hdr-good', createdAt: 1724544000000, delegationDepth: 0 });
        const badHeaders = [
          ['hdr-missing-type', JSON.stringify({ version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0 })],
          ['hdr-no-id', JSON.stringify({ type: 'session', version: 0, createdAt: 1724544000000, delegationDepth: 0 })],
          ['hdr-int-agentPreset', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0, agentPreset: 42 })],
          ['hdr-wrong-type', JSON.stringify({ type: 'foo', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0 })],
          ['hdr-no-version', JSON.stringify({ type: 'session', id: 'x', createdAt: 1724544000000, delegationDepth: 0 })],
          ['hdr-string-createdAt', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: '2026-08-25T00:00:00.000Z', delegationDepth: 0 })],
          ['hdr-neg-depth', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: -1 })],
          ['hdr-retired', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0, sandboxMode: true })],
          ['hdr-bad-origin', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0, origin: 'other' })],
          ['hdr-float-seedLength', JSON.stringify({ type: 'session', version: 0, id: 'x', createdAt: 1724544000000, delegationDepth: 0, seedLength: 1.5 })],
          ['hdr-no-createdAt', JSON.stringify({ type: 'session', version: 0, id: 'x', delegationDepth: 0 })],
        ];
        const evLine = JSON.stringify({ type: 'user/message', seq: 0 });
        const build = (hdr) => zstdOk
          ? Buffer.concat([zC(`${hdr}\n`), zC(`${evLine}\n`)])
          : Buffer.from(`placeholder-${hdr.slice(0, 8)}`);
        // 先把所有 9 个目录都写成健康内容并备份——归档持健康副本，供 doctor --repair 还原
        for (const [dirName] of [['hdr-good', goodHeader], ...badHeaders]) {
          await fs.mkdir(path.join(sessDir, dirName), { recursive: true });
          await fs.writeFile(path.join(sessDir, dirName, 'session.jsonl.zstd'), build(goodHeader));
        }
        ok((await mockH.tool().execute({ mode: 'backup' }, {})).ok === true, 'header 形态场景备份成功');
        // 备份后再覆盖 8 个坏 header 现场（健康对照 hdr-good 不动）
        for (const [dirName, hdr] of badHeaders) {
          await fs.writeFile(path.join(sessDir, dirName, 'session.jsonl.zstd'), build(hdr));
        }

        const scan = await mockH.tool().execute({ mode: 'doctor' }, {});
        const dump = scan.corrupt.map((c) => `${c.path} ← ${c.reason}`).join(' | ');
        if (zstdOk) {
          ok(scan.ok === false && scan.corruptCount === 11, `扫描检出 11 个坏 header（实际 ${scan.corruptCount}）: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-wrong-type') && c.reason.includes('type')), `wrong-type 检出: ${dump}`)
          ok(scan.corrupt.some((c) => c.path.includes('hdr-missing-type') && c.reason.includes('type')), `缺 type 字段不崩溃且检出（snippet undefined 回归锁）: ${dump}`)
          ok(scan.corrupt.some((c) => c.path.includes('hdr-no-id') && c.reason.includes('id')), `缺 id 检出（review P2 补盲）: ${dump}`)
          ok(scan.corrupt.some((c) => c.path.includes('hdr-int-agentPreset') && c.reason.includes('agentPreset')), `非字符串 agentPreset 检出（review P2 补盲）: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-no-version') && c.reason.includes('version')), `缺 version 检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-string-createdAt') && c.reason.includes('createdAt')), `字符串 createdAt 检出（旧 bug 形态）: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-neg-depth') && c.reason.includes('delegationDepth')), `负 delegationDepth 检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-retired') && c.reason.includes('退役')), `退役字段 sandboxMode 检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-bad-origin') && c.reason.includes('origin')), `坏 origin 检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-float-seedLength') && c.reason.includes('seedLength')), `非整数 seedLength 检出: ${dump}`);
          ok(scan.corrupt.some((c) => c.path.includes('hdr-no-createdAt') && c.reason.includes('createdAt')), `缺 createdAt 检出: ${dump}`);
          ok(!scan.corrupt.some((c) => c.path.includes('hdr-good')), `健康 header 零误报: ${dump}`);
        } else {
          ok(scan.skippedCount === 12, `无 zstd 运行时：12 个 .zstd 全部 skipped（实际 ${scan.skippedCount}）`);
        }

        const repairTargets = zstdOk ? badHeaders.map(([d]) => d) : [];
        const repair = await mockH.tool().execute({ mode: 'doctor', selector: 'latest', repair: true }, {});
        if (zstdOk) {
          ok(repair.ok === true && repair.repaired.length === 11, `定点修复 11 个坏 header（实际 ${repair.repaired.length}）`);
          for (const dirName of repairTargets) {
            ok(await fs.readFile(path.join(sessDir, dirName, 'session.jsonl.zstd')).then((b) => b.equals(build(goodHeader))), `${dirName} 已还原为健康 header`);
          }
        }
        const rescan = await mockH.tool().execute({ mode: 'doctor' }, {});
        ok(rescan.ok === true, `修复后复扫全绿${rescan.ok === false ? `: ${JSON.stringify(rescan.corrupt).slice(0, 160)}` : ''}`);
      } finally {
        await fs.rm(envH.dir, { recursive: true, force: true });
      }
    }

    console.log('28) #88 路径边界：盘符根 parent 退化 + DSH_HOME 尾斜杠');
    {
      // (a) 纯逻辑（与 smoke-settings 同款提取惯例）：镜像 paths() 的归一化
      // 与 base/parent/parentTar 求法，跨平台断言 Windows 盘符根等布局。
      const toFwd = (p) => (p.includes('\\') ? p.split('\\').join('/') : p);
      const normalize = (raw, home) => {
        const dshHomeRaw = raw || (home ? `${home}/.dsh` : undefined);
        return dshHomeRaw ? toFwd(dshHomeRaw).replace(/\/+$/, '') || '/' : undefined;
      };
      const split = (dshHome) => {
        const base = dshHome.split('/').pop();
        const parent = dshHome.slice(0, -(base.length + 1)) || '/';
        return { base, parent, parentTar: parent.endsWith('/') ? parent : `${parent}/` };
      };
      let s88 = split(normalize('D:\\dsh_data\\', 'C:/Users/Hyperos'));
      ok(s88.base === 'dsh_data' && s88.parent === 'D:' && s88.parentTar === 'D:/', `盘符根布局：parent 'D:' → parentTar 'D:/'（-C 可用）`);
      s88 = split(normalize('D:/dsh_data/', 'C:/Users/Hyperos'));
      ok(s88.base === 'dsh_data' && s88.parent === 'D:' && s88.parentTar === 'D:/', `DSH_HOME 尾斜杠归一化：base 不再变空串（实际 base='${s88.base}' parent='${s88.parent}'）`);
      s88 = split(normalize(undefined, '/home/u'));
      ok(s88.base === '.dsh' && s88.parent === '/home/u' && s88.parentTar === '/home/u/', 'POSIX 常规布局：parent 补斜杠不回归');
      s88 = split(normalize('/', 'C:/Users/Hyperos'));
      ok(s88.parent === '/' && s88.parentTar === '/', `DSH_HOME='/' 兜底保持根（parent='${s88.parent}'）`);

      // (b) e2e：DSH_HOME 带尾斜杠的真实备份。修复前 base='' → parent 退化为
      // 源目录本身、tar 位置参数成空串 → exit 1 / 0 字节坏包；修复后正常出档。
      const envE = await mkTmpHome();
      try {
        const mockE = makeCtx({ home: envE.home, dsh: envE.dsh, env: { DSH_HOME: `${envE.dsh}/` } });
        plugin(mockE.ctx, { destination: `~/Desktop/DSH Backups`, keep: 7 });
        const rE = await mockE.handler('');
        ok(rE.kind === 'success', `尾斜杠 DSH_HOME /backup 成功: ${rE.kind === 'success' ? rE.text.split('\n')[0] : rE.text}`);
        const archE = await listArchives(envE.root);
        ok(archE.length === 1, `生成 1 份归档（实际 ${archE.length}）`);
        if (archE.length) {
          const entriesE = await tarList(envE.root, archE[0]);
          ok(entriesE.some((e) => e.includes('settings.json')), '尾斜杠归档内容完整（含 settings.json）');
          ok(await fs.stat(`${envE.root}/${archE[0]}.sha256`).then(() => true, () => false), '尾斜杠备份 .sha256 边车存在');
        }
      } finally {
        await fs.rm(envE.dir, { recursive: true, force: true });
      }
    }

    console.log('29) 更新感知 + 一键更新（check-update / update）');
    {
      const realFetch = globalThis.fetch;
      const pkgMeta = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
      const env29 = await mkTmpHome();
      const logPath = path.join(env29.dir, 'dsh-argv.log');
      const mock29 = makeCtx({
        home: env29.home,
        dsh: env29.dsh,
        fake: { dsh: [process.execPath, path.join(REPO, 'scripts', 'fixtures', 'fake-dsh.mjs'), logPath] },
      });
      plugin(mock29.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
      const run29 = mock29.handler;
      try {
        // (a) 有新版：registry 返回 9.9.9 → 检查可见、一键更新走 dsh CLI、快照先留
        //     假 CLI 不会真的改 profile，故预写「pnpm 跑完后的」profile 版本用于读回核对。
        const profDir = path.join(env29.dsh, 'profiles', 'web', 'node_modules', pkgMeta.name);
        const writeInstalled = async (v) => {
          await fs.mkdir(profDir, { recursive: true });
          await fs.writeFile(path.join(profDir, 'package.json'), JSON.stringify({ name: pkgMeta.name, version: v }));
        };
        await writeInstalled('9.9.9');
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: '9.9.9' } }) });
        const c1 = await run29('check-update');
        ok(c1.kind === 'success' && c1.text.includes('9.9.9'), `check-update 发现新版本: ${c1.text.split('\n')[0]}`);
        const u1 = await run29('update');
        ok(u1.kind === 'success' && u1.text.includes('9.9.9') && u1.text.includes('快照') && u1.text.includes('重启'), `update 回执完整（版本+快照+重启）: ${u1.text.split('\n').join(' | ')}`);
        const snaps29 = await fs.readdir(env29.root).then((ns) => ns.filter((n) => n.startsWith('dsh-pre-upgrade-') && n.endsWith('.tar.gz')));
        ok(snaps29.length === 1, `更新前快照已生成（实际 ${snaps29.length} 份）`);
        const argvLog = (await fs.readFile(logPath, 'utf8')).trim();
        ok(argvLog === JSON.stringify(['plugin', '--profile', 'web', 'update', '--latest', pkgMeta.name]), `dsh CLI argv 带 --latest（pnpm update 默认只在声明范围内升级）: ${argvLog.slice(0, 90)}`);
        // (a2) 命令跑完但版本没动（profile 里锁着旧版 / pnpm 忽略 --latest）：读回核对必须如实报错，不许谎报「已更新到 9.9.9」
        await writeInstalled('1.0.0');
        const u1b = await run29('update');
        ok(u1b.kind === 'error' && u1b.text.includes('1.0.0') && u1b.text.includes('9.9.9') && u1b.text.includes('--latest'),
          `更新未生效时如实报错并给出手动命令: ${u1b.text.split('\n').join(' | ').slice(0, 140)}`);
        // (a3) 另一次执行返回 0，但该 profile 缺少已安装插件的 manifest。
        await fs.rm(path.join(profDir, 'package.json'));
        const unknown = await mock29.services.find(s => s.name === 'backupPanel').update();
        ok(unknown.ok === false && unknown.updated === false && unknown.current === null
          && unknown.latest === '9.9.9' && unknown.summary.includes('未能核实安装版本')
          && unknown.summary.includes('dsh-pre-upgrade-') && !unknown.summary.includes('已更新到'),
        `读不到实际版本时不把目标版本冒充结果，保留快照回执: ${unknown.summary.split('\n')[0]}`);
        // (b) 网络失败：check 与 update 都静默降级为可读错误，绝不抛异常阻断
        globalThis.fetch = async () => { throw new Error('ENOTFOUND registry.npmjs.org'); };
        const c2 = await run29('check-update');
        ok(c2.kind === 'error' && c2.text.includes('检查更新失败'), `离线时 check-update 降级为可读错误`);
        const u2 = await run29('update');
        ok(u2.kind === 'error' && u2.text.includes('手动执行') && u2.text.includes('dsh plugin'), `离线时 update 给出手动命令而非空错误`);
        // (c) 已是最新：registry 返回当前版本 → update 短路，不拍快照不动 dsh
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: pkgMeta.version } }) });
        const c3 = await run29('check-update');
        ok(c3.kind === 'success' && c3.text.includes('已是最新版本'), `已最新时提示正确`);
        const logBefore = (await fs.readFile(logPath, 'utf8')).trim();
        const u3 = await run29('update');
        const logAfter = (await fs.readFile(logPath, 'utf8')).trim();
        ok(u3.kind === 'success' && u3.text.includes('已是最新版本') && logBefore === logAfter, `已最新时 update 短路（不调 dsh）`);
        // (d) 版本倒挂不算更新：latest < current
        globalThis.fetch = async () => ({ ok: true, json: async () => ({ 'dist-tags': { latest: '0.0.1' } }) });
        const c4 = await run29('check-update');
        ok(c4.kind === 'success' && c4.text.includes('已是最新版本'), `版本倒挂不误报更新（0.0.1 < ${pkgMeta.version}）`);
      } finally {
        globalThis.fetch = realFetch;
        await fs.rm(env29.dir, { recursive: true, force: true });
      }
    }

    console.log('30) #103 启动重活断路：流式 sha256 + 启动宽限 + 尝试锚点冷却');
    {
      const env30 = await mkTmpHome();
      try {
        // ---- A. Windows 无 sha256sum/shasum → 流式哈希回退必须成功且值正确 ----
        const mockA = makeCtx({ home: env30.home, dsh: env30.dsh, missing: ['sha256sum', 'shasum'] });
        plugin(mockA.ctx, {});
        const rA = await mockA.handler('');
        ok(rA.kind === 'success', `无 sha256sum/shasum 时备份成功（回退路径）: ${String(rA.text).split('\n')[1] ?? ''}`);
        const [nameA] = await listArchives(env30.root);
        const sideA = nameA ? (await fs.readFile(`${env30.root}/${nameA}.sha256`, 'utf8')).trim().split(/\s+/)[0] : '';
        const realA = nameA ? createHash('sha256').update(await fs.readFile(`${env30.root}/${nameA}`)).digest('hex') : '';
        ok(!!sideA && sideA === realA, '回退产出的 sha256 与独立重算一致');
        const src30 = await fs.readFile(new URL('../lib/index.js', import.meta.url), 'utf8');
        ok(!src30.includes('MB 回退上限') && /createReadStream\(absPath/.test(src30), 'sha256 回退已改流式（无体积上限、不整包读入）');

        // ---- B. >256MB 归档：旧实现在此直接抛「超过 256MB 回退上限」（#103 的起点）----
        const bigDir = path.join(env30.dsh, 'data');
        await fs.mkdir(bigDir, { recursive: true });
        const chunk = randomBytes(8 * 1024 * 1024); // 高熵分块：gzip 压不动，归档确实 >256MB
        const fh = await fs.open(path.join(bigDir, 'big-blob.bin'), 'w');
        try {
          for (let i = 0; i < 34; i += 1) await fh.write(chunk);
        } finally {
          await fh.close();
        }
        const mockB = makeCtx({ home: env30.home, dsh: env30.dsh, missing: ['sha256sum', 'shasum'] });
        plugin(mockB.ctx, {});
        const rB = await mockB.handler('');
        ok(rB.kind === 'success', `>256MB 归档备份成功（旧实现抛上限错误）: ${String(rB.text).split('\n')[1] ?? ''}`);
        const [nameB] = await listArchives(env30.root);
        const sizeB = nameB ? (await fs.stat(`${env30.root}/${nameB}`)).size : 0;
        const sideB = nameB ? (await fs.readFile(`${env30.root}/${nameB}.sha256`, 'utf8')).trim().split(/\s+/)[0] : '';
        ok(sizeB > 256 * 1024 * 1024 && /^[0-9a-f]{64}$/.test(sideB), `归档 ${Math.round(sizeB / 1048576)}MB 也拿到了校验和`);
      } finally {
        await fs.rm(env30.dir, { recursive: true, force: true });
      }

      // ---- C/D/E：调度断路（磁盘锚点 / 启动宽限 / 失败冷却）----
      const seedEnv = await mkTmpHome();
      let seedTrain;
      try {
        const mockSeed = makeCtx({ home: seedEnv.home, dsh: seedEnv.dsh });
        plugin(mockSeed.ctx, {});
        await new Promise((r) => setTimeout(r, 300));
        try {
          seedTrain = JSON.parse(await fs.readFile(`${seedEnv.root}/auto.json`, 'utf8')).lastTrain;
        } catch { /* 未落盘：下面省略 lastTrain */ }
      } finally {
        await fs.rm(seedEnv.dir, { recursive: true, force: true });
      }
      const stale30 = new Date(Date.now() - 3 * 86400 * 1000).toISOString();
      const craftAuto = (extra = {}) => JSON.stringify({ hours: 2, lastAutoAt: stale30, github: {}, ...(seedTrain ? { lastTrain: seedTrain } : {}), ...extra });

      // C. 磁盘上躺着新鲜归档 → 不被过期的 lastAutoAt 拖去立刻重跑（#103 第二道断路）
      const envC = await mkTmpHome();
      try {
        await fs.mkdir(envC.root, { recursive: true });
        await fs.writeFile(`${envC.root}/dsh-20260101-000000000.tar.gz`, 'stub');
        await fs.writeFile(`${envC.root}/auto.json`, craftAuto());
        const mockC = makeCtx({ home: envC.home, dsh: envC.dsh });
        plugin(mockC.ctx, {});
        await new Promise((r) => setTimeout(r, 300));
        const jobC = mockC.timeouts.filter((t) => t.ms > 1000).pop();
        ok(jobC && jobC.ms > 90 * 60_000, `最新归档成为调度锚点，下次排在 ${Math.round((jobC?.ms ?? 0) / 60000)} 分钟后（非立即）`);
      } finally {
        await fs.rm(envC.dir, { recursive: true, force: true });
      }

      // D. 无锚点可依（归档被删/首启）→ 补跑落在启动宽限之后，且不存在 ms≤1s 的启动期调度
      const envD = await mkTmpHome();
      try {
        await fs.mkdir(envD.root, { recursive: true });
        await fs.writeFile(`${envD.root}/auto.json`, craftAuto());
        const mockD = makeCtx({ home: envD.home, dsh: envD.dsh });
        plugin(mockD.ctx, {});
        await new Promise((r) => setTimeout(r, 300));
        ok(mockD.timeouts.some((t) => t.ms === BOOT_GRACE_MS), `补跑被推到启动宽限（实际 ${mockD.timeouts.map((t) => t.ms).join(',')}）`);
        ok(!mockD.timeouts.some((t) => t.ms <= 1000), '不存在 ms≤1s 的启动期调度（旧版 #103 的即时重跑形态）');
        const graceD = mockD.timeouts.find((t) => t.ms === BOOT_GRACE_MS);
        await graceD.fn();
        const afterD = JSON.parse(await fs.readFile(`${envD.root}/auto.json`, 'utf8'));
        ok(typeof afterD.lastAutoAt === 'string' && Date.now() - Date.parse(afterD.lastAutoAt) < 60_000, '宽限放行后补跑完成并推进锚点');
        ok(typeof afterD.lastAutoAttemptAt === 'string' && afterD.lastAutoError === null, '起跑留痕落盘、成功即清失败原因');
        const nextD = mockD.timeouts.filter((t) => t.ms !== BOOT_GRACE_MS).pop();
        ok(nextD && nextD.ms > 90 * 60_000, `成功后按周期续排（${Math.round((nextD?.ms ?? 0) / 60000)} 分钟后）`);
      } finally {
        await fs.rm(envD.dir, { recursive: true, force: true });
      }

      // E. 备份失败（tar 缺失）→ 失败可见 + 跨重启冷却，不再「每次启动重跑」
      const envE = await mkTmpHome();
      try {
        await fs.mkdir(envE.root, { recursive: true });
        await fs.writeFile(`${envE.root}/auto.json`, craftAuto());
        const mockE = makeCtx({ home: envE.home, dsh: envE.dsh, missing: ['tar'] });
        plugin(mockE.ctx, {});
        await new Promise((r) => setTimeout(r, 300));
        await mockE.timeouts.find((t) => t.ms === BOOT_GRACE_MS).fn();
        const afterE = JSON.parse(await fs.readFile(`${envE.root}/auto.json`, 'utf8'));
        ok(typeof afterE.lastAutoAttemptAt === 'string', '失败也留下起跑锚点（跨重启断路的前提）');
        ok(afterE.lastAutoError && typeof afterE.lastAutoError.message === 'string', `失败原因已落盘: ${String(afterE.lastAutoError?.message).slice(0, 60)}`);
        const stE = await mockE.handler('auto status');
        ok(stE.kind === 'success' && stE.text.includes('上次自动备份未完成'), 'auto status 暴露上次失败（不再静默）');
        // 「重启」：新实例读得到尝试锚点 → 重活不得立刻重跑（旧版正是死在这里）
        const mockE2 = makeCtx({ home: envE.home, dsh: envE.dsh, missing: ['tar'] });
        plugin(mockE2.ctx, {});
        await new Promise((r) => setTimeout(r, 300));
        const jobE2 = mockE2.timeouts.filter((t) => t.ms > 1000).pop();
        ok(jobE2 && jobE2.ms >= 25 * 60_000, `上次尝试后冷却生效（重启后仍等 ${Math.round((jobE2?.ms ?? 0) / 60000)} 分钟）`);
        ok(!mockE2.timeouts.some((t) => t.ms <= 1000), '重启后无 ms≤1s 调度（#103 死循环已断）');
      } finally {
        await fs.rm(envE.dir, { recursive: true, force: true });
      }
    }

    console.log('31) 设置 seam 两代模型（0.1.7+ 的 Config/volatile 与显式降级）');
    {
      // A. 导出 Config：0.1.7+ 宿主从条目的 Config schema 派生设置表单，
      //    且只认标了 volatile 的字段（宿主 dsh-settings 的 volatileForm）。
      const mod = await import(new URL('../lib/index.js', import.meta.url).href);
      ok(mod.Config && typeof mod.Config.toJSON === 'function', '导出 Config 且可 toJSON（宿主取 schema 的判据）');
      const dict = mod.Config?.dict ?? {};
      ok(['destination', 'keep', 'exclude', 'redact', 'githubRepo', 'updateCheck'].every((k) => k in dict), `Config 覆盖全部设置字段: ${Object.keys(dict).join(', ')}`);
      const volatileCount = Object.values(dict).filter((f) => f?.meta?.volatile === true).length;
      // 本地 schemastery 3.18.1 无 .volatile()（老载体），宿主 3.18.4 有——
      // 有则必须全标（否则设置表单里字段会整体消失），无则原样返回不报错。
      ok(volatileCount === 0 || volatileCount === 6, `volatile 标注一致（本机 schemastery 支持时 ${volatileCount}/6）`);

      // B. 新宿主模型（无 register，descriptor 由条目派生）→ 设置路由照常工作
      const envNew = await mkTmpHome();
      try {
        const mockNew = makeCtx({ home: envNew.home, dsh: envNew.dsh, settingsMode: 'new' });
        plugin(mockNew.ctx, { destination: '~/Desktop/newhost-bk' });
        const route = mockNew.routes.find((r) => r.path === '/dsh-backup/settings');
        const mkRes = () => ({
          status: 200, headers: null, done: false, body: null,
          writeHead(s, h) { this.status = s; this.headers = h; },
          write(c) { this.body = Buffer.concat([this.body ?? Buffer.alloc(0), Buffer.from(c)]); return true; },
          end(b) { if (b !== undefined) this.body = Buffer.concat([this.body ?? Buffer.alloc(0), Buffer.from(b)]); this.done = true; },
        });
        const resNew = mkRes();
        await route.handler({ method: 'GET', url: '/dsh-backup/settings', headers: { host: '127.0.0.1:3081' } }, resNew);
        const gotNew = JSON.parse(resNew.body.toString('utf8'));
        ok(resNew.status === 200 && gotNew.unavailable === undefined && typeof gotNew.revision === 'number', `新模型下设置路由可用（无 register 也返回描述符；值由宿主从条目 Config 派生）: ${JSON.stringify(gotNew).slice(0, 90)}`);
      } finally {
        await rmTemp(envNew.dir);
      }

      // C. 宿主没能派生我们的条目（describe 为空）→ 显式降级，不再抛 TypeError
      const envEmpty = await mkTmpHome();
      try {
        const mockEmpty = makeCtx({ home: envEmpty.home, dsh: envEmpty.dsh, settingsMode: 'empty' });
        plugin(mockEmpty.ctx, { destination: '~/Desktop/empty-bk' });
        const route = mockEmpty.routes.find((r) => r.path === '/dsh-backup/settings');
        const mkRes = () => ({
          status: 200, headers: null, done: false, body: null,
          writeHead(s, h) { this.status = s; this.headers = h; },
          write(c) { this.body = Buffer.concat([this.body ?? Buffer.alloc(0), Buffer.from(c)]); return true; },
          end(b) { if (b !== undefined) this.body = Buffer.concat([this.body ?? Buffer.alloc(0), Buffer.from(b)]); this.done = true; },
        });
        const resEmpty = mkRes();
        await route.handler({ method: 'GET', url: '/dsh-backup/settings', headers: { host: '127.0.0.1:3081' } }, resEmpty);
        const gotEmpty = JSON.parse(resEmpty.body.toString('utf8'));
        ok(resEmpty.status === 200 && gotEmpty.unavailable === true && typeof gotEmpty.note === 'string', `命名空间缺失时显式降级（200 + unavailable）: ${(gotEmpty.note || '').slice(0, 40)}…`);
        ok(!/reading 'value'/.test(JSON.stringify(gotEmpty)), '降级响应不含原始 TypeError 文案');
        const rq = () => {
          const handlers = {};
          const req = {
            method: 'POST', url: '/dsh-backup/settings', headers: { host: '127.0.0.1:3081' },
            on(ev, cb) { handlers[ev] = cb; return req; }, once() { return req; }, destroy() {},
          };
          setTimeout(() => { handlers.data?.(Buffer.from('{"keep":5}')); handlers.end?.(); }, 0);
          return req;
        };
        const resPost = mkRes();
        await route.handler(rq(), resPost);
        const gotPost = JSON.parse(resPost.body.toString('utf8'));
        ok(resPost.status === 200 && gotPost.unavailable === true, `降级态下保存请求给出明确说明而非崩溃: HTTP ${resPost.status}`);
      } finally {
        await rmTemp(envEmpty.dir);
      }
    }

    console.log('32) #112 归档硬链接：放行归档内硬链接，仍拒绝逃逸目标');
    {
      // DSH 附件库用硬链接（attachments/v1/files ↔ file-objects），tar 把它记成
      // type 'h'。旧实现只放行 -/d，于是"插件自己写出的归档自己恢复不了"。
      const env32 = await mkTmpHome();
      try {
        // A. 真实链路：dshHome 里造一对硬链接 → 备份 → 恢复
        const linkDir = path.join(env32.dsh, 'attachments', 'v1', 'files', 'ab');
        const objDir = path.join(env32.dsh, 'attachments', 'v1', 'file-objects', 'ab');
        await fs.mkdir(linkDir, { recursive: true });
        await fs.mkdir(objDir, { recursive: true });
        const original = path.join(linkDir, 'report.pdf');
        await fs.writeFile(original, 'PDF-CONTENT-32');
        let hardlinkOk = true;
        try {
          await fs.link(original, path.join(objDir, 'ab'.repeat(32)));
        } catch {
          hardlinkOk = false; // 目标文件系统不支持硬链接（如部分容器卷）
        }
        const mock32 = makeCtx({ home: env32.home, dsh: env32.dsh });
        plugin(mock32.ctx, {});
        const rB = await mock32.handler('');
        ok(rB.kind === 'success', `含硬链接的目录备份成功（硬链接可用=${hardlinkOk}）`);
        // 确认归档里真有 'h' 条目（否则这条回归测不到东西）
        const arch = (await listArchives(env32.root))[0];
        const listing32 = await new Promise((resolve) => {
          const c = spawn('tar', ['-tvzf', arch], { cwd: env32.root, stdio: ['ignore', 'pipe', 'ignore'] });
          let buf = '';
          c.stdout.on('data', (d) => { buf += d; });
          c.on('close', () => resolve(buf));
        });
        const hardCount = listing32.split('\n').filter((l) => l.includes(' link to ')).length;
        ok(hardlinkOk ? hardCount >= 1 : true, `归档含硬链接条目 ${hardCount} 个（tar 记录形态 "link to"）`);
        // 恢复：旧实现在这里会因"不安全条目"整体拒绝
        await fs.rm(env32.dsh, { recursive: true, force: true });
        const rR = await mock32.handler('restore latest');
        ok(rR.kind === 'success', `含硬链接的归档可恢复: ${rR.kind === 'success' ? '' : String(rR.text).slice(0, 120)}`);
        ok(await fs.readFile(original, 'utf8').then((t) => t === 'PDF-CONTENT-32', () => false), '恢复后附件内容一致');
        if (hardlinkOk) {
          const nlink = await fs.stat(original).then((st) => st.nlink, () => 0);
          ok(nlink >= 2, `硬链接关系被 tar 还原（nlink=${nlink}）`);
        }
      } finally {
        await rmTemp(env32.dir);
      }

      // B. 恶意面：目标逃出备份根 → 仍整体拒绝
      const env32b = await mkTmpHome();
      try {
        await fs.mkdir(env32b.root, { recursive: true });
        const evil = makeTarGz([
          { name: '.dsh/attachments/evil', type: 'hardlink', linkName: '../../etc/passwd' },
        ]);
        await fs.writeFile(`${env32b.root}/dsh-0000hl-evil.tar.gz`, evil);
        await fs.writeFile(`${env32b.root}/dsh-0000hl-evil.tar.gz.sha256`, `${createHash('sha256').update(evil).digest('hex')}  dsh-0000hl-evil.tar.gz\n`);
        const mockE = makeCtx({ home: env32b.home, dsh: env32b.dsh });
        plugin(mockE.ctx, {});
        const rE = await mockE.handler('restore dsh-0000hl-evil');
        ok(rE.kind === 'error' && rE.text.includes('不安全条目'), `硬链接目标逃逸仍被拒: ${String(rE.text).replace(/\n/g, ' ').slice(0, 90)}`);
        // 合法侧：归档内硬链接不该被拒（同一构造器，仅目标不同）
        const good = makeTarGz([
          { name: '.dsh/a.txt', type: 'file', content: 'A' },
          { name: '.dsh/b.txt', type: 'hardlink', linkName: '.dsh/a.txt' },
        ]);
        await fs.writeFile(`${env32b.root}/dsh-0000hl-good.tar.gz`, good);
        await fs.writeFile(`${env32b.root}/dsh-0000hl-good.tar.gz.sha256`, `${createHash('sha256').update(good).digest('hex')}  dsh-0000hl-good.tar.gz\n`);
        const rG = await mockE.handler('restore dsh-0000hl-good');
        ok(rG.kind === 'success', `归档内硬链接被放行: ${rG.kind === 'success' ? '' : String(rG.text).slice(0, 90)}`);
      } finally {
        await rmTemp(env32b.dir);
      }
    }

    // #117：会话日志按「文件名代」（session[.vN].jsonl[.zstd]，宿主 sessionFormatLogFilename
    // 的形态）识别——写死 v0/v3 名字会让格式换代当天的机器**整体失明**：doctor 报"没找到
    // 会话日志"、迁移预检形同虚设（真机 22 份 v4 全看不见）。同时校准代推进到 v4，且
    // 「比校准代更新」只提示不判"打不开"（判据不得落在会滞后的表上，#113 同款纪律）。
    console.log('33) #117 新代会话日志（v4）：doctor/migrate 按文件名代识别，未知来源 kind 只提示');
    {
      const env33 = await mkTmpHome();
      try {
        const mock33 = makeCtx({ home: env33.home, dsh: env33.dsh });
        plugin(mock33.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const sessDir = path.join(env33.dsh, 'sessions', '--v4--');
        const hasZstd33 = typeof zlib.zstdCompressSync === 'function';
        const zc33 = hasZstd33 ? (t) => zlib.zstdCompressSync(t) : () => Buffer.from('placeholder');
        const hdr33 = (v, id) => JSON.stringify({ type: 'session', version: v, id, createdAt: 1724544000000, delegationDepth: 0 });
        const usr = (seq, kind) => JSON.stringify({ type: 'user/message', seq, time: 1000, data: { id: `m${seq}`, role: 'user', content: [], source: { kind } } });
        // zstd 侧逐行分帧（与宿主容器契约一致：首帧必须恰好一行 header）
        const writeLog33 = async (dirName, fileName, lines) => {
          await fs.mkdir(path.join(sessDir, dirName), { recursive: true });
          const buf = fileName.endsWith('.zstd')
            ? (hasZstd33 ? Buffer.concat(lines.map((l) => zc33(`${l}\n`))) : zc33('placeholder'))
            : Buffer.from(`${lines.join('\n')}\n`, 'utf8');
          await fs.writeFile(path.join(sessDir, dirName, fileName), buf);
        };
        // ① v4 健康（当前代）
        await writeLog33('v4-good', 'session.v4.jsonl', [hdr33(4, 'v4-good'), usr(0, 'runtime-context')]);
        // ② v3 旧代（校准代已是 v4 → 待迁移）
        await writeLog33('v3-old', 'session.v3.jsonl', [hdr33(3, 'v3-old'), usr(0, 'user')]);
        // ③ v4 + 已知名单外的来源 kind（社区插件自造）→ 提示，不判打不开
        await writeLog33('v4-kind', 'session.v4.jsonl', [hdr33(4, 'v4-kind'), usr(0, 'dsh-mnemon')]);
        // ④ 未来代 v5 → 提示（读不读得了由宿主决定，不替宿主判"打不开"）
        await writeLog33('v5-future', 'session.v5.jsonl', [hdr33(5, 'v5-future'), usr(0, 'user')]);
        // ⑤ 文件名代与 header 不一致（v4 名 + v3 header）→ 宿主按不一致直接拒载，判 fail
        await writeLog33('v4-mismatch', 'session.v4.jsonl', [hdr33(3, 'v4-mismatch'), usr(0, 'user')]);
        // ⑥ zstd 容器里的 v4（真机形态）
        await writeLog33('v4-zstd', 'session.v4.jsonl.zstd', [hdr33(4, 'v4-zstd'), usr(0, 'user')]);

        const doc33 = await mock33.tool().execute({ mode: 'doctor' }, {});
        ok(doc33.scanned === 6, `doctor 认出 6 份新老代会话日志（实际 ${doc33.scanned}）`);
        ok(!String(doc33.summary).includes('未找到任何会话日志'), `doctor 不再误报"未找到会话日志": ${String(doc33.summary).slice(0, 70)}`);
        ok(doc33.corruptCount === 0, `doctor 对新代无误报损坏（实际 ${doc33.corruptCount}）`);

        const mc33 = await mock33.tool().execute({ mode: 'migrate' }, {});
        ok(mc33.scanned === 6, `迁移预检扫到 6 份（实际 ${mc33.scanned}）`);
        const expSkip33 = hasZstd33 ? 0 : 1;
        ok(mc33.failCount === 1 && mc33.skippedCount === expSkip33 && mc33.migratableCount === 1,
          `仅"文件名与 header 不一致"判 fail：fail=${mc33.failCount}/migratable=${mc33.migratableCount}/skip=${mc33.skippedCount}`);
        ok(mc33.warningCount === 2, `两份带提示（未知 kind + 未来代）计入 warningCount（实际 ${mc33.warningCount}）`);
        const by33 = Object.fromEntries(mc33.sessions.map((s) => [s.path.split('/').slice(-2)[0], s]));
        ok(by33['v4-mismatch']?.findings.some((f) => f.rule === 'name-version-mismatch'), 'v4 文件名与 header 代不一致被检出');
        ok(by33['v4-kind']?.warnings?.some((w) => w.rule === 'unknown-source-kind'), 'v4 上未知来源 kind 记入提示（不判打不开）');
        ok(by33['v5-future']?.warnings?.some((w) => w.rule === 'newer-generation'), '更新代（v5）记入提示（不替宿主判"打不开"）');
        ok(!String(mc33.summary).includes('未找到'), '迁移预检不再"没找到会话日志"');
        ok(String(mc33.summary).includes('格式代校准到 v4'), '摘要标注格式代校准边界');
      } finally {
        await rmTemp(env33.dir);
      }
    }

    // #119：归档清单超过 collect 的 spill 上限时，宿主**丢弃 spill 文件**、只给 8 KB
    // 内存尾窗——旧实现把这段"断在文件名中间的碎片"当成不安全条目，**整包被拒绝恢复**
    // （备份成功、verify 报完整、面板正常列出，只在恢复时炸）；同一路径还会让藏在清单
    // 前段的越界条目**完全不被检查**。清单必须走原始流逐行校验（无上限）。
    console.log('34) #119 大清单归档：清单超 spill 上限也不得误拒，越界条目仍被拦');
    {
      const env34 = await mkTmpHome();
      try {
        const mock34 = makeCtx({ home: env34.home, dsh: env34.dsh });
        plugin(mock34.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const sha34 = (b) => createHash('sha256').update(b).digest('hex');
        await fs.mkdir(env34.root, { recursive: true }); // 备份目的地此时还没被创建过
        // 2 万个 ~90 字节名字的条目（模拟附件/内容寻址账本这类大树）→ 清单远超 1 MiB
        const many34 = [];
        for (let i = 0; i < 20000; i += 1) {
          many34.push({ name: `.dsh/aux/blob-${String(i).padStart(5, '0')}-${'a'.repeat(60)}.bin`, type: 'file', content: '' });
        }
        const big34 = makeTarGz(many34);
        await fs.writeFile(`${env34.root}/dsh-0000big.tar.gz`, big34);
        await fs.writeFile(`${env34.root}/dsh-0000big.tar.gz.sha256`, `${sha34(big34)}  dsh-0000big.tar.gz\n`);
        // 前置条件：清单确实超过 1 MiB，否则本条测试会静默失去意义
        const listing34 = spawnSync('tar', ['-tvzf', `${env34.root}/dsh-0000big.tar.gz`], { encoding: 'utf8', maxBuffer: 64 << 20 });
        ok((listing34.stdout || '').length > (1 << 20), `夹具清单超过 1 MiB（实际 ${(listing34.stdout || '').length} 字节）`);
        // ① 干净的大清单：dry-run 必须成功（旧实现：碎片误判 → 整包拒绝）
        const dry34 = await mock34.handler('restore dsh-0000big --dry-run');
        ok(dry34.kind === 'success', `大清单归档 dry-run 通过: ${String(dry34.text).replace(/\n/g, ' ').slice(0, 110)}`);
        // ② 越界条目放在清单最前段（超上限时它正落在"看不见"的一侧）：必须仍被拦
        const evil34 = makeTarGz([{ name: '../escape.txt', type: 'file', content: 'x' }, ...many34]);
        await fs.writeFile(`${env34.root}/dsh-0000evl.tar.gz`, evil34);
        await fs.writeFile(`${env34.root}/dsh-0000evl.tar.gz.sha256`, `${sha34(evil34)}  dsh-0000evl.tar.gz\n`);
        const bad34 = await mock34.handler('restore dsh-0000evl --dry-run');
        ok(bad34.kind === 'error' && String(bad34.text).includes('不安全条目') && String(bad34.text).includes('escape.txt'),
          `大清单前段的越界条目仍被按名拦下: ${String(bad34.text).replace(/\n/g, ' ').slice(0, 110)}`);
      } finally {
        await rmTemp(env34.dir);
      }
    }

    console.log('35) #126 跨机首恢复：备份目录只有分类型归档时，按名恢复不得抛「暂无备份」');
    {
      const dir35 = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-t-126-'));
      const home35 = path.join(dir35, 'home');
      const root35 = `${home35}/Desktop/DSH Backups`;
      const dsh35 = path.join(home35, '.dsh');
      await fs.mkdir(path.join(dsh35, 'skills'), { recursive: true });
      await fs.mkdir(path.join(dsh35, 'sessions'), { recursive: true });
      await fs.writeFile(path.join(dsh35, 'skills', 'a.md'), 'SKILL-v1');
      await fs.writeFile(path.join(dsh35, 'sessions', 's.log'), 'SESS-v1');
      try {
        const mock35 = makeCtx({ home: home35, dsh: dsh35 });
        plugin(mock35.ctx, { destination: '~/Desktop/DSH Backups', keep: 7 });
        const run35 = mock35.handler;
        // 只做一次分类型备份，然后**删掉所有全量归档**——复刻"新机首恢复：
        // 用户从另一台机器只拷来一份分类型归档"的现场。
        await run35('backup --types skills');
        for (const n of await fs.readdir(root35)) {
          if (n.startsWith('dsh-') && !n.startsWith('dsh-t-') && !n.startsWith('dsh-pre-') && n.endsWith('.tar.gz')) {
            await fs.rm(path.join(root35, n));
            await fs.rm(path.join(root35, `${n}.sha256`), { force: true });
            await fs.rm(path.join(root35, `${n}.meta.json`), { force: true });
          }
        }
        const typed35 = (await fs.readdir(root35)).find((n) => n.startsWith('dsh-t-') && n.endsWith('.tar.gz'));
        ok(Boolean(typed35), `分类型归档已生成: ${typed35 ?? '(无)'}`);
        const only35 = (await fs.readdir(root35)).filter((n) => n.endsWith('.tar.gz') && !n.startsWith('dsh-t-'));
        ok(only35.length === 0, `现场前提：目录内已无全量归档（全量 ${only35.length} 份）`);
        // 核心断言：按分类型归档名恢复不得报「暂无备份」
        const dr35 = await run35(`restore ${typed35} --types skills --dry-run`);
        ok(dr35.kind === 'success' && String(dr35.text).includes('分类型恢复预览'),
          `仅分类型归档时 dry-run 可用: ${dr35.kind}/${String(dr35.text).replace(/\n/g, ' ').slice(0, 90)}`);
        const rr35 = await run35(`restore ${typed35} --types skills`);
        ok(rr35.kind === 'success' && String(rr35.text).includes('分类型恢复完成'),
          `仅分类型归档时真实恢复可用: ${rr35.kind}/${String(rr35.text).replace(/\n/g, ' ').slice(0, 90)}`);
        ok(await fs.readFile(path.join(dsh35, 'skills', 'a.md'), 'utf8') === 'SKILL-v1', '跨机首恢复后 skills 内容正确');
        // 分类型归档不带 --types 时仍必须拒绝（整包恢复会丢其他类型）
        const guard35 = await run35(`restore ${typed35}`);
        ok(guard35.kind === 'error' && String(guard35.text).includes('分类型归档'),
          `无 --types 的整包恢复仍被拦截: ${String(guard35.text).replace(/\n/g, ' ').slice(0, 80)}`);
        // 面板路径（用户实际点击的入口，#126 截图即来自此处）：同一现场下
        // backupPanel.restore 也必须可用，而不是回一句「暂无备份」。
        const panel35 = mock35.services.find((s) => s.name === 'backupPanel');
        await fs.writeFile(path.join(dsh35, 'skills', 'a.md'), 'SKILL-drifted');
        const pDry35 = await panel35.restore(typed35, true, ['skills'], false);
        ok(pDry35.ok === true && pDry35.dryRun === true,
          `面板 restore dry-run 在仅分类型归档时可用: ok=${pDry35.ok} ${String(pDry35.summary ?? '').replace(/\n/g, ' ').slice(0, 80)}`);
        const pReal35 = await panel35.restore(typed35, false, ['skills'], false);
        ok(pReal35.ok === true && pReal35.dryRun === false && pReal35.merge === true,
          `面板 restore 真实恢复可用: ok=${pReal35.ok} merge=${pReal35.merge} ${String(pReal35.summary ?? '').replace(/\n/g, ' ').slice(0, 80)}`);
        ok(await fs.readFile(path.join(dsh35, 'skills', 'a.md'), 'utf8') === 'SKILL-v1', '面板恢复后 skills 内容正确');
        const pGuard35 = await panel35.restore(typed35, false, undefined, false);
        ok(pGuard35.ok === false && String(pGuard35.summary ?? '').includes('分类型归档'),
          `面板整包恢复仍被拦截: ok=${pGuard35.ok} ${String(pGuard35.summary ?? '').replace(/\n/g, ' ').slice(0, 80)}`);
      } finally {
        await rmTemp(dir35);
      }
    }

    console.log('36) 0.14.0 旧默认目录改名边界：基本改名 / 目标已存在 / rename 失败兜底 / 显式配置不动');
    // 36a 基本：未配置 destination → 旧默认目录同盘改名，内容原样保留（迁移矩阵第 1 行）
    {
      const env36 = await mkTmpHome();
      const legacy36 = `${env36.home}/Desktop/dsh-backups`;
      const target36 = `${env36.home}/Desktop/DSH Backups`;
      try {
        await fs.mkdir(legacy36, { recursive: true });
        await fs.writeFile(path.join(legacy36, 'sentinel.txt'), 'old-backup');
        const mock36 = makeCtx({ home: env36.home, dsh: env36.dsh });
        plugin(mock36.ctx, {});
        let moved = false;
        for (let i = 0; i < 100 && !moved; i += 1) {
          await new Promise((r) => setTimeout(r, 25));
          moved = await fs.stat(path.join(target36, 'sentinel.txt')).then(() => true, () => false);
        }
        ok(moved, '36a 从未配置过 destination 的用户：旧默认目录自动改名为 DSH Backups，内容原样保留');
        ok(await fs.stat(legacy36).then(() => false, () => true), '36a 旧目录不再存在（没有新旧两份并存）');
      } finally {
        await rmTemp(env36.dir);
      }
    }

    // 36b 目标已存在：新旧目录并存时不合并、不覆盖，继续用新目录，旧目录原样保留
    {
      const envB = await mkTmpHome();
      const legacyB = `${envB.home}/Desktop/dsh-backups`;
      const targetB = `${envB.home}/Desktop/DSH Backups`;
      try {
        await fs.mkdir(legacyB, { recursive: true });
        await fs.mkdir(targetB, { recursive: true });
        await fs.writeFile(path.join(legacyB, 'legacy.txt'), 'legacy');
        await fs.writeFile(path.join(targetB, 'new.txt'), 'new');
        const mockB = makeCtx({ home: envB.home, dsh: envB.dsh });
        plugin(mockB.ctx, {});
        await new Promise((r) => setTimeout(r, 300)); // 等迁移尝试落定（目标已存在 → 直接跳过）
        ok(await fs.stat(path.join(legacyB, 'legacy.txt')).then(() => true, () => false), '36b 旧目录原样保留（未改名）');
        ok(await fs.stat(path.join(targetB, 'new.txt')).then(() => true, () => false), '36b 新目录原样保留');
        ok(await fs.stat(path.join(targetB, 'legacy.txt')).then(() => false, () => true), '36b 旧目录内容未被合并进新目录（不静默合并）');
        const rB = await mockB.handler('');
        ok(rB.kind === 'success', '36b 目标已存在时备份仍成功');
        ok((await listArchives(targetB)).length === 1 && (await listArchives(legacyB)).length === 0, '36b 备份落进新目录（继续用新默认目录）');
      } finally {
        await rmTemp(envB.dir);
      }
    }

    // 36c rename 失败兜底：改名失败时 paths() 继续用旧目录，已有备份不"消失"。
    // 注入手段：把父目录（Desktop）改为只读 → rename 必然 EACCES。POSIX 专属，
    // Windows 无等价无副作用手段；且要求非 root 运行（root 无视权限位）。
    if (!IS_WIN) {
      const envC = await mkTmpHome();
      const legacyC = `${envC.home}/Desktop/dsh-backups`;
      const targetC = `${envC.home}/Desktop/DSH Backups`;
      const desktopC = `${envC.home}/Desktop`;
      try {
        await fs.mkdir(legacyC, { recursive: true });
        await fs.writeFile(path.join(legacyC, 'sentinel.txt'), 'legacy-kept');
        await fs.chmod(desktopC, 0o555); // 只读父目录 → rename 失败
        const mockC = makeCtx({ home: envC.home, dsh: envC.dsh });
        plugin(mockC.ctx, {});
        await new Promise((r) => setTimeout(r, 400)); // 等迁移尝试（失败）落定
        ok(await fs.stat(path.join(legacyC, 'sentinel.txt')).then(() => true, () => false), '36c rename 失败后旧目录仍在（内容未丢）');
        ok(await fs.stat(targetC).then(() => false, () => true), '36c 新目录未出现（改名确实失败）');
        const rC = await mockC.handler('');
        ok(rC.kind === 'success', '36c rename 失败后备份仍成功（兜底继续用旧目录）');
        ok((await listArchives(legacyC)).length === 1, '36c 备份落进旧目录');
        const panelC = mockC.services.find((s) => s.name === 'backupPanel');
        ok(panelC !== undefined, '36c backupPanel 服务已挂载');
        if (panelC) {
          const snapC = await panelC.status();
          ok(String(snapC.destination).includes('dsh-backups'), `36c status.destination 指向旧目录: ${snapC.destination}`);
        }
      } finally {
        await fs.chmod(desktopC, 0o755).catch(() => {});
        await rmTemp(envC.dir);
      }
    } else {
      console.log('  ⏭️  36c（rename 失败兜底）依赖 POSIX 只读父目录注入，Windows 跳过');
    }

    // 36d 显式配置过 destination：一律不碰旧默认目录，备份落进用户指定的目录
    {
      const envD = await mkTmpHome();
      const legacyD = `${envD.home}/Desktop/dsh-backups`;
      const targetD = `${envD.home}/Desktop/DSH Backups`;
      const customD = `${envD.home}/Desktop/custom-backups`;
      try {
        await fs.mkdir(legacyD, { recursive: true });
        await fs.writeFile(path.join(legacyD, 'sentinel.txt'), 'legacy-untouched');
        const mockD = makeCtx({ home: envD.home, dsh: envD.dsh });
        plugin(mockD.ctx, { destination: '~/Desktop/custom-backups' });
        await new Promise((r) => setTimeout(r, 300));
        ok(await fs.stat(path.join(legacyD, 'sentinel.txt')).then(() => true, () => false), '36d 旧默认目录未被改名');
        ok(await fs.stat(targetD).then(() => false, () => true), '36d 新默认目录未出现（显式配置不动）');
        const rD = await mockD.handler('');
        ok(rD.kind === 'success', '36d 显式 destination 备份成功');
        ok((await listArchives(customD)).length === 1, '36d 备份落进显式配置的目录');
        ok((await listArchives(legacyD)).length === 0, '36d 旧默认目录未写入任何归档');
      } finally {
        await rmTemp(envD.dir);
      }
    }

    console.log('37) 旧设置 redact:\'none\' 归一化为 off（凭据明文进归档，不回退）');
    {
      const env37 = await mkTmpHome();
      try {
        const mock37 = makeCtx({ home: env37.home, dsh: env37.dsh });
        plugin(mock37.ctx, { redact: 'none' });
        const r37 = await mock37.handler('');
        ok(r37.kind === 'success', `37 redact:'none' 配置下备份成功: ${r37.kind === 'success' ? '' : r37.text}`);
        const arch37 = (await listArchives(env37.root))[0];
        const entries37 = await tarList(env37.root, arch37);
        ok(entries37.some((e) => e.includes('.credentials.yaml')), "37 redact:'none' → 凭据明文进归档（等价 'off'）");
        ok(await fs.stat(`${env37.root}/${arch37}.redacted.json`).then(() => false, () => true), '37 未写 .redacted.json（无脱敏清单）');
        const meta37 = JSON.parse(await fs.readFile(`${env37.root}/${arch37}.meta.json`, 'utf8'));
        ok(meta37.redacted === 0, '37 meta.redacted=0');
      } finally {
        await rmTemp(env37.dir);
      }
    }

    console.log('38) 可选口令加密：list 显示 🔒 / verify 免口令 / restore 口令错误人话 / 密文·口令不落盘');
    {
      const env38 = await mkTmpHome();
      try {
        const mock38 = makeCtx({ home: env38.home, dsh: env38.dsh });
        plugin(mock38.ctx, {});
        const panel38 = mock38.services.find((s) => s.name === 'backupPanel');
        ok(panel38 !== undefined, '38 backupPanel 服务已挂载');

        // 38a 加密备份（口令只经面板 RPC 内存态传入）
        const rEnc = await panel38.backup(undefined, undefined, 's3cret');
        ok(rEnc.ok === true && rEnc.encrypted === true && typeof rEnc.path === 'string', '38 加密备份成功且 encrypted=true');
        const encName = String(rEnc.path).split('/').pop();
        ok(await fs.stat(`${env38.root}/${encName}.encrypted.json`).then(() => true, () => false), '38 .encrypted.json 边车存在');
        const meta38 = JSON.parse(await fs.readFile(`${env38.root}/${encName}.meta.json`, 'utf8'));
        ok(meta38.encrypted === true, '38 meta.encrypted=true');

        // 38a2 流式加密的原子性：无临时文件残留、边车长度与实际密文一致
        const rootFiles38 = await fs.readdir(env38.root);
        ok(!rootFiles38.some((n) => /\.enc-.*\.tmp$/.test(n)), '38 加密后无 .enc-*.tmp 残留（原子替换）');
        const encStat38 = await fs.stat(`${env38.root}/${encName}`);
        const sidecar38 = JSON.parse(await fs.readFile(`${env38.root}/${encName}.encrypted.json`, 'utf8'));
        ok(sidecar38.ciphertextSize === encStat38.size, `38 边车 ciphertextSize 与实际密文一致（${sidecar38.ciphertextSize}/${encStat38.size}）`);

        // 38b list 显示 encrypted/🔒
        const st38 = await panel38.status();
        ok(Array.isArray(st38.backups) && st38.backups.some((b) => b.name === encName && b.encrypted === true), '38 status.backups 标记 encrypted');
        const list38 = await mock38.handler('list');
        ok(list38.kind === 'success' && list38.text.includes('🔒') && list38.text.includes(encName), '38 /backup list 显示 🔒');

        // 38c verify 免口令（sha256 算的是密文，完整性校验不需要口令）
        const vv38 = await panel38.verify('all', undefined);
        ok(vv38.ok === true && Array.isArray(vv38.results) && vv38.results.length > 0 && vv38.results.every((r) => r.ok), '38 verify all 免口令通过');
        ok(String(vv38.summary).includes('解密参数格式有效；尚未验证口令'), '38 verify 区分密文/解密参数检查与口令认证');

        // 38d restore 口令错误 → 人话报错（不泄露 raw crypto 异常）
        const badR = await panel38.restore(undefined, false, undefined, undefined, 'wrong-pw');
        ok(badR.ok === false && String(badR.summary).includes('口令错误或归档已损坏'), `38 restore 口令错误给「口令错误或归档已损坏」: ${String(badR.summary).slice(0, 60)}`);
        ok(!/bad decrypt|EVP_|Unsupported state|node:internal/i.test(String(badR.summary)), '38 口令错误报错不含 raw crypto/stack 片段');
        const afterBad38 = await fs.readdir(env38.root);
        ok(!afterBad38.some((n) => /^\.decrypt-/.test(n)), '38 口令错误后无 .decrypt-* 半截明文残留');

        // 38g 大文件流式往返（6MB，多块）+ 认证失败不留半截明文
        const encMod38 = await import('../lib/encrypt.js');
        const bigPath = path.join(env38.root, 'big.bin');
        const bigCipher = path.join(env38.root, 'big.cipher.bin');
        const bigBack = path.join(env38.root, 'big-back.bin');
        const bigBad = path.join(env38.root, 'big-bad.bin');
        await fs.writeFile(bigPath, Buffer.alloc(6 * 1024 * 1024, 9));
        const encBig38 = await encMod38.encryptFile(bigPath, bigCipher, 'pw-big');
        ok(encBig38.ciphertextSize === 6 * 1024 * 1024, '38g 6MB 流式加密密文长度与明文一致');
        await encMod38.decryptFile(bigCipher, bigBack, encBig38.sidecar, 'pw-big');
        ok((await fs.readFile(bigBack)).equals(await fs.readFile(bigPath)), '38g 6MB 流式解密往返一致');
        let bigErr38 = null;
        try { await encMod38.decryptFile(bigCipher, bigBad, encBig38.sidecar, 'nope'); } catch (e) { bigErr38 = e; }
        ok(bigErr38 !== null && String(bigErr38.message).includes('口令错误或归档已损坏'), '38g 大文件口令错误给人话报错');
        ok(!(await fs.stat(bigBad).then(() => true, () => false)), '38g 大文件口令错误不留半截明文');

        // 38e restore 正确口令 → 解密恢复成功、内容一致
        const realR = await panel38.restore(encName, false, undefined, undefined, 's3cret');
        ok(realR.ok === true && realR.dryRun === false, '38 restore 正确口令真实恢复通过');
        ok(await fs.readFile(path.join(env38.dsh, 'settings.json'), 'utf8') === '{"a":1}', '38 正确口令解密后内容一致');

        // 38f 密文/口令不进日志、不进 settings.yaml / auto.json / 边车 / 归档
        const sidecarText = await fs.readFile(`${env38.root}/${encName}.encrypted.json`, 'utf8');
        ok(!sidecarText.includes('s3cret'), '38 口令不进 .encrypted.json 边车');
        const autoText = await fs.readFile(`${env38.root}/auto.json`, 'utf8').catch(() => '');
        ok(!autoText.includes('s3cret'), '38 口令不进 auto.json');
        const encBytes = await fs.readFile(`${env38.root}/${encName}`);
        ok(!encBytes.toString('latin1').includes('s3cret'), '38 口令不进归档密文');
        ok((await tarList(env38.root, encName)).length === 0, '38 归档是密文（tar 无法直接列出，密文覆盖 tar.gz 本体）');
        ok(!String(rEnc.summary).includes('s3cret') && !JSON.stringify(st38).includes('s3cret'), '38 备份回执与状态快照均不回显口令');
      } finally {
        await rmTemp(env38.dir);
      }
    }

    console.log('39) 导出/导入单文件 ZIP：export → importPreview 节段/冲突 → importApply keep/overwrite + 快照');
    {
      const env39 = await mkTmpHome();
      try {
        // 导出 ZIP 落进备份目录根：先确保目录存在（等价于真实链路里已做过一次备份）。
        // 否则 exportConfig 在目录缺失时对 .export-*.tmp.zip 的 createWriteStream 会
        // 抛未捕获 ENOENT——这是宿主的潜在边界（见回报给 lead 的说明），测试先按真实
        // 前置条件铺好目录，不掩盖该问题的同时让其余断言可跑。
        await fs.mkdir(env39.root, { recursive: true });
        const mock39 = makeCtx({ home: env39.home, dsh: env39.dsh });
        plugin(mock39.ctx, {});
        const panel39 = mock39.services.find((s) => s.name === 'backupPanel');
        ok(panel39 !== undefined, '39 backupPanel 服务已挂载');

        // 39a 导出（未加密，默认脱敏凭据）
        const exp = await panel39.exportConfig({});
        ok(exp.ok === true && exp.encrypted === false && typeof exp.path === 'string' && typeof exp.name === 'string', '39 导出成功（未加密）');
        ok(String(exp.name).startsWith('dsh-config-') && String(exp.name).endsWith('.zip'), `39 导出命名 dsh-config-*.zip: ${exp.name}`);
        ok(await fs.stat(exp.path).then(() => true, () => false), '39 导出 ZIP 落盘');
        ok(exp.manifest && exp.manifest.format === 'dsh-config-export' && Array.isArray(exp.manifest.sections), '39 manifest 格式正确并含节段');
        ok(Array.isArray(exp.redactedFiles) && exp.redactedFiles.includes('.credentials.yaml'), '39 默认脱敏 .credentials.yaml（不进 ZIP）');

        // 39b 导入预览（dry-run，只读）
        const prev = await panel39.importPreview({ sourcePath: exp.path });
        ok(prev.ok === true && prev.encrypted === false && Array.isArray(prev.sections) && prev.totalFiles > 0, `39 importPreview 出节段（${prev.totalFiles} 文件 / ${prev.sections?.length} 节段）`);
        ok(typeof prev.compatibility?.score === 'number' && prev.compatibility?.score > 0, '39 兼容性评分存在');
        ok(prev.sections.some((s) => s.key === 'settings') && prev.sections.some((s) => s.key === 'sessions'), '39 节段含 settings + sessions');

        // 39c 制造冲突：改 settings.json + 删 sessions/s1.log
        await fs.writeFile(path.join(env39.dsh, 'settings.json'), '{"a":2}');
        await fs.rm(path.join(env39.dsh, 'sessions', 's1.log'));
        const prevC = await panel39.importPreview({ sourcePath: exp.path });
        ok(Array.isArray(prevC.conflicts) && prevC.conflicts.some((c) => c.name === 'settings.json'), '39 importPreview 检出 settings.json 冲突');

        // 39d 导入应用：overwrite settings.json，重建已删除的 sessions/s1.log
        const ap = await panel39.importApply({ sourcePath: exp.path, decisions: { 'settings.json': 'overwrite' } });
        ok(ap.ok === true && ap.encrypted === false, '39 importApply 成功');
        ok(ap.applied >= 2 && ap.overwrote >= 1 && ap.skipped === 0, `39 importApply applied/overwrote/skipped 生效（applied=${ap.applied} overwrote=${ap.overwrote} skipped=${ap.skipped}）`);
        ok(await fs.readFile(path.join(env39.dsh, 'settings.json'), 'utf8') === '{"a":1}', '39 覆盖后 settings.json 恢复为导出内容');
        ok(await fs.readFile(path.join(env39.dsh, 'sessions', 's1.log'), 'utf8') === 'session one', '39 已删除的 sessions/s1.log 被重建');
        ok(typeof ap.snapshot === 'string' && ap.snapshot.startsWith('dsh-pre-import-'), `39 导入前自动快照生成: ${ap.snapshot}`);
        ok(!(await listArchives(env39.root)).some((n) => n.startsWith('dsh-pre-import-')), '39 导入前快照不进用户备份列表');

        // 39e 默认 keep：再次改动 settings.json，不带 overwrite 决策 → 跳过不覆盖
        await fs.writeFile(path.join(env39.dsh, 'settings.json'), '{"a":3}');
        const apKeep = await panel39.importApply({ sourcePath: exp.path, decisions: {} });
        ok(apKeep.ok === true && apKeep.applied === 0 && apKeep.skipped >= 1, `39 默认 keep 不覆盖（skipped=${apKeep.skipped}）`);
        ok(await fs.readFile(path.join(env39.dsh, 'settings.json'), 'utf8') === '{"a":3}', '39 keep 后 settings.json 保持本机值');

        // 39f 加密导出：错口令预览被拒（人话）/ 正确口令可读
        const expEnc = await panel39.exportConfig({ password: 'exp-pass' });
        ok(expEnc.ok === true && expEnc.encrypted === true, '39 加密导出成功');
        ok(await fs.stat(`${expEnc.path}.encrypted.json`).then(() => true, () => false), '39 加密导出带 .encrypted.json 边车');
        const prevBad = await panel39.importPreview({ sourcePath: expEnc.path, password: 'nope' });
        ok(prevBad.ok === false && String(prevBad.summary).includes('口令错误或归档已损坏'), '39 加密导出错口令预览被拒（人话）');
        const prevOk = await panel39.importPreview({ sourcePath: expEnc.path, password: 'exp-pass' });
        ok(prevOk.ok === true && prevOk.encrypted === true, '39 加密导出正确口令可预览');

        // 39g 失败不半截写：非法 sourcePath → 报错且现有文件不变
        const beforeBad = await fs.readFile(path.join(env39.dsh, 'settings.json'), 'utf8');
        const apBad = await panel39.importApply({ sourcePath: `${env39.root}/no-such.zip` });
        ok(apBad.ok === false, '39 非法 sourcePath importApply 报错（非崩溃）');
        ok(await fs.readFile(path.join(env39.dsh, 'settings.json'), 'utf8') === beforeBad, '39 失败后 settings.json 未被半截写坏');
      } finally {
        await rmTemp(env39.dir);
      }
    }

    console.log('40) GFS 保留：默认 0 等价旧行为；设了后月/年各留一份不被 keep 轮换删');
    {
      // 40a 纯函数（固定日期，无运行时日期边界抖动）
      const { gfsProtectedSet } = await import(new URL('../lib/gfs.js', import.meta.url).href);
      const newest40 = 'dsh-20260118-000000000.tar.gz';
      const tail40 = [
        { name: 'dsh-20260110-000000000.tar.gz' },
        { name: 'dsh-20251215-000000000.tar.gz' },
        { name: 'dsh-20251120-000000000.tar.gz' },
        { name: 'dsh-20251001-000000000.tar.gz' },
        { name: 'dsh-20250615-000000000.tar.gz' },
        { name: 'dsh-20240310-000000000.tar.gz' },
      ];
      const gfs0 = gfsProtectedSet(tail40, newest40, { monthly: 0, yearly: 0 });
      ok(gfs0.size === 0, '40a gfsMonthly/gfsYearly=0 等价旧行为（空保护集）');
      const gfs2 = gfsProtectedSet(tail40, newest40, { monthly: 2, yearly: 1 });
      ok(gfs2.has('dsh-20260110-000000000.tar.gz'), '40a 月1（2026-01）受保护');
      ok(gfs2.has('dsh-20251215-000000000.tar.gz'), '40a 月2（2025-12）受保护');
      ok(!gfs2.has('dsh-20251120-000000000.tar.gz'), '40a 月3（2025-11）超出 monthly=2 不受保护');
      ok(!gfs2.has('dsh-20240310-000000000.tar.gz'), '40a 年2（2024）超出 yearly=1 不受保护');

      // 40b/40c 集成：keep=1 下，GFS 开/关对跨月跨年归档的保留与否
      const gfsFakeDays = [1, 2, 3, 4, 5, 6, 7, 14, 21, 28, 35, 150, 400, 800];
      const gfsDayPrefix = (daysAgo) => {
        const d = new Date(Date.now() - daysAgo * 86400000);
        const p = (v, w = 2) => String(v).padStart(w, '0');
        return `dsh-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-`;
      };
      const gfsKept = (names, daysAgo) => names.some((n) => n.startsWith(gfsDayPrefix(daysAgo)));
      const seedGfsFakes = async (root, srcArc) => {
        for (let i = 0; i < gfsFakeDays.length; i += 1) {
          const dte = new Date(Date.now() - gfsFakeDays[i] * 86400000);
          const p = (v, w = 2) => String(v).padStart(w, '0');
          const name = `dsh-${dte.getFullYear()}${p(dte.getMonth() + 1)}${p(dte.getDate())}-${p(i % 24)}${p((i * 7) % 60)}${p((i * 13) % 60)}${p(i, 3)}.tar.gz`;
          for (const suf of ['', '.sha256', '.meta.json']) await fs.copyFile(`${root}/${srcArc}${suf}`, `${root}/${name}${suf}`);
        }
      };
      // 40b GFS 开启（budget 足够大 → 跨月/跨年归档全保留）
      const envGfsOn = await mkTmpHome();
      try {
        const mockOn = makeCtx({ home: envGfsOn.home, dsh: envGfsOn.dsh });
        plugin(mockOn.ctx, { gfsMonthly: 24, gfsYearly: 3, keep: 1 });
        await mockOn.handler('');
        const srcOn = (await listArchives(envGfsOn.root))[0];
        await seedGfsFakes(envGfsOn.root, srcOn);
        const bOn = await mockOn.handler('--keep 1');
        ok(bOn.kind === 'success', '40b keep=1 备份成功');
        const namesOn = await listArchives(envGfsOn.root);
        ok(gfsKept(namesOn, 150), '40b D-150（~5 月前）被 GFS 月层保留');
        ok(gfsKept(namesOn, 400), '40b D-400（~去年）被 GFS 年层保留');
        ok(gfsKept(namesOn, 800), '40b D-800（~2 年前）被 GFS 年层保留');
      } finally {
        await rmTemp(envGfsOn.dir);
      }
      // 40c GFS 关闭（默认 0 → 跨月/跨年归档被 keep 轮换删，等价旧行为）
      const envGfsOff = await mkTmpHome();
      try {
        const mockOff = makeCtx({ home: envGfsOff.home, dsh: envGfsOff.dsh });
        plugin(mockOff.ctx, { keep: 1 });
        await mockOff.handler('');
        const srcOff = (await listArchives(envGfsOff.root))[0];
        await seedGfsFakes(envGfsOff.root, srcOff);
        const bOff = await mockOff.handler('--keep 1');
        ok(bOff.kind === 'success', '40c keep=1 备份成功');
        const namesOff = await listArchives(envGfsOff.root);
        ok(!gfsKept(namesOff, 150), '40c D-150 默认被删（旧行为）');
        ok(!gfsKept(namesOff, 400), '40c D-400 默认被删');
        ok(!gfsKept(namesOff, 800), '40c D-800 默认被删');
      } finally {
        await rmTemp(envGfsOff.dir);
      }
    }

    console.log('41) 操作锁：acquire 并发拒绝 / release 放行 / 死锁 reclaim / 活锁不误踢');
    {
      const { acquireLock, releaseLock, reclaimLock, isLockStale } = await import(new URL('../lib/oplock.js', import.meta.url).href);
      const lockDir41 = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-oplock-'));
      const lockPath41 = `${lockDir41}/.oplock.json`;
      try {
        const a1 = await acquireLock(lockPath41, 'backup');
        ok(a1.acquired === true, '41 acquire 成功');
        const a2 = await acquireLock(lockPath41, 'restore');
        ok(a2.acquired === false && a2.reason === '另一操作正在运行' && a2.heldBy?.pid === process.pid, '41 并发 acquire 被拒（heldBy.pid 正确）');
        ok(await releaseLock(lockPath41, a1.lock.token) === true, '41 release 成功');
        const a3 = await acquireLock(lockPath41, 'restore');
        ok(a3.acquired === true, '41 release 后再 acquire 放行');
        await releaseLock(lockPath41, a3.lock.token);
        // 死锁（pid 不存在 → ESRCH）
        await fs.writeFile(lockPath41, JSON.stringify({ pid: 99999999, token: 'dead', operation: 'backup', startedAt: null, heartbeatAt: null }));
        ok(isLockStale(JSON.parse(await fs.readFile(lockPath41, 'utf8'))) === true, '41 死锁（pid 已死）判 stale');
        const a4 = await acquireLock(lockPath41, 'backup');
        ok(a4.acquired === true, '41 死锁下次 acquire 自动回收');
        await releaseLock(lockPath41, a4.lock.token);
        // 活锁（当前 pid 存活）
        await fs.writeFile(lockPath41, JSON.stringify({ pid: process.pid, token: 'live', operation: 'backup', startedAt: null, heartbeatAt: null }));
        const rLive = await reclaimLock(lockPath41, { force: false });
        ok(rLive.reclaimed === false && String(rLive.reason).includes('仍在运行'), '41 活锁默认不误踢');
        const rForce = await reclaimLock(lockPath41, { force: true });
        ok(rForce.reclaimed === true, '41 活锁 force 显式回收');
      } finally {
        await rmTemp(lockDir41);
      }
      // 集成：备份完成后锁被正确释放（无残留死锁）
      const envLock = await mkTmpHome();
      try {
        const mockLock = makeCtx({ home: envLock.home, dsh: envLock.dsh });
        plugin(mockLock.ctx, {});
        const panelLock = mockLock.services.find((s) => s.name === 'backupPanel');
        await panelLock.backup(undefined, undefined);
        const ls = await panelLock.lockStatus();
        ok(ls.ok === true && ls.held === false, '41 备份完成后锁已释放（lockStatus held=false）');
      } finally {
        await rmTemp(envLock.dir);
      }
    }

    console.log('42) 磁盘占用报告 + 分级清理（cleanup cache 只删可再生暂存，不碰快照/同步/vault）');
    {
      const env42 = await mkTmpHome();
      try {
        const mock42 = makeCtx({ home: env42.home, dsh: env42.dsh });
        plugin(mock42.ctx, {});
        const panel42 = mock42.services.find((s) => s.name === 'backupPanel');
        await mock42.handler(''); // 让 root 存在
        await fs.mkdir(`${env42.root}/.import-stage-abc`, { recursive: true });
        await fs.writeFile(`${env42.root}/.import-stage-abc/x.txt`, 'x');
        await fs.writeFile(`${env42.root}/.export-yyy.tmp.zip`, 'zip');
        await fs.writeFile(`${env42.root}/.decrypt-zzz.tar.gz`, 'tar');
        await fs.writeFile(`${env42.root}/.pull-qqq`, 'pull');
        await fs.writeFile(`${env42.root}/dsh-pre-upgrade-20260101-000000000.tar.gz`, 'snap');
        await fs.mkdir(`${env42.root}/.github-sync`, { recursive: true });
        await fs.writeFile(`${env42.root}/.github-sync/keep.txt`, 'keep');
        await fs.mkdir(`${env42.root}/vault`, { recursive: true });
        await fs.writeFile(`${env42.root}/vault/secret.txt`, 'vault');
        const du = await panel42.diskUsage();
        ok(du.ok === true && Array.isArray(du.categories) && du.total > 0, '42 diskUsage 返回分类');
        const cat42 = Object.fromEntries(du.categories.map((c) => [c.key, c]));
        ok(cat42.cache && cat42.cache.files >= 4, `42 diskUsage cache 分类 ≥4 项（实际 ${cat42.cache?.files}）`);
        ok(cat42.snapshots && cat42.snapshots.files >= 1, '42 diskUsage snapshots 分类');
        ok(cat42.vault && cat42.vault.files >= 1, '42 diskUsage vault 分类');
        const cl = await panel42.cleanup('cache', undefined);
        ok(cl.ok === true, '42 cleanup(cache) 成功');
        ok(await fs.stat(`${env42.root}/.import-stage-abc`).then(() => false, () => true), '42 .import-stage-* 被删');
        ok(await fs.stat(`${env42.root}/.export-yyy.tmp.zip`).then(() => false, () => true), '42 .export-* 被删');
        ok(await fs.stat(`${env42.root}/.decrypt-zzz.tar.gz`).then(() => false, () => true), '42 .decrypt-* 被删');
        ok(await fs.stat(`${env42.root}/.pull-qqq`).then(() => false, () => true), '42 .pull-* 被删');
        ok(await fs.stat(`${env42.root}/dsh-pre-upgrade-20260101-000000000.tar.gz`).then(() => true, () => false), '42 快照未被 cleanup(cache) 删');
        ok(await fs.stat(`${env42.root}/.github-sync/keep.txt`).then(() => true, () => false), '42 同步副本未被 cleanup(cache) 删');
        ok(await fs.stat(`${env42.root}/vault/secret.txt`).then(() => true, () => false), '42 vault 未被 cleanup(cache) 删');
        const clE = await panel42.cleanup('expired', undefined);
        ok(clE.ok === true, '42 cleanup(expired) 成功');
        ok(await fs.stat(`${env42.root}/dsh-pre-upgrade-20260101-000000000.tar.gz`).then(() => true, () => false), '42 快照未被 cleanup(expired) 删');
        ok(await fs.stat(`${env42.root}/vault/secret.txt`).then(() => true, () => false), '42 vault 未被 cleanup(expired) 删');
      } finally {
        await rmTemp(env42.dir);
      }
    }

    console.log('43) 每周调度：setWeekly 与 autoHours 互斥、持久化 auto.json');
    {
      const env43 = await mkTmpHome();
      try {
        const mock43 = makeCtx({ home: env43.home, dsh: env43.dsh });
        plugin(mock43.ctx, {});
        const panel43 = mock43.services.find((s) => s.name === 'backupPanel');
        const readAuto43 = async () => JSON.parse(await fs.readFile(`${env43.root}/auto.json`, 'utf8'));
        const sw = await panel43.setWeekly([{ day: 1, time: '03:30' }, { day: 4, time: '23:00' }]);
        ok(sw.ok === true && Array.isArray(sw.weekly) && sw.weekly.length === 2, '43 setWeekly 成功');
        let auto43 = await readAuto43();
        ok(Array.isArray(auto43.weekly) && auto43.weekly.length === 2 && auto43.hours === 0, '43 weekly 持久化进 auto.json 且 hours=0');
        const swBad = await panel43.setWeekly([{ day: 0, time: '03:30' }]);
        ok(swBad.ok === false, '43 非法 day 被拒');
        const sa = await panel43.setAuto(6);
        ok(sa.ok === true, '43 setAuto 成功');
        auto43 = await readAuto43();
        ok(auto43.hours === 6 && (!Array.isArray(auto43.weekly) || auto43.weekly.length === 0), '43 setAuto 清掉 weekly（互斥）');
        const sw2 = await panel43.setWeekly([{ day: 7, time: '00:05' }]);
        ok(sw2.ok === true, '43 再设 weekly 成功');
        auto43 = await readAuto43();
        ok(auto43.hours === 0 && Array.isArray(auto43.weekly) && auto43.weekly.length === 1, '43 weekly 清掉 hours（互斥）');
        const swOff = await panel43.setWeekly([]);
        ok(swOff.ok === true, '43 setWeekly([]) 关闭成功');
        auto43 = await readAuto43();
        ok(auto43.hours === 0 && (!auto43.weekly || auto43.weekly.length === 0), '43 关闭后 hours=0 且 weekly 空');
      } finally {
        await rmTemp(env43.dir);
      }
    }

    console.log('44) 同步通道：setSyncChannel 持久化 0600 + syncStatus 脱敏 + removeSyncChannel 生效');
    {
      const env44 = await mkTmpHome();
      try {
        const mock44 = makeCtx({ home: env44.home, dsh: env44.dsh });
        plugin(mock44.ctx, {});
        // 等启动钩子的 loadSyncChannels() 落定：生产里面板在 boot 后才可用，smoke 里
        // 同步紧跟 plugin() 会让 loadSyncChannels 与 setSyncChannel 竞争 syncChannels
        // 内存态（load 把文件读回的空对象覆盖掉刚 set 的通道）。
        await new Promise((r) => setTimeout(r, 300));
        const panel44 = mock44.services.find((s) => s.name === 'backupPanel');
        const sw = await panel44.setSyncChannel('webdav', { url: 'https://dav.example.com/dsh', username: 'u', password: 'p@ss' });
        ok(sw.ok === true && sw.channel && sw.channel.configured === true, '44 setSyncChannel webdav 成功');
        ok(sw.channel.passwordSet === true && !('password' in sw.channel), '44 回显脱敏：只给 passwordSet，不给明文');
        ok(!JSON.stringify(sw).includes('p@ss'), '44 回执不含明文口令');
        const syncText = await fs.readFile(`${env44.root}/sync.json`, 'utf8');
        ok(syncText.includes('p@ss') && syncText.includes('https://dav.example.com'), '44 sync.json 持久化（明文凭据只存本机）');
        if (!IS_WIN) {
          const syncMode = (await fs.stat(`${env44.root}/sync.json`)).mode & 0o777;
          ok(syncMode === 0o600, `44 sync.json 权限 0600（实际 ${syncMode.toString(8)}）`);
        }
        const ss = await panel44.syncStatus();
        ok(ss.ok === true && ss.channels && ss.channels.webdav && ss.channels.webdav.configured === true, '44 syncStatus webdav 已配置');
        ok(ss.channels.webdav.passwordSet === true && !JSON.stringify(ss).includes('p@ss'), '44 syncStatus 脱敏（无明文口令）');
        const s3 = await panel44.setSyncChannel('s3', { endpoint: 'https://s3.example.com', region: 'us-east-1', bucket: 'bk', accessKey: 'AKIA', secretKey: 's3cret', pathPrefix: 'dsh' });
        ok(s3.ok === true && s3.channel.secretKeySet === true && !JSON.stringify(s3).includes('s3cret'), '44 setSyncChannel s3 成功且 secretKey 脱敏');
        const gist = await panel44.setSyncChannel('gist', { token: `ghp_${'a'.repeat(36)}` });
        ok(gist.ok === true && gist.channel.tokenSet === true && !JSON.stringify(gist).includes('ghp_'), '44 setSyncChannel gist 成功且 token 脱敏');
        const bad = await panel44.setSyncChannel('s3', { endpoint: 'not-a-url', bucket: 'x', accessKey: 'a', secretKey: 's' });
        ok(bad.ok === false, '44 非法 S3 endpoint 被拒');
        const badGist = await panel44.setSyncChannel('gist', { token: 'short' });
        ok(badGist.ok === false, '44 非法 gist token 被拒');
        const noCh = await panel44.syncNow('nope', undefined);
        ok(noCh.ok === false && String(noCh.summary).includes('未配置'), '44 未配置通道 syncNow 优雅报错（不触碰网络）');
        const rm44 = await panel44.removeSyncChannel('webdav');
        ok(rm44.ok === true, '44 removeSyncChannel webdav 成功');
        const ss2 = await panel44.syncStatus();
        ok(ss2.ok === true && ss2.channels.webdav.configured === false, '44 removeSyncChannel 后 webdav 未配置');
      } finally {
        await rmTemp(env44.dir);
      }
    }

    console.log('45) about()：7 键 shape + 版本 + pluginDir 脱敏 + 无凭据字段');
    {
      // 45a 常规：shape / 版本 / 平台 / 无凭据字段
      const env45 = await mkTmpHome();
      try {
        const mock45 = makeCtx({ home: env45.home, dsh: env45.dsh });
        plugin(mock45.ctx, {});
        const panel45 = mock45.services.find((s) => s.name === 'backupPanel');
        const about = await panel45.about();
        ok(about.ok === true && JSON.stringify(Object.keys(about)) === JSON.stringify(['ok', 'version', 'dshVersion', 'platform', 'node', 'profile', 'pluginDir']), `45 about 返回 7 键 shape: ${Object.keys(about).join(',')}`);
        const pkg45 = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
        ok(about.version === pkg45.version, `45 version=插件版本 ${pkg45.version}`);
        ok(typeof about.dshVersion === 'string' && about.dshVersion.length > 0, `45 dshVersion 是测到的主机版本: ${about.dshVersion}`);
        ok(about.platform === process.platform && about.node === process.version && about.profile === 'web', `45 platform/node/profile 正确: ${about.platform}/${about.node}/${about.profile}`);
        ok(typeof about.pluginDir === 'string' && about.pluginDir.length > 0, '45 pluginDir 是字符串');
        ok(!/password|secret|token|apiKey|accessKey|secretKey|credential/i.test(JSON.stringify(about)), '45 返回体不含凭据/密钥字段');
      } finally {
        await rmTemp(env45.dir);
      }
      // 45b 脱敏：home 指向 repo 父目录时，pluginDir 被 mask 成 ~（不含 /Users/ 明文）。
      // 安全说明：destination 与 DSH_HOME 都指到临时目录，启动钩子只写临时目录、
      // 不触碰真实 home；home 仅用于让 paths().home 与 repo 前缀重叠以触发脱敏。
      // POSIX 专属：mask 依赖正斜杠路径语义，Windows 下 fileURLToPath 给反斜杠、
      // 与 paths() 的正斜杠 home 前缀无法 startsWith，故跳过（保守，不写 win 断言）。
      if (!IS_WIN) {
        const tmp45b = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-about-'));
        try {
          const dsh45b = path.join(tmp45b, '.dsh').split(path.sep).join('/');
          const dest45b = path.join(tmp45b, 'bkdest').split(path.sep).join('/');
          await fs.mkdir(path.join(tmp45b, '.dsh'), { recursive: true });
          const mock45b = makeCtx({ home: path.dirname(REPO), dsh: dsh45b, env: { DSH_HOME: dsh45b } });
          plugin(mock45b.ctx, { destination: dest45b });
          const panel45b = mock45b.services.find((s) => s.name === 'backupPanel');
          const about45b = await panel45b.about();
          ok(about45b.ok === true && about45b.pluginDir === `~/${path.basename(REPO)}`, `45 about pluginDir 在 home 下脱敏为 ~: ${about45b.pluginDir}`);
          ok(!String(about45b.pluginDir).includes('/Users/'), '45 脱敏后 pluginDir 不含 /Users/ 明文');
        } finally {
          await rmTemp(tmp45b);
        }
      } else {
        console.log('  ⏭️  45b（pluginDir 脱敏）依赖 POSIX 路径语义，Windows 跳过');
      }
    }

    console.log('46) 配置管理 agent 工具（config_backup/list_snapshots/restore/sync_push/sync_pull）');
    {
      const env46 = await mkTmpHome();
      const ghBare46 = path.join(env46.dir, 'bare.git');
      try {
        await new Promise((resolve) => { const c = spawn('git', ['init', '--bare', '-b', 'main', ghBare46], { stdio: 'ignore' }); c.on('close', resolve); });
        await fs.mkdir(env46.root, { recursive: true }); // exportConfig 落盘需要备份目录存在
        const mock46 = makeCtx({ home: env46.home, dsh: env46.dsh });
        plugin(mock46.ctx, { githubRepo: ghBare46.split(path.sep).join('/'), keep: 3 });
        const T46 = (n) => mock46.toolByName(n);
        const run46 = mock46.handler;

        // 46a config_backup：默认脱敏导出；includeCredentials 必须配 password；口令不出参
        const cb1 = await T46('config_backup').execute({}, {});
        ok(cb1.ok === true && cb1.encrypted === false && typeof cb1.name === 'string' && cb1.name.startsWith('dsh-config-') && cb1.name.endsWith('.zip'), `46a config_backup 默认导出成功（未加密）: ${cb1.name}`);
        ok(Array.isArray(cb1.redactedFiles) && cb1.redactedFiles.includes('.credentials.yaml'), '46a 默认脱敏 .credentials.yaml');
        const cbBad = await T46('config_backup').execute({ includeCredentials: true }, {});
        ok(cbBad.ok === false && String(cbBad.summary).includes('必须加密'), '46a includeCredentials 不配 password 被拒');
        const cbEnc = await T46('config_backup').execute({ password: 'cfg-pass', includeCredentials: true }, {});
        ok(cbEnc.ok === true && cbEnc.encrypted === true && !JSON.stringify(cbEnc).includes('cfg-pass'), '46a 加密导出成功且口令不出参');

        // 46b config_list_snapshots：造一份恢复前快照后列出
        await run46('');
        await fs.writeFile(path.join(env46.dsh, 'marker.txt'), 'x');
        await run46('restore latest');
        const ls46 = await T46('config_list_snapshots').execute({}, {});
        ok(ls46.ok === true && Array.isArray(ls46.snapshots) && ls46.snapshots.length >= 1, '46b config_list_snapshots 列出快照');
        ok(ls46.snapshots.some((s) => s.source === 'restore' && s.id.startsWith('dsh-pre-restore-') && typeof s.entries === 'number'), '46b 快照含 restore 来源 + 条目数');

        // 46c config_restore：默认 dry-run 零写入；confirm:true 才执行
        await fs.writeFile(path.join(env46.dsh, 'settings.json'), '{"a":2}');
        const crDry = await T46('config_restore').execute({ snapshot: 'latest' }, {});
        ok(crDry.ok === true && crDry.dryRun === true, '46c config_restore 默认 dry-run（零写入）');
        ok(await fs.readFile(path.join(env46.dsh, 'settings.json'), 'utf8') === '{"a":2}', '46c dry-run 未改动 settings.json');
        const crReal = await T46('config_restore').execute({ snapshot: 'latest', confirm: true }, {});
        ok(crReal.ok === true && crReal.dryRun === false, '46c config_restore confirm:true 真实恢复');
        ok(await fs.readFile(path.join(env46.dsh, 'settings.json'), 'utf8') === '{"a":1}', '46c 真实恢复后 settings.json 回到备份时点');

        // 46d config_sync_push：显式写远端（github）；口令不出参
        const spBad = await T46('config_sync_push').execute({ channel: 'nope' }, {});
        ok(spBad.ok === false && String(spBad.summary).includes('未配置'), '46d 未配置通道 sync_push 优雅报错');
        const sp = await T46('config_sync_push').execute({ channel: 'github', password: 'push-pass' }, {});
        ok(sp.ok === true && !JSON.stringify(sp).includes('push-pass'), '46d sync_push 显式写成功且口令不出参');

        // 46e config_sync_pull：只读不写用户数据
        const beforePull = await fs.readFile(path.join(env46.dsh, 'settings.json'), 'utf8');
        const puG = await T46('config_sync_pull').execute({ channel: 'github' }, {});
        ok(puG.ok === true && typeof puG.total === 'number' && Array.isArray(puG.missing), '46e sync_pull(github) 只读 diff');
        ok(await fs.readFile(path.join(env46.dsh, 'settings.json'), 'utf8') === beforePull, '46e sync_pull 未写用户数据');
        const puW = await T46('config_sync_pull').execute({ channel: 'webdav' }, {});
        ok(puW.ok === true && String(puW.summary).includes('仅支持推送'), '46e sync_pull(webdav) 只读提示');
      } finally {
        await rmTemp(env46.dir);
      }
    }

    console.log('47) 离线 CLI：reinstall 确认码门禁 / sessions repair 首帧重写 / recover-stale-lock 不误踢');
    {
      const env47 = await mkTmpHome();
      try {
        const mock47 = makeCtx({ home: env47.home, dsh: env47.dsh });
        plugin(mock47.ctx, {});
        await mock47.handler(''); // 备份 → 落盘 rescue.mjs 到备份目录
        const rescueFile = `${env47.root}/rescue.mjs`;
        ok(await fs.stat(rescueFile).then(() => true, () => false), '47 rescue.mjs 已随备份落盘');
        const r47 = (args, extraEnv = {}) => spawnSync(process.execPath, [rescueFile, ...args], { encoding: 'utf8', env: { ...process.env, DSH_HOME: env47.dsh, ...extraEnv } });

        // 47a reinstall：6 位确认码门禁（假 npm 注入 PATH，POSIX 专属）
        if (!IS_WIN) {
          const binDir47 = path.join(env47.dir, 'fakebin');
          await fs.mkdir(binDir47, { recursive: true });
          const npmLog47 = path.join(env47.dir, 'npm-argv.log');
          await fs.writeFile(path.join(binDir47, 'npm'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${npmLog47}"\n`);
          await fs.chmod(path.join(binDir47, 'npm'), 0o755);
          const r47a = (args) => r47(args, { PATH: `${binDir47}${path.delimiter}${process.env.PATH}` });
          const noCode = r47a(['reinstall', '--package', '@deepseek-ai/dsh']);
          ok(noCode.status === 0 && noCode.stdout.includes('确认码:') && noCode.stdout.includes('确认执行:'), '47a reinstall 无 --code 打印确认码并等待');
          ok(await fs.stat(`${env47.root}/.reinstall-code`).then(() => true, () => false), '47a .reinstall-code 落盘');
          const badCode = r47a(['reinstall', '--package', '@deepseek-ai/dsh', '--code', '000000']);
          ok(badCode.status !== 0 && String(badCode.stderr).includes('确认码不匹配或已过期'), '47a 错码被拒');
          const code = (await fs.readFile(`${env47.root}/.reinstall-code`, 'utf8')).trim();
          const goodCode = r47a(['reinstall', '--package', '@deepseek-ai/dsh', '--code', code]);
          ok(goodCode.status === 0 && goodCode.stdout.includes('已重装'), '47a 正确码执行重装');
          const npmArgv = (await fs.readFile(npmLog47, 'utf8')).trim();
          ok(npmArgv.includes('uninstall') && npmArgv.includes('install'), `47a 假 npm 收到 uninstall/install: ${npmArgv}`);
        } else {
          console.log('  ⏭️  47a（reinstall 假 npm 注入 PATH）依赖 POSIX shell 脚本，Windows 跳过');
        }

        // 47b sessions repair：默认 dry-run；--fix 只重写首行（cwd），其余行字节不变
        const sessDir47 = path.join(env47.dsh, 'sessions', '--proj--', 'raw');
        await fs.mkdir(sessDir47, { recursive: true });
        const hdr47 = (id, cwd) => JSON.stringify({ type: 'session', version: 0, id, createdAt: 1724544000000, delegationDepth: 0, cwd });
        const ev47 = (seq) => JSON.stringify({ type: 'user/message', seq });
        const rawBody47 = [hdr47('sess-a', '/old/prefix/proj-a'), ev47(0), ev47(1)].join('\n') + '\n';
        await fs.writeFile(path.join(sessDir47, 'session.jsonl'), rawBody47);
        const dry47 = r47(['sessions', 'repair', '--map', '/old/prefix=/new/prefix']);
        ok(dry47.status === 0 && dry47.stdout.includes('dry-run') && dry47.stdout.includes('/new/prefix/proj-a'), '47b sessions repair 默认 dry-run 出计划');
        ok((await fs.readFile(path.join(sessDir47, 'session.jsonl'), 'utf8')) === rawBody47, '47b dry-run 零写入（文件未变）');
        const noYes47 = r47(['sessions', 'repair', '--fix', '--map', '/old/prefix=/new/prefix']);
        ok(noYes47.status !== 0 && String(noYes47.stderr).includes('--yes'), '47b --fix --map 不带 --yes 拒绝执行（防误改用户日志）');
        ok((await fs.readFile(path.join(sessDir47, 'session.jsonl'), 'utf8')) === rawBody47, '47b 被拒时零写入');
        const fix47 = r47(['sessions', 'repair', '--fix', '--map', '/old/prefix=/new/prefix', '--yes']);
        ok(fix47.status === 0 && fix47.stdout.includes('已修复'), '47b --fix 执行修复');
        const fixed47 = (await fs.readFile(path.join(sessDir47, 'session.jsonl'), 'utf8')).split('\n').filter(Boolean);
        ok(fixed47[0].includes('/new/prefix/proj-a') && !fixed47[0].includes('/old/prefix'), '47b 首行 cwd 已重写');
        ok(fixed47[1] === ev47(0) && fixed47[2] === ev47(1), '47b 其余行字节不变（只重写首行）');
        // --keep 去重：同 id 两个文件，只处理首个（不同 id 被跳过）
        const keepA = path.join(env47.dsh, 'sessions', '--keep--', 'keep-a');
        const keepB = path.join(env47.dsh, 'sessions', '--keep--', 'keep-b');
        await fs.mkdir(keepA, { recursive: true });
        await fs.mkdir(keepB, { recursive: true });
        await fs.writeFile(path.join(keepA, 'session.jsonl'), [hdr47('sess-keep', '/old/keep/proj-a'), ev47(0)].join('\n') + '\n');
        await fs.writeFile(path.join(keepB, 'session.jsonl'), [hdr47('sess-keep', '/old/keep/proj-b'), ev47(0)].join('\n') + '\n');
        const keep47 = r47(['sessions', 'repair', '--fix', '--map', '/old/keep=/new/keep', '--keep', 'sess-keep', '--yes']);
        ok(keep47.status === 0, '47b --keep 执行');
        const keepARes = await fs.readFile(path.join(keepA, 'session.jsonl'), 'utf8');
        const keepBRes = await fs.readFile(path.join(keepB, 'session.jsonl'), 'utf8');
        ok(keepARes.includes('/new/keep') && keepBRes.includes('/old/keep'), '47b --keep 同 id 只处理首个（去重，其余跳过）');

        // 47c recover-stale-lock：仅 ESRCH（owner 已死）回收，活锁拒绝
        await fs.writeFile(`${env47.root}/.oplock.json`, JSON.stringify({ pid: 99999999, token: 'x', operation: 'backup', startedAt: null, heartbeatAt: null }));
        const rcDead = r47(['recover-stale-lock']);
        ok(rcDead.status === 0 && rcDead.stdout.includes('已回收死锁'), '47c 死锁（pid 已死）被回收');
        await fs.writeFile(`${env47.root}/.oplock.json`, JSON.stringify({ pid: process.pid, token: 'x', operation: 'backup', startedAt: null, heartbeatAt: null }));
        const rcLive = r47(['recover-stale-lock']);
        ok(rcLive.status !== 0 && rcLive.stdout.includes('仍在运行'), '47c 活锁（pid 存活）拒绝回收（不误踢）');
      } finally {
        await rmTemp(env47.dir);
      }
    }

    console.log('48) 本地 link:/file: 插件迁移（manifest.localPlugins 状态）');
    {
      const env48 = await mkTmpHome();
      try {
        const localPkgDir = path.join(env48.dir, 'localpkg');
        await fs.mkdir(localPkgDir, { recursive: true });
        await fs.writeFile(path.join(localPkgDir, 'package.json'), JSON.stringify({ name: 'localpkg', version: '1.0.0' }));
        await fs.writeFile(path.join(localPkgDir, 'index.js'), 'module.exports = 1;');
        const profDir48 = path.join(env48.dsh, 'profiles', 'myprof');
        await fs.mkdir(profDir48, { recursive: true });
        await fs.writeFile(path.join(profDir48, 'package.json'), JSON.stringify({ name: 'myprof', version: '0.1.0', dependencies: { localpkg: `file:${localPkgDir}`, gone: `file:${env48.dir}/nonexistent` } }));

        // 假 npm：生成假 .tgz 并打印文件名 → 「packed」在无健康 npm 的环境也确定可测
        const fakeNpm48 = path.join(env48.dir, 'fake-npm.mjs');
        await fs.writeFile(fakeNpm48, [
          "import { writeFileSync } from 'node:fs';",
          "import path from 'node:path';",
          "const a = process.argv.slice(2);",
          "const p = a.indexOf('pack'); const d = a.indexOf('--pack-destination');",
          "const t = `${path.basename(a[p + 1])}-1.0.0.tgz`;",
          "writeFileSync(path.join(a[d + 1], t), 'fake-tarball');",
          "console.log(t);",
        ].join('\n'));
        // packed + missing（假 npm 可用）
        const mock48 = makeCtx({ home: env48.home, dsh: env48.dsh, fake: { npm: [process.execPath, fakeNpm48] } });
        plugin(mock48.ctx, {});
        const panel48 = mock48.services.find((s) => s.name === 'backupPanel');
        const exp48 = await panel48.exportConfig({});
        ok(exp48.ok === true && Array.isArray(exp48.manifest?.localPlugins), '48 export manifest 含 localPlugins');
        const lp48 = exp48.manifest.localPlugins;
        const packed48 = lp48.find((p) => p.name === 'localpkg');
        ok(packed48 && packed48.status === 'packed' && typeof packed48.tarball === 'string' && packed48.tarball.endsWith('.tgz'), `48 localpkg 状态 packed（tarball=${packed48?.tarball}）`);
        const missing48 = lp48.find((p) => p.name === 'gone');
        ok(missing48 && missing48.status === 'missing', '48 gone 状态 missing（路径不存在）');

        // npm-missing：无 npm 回退保留原 spec
        const mock48b = makeCtx({ home: env48.home, dsh: env48.dsh, missing: ['npm'] });
        plugin(mock48b.ctx, {});
        const panel48b = mock48b.services.find((s) => s.name === 'backupPanel');
        const exp48b = await panel48b.exportConfig({});
        const nm48 = (exp48b.manifest?.localPlugins || []).find((p) => p.name === 'localpkg');
        ok(nm48 && nm48.status === 'npm-missing' && String(nm48.spec).includes('file:'), `48 无 npm 回退（npm-missing 保留原 spec=${nm48?.spec}）`);
      } finally {
        await rmTemp(env48.dir);
      }
    }

    console.log('49) Profiles 管理（list/create/rename/delete/launch/stop + 内置只读拒绝）');
    {
      const env49 = await mkTmpHome();
      try {
        await fs.mkdir(path.join(env49.dsh, 'profiles', 'desktop'), { recursive: true });
        await fs.mkdir(path.join(env49.dsh, 'profiles', 'web'), { recursive: true });
        await fs.writeFile(path.join(env49.dsh, 'profiles', 'desktop', 'package.json'), '{"name":"desktop","version":"1.0.0"}');
        await fs.writeFile(path.join(env49.dsh, 'profiles', 'web', 'package.json'), '{"name":"web","version":"1.0.0"}');
        const mock49 = makeCtx({ home: env49.home, dsh: env49.dsh, missing: ['dsh'] });
        plugin(mock49.ctx, {});
        const panel49 = mock49.services.find((s) => s.name === 'backupPanel');

        const pl = await panel49.profilesList();
        ok(pl.ok === true && Array.isArray(pl.profiles), '49 profilesList 返回 profiles');
        const prof49 = Object.fromEntries((pl.profiles || []).map((p) => [p.name, p]));
        ok(prof49.desktop && prof49.desktop.appOwned === true && prof49.desktop.readonly === true, '49 desktop 标注 app-owned/readonly');
        ok(prof49.web && prof49.web.appOwned === true && prof49.web.readonly === true, '49 web 标注 app-owned/readonly');

        const cr = await panel49.profileCreate('myprof');
        ok(cr.ok === true, '49 create 成功');
        ok(await fs.stat(path.join(env49.dsh, 'profiles', 'myprof', 'package.json')).then(() => true, () => false) && await fs.stat(path.join(env49.dsh, 'profiles', 'myprof', 'cordis.yml')).then(() => true, () => false), '49 create 落盘 package.json + cordis.yml 模板');
        ok((await panel49.profileCreate('myprof')).ok === false, '49 重名 create 拒绝');
        ok((await panel49.profileCreate('desktop')).ok === false, '49 内置名 create 拒绝');

        const rn = await panel49.profileRename('myprof', 'renamed');
        ok(rn.ok === true && rn.to === 'renamed', '49 rename 成功');
        ok((await panel49.profileRename('desktop', 'x')).ok === false, '49 内置 rename 拒绝');
        ok((await panel49.profileRename('renamed', 'desktop')).ok === false, '49 rename 目标内置拒绝');
        ok((await panel49.profileCreate('other')).ok === true, '49 预建 other profile（供重名测试）');
        const rnExist = await panel49.profileRename('renamed', 'other');
        ok(rnExist.ok === false && String(rnExist.summary).includes('已存在'), '49 rename 目标已存在拒绝');

        const la = await panel49.profileLaunch('renamed');
        ok(la.ok === false && String(la.summary).includes('找不到 dsh'), '49 launch 找不到 dsh 给人话');
        ok((await panel49.profileLaunch('web')).ok === false, '49 内置 launch 拒绝');

        const st = await panel49.profileStop('renamed');
        ok(st.ok === true && st.running === false, '49 stop 未运行 → running:false');

        ok((await panel49.profileDelete('desktop')).ok === false, '49 内置 delete 拒绝');
        ok((await panel49.profileDelete('nonexistent')).ok === false, '49 不存在 delete 拒绝');
        const del = await panel49.profileDelete('renamed');
        ok(del.ok === true, '49 硬删成功');
      } finally {
        await rmTemp(env49.dir);
      }
    }

    console.log('50) 配置市场：索引校验 + 预览安装 + 确认安装（本地 http 桩）');
    {
      const env50 = await mkTmpHome();
      const http = await import('node:http');
      let server = null;
      let bundleBuf = null;
      const index = [
        { id: 'm1', name: 'Test Config', desc: 'demo config', sections: ['settings'], source: 'local', risk: 'low', version: '1' },
        { id: 'bad', name: 'Bad URL', url: 'file:///etc/passwd' },
        { id: 'no-url', name: 'No URL' },
      ];
      try {
        server = http.createServer((req, res) => {
          const port = server.address().port;
          if (req.url === '/market.json') {
            const filled = index.map((e) => (e.id === 'm1' ? { ...e, url: `http://127.0.0.1:${port}/bundle.zip` } : e));
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(filled));
            return;
          }
          if (req.url === '/bundle.zip') {
            res.writeHead(200, { 'content-type': 'application/zip' });
            res.end(bundleBuf ?? Buffer.alloc(0));
            return;
          }
          if (req.url === '/bad.json') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('not json at all');
            return;
          }
          res.writeHead(404); res.end('nope');
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const port = server.address().port;

        const mock50 = makeCtx({ home: env50.home, dsh: env50.dsh });
        plugin(mock50.ctx, { marketUrl: `http://127.0.0.1:${port}/market.json` });
        const panel50 = mock50.services.find((s) => s.name === 'backupPanel');

        // 先导出一份 bundle（导出物本身是合法 import 包），再喂给市场桩
        const ex = await panel50.exportConfig({});
        ok(ex.ok === true && typeof ex.path === 'string' && ex.path.endsWith('.zip'), '50 exportConfig 产出 bundle ZIP');
        bundleBuf = await fs.readFile(ex.path);

        const ml = await panel50.marketList();
        ok(ml.ok === true && ml.enabled === true && Array.isArray(ml.entries), '50 marketList 返回 enabled + entries');
        ok(ml.entries.length === 1 && ml.entries[0].id === 'm1', `50 非法条目被丢弃（只剩 m1，实际 ${ml.entries.length}）`);
        ok(ml.entries[0].name === 'Test Config' && ml.entries[0].risk === 'low', '50 条目字段归一化');

        const ms = await panel50.marketSearch('Test');
        ok(ms.ok === true && ms.entries.length === 1, '50 marketSearch 命中');
        const msMiss = await panel50.marketSearch('zzzz');
        ok(msMiss.ok === true && msMiss.entries.length === 0, '50 marketSearch 无命中');

        const before = await fs.readFile(path.join(env50.dsh, 'settings.json'), 'utf8');
        const pv = await panel50.marketInstall({ id: 'm1' });
        ok(pv.ok === true && pv.dryRun === true && pv.preview && pv.preview.ok === true, '50 marketInstall 默认 dry-run 只预览');
        ok(Array.isArray(pv.supplyChain) && pv.supplyChain.length > 0, '50 第三方域名/来源提示进入 supplyChain');

        const ap = await panel50.marketInstall({ id: 'm1', confirm: true });
        ok(ap.ok === true && ap.dryRun === false, '50 marketInstall(confirm) 执行');
        const after = await fs.readFile(path.join(env50.dsh, 'settings.json'), 'utf8');
        ok(before === after, '50 安装后本机同内容未被改写（默认 keep）');

        // 非法索引：不是 JSON
        const mock50b = makeCtx({ home: env50.home, dsh: env50.dsh });
        plugin(mock50b.ctx, { marketUrl: `http://127.0.0.1:${port}/bad.json` });
        const panel50b = mock50b.services.find((s) => s.name === 'backupPanel');
        const bad = await panel50b.marketList();
        ok(bad.ok === true && bad.entries.length === 0 && String(bad.summary).includes('不是合法 JSON'), '50 非法索引优雅降级');

        // 未配置 marketUrl：市场关闭
        const mock50c = makeCtx({ home: env50.home, dsh: env50.dsh });
        plugin(mock50c.ctx, {});
        const panel50c = mock50c.services.find((s) => s.name === 'backupPanel');
        const off = await panel50c.marketList();
        ok(off.ok === true && off.enabled === false, '50 未配置 marketUrl → 市场关闭');
      } finally {
        if (server) await new Promise((r) => server.close(r));
        await rmTemp(env50.dir);
      }
    }

    console.log('51) 外部 agent 导入：检测 + 预览 + 导入（Claude Code 桩）');
    {
      const env51 = await mkTmpHome();
      try {
        await fs.mkdir(path.join(env51.home, '.claude', 'skills', 'demo-skill'), { recursive: true });
        await fs.writeFile(path.join(env51.home, '.claude', 'skills', 'demo-skill', 'SKILL.md'), '# demo skill');
        await fs.writeFile(path.join(env51.home, '.claude', 'CLAUDE.md'), '# global instructions');
        await fs.writeFile(path.join(env51.home, '.claude', 'settings.json'), JSON.stringify({ mcpServers: { 'my-mcp': { command: 'node' } } }));

        const mock51 = makeCtx({ home: env51.home, dsh: env51.dsh });
        plugin(mock51.ctx, {});
        const panel51 = mock51.services.find((s) => s.name === 'backupPanel');

        const src = await panel51.foreignSources();
        ok(src.ok === true && src.sources.some((s) => s.id === 'claude-code' && s.detected === true), '51 检测到 Claude Code');
        const cc = src.sources.find((s) => s.id === 'claude-code');
        ok(cc.skills === 1 && cc.instructions === '.claude/CLAUDE.md', '51 技能/指令计数正确');
        ok(cc.mcpServers.length === 1 && String(cc.mcpServers[0]).includes('my-mcp'), '51 MCP 服务器检测并报告');
        ok(src.sources.find((s) => s.id === 'cursor').detected === false, '51 未安装来源 detected=false');

        const pv = await panel51.foreignPreview({ source: 'claude-code' });
        ok(pv.ok === true && pv.preview && pv.preview.ok === true, '51 预览返回导入计划');
        ok(pv.report.mcpServers.length === 1, '51 预览报告含 MCP');
        ok(!(await fs.stat(path.join(env51.dsh, 'skills')).then(() => true, () => false)), '51 预览不写 ~/.dsh');

        const dry = await panel51.foreignImport({ source: 'claude-code' });
        ok(dry.ok === true && dry.dryRun === true, '51 导入默认 dry-run');
        ok(!(await fs.stat(path.join(env51.dsh, 'skills')).then(() => true, () => false)), '51 dry-run 不写盘');

        const r = await panel51.foreignImport({ source: 'claude-code', confirm: true });
        ok(r.ok === true && r.dryRun === false, '51 导入执行');
        ok(await fs.readFile(path.join(env51.dsh, 'skills', 'demo-skill', 'SKILL.md'), 'utf8') === '# demo skill', '51 技能已写入 ~/.dsh/skills');
        ok(await fs.readFile(path.join(env51.dsh, 'AGENTS.md'), 'utf8') === '# global instructions', '51 全局指令写入 AGENTS.md');
      } finally {
        await rmTemp(env51.dir);
      }
    }

    console.log('52) 会话 Rewind v1：预览/分叉，原会话零改动（zstd 会话日志）');
    {
      if (typeof zlib.zstdCompressSync !== 'function') {
        ok(true, '52 跳过（运行时 Node 无内置 zstd，需 ≥22.15/23.8）');
      } else {
        const env52 = await mkTmpHome();
        try {
          const projDir = path.join(env52.dsh, 'sessions', '--tmp-proj--');
          const sessDir = path.join(projDir, 'sess-rewind');
          await fs.mkdir(sessDir, { recursive: true });
          const header = { type: 'session', version: 4, id: 'sess-rewind', createdAt: 1724544000000, cwd: '/tmp/proj', delegationDepth: 0, isSeeded: true };
          const recs = [
            JSON.stringify({ type: 'user/message', seq: 0, time: 1000, data: { id: 'm0', role: 'user', content: [], source: { kind: 'user' } } }),
            JSON.stringify({ type: 'assistant/message', seq: 1, time: 2000, data: { id: 'm1', role: 'assistant', content: [] } }),
            JSON.stringify({ type: 'user/message', seq: 2, time: 3000, data: { id: 'm2', role: 'user', content: [], source: { kind: 'user' } } }),
            JSON.stringify({ type: 'assistant/message', seq: 3, time: 4000, data: { id: 'm3', role: 'assistant', content: [] } }),
          ];
          const logPath = path.join(sessDir, 'session.v4.jsonl.zstd');
          const logBuf = Buffer.concat([
            zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
            zlib.zstdCompressSync(Buffer.from(`${recs.join('\n')}\n`)),
          ]);
          await fs.writeFile(logPath, logBuf);

          const mock52 = makeCtx({ home: env52.home, dsh: env52.dsh });
          plugin(mock52.ctx, {});
          const panel52 = mock52.services.find((s) => s.name === 'backupPanel');

          const list = await panel52.sessionRewindList();
          ok(list.ok === true && list.sessions.some((s) => s.id === 'sess-rewind'), '52 列出可回退会话');

          const pv = await panel52.sessionRewindPreview('sess-rewind', 2);
          ok(pv.ok === true && pv.keepRecords === 2 && pv.dropRecords === 2, `52 预览切在 seq=2：保留 2 丢弃 2（实际 ${pv.keepRecords}/${pv.dropRecords}）`);
          ok((await fs.readdir(projDir)).length === 1, '52 预览不写盘（项目目录仍只有原会话）');

          const dry = await panel52.sessionRewindApply({ session: 'sess-rewind', seq: 2 });
          ok(dry.ok === true && dry.dryRun === true, '52 apply 默认 dry-run');
          ok((await fs.readdir(projDir)).length === 1, '52 dry-run 不写盘');

          const before = await fs.readFile(logPath);
          const ap = await panel52.sessionRewindApply({ session: 'sess-rewind', seq: 2, confirm: true });
          ok(ap.ok === true && ap.dryRun === false && typeof ap.newId === 'string', '52 分叉执行');
          const after = await fs.readFile(logPath);
          ok(before.equals(after), '52 原会话字节未改动');

          const entries = await fs.readdir(projDir);
          ok(entries.length === 2 && entries.includes(ap.newId), '52 新会话目录已创建');

          const list2 = await panel52.sessionRewindList();
          ok(list2.sessions.some((s) => s.id === ap.newId), '52 新会话 header 可被解析并列出');
          const pv2 = await panel52.sessionRewindPreview(ap.newId, 999);
          ok(pv2.ok === true && pv2.keepRecords === 2, `52 新会话含 2 条保留记录（实际 ${pv2.keepRecords}）`);
        } finally {
          await rmTemp(env52.dir);
        }
      }
    }

    console.log('53) 外部聊天记录导入 v1：Claude Code → DSH v4 会话');
    {
      if (typeof zlib.zstdCompressSync !== 'function') {
        ok(true, '53 跳过（运行时 Node 无内置 zstd，需 ≥22.15/23.8）');
      } else {
        const env53 = await mkTmpHome();
        try {
          const claudeDir = path.join(env53.home, '.claude', 'projects', '-Users-xiao-proj');
          await fs.mkdir(claudeDir, { recursive: true });
          const claudeFile = path.join(claudeDir, 'sess-abc123.jsonl');
          const lines53 = [
            JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '你好' }] } }),
            JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: '你好，有什么可以帮你？' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/a.txt' } }] } }),
            JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body' }] } }),
            JSON.stringify({ type: 'summary', summary: 'x' }),
          ];
          await fs.writeFile(claudeFile, lines53.join('\n'));
          const before53 = await fs.readFile(claudeFile);

          const mock53 = makeCtx({ home: env53.home, dsh: env53.dsh });
          plugin(mock53.ctx, {});
          const panel53 = mock53.services.find((s) => s.name === 'backupPanel');
          const noCwdDir = path.join(env53.dsh, 'sessions', '_no-cwd');

          const src53 = await panel53.chatSources();
          ok(src53.ok === true && src53.detected === true && src53.sessions.length === 1, `53 检测到 Claude Code 会话（实际 ${src53.sessions.length}）`);
          const sid = src53.sessions[0].id;
          ok(src53.sessions[0].messages === 3, `53 解析出 3 条消息（实际 ${src53.sessions[0].messages}）`);

          const pv53 = await panel53.chatPreview({ session: sid });
          ok(pv53.ok === true && pv53.messages === 3 && pv53.events === 15 && pv53.toolCount === 1, `53 预览：3 消息 / 15 事件（实际 ${pv53.messages}/${pv53.events}）`);
          ok(pv53.dryRun === true, '53 预览为 dry-run');
          ok((await fs.stat(noCwdDir).then(() => true, () => false)) === false, '53 预览不写盘');

          const dry53 = await panel53.chatApply({ session: sid });
          ok(dry53.ok === true && dry53.dryRun === true, '53 apply 默认 dry-run');

          const ap53 = await panel53.chatApply({ session: sid, confirm: true });
          ok(ap53.ok === true && ap53.dryRun === false, '53 导入执行');
          ok(await fs.stat(ap53.path).then(() => true, () => false), '53 会话日志已落盘');

          const list53 = await panel53.sessionRewindList();
          ok(list53.sessions.some((s) => s.id === ap53.newId), '53 新会话可被解析并列出');
          const pv2_53 = await panel53.sessionRewindPreview(ap53.newId, 999);
          ok(pv2_53.ok === true && pv2_53.keepRecords === 15, `53 新会话含 15 个导入事件（实际 ${pv2_53.keepRecords}）`);
          ok((await fs.readFile(claudeFile)).equals(before53), '53 原 Claude 会话文件零改动');
        } finally {
          await rmTemp(env53.dir);
        }
      }
    }

    console.log('54) 外部聊天记录导入:Codex rollout → DSH v4 会话');
    {
      if (typeof zlib.zstdCompressSync !== 'function') {
        ok(true, '54 跳过(运行时 Node 无内置 zstd)');
      } else {
        const env54 = await mkTmpHome();
        try {
          const codexDir = path.join(env54.home, '.codex', 'sessions', '2026', '10', '27');
          await fs.mkdir(codexDir, { recursive: true });
          const codexFile = path.join(codexDir, 'rollout-2026-10-27T10-00-00-01a17b45-7a56-71c1-89ec-b09cb3b7bbd7.jsonl');
          const lines54 = [
            JSON.stringify({ timestamp: '2026-10-27T02:00:00.000Z', type: 'session_meta', payload: { id: '01a17b45-7a56-71c1-89ec-b09cb3b7bbd7', cwd: '/tmp/codex-proj', cli_version: '0.9.0' } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我看看目录' }] } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:02.000Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: '先列目录' }], encrypted_content: 'xx' } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好,我来列一下' }] } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:04.000Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":["ls"]}', call_id: 'call_1' } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:05.000Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' } }),
            JSON.stringify({ timestamp: '2026-10-27T02:00:06.000Z', type: 'event_msg', payload: { type: 'token_count', info: {} } }),
          ];
          await fs.writeFile(codexFile, lines54.join('\n'));
          const before54 = await fs.readFile(codexFile);

          const mock54 = makeCtx({ home: env54.home, dsh: env54.dsh });
          plugin(mock54.ctx, {});
          const panel54 = mock54.services.find((s) => s.name === 'backupPanel');

          const src54 = await panel54.chatSources();
          const codexSrc = (src54.sources || []).find((s) => s.id === 'codex');
          ok(codexSrc?.detected === true && codexSrc?.count === 1, `54 chatSources 检出 Codex(${JSON.stringify(codexSrc)})`);
          const codexSession = (src54.sessions || []).find((s) => s.source === 'codex');
          ok(codexSession?.messages === 4, `54 解析出 4 条消息(实际 ${codexSession?.messages})`);
          ok(String(codexSession?.id || '').startsWith('codex-'), '54 会话 id 带 codex- 前缀');

          const pv54 = await panel54.chatPreview({ source: 'codex', session: codexSession.id });
          ok(pv54.ok === true && pv54.messages === 4 && pv54.events === 21 && pv54.toolCount === 1, `54 预览:4 消息 / 21 事件(实际 ${pv54.messages}/${pv54.events})`);
          ok(pv54.dryRun === true && pv54.source === 'codex', '54 预览为 dry-run 且来源=codex');

          const ap54 = await panel54.chatApply({ source: 'codex', session: codexSession.id, confirm: true });
          ok(ap54.ok === true && ap54.dryRun === false, '54 导入执行');
          const pv2_54 = await panel54.sessionRewindPreview(ap54.newId, 999);
          ok(pv2_54.ok === true && pv2_54.keepRecords === 21, `54 新会话含 21 个事件(实际 ${pv2_54.keepRecords})`);
          ok((await fs.readFile(codexFile)).equals(before54), '54 原 Codex 会话文件零改动');

          const pv54b = await panel54.chatPreview({ session: codexSession.id });
          ok(pv54b.ok === true && pv54b.source === 'codex', '54 省略 source 时按 id 前缀推断为 codex');
        } finally {
          await rmTemp(env54.dir);
        }
      }
    }

    console.log(`\n结果: ${checks - failures}/${checks} 通过`);
    if (failures) process.exitCode = 1;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export { installSmokeStubs, makeCtx, mkTmpHome, makeTarGz, makeZstdSessionLog, tarList, rmTemp };

if (process.argv[1] && path.resolve(process.argv[1]) === path.join(HERE, 'smoke.mjs')) main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
