// bank-proxy: egress proxy for bank-chrome. Allows CONNECT to host:443 and
// plain HTTP to host:80 for hosts on the allowlist
// (/run/allowlist/allowlist.txt, written by the worker), refuses the rest
// with 403. One JSON line per connection in /traffic/proxy-YYYY-MM-DD.jsonl.
// Never logs bodies, paths or query strings.
//
// Env (all optional; the overrides exist for tests):
//   PORT                          default 3128
//   PD_PROXY_ALLOWLIST            default /run/allowlist/allowlist.txt
//   PD_PROXY_TRAFFIC_DIR          default /traffic
//   PD_PROXY_ALLOW_IP_FOR_TESTS=1 TEST ONLY, never set in compose: listed IP
//                                 literals allowed on any port, and the
//                                 private-address check is off.
//   PD_PROXY_PRIVATE_OK_HOSTS     TEST ONLY, never set in compose: comma-separated
//                                 hostnames exempt from the private-address check
//                                 (the fake bank resolves to a Docker IP).
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { isAllowed, parseAllowlist } from './allowlist.ts';
import { makeLookup } from './private.ts';

const PORT = Number(process.env.PORT ?? 3128);
const ALLOWLIST_FILE = process.env.PD_PROXY_ALLOWLIST ?? '/run/allowlist/allowlist.txt';
const TRAFFIC_DIR = process.env.PD_PROXY_TRAFFIC_DIR ?? '/traffic';
const TEST_MODE = process.env.PD_PROXY_ALLOW_IP_FOR_TESTS === '1';
const KEEP_DAYS = 90;
const IDLE_MS = 10 * 60 * 1000;

// --- allowlist, re-read when the file changes -------------------------------

let list: string[] = [];
let listStamp = '';
function currentList(): string[] {
  let stamp = 'none';
  try {
    const st = fs.statSync(ALLOWLIST_FILE);
    stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    // no file: refuse everything
  }
  if (stamp !== listStamp) {
    listStamp = stamp;
    try {
      list = parseAllowlist(fs.readFileSync(ALLOWLIST_FILE, 'utf8'));
    } catch {
      list = [];
    }
  }
  return list;
}
try {
  // The file may be replaced (rename), so watch the directory.
  fs.watch(path.dirname(ALLOWLIST_FILE), () => {
    listStamp = '';
  }).on('error', () => {});
} catch {
  // directory missing: the per-connection stat check still works
}

// --- traffic log ------------------------------------------------------------

type Entry = { time: string; method: string; host: string; port: number; allowed: boolean; bytesUp: number; bytesDown: number; ms: number; error?: string };
function logEntry(e: Entry): void {
  const day = e.time.slice(0, 10);
  try {
    fs.appendFileSync(path.join(TRAFFIC_DIR, `proxy-${day}.jsonl`), JSON.stringify(e) + '\n');
  } catch (err) {
    console.error('traffic log write failed:', (err as Error).message);
  }
}
function cleanOldLogs(): void {
  const cutoff = Date.now() - KEEP_DAYS * 86400_000;
  try {
    for (const f of fs.readdirSync(TRAFFIC_DIR)) {
      if (!/^proxy-\d{4}-\d\d-\d\d\.jsonl$/.test(f)) continue;
      const p = path.join(TRAFFIC_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p);
    }
  } catch (err) {
    console.error('traffic log cleanup failed:', (err as Error).message);
  }
}
cleanOldLogs();
setInterval(cleanOldLogs, 86400_000).unref();

// --- helpers ----------------------------------------------------------------

function refused(method: string, host: string, port: number, started: number): void {
  logEntry({ time: new Date().toISOString(), method, host, port, allowed: false, bytesUp: 0, bytesDown: 0, ms: Date.now() - started });
}

const safeLookup = makeLookup({
  testMode: TEST_MODE,
  exempt: (process.env.PD_PROXY_PRIVATE_OK_HOSTS ?? '').split(','),
});

function parseHostPort(authority: string, defaultPort: number): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:/\s]+))(?::(\d{1,5}))?$/.exec(authority);
  if (!m) return null;
  const host = m[1] ? `[${m[1]}]` : m[2];
  const port = m[3] === undefined ? defaultPort : Number(m[3]);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

