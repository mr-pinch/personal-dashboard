import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// The dependency manifest must match what is actually pinned. test.sh mounts
// the files read-only under /bank-src and sets PD_BANK_DIR; without it the
// default is app/bank/ (next to worker/).
const BANK = process.env.PD_BANK_DIR ?? fileURLToPath(new URL('../../', import.meta.url));
const read = (rel: string): string => fs.readFileSync(`${BANK}/${rel}`, 'utf8');
const manifest = JSON.parse(read('DEPENDENCIES.json'));
function version(name: string): string {
  const dep = manifest.deps.find((d: { name: string }) => d.name === name);
  assert.ok(dep, `${name} missing from DEPENDENCIES.json`);
  return dep.version;
}

test('playwright-core version equals package.json', () => {
  const pkg = JSON.parse(read('worker/package.json'));
  assert.equal(pkg.dependencies['playwright-core'], version('playwright-core'));
});

test('package-lock.json has the same playwright-core version', () => {
  const lock = JSON.parse(read('worker/package-lock.json'));
  assert.equal(lock.packages['node_modules/playwright-core'].version, version('playwright-core'));
});

test('worker image digest equals manifest node-image', () => {
  const from = read('worker/Dockerfile').match(/^FROM (\S+)$/m)?.[1];
  assert.equal(from, version('node-image'));
});

test('chrome image digest equals manifest debian-image', () => {
  const from = read('chrome/Dockerfile').match(/^FROM (\S+)$/m)?.[1];
  assert.equal(from, version('debian-image'));
});

test('pinned chromium version equals manifest chromium', () => {
  const v = read('chrome/Dockerfile').match(/^ARG CHROMIUM_VERSION=(\S+)$/m)?.[1];
  assert.equal(v, version('chromium'));
});

test('every dep has a valid updated date', () => {
  for (const d of manifest.deps) assert.match(d.updated, /^\d{4}-\d{2}-\d{2}$/, d.name);
});
