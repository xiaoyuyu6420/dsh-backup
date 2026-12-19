import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function stable(version) {
  assert.match(version ?? '', /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'A stable x.y.z version is required');
  return version.split('.').map(BigInt);
}
export function checkLatest(candidate, latest) {
  const a = stable(candidate);
  const b = stable(latest);
  const i = a.findIndex((value, index) => value !== b[index]);
  assert.ok(i < 0 || a[i] > b[i], 'Refusing to move latest backwards: ' + latest + ' → ' + candidate);
}
export function githubLatest(candidate, tag) {
  assert.match(tag ?? '', /^v/, 'GitHub Latest does not have a v-prefixed version');
  checkLatest(candidate, tag.slice(1));
}
export function classify(metadata, expectedIntegrity) {
  if (metadata === null) return 'missing';
  assert.equal(metadata.dist?.integrity, expectedIntegrity, 'This npm version exists with different bytes; bump the version.');
  return 'same';
}
function integrity(file) {
  return 'sha512-' + createHash('sha512').update(fs.readFileSync(file)).digest('base64');
}
async function getMetadata(spec, { optional = false } = {}) {
  const url = 'https://registry.npmjs.org/' + encodeURIComponent('@xiaoyuyu6420/dsh-backup') + '/' + encodeURIComponent(spec);
  const result = await fetch(url, { signal: AbortSignal.timeout(15_000), cache: 'no-store',
    headers: { 'Cache-Control': 'no-cache' } });
  if (result.status === 404 && optional) return null;
  assert.ok(result.ok, 'Registry returned HTTP ' + result.status + ' for ' + spec);
  return result.json();
}
async function main(mode, requested) {
  const info = JSON.parse(fs.readFileSync('.release/package-info.json'));
  const pkg = JSON.parse(fs.readFileSync('package.json'));
  stable(requested);
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main', 'Release from main only');
  assert.equal(requested, pkg.version, 'Requested version must match package.json');
  assert.equal(requested, info.version, 'Artifact version must match the request');
  assert.equal(info.name, pkg.name);
  assert.equal(info.integrity, integrity('.release/plugin.tgz'), 'Artifact bytes do not match package integrity');
  if (mode === 'preflight') {
    checkLatest(requested, (await getMetadata('latest')).version);
    console.log(classify(await getMetadata(requested, { optional: true }), info.integrity));
  } else if (mode === 'github-latest') {
    githubLatest(requested, fs.readFileSync(0, 'utf8').trim());
  } else if (mode === 'published') {
    assert.equal(classify(await getMetadata(requested), info.integrity), 'same');
  } else if (mode === 'latest') {
    const latest = await getMetadata('latest');
    assert.equal(latest.version, requested);
    assert.equal(classify(latest, info.integrity), 'same');
  } else {
    throw new Error('Unknown release check: ' + mode);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(...process.argv.slice(2));
