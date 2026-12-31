import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkLatest, checkRegistry, classify, githubLatest, stable } from './release-guard.mjs';
test('release version is stable and is compared numerically', () => {
  assert.doesNotThrow(() => checkLatest('0.15.10', '0.15.9'));
  assert.doesNotThrow(() => checkLatest('0.15.0', '0.15.0'));
  assert.throws(() => checkLatest('0.14.9', '0.15.0'), /backwards/);
  for (const input of ['v0.15.0', '0.15.0-rc.1', '0.015.0', '0.15.0\nanything']) {
    assert.throws(() => stable(input), /stable/);
  }
});
test('resuming a partial release requires identical immutable registry bytes', () => {
  assert.equal(classify(null, 'sha512-good'), 'missing');
  assert.equal(classify({ dist: { integrity: 'sha512-good' } }, 'sha512-good'), 'same');
  assert.throws(() => classify({ dist: { integrity: 'sha512-bad' } }, 'sha512-good'), /different bytes/);
  assert.throws(() => classify({}, 'sha512-good'), /different bytes/);
});

test('GitHub recovery accepts an older Latest but never downgrades a newer one', () => {
  assert.doesNotThrow(() => githubLatest('0.15.0', 'v0.14.2'));
  assert.doesNotThrow(() => githubLatest('0.15.0', 'v0.15.0'));
  assert.throws(() => githubLatest('0.15.0', 'v0.16.0'), /backwards/);
  assert.throws(() => githubLatest('0.15.0', ''), /v-prefixed/);
  assert.throws(() => githubLatest('0.15.0', 'v0.15.0-rc.1'), /stable/);
});

const name = '@xiaoyuyu6420/dsh-backup';
const version = '0.15.2';
const bytes = Buffer.from('tested tarball');
const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const artifact = { name, version, integrity };
const tarball = 'https://registry.npmjs.org/' + name + '/-/dsh-backup-' + version + '.tgz';
const manifest = { name, version, dist: { integrity, tarball } };
const base = 'https://registry.npmjs.org/' + encodeURIComponent(name);
const packument = (latest = '0.15.1', entry = manifest) => ({
  name, 'dist-tags': { latest }, versions: entry ? { [version]: entry } : {},
});

// Fake the registry clock, not the retry budget. No test publishes or waits in real time.
function registry(answer) {
  let elapsed = 0;
  const requests = [];
  const options = {
    now: () => elapsed, log: () => {},
    wait: async ms => {
      assert.ok(ms > 0 && elapsed < 30 * 60_000, 'bounded, non-busy polling');
      elapsed += ms;
    },
    fetch: async (url, init) => {
      assert.ok(init.signal);
      assert.equal(init.cache, 'no-store');
      assert.equal(init.redirect, 'error');
      assert.equal(init.method ?? 'GET', 'GET');
      const key = url === tarball ? 'tarball' : url === base ? 'root' : url.slice(base.length + 1);
      requests.push([key, elapsed]);
      const reply = answer(key, elapsed, requests.length);
      if (reply instanceof Response) return reply;
      if (typeof reply === 'number') return new Response(null, { status: reply });
      return Response.json(reply);
    },
  };
  return { requests, elapsed: options.now, run: mode => checkRegistry(mode, artifact, options) };
}

test('preflight treats only a confirmed absence as missing and resumes an identical version', async () => {
  const withViews = (entry, direct) => registry(key => ({
    root: packument('0.15.1', entry), latest: { name, version: '0.15.1' }, [version]: direct,
  })[key]).run('preflight');
  assert.equal(await withViews(null, 404), 'missing');
  assert.equal(await withViews(manifest, 404), 'same');
  assert.equal(await withViews(null, manifest), 'same');
  await assert.rejects(withViews(manifest, { ...manifest, dist: { integrity: 'wrong' } }), /different bytes/);
  await assert.rejects(withViews(null, 403), /403/);
  await assert.rejects(withViews(null, 503), /503/);
  await assert.rejects(withViews(null, null), /metadata|manifest/i);
  const tagged = packument('0.15.1', null);
  tagged['dist-tags']['candidate-' + version] = version;
  const ambiguous = registry(key => key === version ? 404 :
    key === 'root' ? tagged : { name, version: '0.15.1' });
  await assert.rejects(ambiguous.run('preflight'), /already has a tag/);
});

