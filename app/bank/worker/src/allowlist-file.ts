// Writes the proxy's allowlist (/run/allowlist/allowlist.txt): the union of
// the given host lists, in the format of proxy/allowlist.ts. Atomic (temp
// file in the same directory + rename), since the proxy re-reads it on
// change and must never see half a file.
import fs from 'node:fs';
import path from 'node:path';
import { parseAllowlist } from './proxy/allowlist.ts';

export function writeAllowlistFile(file: string, lists: string[][]): string[] {
  const entries = [...new Set(parseAllowlist(lists.flat().join('\n')))].sort();
  const text = '# Written by bank-worker on start; do not edit.\n' + entries.map((e) => e + '\n').join('');
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
  return entries;
}
