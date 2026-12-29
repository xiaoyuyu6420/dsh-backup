import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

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
  const waitFor = async condition => {
    for (let i = 0; i < 100; i++) {
      try {
        const result = condition();
        if (result) return result;
      } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Workspace fixture did not flush');
  };
  const workspaceId = await createWorkspace('source-project');
  const { sessionId } = await native('session/create', { workspaceId });
  await native('session/rename', { sessionId, title: 'Synthetic import test' });
  const rel = await waitFor(() => fs.readdirSync(logs, { recursive: true }).find(file =>
    path.basename(file) === 'session.v4.jsonl.zstd' && path.basename(path.dirname(file)) === sessionId));
  const session = path.join(logs, rel);
  await waitFor(() => workspaces()[workspaceId]?.sessionIds?.includes(sessionId) && fs.statSync(session).size);
  await stopHost();
  await restart();
  const original = fs.readFileSync(session);
  const archive = (await rpc('exportConfig', { options: {} })).body.result?.value;
  assert.ok(archive?.ok, archive?.summary);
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
  check('web import restores the archived session bytes', fs.readFileSync(session).equals(original));
  await stopHost();
  await restart();
  check('web import restores native workspace membership after restart',
    workspaces()[workspaceId]?.sessionIds.includes(sessionId) && !workspaces()[local]);
}
