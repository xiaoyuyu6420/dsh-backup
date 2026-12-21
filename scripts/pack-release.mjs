import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const output = path.resolve(process.argv[2] || '.release');
fs.mkdirSync(output, { recursive: true });
const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--ignore-scripts', '--json', '--pack-destination', output], {
    cwd, encoding: 'utf8', shell: process.platform === 'win32',
  });
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr || result.stdout);
const [pack] = JSON.parse(result.stdout);
const files = pack.files.map(({ path }) => path);
for (const required of ['lib/index.js', 'lib/client.js', 'rescue/rescue.mjs', 'cordis.patch.yml',
  'package.json', 'README.md', 'README.en.md', 'LICENSE']) {
  assert.ok(files.includes(required), 'Missing package entry: ' + required);
}
const packagePolicy = /^(lib\/|rescue\/|cordis\.patch\.yml$|package\.json$|README(\.en)?\.md$|CONTRIBUTING\.md$|LICENSE$|docs\/(?:CHANGELOG(?:\.en)?\.md$|INSTALL\.md$|advanced\.zh\.md$|compatibility\.md$|troubleshooting\.zh\.md$|releases\/\d+\.\d+\.\d+\.md$|guides\/(?:backup-before-upgrade|move-dsh-to-new-computer|restore-dsh-when-it-wont-start)\.md$|assets\/backup-(?:header\.svg|overview-zh\.png)$))/;
assert.ok(files.every(file => packagePolicy.test(file)), 'Unexpected file in npm package');
for (const readme of ['README.md', 'README.en.md']) {
  const text = fs.readFileSync(path.join(cwd, readme), 'utf8');
  for (const [, link] of text.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^(https?:|#)/.test(link)) continue;
    assert.ok(files.includes(link.split('#')[0]), 'Broken packaged README link: ' + link);
  }
}
const tarball = path.join(output, 'plugin.tgz');
fs.renameSync(path.join(output, pack.filename), tarball);
assert.equal(pack.integrity, 'sha512-' + createHash('sha512').update(fs.readFileSync(tarball)).digest('base64'));
fs.writeFileSync(path.join(output, 'package-info.json'), JSON.stringify({
  name: pack.name, version: pack.version, integrity: pack.integrity,
}, null, 2) + '\n');
console.log(tarball, pack.version, pack.integrity);
