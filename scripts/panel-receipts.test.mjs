import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveRevision, panelReceipts, saveRestore, saveVerification } from '../lib/panel-receipts.js';

const name = 'dsh-20261218-130001000.tar.gz';
const home = '/test/.dsh';

test('a receipt is tied to the current archive and the sidecars checked', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-receipts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const archive = join(dir, name);
  await fs.writeFile(archive, 'original');
  await fs.writeFile(archive + '.sha256', 'expected');
  await saveVerification(dir, name, await archiveRevision(dir, name), true);
  assert.equal((await panelReceipts(dir, home, name)).verification.state, 'verified');
  assert.equal((await panelReceipts(dir, home, 'dsh-other.tar.gz')).verification, null);
  await fs.utimes(archive + '.sha256', new Date(0), new Date(0));
  assert.equal((await panelReceipts(dir, home, name)).verification.state, 'stale');
  await saveVerification(dir, name, await archiveRevision(dir, name), false);
  assert.equal((await panelReceipts(dir, home, name)).verification.state, 'failed');
  await fs.rm(archive);
  assert.equal((await panelReceipts(dir, home, name)).verification.state, 'stale');
});

test('restore history is separate from verification and does not cross DSH homes', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-receipts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal(await saveRestore(dir, home, name, true), true);
  assert.equal((await panelReceipts(dir, home, undefined)).restore.state, 'written');
  assert.equal((await panelReceipts(dir, '/other/.dsh', undefined)).restore, null);
  await saveRestore(dir, home, name, false);
  assert.equal((await panelReceipts(dir, home, undefined)).restore.state, 'failed');
  const record = JSON.stringify(await panelReceipts(dir, home, undefined));
  assert.ok(!record.includes(home));
});

test('malformed, missing or oversized receipts fail quietly', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-receipts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const receipt = join(dir, '.panel-verification.json');
  for (const content of ['{', ' '.repeat(2049), JSON.stringify({ at: new Date().toISOString(), state: 'verified', name: '../../file' })]) {
    await fs.writeFile(receipt, content);
    assert.equal((await panelReceipts(dir, home, name)).verification, null);
  }
  assert.equal(await saveRestore(join(dir, 'missing'), home, name, true), false);
});

test('encrypted archives must have a receipt from the encryption-aware check', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dsh-receipts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const archive = join(dir, name);
  await fs.writeFile(archive, 'ciphertext');
  await fs.writeFile(archive + '.sha256', 'expected');
  const revision = await archiveRevision(dir, name);
  await saveVerification(dir, name, revision, true, undefined, 'auto');
  assert.equal((await panelReceipts(dir, home, name, true)).verification.state, 'stale');
  await saveVerification(dir, name, revision, false, 'encryption', 'manual', true);
  const receipt = (await panelReceipts(dir, home, name, true)).verification;
  assert.equal(receipt.state, 'failed');
  assert.equal(receipt.reason, 'encryption');
  assert.equal(receipt.encrypted, true);
});