test('candidate waits through delayed metadata, stale package index and tarball 404s', async () => {
  // 0.15.2 became visible after ~4 minutes. Its bytes were still unavailable until ~7 minutes.
  const r = registry((key, ms) => {
    if (key === version) return ms < 250_000 ? 404 : manifest;
    if (key === 'root') return packument('0.15.1', ms < 300_000 ? null : manifest);
    if (key === 'tarball') return ms < 420_000 ? 404 : new Response(bytes);
    assert.fail('unexpected request ' + key);
  });
  await r.run('published');
  assert.ok(r.elapsed() >= 420_000 && r.elapsed() <= 450_000);
  assert.ok(r.requests.filter(([key]) => key === 'tarball').length >= 2);
});

test('latest waits for both npm views and refuses to downgrade a newer release', async () => {
  const r = registry((key, ms) => {
    if (key === 'latest') return ms < 60_000 ? { name, version: '0.15.1' } : manifest;
    if (key === 'root') return packument(ms < 150_000 ? '0.15.1' : version);
    assert.fail('unexpected request ' + key);
  });
  await r.run('latest');
  assert.ok(r.elapsed() >= 150_000);
  for (const view of ['root', 'latest']) {
    const newer = registry(key => key === 'root' ? packument(view === key ? '0.16.0' : version)
      : view === key ? { name, version: '0.16.0' } : manifest);
    await assert.rejects(newer.run('latest'), /backwards/);
    assert.equal(newer.elapsed(), 0);
  }
});

test('only transient failures are retried, respecting npm Retry-After', async () => {
  const r = registry((key, ms, n) => {
    if (n === 1) return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
    if (n === 2) throw new DOMException('temporary timeout', 'TimeoutError');
    if (n === 3) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    if (n === 4) return 503;
    return key === 'root' ? packument() : key === version ? manifest : new Response(bytes);
  });
  await r.run('published');
  assert.ok(r.requests[1][1] >= 60_000);
  for (const reply of [401, 403, 400, new Response('not-json'), { ...manifest, name: 'wrong' },
    { ...manifest, version: '0.15.3' }, { ...manifest, dist: { ...manifest.dist, integrity: 'wrong' } }]) {
    const broken = registry(key => key === 'root' ? packument() : reply);
    await assert.rejects(broken.run('published'));
    assert.equal(broken.elapsed(), 0);
  }
});

test('a wrong download URL or different archive bytes stops before public installs', async () => {
  const wrong = { ...manifest, dist: { integrity, tarball: 'https://example.invalid/wrong.tgz' } };
  const altered = registry(key => key === 'root' ? packument() : key === version ? manifest : new Response('wrong'));
  await assert.rejects(altered.run('published'), /different bytes/);
  const redirected = registry(key => key === 'root' ? packument() : wrong);
  await assert.rejects(redirected.run('published'), /tarball/i);
  assert.ok(redirected.requests.every(([key]) => [version, 'root'].includes(key)));
  assert.equal(redirected.elapsed() + altered.elapsed(), 0);
});

test('persistent unavailability ends with the failing phase and last HTTP status', async () => {
  for (const mode of ['published', 'latest']) {
    const r = registry(() => 404);
    await assert.rejects(r.run(mode), new RegExp(mode + '.*404', 'i'));
    assert.ok(r.elapsed() >= 300_000 && r.elapsed() <= 900_000);
    assert.ok(r.requests.length < 100);
  }
});
