// Worker audit log: append-only JSON lines, one file per month
// (<dir>/worker-YYYY-MM.jsonl, default /bank-data/audit). The PHP side
// writes its own app-YYYY-MM.jsonl; the audit view merges both by time.
// Never pass a value the user typed for input-needed in here.
import fs from 'node:fs';
import path from 'node:path';

export type AuditEntry = {
  connection?: string;
  action: string;
  jobId?: string;
  outcome: string;
  details?: Record<string, unknown>;
};

let auditDir = '/bank-data/audit';

export function setAuditDir(dir: string): void {
  auditDir = dir;
}

export function audit(entry: AuditEntry): void {
  const time = new Date().toISOString();
  const line = {
    time,
    source: 'worker',
    ...(entry.connection !== undefined ? { connection: entry.connection } : {}),
    action: entry.action,
    ...(entry.jobId !== undefined ? { jobId: entry.jobId } : {}),
    outcome: entry.outcome,
    details: entry.details ?? {},
  };
  fs.mkdirSync(auditDir, { recursive: true });
  // appendFileSync opens with O_APPEND: one write per line, never truncates.
  fs.appendFileSync(path.join(auditDir, `worker-${time.slice(0, 7)}.jsonl`), JSON.stringify(line) + '\n');
}
