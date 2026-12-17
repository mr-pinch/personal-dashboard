// Domain allowlist for bank-proxy. One entry per line: an exact host
// ("example.org") or "*.domain" (subdomains only, not the domain itself:
// list both if both are needed). "#" starts a comment.
import net from 'node:net';

export type AllowOptions = {
  // Test only (PD_PROXY_ALLOW_IP_FOR_TESTS=1): an IP literal that is listed
  // exactly is allowed, on any port.
  testMode?: boolean;
};

const LABEL = '[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?';
const HOST_RE = new RegExp(`^(\\*\\.)?${LABEL}(\\.${LABEL})*$`);

export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

export function parseAllowlist(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const entry = normalizeHost(raw.replace(/#.*/, ''));
    if (entry === '' || !HOST_RE.test(entry)) continue;
    out.push(entry);
  }
  return out;
}

// WHATWG URL rule: a host whose last label is all digits or 0x-hex is parsed
// as an IPv4 address ("1.2.3", "2130706433", "0x7f.0x0.0x0.0x1", "127.0x0.0.1").
function isIpLiteral(host: string): boolean {
  if (host.startsWith('[') || host.includes(':')) return true;
  if (net.isIP(host) !== 0) return true;
  const last = host.split('.').pop() ?? '';
  return /^[0-9]+$/.test(last) || /^0x[0-9a-f]*$/.test(last);
}

// Plain hostname: letters, digits, "_" and "-" labels, no wildcard.
export function isValidHostname(host: string): boolean {
  return HOST_RE.test(host) && !host.startsWith('*');
}

// One allowlist entry as given in config (already normalized): a hostname or
// "*.domain", never an IP literal (also after "*."), a port, a path or a
// comment. parseAllowlist() drops such lines; config refuses them.
export function isValidAllowEntry(entry: string): boolean {
  if (!HOST_RE.test(entry)) return false;
  return !isIpLiteral(entry.startsWith('*.') ? entry.slice(2) : entry);
}

export function isAllowed(host: string, port: number, list: string[], opts: AllowOptions = {}): boolean {
  const h = normalizeHost(host);
  if (h === '') return false;
  if (isIpLiteral(h)) {
    return opts.testMode === true && net.isIP(h) !== 0 && list.includes(h);
  }
  if (!isValidHostname(h) || (port !== 80 && port !== 443)) return false;
  for (const entry of list) {
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // ".domain"
      if (h.length > suffix.length && h.endsWith(suffix)) return true;
    } else if (entry === h) {
      return true;
    }
  }
  return false;
}
