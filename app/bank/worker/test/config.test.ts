import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.ts';

// app/bank/config.example.json; test.sh mounts it at /config.example.json
// (that is /worker/test/../../config.example.json in the container).
const EXAMPLE = process.env.PD_BANK_EXAMPLE_CONFIG
  ?? fileURLToPath(new URL('../../config.example.json', import.meta.url));

function writeTmp(data: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(data));
  return file;
}

test('the example config loads', () => {
  const cfg = loadConfig(EXAMPLE);
  assert.ok(cfg.connections.length > 0);
  for (const c of cfg.connections) {
    assert.match(c.id, /^[a-z0-9][a-z0-9-]*$/);
    assert.equal(typeof c.implementation, 'string');
    for (const a of c.accounts) assert.ok(a.ignore === true || a.subject === undefined || ['privat', 'firma', 'firma2'].includes(a.subject));
  }
});

test('an account needs only its number; name and subject are optional, a bad one names the path', () => {
  const cfg = (a: object) => ({ connections: [{ id: 'a', implementation: 'fakebank', accounts: [{ number: '1234.56.78901', ...a }] }] });
  const only = loadConfig(writeTmp(cfg({}))).connections[0].accounts[0];
  assert.deepEqual(only, { number: '1234.56.78901' });
  assert.deepEqual(loadConfig(writeTmp(cfg({ name: 'Fake' }))).connections[0].accounts[0], { number: '1234.56.78901', name: 'Fake' });
  assert.throws(() => loadConfig(writeTmp(cfg({ subject: 'other' }))), (e: Error) => e.message.includes('connections[0].accounts[0].subject'));
  assert.throws(() => loadConfig(writeTmp(cfg({ name: '' }))), /connections\[0\]\.accounts\[0\]\.name/);
  assert.throws(() => loadConfig(writeTmp(cfg({ paysEfaktura: true }))), /accounts\[0\]\.paysEfaktura: needs a subject/);
});

test('ignore: true leaves an account out; it takes no subject or paysEfaktura; numbers once per connection', () => {
  const cfg = (...accounts: object[]) => ({ connections: [{ id: 'a', implementation: 'fakebank', accounts }] });
  assert.deepEqual(loadConfig(writeTmp(cfg({ number: '1234.56.78901', ignore: true }))).connections[0].accounts[0], { number: '1234.56.78901', ignore: true });
  assert.deepEqual(loadConfig(writeTmp(cfg({ number: '1234.56.78901', name: 'Old', ignore: false }))).connections[0].accounts[0], { number: '1234.56.78901', name: 'Old' });
  assert.throws(() => loadConfig(writeTmp(cfg({ number: '1234.56.78901', ignore: 'yes' }))), /accounts\[0\]\.ignore: must be true or false/);
  assert.throws(() => loadConfig(writeTmp(cfg({ number: '1234.56.78901', ignore: true, subject: 'privat' }))), /accounts\[0\]\.ignore: an ignored account takes no subject/);
  assert.throws(() => loadConfig(writeTmp(cfg({ number: '1234.56.78901', subject: 'privat' }, { number: '12345678901', ignore: true }))),
    /accounts\[1\]\.number: duplicate account number/);
});

test('bad id, duplicate id and bad maxSessionMinutes are refused', () => {
  const acc = [{ number: '1234.56.78901', name: 'Fake', subject: 'privat' }];
  assert.throws(() => loadConfig(writeTmp({ connections: [{ id: 'A/b', implementation: 'x', accounts: acc }] })), /connections\[0\]\.id/);
  // "manual" is the app's URL segment for manual invoices.
  assert.throws(() => loadConfig(writeTmp({ connections: [{ id: 'manual', implementation: 'x', accounts: acc }] })), /connections\[0\]\.id: must not be "manual"/);
  assert.throws(() => loadConfig(writeTmp({
    connections: [{ id: 'a', implementation: 'x', accounts: acc }, { id: 'a', implementation: 'x', accounts: acc }],
  })), /connections\[1\]\.id/);
  assert.throws(() => loadConfig(writeTmp({
    connections: [{ id: 'a', implementation: 'x', accounts: acc, maxSessionMinutes: -1 }],
  })), /connections\[0\]\.maxSessionMinutes/);
  assert.throws(() => loadConfig(writeTmp({
    connections: [{ id: 'a', implementation: 'x', accounts: acc, keepaliveSeconds: 29 }],
  })), /connections\[0\]\.keepaliveSeconds/);
  const ok = loadConfig(writeTmp({ connections: [{ id: 'a', implementation: 'x', accounts: acc, maxSessionMinutes: 30, keepaliveSeconds: 60 }] }));
  assert.equal(ok.connections[0].maxSessionMinutes, 30);
  assert.equal(ok.connections[0].keepaliveSeconds, 60);
  assert.equal(ok.debug, false);
});

test('paysEfaktura: optional boolean on an account', () => {
  const acc = (extra: object) => ({ connections: [{ id: 'a', implementation: 'x', accounts: [{ number: '1234.56.78901', name: 'Fake', subject: 'privat', ...extra }] }] });
  assert.equal(loadConfig(writeTmp(acc({ paysEfaktura: true }))).connections[0].accounts[0].paysEfaktura, true);
  assert.equal(loadConfig(writeTmp(acc({ paysEfaktura: false }))).connections[0].accounts[0].paysEfaktura, false);
  assert.equal('paysEfaktura' in loadConfig(writeTmp(acc({}))).connections[0].accounts[0], false);
  assert.throws(() => loadConfig(writeTmp(acc({ paysEfaktura: 'yes' }))), /connections\[0\]\.accounts\[0\]\.paysEfaktura/);
});

test('maxPaymentNok / maxBatchNok: optional positive numbers (payment limits)', () => {
  const cfg = (extra: object) => ({ connections: [{ id: 'a', implementation: 'x', accounts: [{ number: '1234.56.78901', name: 'Fake', subject: 'privat' }], ...extra }] });
  const c = loadConfig(writeTmp(cfg({ maxPaymentNok: 2000, maxBatchNok: 5000.5, maxMcpPaymentNok: 700, maxMcpDailyNok: 900 }))).connections[0];
  assert.equal(c.maxMcpDailyNok, 900);
  assert.equal(c.maxMcpPaymentNok, 700);
  assert.equal(c.maxPaymentNok, 2000);
  assert.equal(c.maxBatchNok, 5000.5);
  const none = loadConfig(writeTmp(cfg({}))).connections[0];
  assert.equal('maxPaymentNok' in none, false);
  assert.equal('maxBatchNok' in none, false);
  assert.equal('maxMcpPaymentNok' in none, false);
  assert.equal('maxMcpDailyNok' in none, false);
  for (const bad of [0, -1, '100', null, true]) {
    assert.throws(() => loadConfig(writeTmp(cfg({ maxPaymentNok: bad }))), /connections\[0\]\.maxPaymentNok/, String(bad));
    assert.throws(() => loadConfig(writeTmp(cfg({ maxBatchNok: bad }))), /connections\[0\]\.maxBatchNok/, String(bad));
    assert.throws(() => loadConfig(writeTmp(cfg({ maxMcpPaymentNok: bad }))), /connections\[0\]\.maxMcpPaymentNok/, String(bad));
    assert.throws(() => loadConfig(writeTmp(cfg({ maxMcpDailyNok: bad }))), /connections\[0\]\.maxMcpDailyNok/, String(bad));
  }
});