// --- server -----------------------------------------------------------------

const server = http.createServer((req, res) => {
  const started = Date.now();
  const deny = (host: string, port: number) => {
    refused(req.method ?? 'GET', host, port, started);
    res.writeHead(403, { 'Content-Length': '0', Connection: 'close' });
    res.end();
  };
  let url: URL;
  try {
    url = new URL(req.url ?? '');
  } catch {
    return deny('', 0); // not absolute-form
  }
  const port = url.port === '' ? 80 : Number(url.port);
  const host = url.hostname; // IPv6 comes with brackets
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '' || (port !== 80 && !(TEST_MODE && net.isIP(host)))) return deny(host, port);
  if (!isAllowed(host, port, currentList(), { testMode: TEST_MODE })) return deny(host, port);

  let bytesUp = 0;
  let bytesDown = 0;
  let established = false;
  let error: string | undefined;
  let logged = false;
  const done = () => {
    if (logged) return;
    logged = true;
    const e: Entry = { time: new Date(started).toISOString(), method: req.method ?? 'GET', host, port, allowed: established, bytesUp, bytesDown, ms: Date.now() - started };
    if (!established) e.error = error ?? 'failed';
    logEntry(e);
  };
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
  headers.host = url.host; // never the client's own Host header
  const up = http.request(
    { host: host.replace(/^\[|\]$/g, ''), port, method: req.method, path: url.pathname + url.search, headers, agent: false, lookup: safeLookup as net.LookupFunction, timeout: IDLE_MS },
    (r) => {
      established = true;
      const h: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k)) h[k] = v;
      res.writeHead(r.statusCode ?? 502, h);
      r.on('data', (d: Buffer) => (bytesDown += d.length));
      r.pipe(res);
      r.on('end', done);
    },
  );
  req.on('data', (d: Buffer) => (bytesUp += d.length));
  req.pipe(up);
  up.on('error', (err: NodeJS.ErrnoException) => {
    error = err.code ?? 'error';
    if (!res.headersSent) res.writeHead(502, { 'Content-Length': '0', Connection: 'close' });
    res.end();
    done();
  });
  up.on('timeout', () => up.destroy());
  res.on('close', done);
});

server.on('connect', (req, socket: net.Socket, head) => {
  const started = Date.now();
  socket.on('error', () => {});
  const target = parseHostPort(req.url ?? '', 443);
  const host = target?.host ?? '';
  const port = target?.port ?? 0;
  // CONNECT is for TLS only: 443 (any port in test mode).
  if (!target || (port !== 443 && !(TEST_MODE && net.isIP(host))) || !isAllowed(host, port, currentList(), { testMode: TEST_MODE })) {
    refused('CONNECT', host, port, started);
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    return;
  }
  let bytesUp = head.length;
  let bytesDown = 0;
  let established = false;
  let error: string | undefined;
  let logged = false;
  const done = () => {
    if (logged) return;
    logged = true;
    const e: Entry = { time: new Date(started).toISOString(), method: 'CONNECT', host, port, allowed: established, bytesUp, bytesDown, ms: Date.now() - started };
    if (!established) e.error = error ?? 'failed';
    logEntry(e);
  };
  const upstream = net.connect({ host: host.replace(/^\[|\]$/g, ''), port, lookup: safeLookup as net.LookupFunction });
  upstream.setTimeout(IDLE_MS, () => upstream.destroy());
  socket.setTimeout(IDLE_MS, () => socket.destroy());
  upstream.on('connect', () => {
    established = true;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    socket.on('data', (d) => (bytesUp += d.length));
    upstream.on('data', (d) => (bytesDown += d.length));
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on('error', (err: NodeJS.ErrnoException) => {
    error = err.code ?? 'error';
    if (established) socket.destroy();
    else socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); // flushes, then closes
  });
  upstream.on('close', () => {
    if (established) socket.destroy();
    done();
  });
  socket.on('close', () => {
    upstream.destroy();
    done();
  });
});

server.on('clientError', (_err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
});

server.listen(PORT, () => console.log(`bank-proxy: allowlist ${ALLOWLIST_FILE}, listening on :${PORT}${TEST_MODE ? ' (TEST MODE)' : ''}`));
