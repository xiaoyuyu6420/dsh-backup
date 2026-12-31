import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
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
const PACKAGE = '@xiaoyuyu6420/dsh-backup';
const REGISTRY = 'https://registry.npmjs.org/';
const BASE = REGISTRY + encodeURIComponent(PACKAGE);
const budgets = { preflight: 60_000, published: 15 * 60_000, latest: 10 * 60_000 };

class Pending extends Error {
  constructor(message, retryAfter = 0) {
    super(message);
    this.retryAfter = retryAfter;
  }
}

function retryAfterMs(header, now) {
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  return Math.max(0, Date.parse(header) - now) || 0;
}

// npm may acknowledge an upload before the version, package index and tarball
// have propagated. Only poll public reads. Never retry a publish or tag write here.
export async function checkRegistry(mode, artifact, {
  fetch: request = globalThis.fetch, now = Date.now, wait = delay, log = console.error,
} = {}) {
  const { name, version, integrity: expected } = artifact;
  assert.equal(name, PACKAGE);
  stable(version);
  assert.ok(Object.hasOwn(budgets, mode), 'Unknown registry check');
  const start = now();
  const deadline = start + budgets[mode];
  const tarball = REGISTRY + PACKAGE + '/-/dsh-backup-' + version + '.tgz';

  async function read(key, optional = false) {
    const url = key === 'tarball' ? tarball : key === 'index' ? BASE : BASE + '/' + key;
    const remaining = deadline - now();
    if (remaining <= 0) throw new Pending('deadline reached before ' + key);
    try {
      const res = await request(url, {
        signal: AbortSignal.timeout(Math.min(15_000, remaining)),
        cache: 'no-store', redirect: 'error', headers: { 'Cache-Control': 'no-cache' },
      });
      const message = 'npm ' + key + ' returned HTTP ' + res.status;
      if (res.status !== 200) {
        await res.body?.cancel();
        if (optional && res.status === 404) return null;
        if ([404, 408, 429].includes(res.status) || res.status >= 500) {
          throw new Pending(message, retryAfterMs(res.headers.get('retry-after'), now()));
        }
        throw new Error(message);
      }
      if (key === 'tarball') {
        const hash = createHash('sha512');
        for await (const chunk of res.body) hash.update(chunk);
        assert.equal('sha512-' + hash.digest('base64'), expected, 'Downloaded tarball has different bytes');
        return;
      }
      const data = await res.json();
      assert.equal(data?.name, name, 'Unexpected npm metadata for ' + key);
      return data;
    } catch (err) {
      const code = err.cause?.code ?? err.code;
      if (err.name === 'TimeoutError' || err.name === 'AbortError' ||
          ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'].includes(code)) {
        throw new Pending('npm ' + key + ' request failed (' + (code ?? err.name) + ')');
      }
      throw err;
    }
  }

  function verify(entry) {
    assert.equal(entry?.name, name, 'Unexpected package name');
    assert.equal(entry.version, version, 'Unexpected registry version');
    classify(entry, expected);
    assert.equal(entry.dist.tarball, tarball, 'Unexpected npm tarball URL');
  }

  async function probe() {
    const direct = await read(mode === 'latest' ? 'latest' : version, mode === 'preflight');
    if (mode === 'latest') checkLatest(version, direct.version);
    if (direct && (mode !== 'latest' || direct.version === version)) verify(direct);

    const index = await read('index');
    const tag = index['dist-tags']?.latest;
    checkLatest(version, tag);
    assert.ok(index.versions && typeof index.versions === 'object' && !Array.isArray(index.versions),
      'Missing npm version index');
    const indexed = index.versions[version];
    if (indexed !== undefined) verify(indexed);

    if (mode === 'preflight') {
      const latest = await read('latest');
      checkLatest(version, latest.version);
      if (latest.version === version) verify(latest);
      if (direct || indexed || latest.version === version) return 'same';
      if (tag === version || index['dist-tags']['candidate-' + version] === version) {
        throw new Pending('npm already has a tag for ' + version + ' but its metadata is missing');
      }
      return 'missing';
    }
    if (!indexed) throw new Pending('npm index does not yet list ' + version);
    if (mode === 'published') return read('tarball');
    if (direct.version !== version || tag !== version) {
      throw new Pending('npm latest still reports ' + direct.version + ' / ' + tag);
    }
  }

  for (let pause = 5_000; ; pause = Math.min(30_000, pause * 2)) {
    try {
      return await probe();
    } catch (err) {
      if (!(err instanceof Pending)) throw err;
      const remaining = deadline - now();
      const ms = Math.max(pause, err.retryAfter);
      if (remaining < ms) {
        throw new Error('npm ' + mode + ' check for ' + version + ' exceeded its retry budget. ' +
          err.message + '. Check the registry and resume failed jobs on this commit. Do not republish.');
      }
      log('npm ' + mode + ' ' + version + ' after ' + Math.round((now() - start) / 1000) +
        's. ' + err.message + '. Checking again in ' + Math.ceil(ms / 1000) + 's.');
      await wait(ms);
    }
  }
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
  if (mode === 'github-latest') {
    githubLatest(requested, fs.readFileSync(0, 'utf8').trim());
  } else {
    const state = await checkRegistry(mode, info);
    if (mode === 'preflight') console.log(state);
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(...process.argv.slice(2));
