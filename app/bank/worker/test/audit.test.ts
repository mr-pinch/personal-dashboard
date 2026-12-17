import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit, setAuditDir } from '../src/audit.ts';

test('two appends give two parseable lines with source worker', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-'));
  setAuditDir(dir);
  audit({ connection: 'a', action: 'login', jobId: 'j1', outcome: 'started' });
  audit({ action: 'worker', outcome: 'started', details: { version: 1 } });
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^worker-\d{4}-\d{2}\.jsonl$/);
  const lines = fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const [a, b] = lines.map((l) => JSON.parse(l));
  assert.equal(a.source, 'worker');
  assert.equal(b.source, 'worker');
  assert.equal(a.connection, 'a');
  assert.equal(a.jobId, 'j1');
  assert.deepEqual(a.details, {});
  assert.deepEqual(b.details, { version: 1 });
  assert.ok(!Number.isNaN(Date.parse(a.time)));
  assert.equal(files[0], `worker-${a.time.slice(0, 7)}.jsonl`);
});
