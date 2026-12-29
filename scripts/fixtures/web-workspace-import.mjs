import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { decodeZstdLog } from '../../lib/session-log.js';
import { readZipEntry } from '../../lib/zip.js';

// DSH 0.4, isolated profile only. Exercise the actual browser controls against an
// existing, different registry. The RPC tests alone cannot verify those controls.
export async function testWorkspaceImport({ dir, home, page, panel, rpc, restart, stopHost, label, check }) {
  const native = (method, request) => page.evaluate(async ({ method, request }) => {
    const res = await fetch('/api/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args: { request } } }),
    });
    const data = await res.json();
    if (!res.ok || data.result?.ok === false) throw new Error(method + ' failed');
    return data.result?.value ?? data.result;
  }, { method, request });
  const createWorkspace = async name => {
    const root = path.join(dir, name);
    fs.mkdirSync(root);
    return (await native('workspace/create', { path: root })).workspace.workspaceId;
  };
  const registry = path.join(home, 'storages', 'workspace.json');
  const workspaces = () => JSON.parse(fs.readFileSync(registry, 'utf8')).tables.workspaces;
  const logs = path.join(home, 'sessions');
  const waitFor = async (condition, state = 'workspace registry') => {
    for (let i = 0; i < 100; i++) {
      try {
        const result = condition();
        if (result) return result;
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Workspace fixture did not flush: ${state}`);
  };
  const workspaceId = await createWorkspace('source-project');
  const { sessionId } = await native('session/create', { workspaceId });
  const title = 'Synthetic import test';
  await native('session/rename', { sessionId, title });
  const rel = await waitFor(() => fs.readdirSync(logs, { recursive: true }).find(file =>
    path.basename(file) === 'session.v4.jsonl.zstd' && path.basename(path.dirname(file)) === sessionId), 'native log');
  const session = path.join(logs, rel);
  // The native logger batches writes. A nonempty file may contain only a
  // header, and reopening it can append session/end-seed after the UI mounts.
  // Wait for those actual events, not for a delay or a stable-looking size.
  const committedLog = type => {
    const bytes = fs.readFileSync(session);
    try {
      const events = decodeZstdLog(bytes, { checkHeaderFrame: true }).lines.map(line => JSON.parse(line));
      return events.some(e => e.type === type) && bytes;
    } catch { return false; } // A frame may still be in flight.
  };
  await waitFor(() => workspaces()[workspaceId]?.sessionIds?.includes(sessionId) && committedLog('session/title'), 'session/title');
  await stopHost();
  await restart();
  const address = { kind: 'session', sessionId };
  await native('session/events', { address });
  const original = await waitFor(() => committedLog('session/end-seed'), 'session/end-seed');
  const archive = (await rpc('exportConfig', { options: {} })).body.result?.value;
  assert.ok(archive?.ok, archive?.summary);
  const archived = await readZipEntry(archive.path, path.relative(home, session).split(path.sep).join('/'));
  check('web ZIP contains the complete native session bytes', archived.equals(original));
  await stopHost();
  fs.renameSync(registry, path.join(dir, 'original-registry'));
  fs.renameSync(path.dirname(session), path.join(dir, 'original-session'));
  await restart();
  const local = await createWorkspace('target-project');
  await waitFor(() => workspaces()[local] && !workspaces()[workspaceId]);
  await panel.getByRole('tab', { name: label('Settings', '设置'), exact: true }).click();
  const input = panel.locator('input[placeholder$=".zip"]');
  const preview = panel.getByRole('button', { name: label('Preview import', '预览导入'), exact: true });
  const plan = panel.locator('.dsb-import-plan');
  const apply = plan.getByRole('button', { name: label('Apply import', '应用导入'), exact: true });
  await input.fill(archive.path);
  await preview.click();
  await plan.waitFor();
  await input.fill(archive.path + '.another.zip');
  check('editing the ZIP path clears the prior confirmation', await plan.count() === 0);
  await input.fill(archive.path);
  await preview.click();
  await plan.waitFor();
  const password = panel.locator('.dsb-card').filter({ has: page.locator('input[placeholder$=".zip"]') })
    .locator('input[type="password"]');
  await password.fill('test');
  check('editing the ZIP password clears the prior confirmation', await plan.count() === 0);
  await password.fill('');
  await preview.click();
  await plan.waitFor();
  const overwrite = plan.locator('[data-overwrite="storages/workspace.json"]');
  check('workspace conflicts default to keeping the existing registry', !await overwrite.isChecked());
  await plan.getByRole('button', { name: label('Deselect all', '取消全选'), exact: true }).click();
  check('an empty import selection cannot write', await apply.isDisabled());
  await plan.locator('[data-section="workspaces"]').check();
  await plan.locator('[data-section="sessions"]').check();
  await overwrite.check();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/backupPanel/importApply')),
    apply.click(),
  ]);
  const args = response.request().postDataJSON().payload.args.options;
  const applied = (await response.json()).result?.value;
  check('web import sends the confirmed sections, overwrite and preview identity',
    applied?.ok && /^[a-f0-9]{64}$/.test(args.previewIdentity) && args.sections.sort().join() === 'sessions,workspaces'
      && args.decisions['storages/workspace.json'] === 'overwrite');
  check('web import restores the archived session bytes', fs.readFileSync(session).equals(archived));
  await stopHost();
  await restart();
  check('web import restores native workspace membership after restart',
    workspaces()[workspaceId]?.sessionIds.includes(sessionId) && !workspaces()[local]);
  check('DSH can reopen the imported session and read its title',
    JSON.stringify(await native('session/events', { address })).includes(title));
}
