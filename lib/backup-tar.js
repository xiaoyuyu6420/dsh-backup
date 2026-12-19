import { lstat, rm, stat } from 'node:fs/promises';
import { win32, join } from 'node:path';
import { safeRelativePath, tarLiteralPattern } from './paths.js';
import { fileURLToPath } from 'node:url';

const ACCESS_VIOLATION = 0xc0000005;
const MAX_HELD_LOG_RETRIES = 3;
const cancelled = (signal) => {
  if (signal?.aborted) throw new Error('操作已取消');
};
const runner = fileURLToPath(new URL('./backup-tar-runner.js', import.meta.url));

// Only these known dsh-drydock runtime logs are dispensable. Never infer
// optionality from ".log", the source permissions, or the tar exit code alone.
export function isOptionalRuntimeLog(rel) {
  try { safeRelativePath(rel); } catch { return false; }
  return /^profiles\/[^/]+\/(?:open-boot(?:-window\.stderr)?|rescue-daemon)\.log$/.test(rel);
}

async function heldRuntimeLogs(error, { sourceRoot, archiveBase, executable }) {
  const name = win32.basename(executable).toLowerCase().replace(/\.exe$/, '');
  if (error.exitCode !== 1 || !error.stderr || !sourceRoot || !archiveBase) return [];
  const logs = new Set();
  for (const line of error.stderr.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const diagnostic = /^([^:]+): (.*)$/.exec(line);
    if (!diagnostic || diagnostic[1].toLowerCase().replace(/\.exe$/, '') !== name) return [];
    const detail = diagnostic[2];
    if (/^Error exit delayed from previous errors\.?$/.test(detail)) continue;
    const member = /^Couldn't open (.+): Permission denied$/.exec(detail)?.[1]?.replace(/^\.\//, '');
    if (!member?.startsWith(archiveBase + '/')) return [];
    const rel = member.slice(archiveBase.length + 1);
    if (!isOptionalRuntimeLog(rel)) return [];
    // Do not exclude a directory or symlink even if its name looks like a log.
    if (!(await lstat(join(sourceRoot, rel)).catch(() => null))?.isFile()) return [];
    logs.add(rel);
  }
  return [...logs];
}

/** Create an archive under host process containment, with bounded Windows recovery.
 * #138 reports MSYS tar crashing through the host launcher while Node spawn
 * succeeds. The Node intermediary remains in the host's Windows Job, and its
 * ordinary (non-detached) tar child inherits that Job and the scrubbed environment.
 * This is a recovery path, not a claim about the underlying native crash cause.
 */
export async function createBackupArchive({
  subprocess, argv, cwd, archive, signal, sourceRoot, archiveBase,
  platform = process.platform,
}) {
  async function attempt(command) {
    cancelled(signal);
    const proc = subprocess.spawn({
      argv: command, cwd, signal, graceMs: 5000,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 8192, spill: { maxBytes: 1 << 20 } },
        stderr: { maxBytes: 8192, spill: { maxBytes: 1 << 20 } },
      },
    });
    let outcome;
    try {
      outcome = await proc.done;
      if (signal?.aborted || outcome.signal != null || outcome.exitCode !== 0) {
        // done describes the direct process. A gzip descendant may still own
        // the output file; settle the managed range before deleting/retrying.
        proc.terminate();
      }
      await proc.waitForExit?.(); // Older supported hosts may lack this method.
    } catch (error) {
      proc.terminate();
      await proc.waitForExit?.();
      cancelled(signal);
      throw error;
    }
    cancelled(signal);
    if (outcome.signal == null && outcome.exitCode === 0) return;
    const bytes = await stat(archive).then(s => s.size, () => 0);
    const stderrResult = proc.collected?.stderr?.readFrom(0);
    const stderr = stderrResult?.text || '';
    const stdout = proc.collected?.stdout?.readFrom(0)?.text || '';
    const code = outcome.exitCode;
    const hex = platform === 'win32' && Number.isInteger(code)
      ? ` (0x${(code >>> 0).toString(16).padStart(8, '0').toUpperCase()})` : '';
    const status = outcome.signal != null ? `signal=${outcome.signal}` : `exit=${code}${hex}`;
    const error = new Error(`tar 归档失败 ${status}; 已写入 ${bytes} 字节; 程序=${command[0]}; ${stderr || `stderr 为空${stdout ? `; stdout=${stdout}` : ''}`}`);
    Object.assign(error, { exitCode: code, signal: outcome.signal, executable: command[0], archiveBytes: bytes, stderr: stderrResult?.lossy ? '' : stderr });
    throw error;
  }

  try {
    await attempt(argv);
    return { executable: argv[0], retried: false };
  } catch (original) {
    cancelled(signal);
    if (platform !== 'win32' || original.signal != null) throw original;
    const executable = argv[0];
    const accessViolation = [ACCESS_VIOLATION, ACCESS_VIOLATION - 2 ** 32].includes(original.exitCode);
    async function retryFresh(command) {
      // Never append to or publish an incomplete archive.
      await rm(archive, { force: true });
      await attempt(command);
    }
    if (accessViolation) {
      try {
        await retryFresh([process.execPath, runner, ...argv]);
        return { executable, retried: true };
      } catch (error) {
        cancelled(signal);
        throw new Error(`${original.message}\nNode 启动器重试失败: ${error.message}`, { cause: error });
      }
    }

    // System32 bsdtar can stop at the first unreadable entry. Retry only when
    // stderr proves a new, exact allowlisted log was denied. A repeated denial,
    // a required file, or a different error stops recovery immediately.
    const omitted = new Set();
    const diagnostics = [original.message];
    let last = original;
    for (let i = 0; i < MAX_HELD_LOG_RETRIES; i++) {
      if (last.signal != null) break;
      const logs = await heldRuntimeLogs(last, { sourceRoot, archiveBase, executable });
      if (!logs.length || logs.some(rel => omitted.has(rel))) break;
      for (const rel of logs) omitted.add(rel);
      // Leading ^ anchors bsdtar excludes; preserve same-suffix workspace paths.
      const excludes = [...omitted].map(rel => `--exclude=^${tarLiteralPattern(`${archiveBase}/${rel}`, 'bsd')}`);
      try {
        await retryFresh([executable, ...excludes, ...argv.slice(1)]);
        return { executable, retried: true, omittedRuntimeLogs: [...omitted] };
      } catch (error) {
        cancelled(signal);
        last = error;
        diagnostics.push(`排除占用的运行日志后重试失败: ${error.message}`);
      }
    }
    if (last === original) throw original;
    throw new Error(diagnostics.join('\n'), { cause: last });
  }
}
