import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLatest, classify, githubLatest, stable } from './release-guard.mjs';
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
