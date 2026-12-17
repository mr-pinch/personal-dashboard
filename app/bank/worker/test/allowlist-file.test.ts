import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAllowlistFile } from '../src/allowlist-file.ts';
import { parseAllowlist } from '../src/proxy/allowlist.ts';

test('writes the sorted union atomically, dropping junk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allow-'));
  const file = path.join(dir, 'allowlist.txt');
  fs.writeFileSync(file, 'old.test\n');
  const ino = fs.statSync(file).ino;
  writeAllowlistFile(file, [['b.test', '*.a.test'], ['B.test', 'bad host'], parseAllowlist('# c\nc.test\n')]);
  assert.deepEqual(parseAllowlist(fs.readFileSync(file, 'utf8')), ['*.a.test', 'b.test', 'c.test']);
  assert.notEqual(fs.statSync(file).ino, ino, 'replaced by rename, not rewritten in place');
  assert.deepEqual(fs.readdirSync(dir), ['allowlist.txt']);
});
