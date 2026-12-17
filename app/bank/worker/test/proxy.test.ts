import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxytest-'));
const allowFile = path.join(dir, 'allowlist.txt');
const trafficDir = path.join(dir, 'traffic');
fs.mkdirSync(trafficDir);

let echo: net.Server;
let origin: http.Server;
let echoPort = 0;
let originPort = 0;
let proxyPort = 0;
let child: ChildProcess;

const listen = (s: net.Server): Promise<number> =>
  new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function logLines(): any[] {
  const out: any[] = [];
  for (const f of fs.readdirSync(trafficDir)) {
    if (!/^proxy-\d{4}-\d\d-\d\d\.jsonl$/.test(f)) continue;
    for (const l of fs.readFileSync(path.join(trafficDir, f), 'utf8').split('\n')) if (l) out.push(JSON.parse(l));
  }
  return out;
}
async function waitLog(pred: (e: any) => boolean): Promise<any> {
  for (let i = 0; i < 50; i++) {
    const e = logLines().find(pred);
    if (e) return e;
    await sleep(50);
  }
  throw new Error('no log line; have ' + JSON.stringify(logLines()));
}

function rawRequest(payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    let data = '';
    s.on('data', (d) => (data += d));
    s.on('close', () => resolve(data));
    s.on('error', reject);
    s.write(payload);
  });
}

before(async () => {
  echo = net.createServer((s) => s.on('data', (d) => s.write(d)));
  echoPort = await listen(echo);
  origin = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Seen-Path': req.url ?? '' });
    res.end('hello from origin');
  });
  originPort = await listen(origin);
  fs.writeFileSync(allowFile, `# test\n127.0.0.1\n`);
  const probe = net.createServer();
  proxyPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../src/proxy/main.ts')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(proxyPort),
      PD_PROXY_ALLOWLIST: allowFile,
      PD_PROXY_TRAFFIC_DIR: trafficDir,
      PD_PROXY_ALLOW_IP_FOR_TESTS: '1',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise((r) => {
      const c = net.connect(proxyPort, '127.0.0.1');
      c.on('connect', () => { c.destroy(); r(true); });
      c.on('error', () => r(false));
    });
    if (ok) return;
    await sleep(50);
  }
  throw new Error('proxy did not start');
});

after(() => {
  child.kill();
  echo.close();
  origin.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('allowed CONNECT tunnels and is logged', async () => {
  const s = net.connect(proxyPort, '127.0.0.1');
  s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
  const reply = await new Promise<string>((r) => s.once('data', (d) => r(d.toString())));
  assert.match(reply, /^HTTP\/1\.1 200/);
  const echoed = new Promise<string>((r) => s.once('data', (d) => r(d.toString())));
  s.write('ping');
  assert.equal(await echoed, 'ping');
  s.end();
  const e = await waitLog((e) => e.method === 'CONNECT' && e.port === echoPort && e.allowed === true);
  assert.equal(e.host, '127.0.0.1');
  assert.equal(typeof e.time, 'string');
  assert.equal(typeof e.ms, 'number');
  assert.ok(e.bytesUp >= 4 && e.bytesDown >= 4, JSON.stringify(e));
});

test('refused CONNECT gets 403 and is logged', async () => {
  const reply = await rawRequest('CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n');
  assert.match(reply, /^HTTP\/1\.1 403/);
  const e = await waitLog((e) => e.host === 'evil.example.com');
  assert.equal(e.allowed, false);
  assert.equal(e.method, 'CONNECT');
  assert.equal(e.port, 443);
});

test('IP-literal CONNECT not in the list is refused', async () => {
  const reply = await rawRequest('CONNECT 10.9.8.7:443 HTTP/1.1\r\n\r\n');
  assert.match(reply, /^HTTP\/1\.1 403/);
});

test('plain HTTP is forwarded; path and query not logged', async () => {
  const reply = await rawRequest(
    `GET http://127.0.0.1:${originPort}/secret/path?token=abc123 HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`,
  );
  // test mode lets any port through; the real proxy only allows 80.
  assert.match(reply, /^HTTP\/1\.1 200/);
  assert.match(reply, /hello from origin/);
  const e = await waitLog((e) => e.method === 'GET' && e.port === originPort);
  assert.equal(e.allowed, true);
  assert.ok(e.bytesDown > 0);
  for (const f of fs.readdirSync(trafficDir)) {
    const txt = fs.readFileSync(path.join(trafficDir, f), 'utf8');
    assert.ok(!txt.includes('abc123') && !txt.includes('secret'), 'path leaked into log');
  }
});

test('plain HTTP to a host not listed gets 403', async () => {
  const reply = await rawRequest('GET http://blocked.example.com/x HTTP/1.1\r\nHost: blocked.example.com\r\n\r\n');
  assert.match(reply, /^HTTP\/1\.1 403/);
  const e = await waitLog((e) => e.host === 'blocked.example.com');
  assert.equal(e.allowed, false);
  assert.equal(e.method, 'GET');
});

test('non-absolute-form and https:// request URLs are refused', async () => {
  assert.match(await rawRequest('GET /foo HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'), /^HTTP\/1\.1 403/);
  assert.match(await rawRequest('GET https://127.0.0.1/foo HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'), /^HTTP\/1\.1 403/);
});

test('allowlist changes are picked up; removing the file refuses all', async () => {
  fs.writeFileSync(allowFile, '');
  await sleep(20);
  let reply = await rawRequest(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
  assert.match(reply, /^HTTP\/1\.1 403/);
  fs.writeFileSync(allowFile, '127.0.0.1\n');
  const s = net.connect(proxyPort, '127.0.0.1');
  s.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
  reply = await new Promise<string>((r) => s.once('data', (d) => r(d.toString())));
  assert.match(reply, /^HTTP\/1\.1 200/);
  s.destroy();
  fs.rmSync(allowFile);
  reply = await rawRequest(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\n\r\n`);
  assert.match(reply, /^HTTP\/1\.1 403/);
});

test('CONNECT to port 80 is refused even for a listed name', async () => {
  fs.writeFileSync(allowFile, 'listed.example.org\n');
  const reply = await rawRequest('CONNECT listed.example.org:80 HTTP/1.1\r\n\r\n');
  assert.match(reply, /^HTTP\/1\.1 403/);
  const e = await waitLog((e) => e.host === 'listed.example.org' && e.port === 80);
  assert.equal(e.allowed, false);
});

test('a failed upstream connect is logged as not allowed', async () => {
  fs.writeFileSync(allowFile, '127.0.0.1\n');
  const probe = net.createServer();
  const closedPort = await listen(probe);
  await new Promise((r) => probe.close(r));
  const reply = await rawRequest(`CONNECT 127.0.0.1:${closedPort} HTTP/1.1\r\n\r\n`);
  assert.match(reply, /^HTTP\/1\.1 502/);
  const e = await waitLog((e) => e.method === 'CONNECT' && e.port === closedPort);
  assert.equal(e.allowed, false);
  assert.ok(e.error);
});
