// Retention of the worker's files in the bank data dir, whatever the debug
// setting: run at worker start and once a day (main.ts), and by browser.ts
// on the first append of a day.
//   traffic/worker-<connection>-YYYY-MM-DD.jsonl  90 days
//   debug/worker-<connection>-YYYY-MM-DD.jsonl     3 days
//   jobs/<id>.json, finished (done, failed, interrupted)  30 days after the last write
// The proxy prunes its own traffic/proxy-*.jsonl.
import fs from 'node:fs';
import path from 'node:path';

export const TRAFFIC_KEEP_DAYS = 90;
export const DEBUG_KEEP_DAYS = 3;
export const JOB_KEEP_DAYS = 30;
const DAY_MS = 86400_000;
const FINISHED = new Set(['done', 'failed', 'interrupted']);

// Daily files older than keepDays (by the date in the name).
export function pruneDaily(dir: string, keepDays: number, now: number): void {
  const cutoff = new Date(now - keepDays * DAY_MS).toISOString().slice(0, 10);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return; // no dir yet
  }
  for (const name of names) {
    const m = /^worker-.*-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (m && m[1] < cutoff) fs.rmSync(path.join(dir, name), { force: true });
  }
}

// Finished job files last written more than keepDays ago. Queued or
// running ones are left alone (the runner marks leftovers interrupted).
export function pruneJobs(dir: string, keepDays: number, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs <= keepDays * DAY_MS) continue;
      const job = JSON.parse(fs.readFileSync(file, 'utf8')) as { state?: unknown };
      if (FINISHED.has(String(job.state))) fs.rmSync(file, { force: true });
    } catch {
      // unreadable or vanished: leave it
    }
  }
}

export function pruneDataDir(dataDir: string, now: number): void {
  pruneDaily(path.join(dataDir, 'traffic'), TRAFFIC_KEEP_DAYS, now);
  pruneDaily(path.join(dataDir, 'debug'), DEBUG_KEEP_DAYS, now);
  pruneJobs(path.join(dataDir, 'jobs'), JOB_KEEP_DAYS, now);
}
