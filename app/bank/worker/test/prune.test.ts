import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pruneDataDir } from '../src/prune.ts';

// Fake clock: a fixed "now"; job file ages set with utimes.
const NOW = Date.parse('2026-11-22T12:00:00Z');
const DAY = 86400_000;

function setup(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
  for (const d of ['traffic', 'debug', 'jobs']) fs.mkdirSync(path.join(root, d));
  return root;
}
const touch = (file: string, text = '{}\n') => fs.writeFileSync(file, text);
const ls = (dir: string) => fs.readdirSync(dir).sort();

test('traffic: worker files older than 90 days go; proxy files and other names stay', () => {
  const root = setup();
  const t = path.join(root, 'traffic');
  touch(path.join(t, 'worker-fakebank-2026-08-23.jsonl')); // 91 days
  touch(path.join(t, 'worker-fakebank-2026-08-24.jsonl')); // 90 days: the cutoff day stays
  touch(path.join(t, 'worker-fakebank-2026-11-22.jsonl'));
  touch(path.join(t, 'proxy-2020-01-01.jsonl'));          // the proxy's own
  touch(path.join(t, 'notes.txt'));
  pruneDataDir(root, NOW);
  assert.deepEqual(ls(t), ['notes.txt', 'proxy-2020-01-01.jsonl', 'worker-fakebank-2026-08-24.jsonl', 'worker-fakebank-2026-11-22.jsonl']);
});

test('debug: older than 3 days goes, also when nothing is being appended (debug off)', () => {
  const root = setup();
  const d = path.join(root, 'debug');
  touch(path.join(d, 'worker-fakebank-2026-11-18.jsonl'));
  touch(path.join(d, 'worker-other-bank-2026-11-01.jsonl'));
  touch(path.join(d, 'worker-fakebank-2026-11-19.jsonl'));
  touch(path.join(d, 'worker-fakebank-2026-11-22.jsonl'));
  pruneDataDir(root, NOW);
  assert.deepEqual(ls(d), ['worker-fakebank-2026-11-19.jsonl', 'worker-fakebank-2026-11-22.jsonl']);
});

test('jobs: finished and older than 30 days go; recent, running, queued and unreadable stay', () => {
  const root = setup();
  const j = path.join(root, 'jobs');
  const job = (id: string, state: string, ageDays: number) => {
    const f = path.join(j, `${id}.json`);
    touch(f, JSON.stringify({ id, state }));
    const t = (NOW - ageDays * DAY) / 1000;
    fs.utimesSync(f, t, t);
  };
  job('old-done', 'done', 31);
  job('old-failed', 'failed', 40);
  job('old-interrupted', 'interrupted', 31);
  job('new-done', 'done', 29);
  job('old-running', 'running', 31);
  job('old-queued', 'queued', 31);
  const bad = path.join(j, 'broken.json');
  touch(bad, 'not json');
  fs.utimesSync(bad, (NOW - 60 * DAY) / 1000, (NOW - 60 * DAY) / 1000);
  pruneDataDir(root, NOW);
  assert.deepEqual(ls(j), ['broken.json', 'new-done.json', 'old-queued.json', 'old-running.json']);
});

test('missing dirs are fine', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-empty-'));
  pruneDataDir(root, NOW);
  assert.deepEqual(ls(root), []);
});
