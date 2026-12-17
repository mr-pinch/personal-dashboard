// The account list: every account the bank reports, merged with the config
// (name override, subject, paysEfaktura, ignore). Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountKeyOf, activeConfigured, configFor, formatAccountNumber, isAccountNumber, isIgnored, mergeAccounts } from '../src/accounts.ts';
import type { ConfigAccount } from '../src/config.ts';
import { allPayAccounts, payAccountLabel, payFromAccount } from '../src/payments.ts';

const CONFIG: ConfigAccount[] = [
  { number: '1234.56.78902', name: 'Fake drift', subject: 'firma', paysEfaktura: true },
  { number: '12345678901', subject: 'privat' },
  { number: '1234.56.78909', ignore: true },
  { number: '1234.56.78999', name: 'Not at the bank', subject: 'privat' },
];
const BANK = [
  { number: '12345678901', name: 'Brukskonto', balance: 10, currency: 'NOK' },
  { number: '12345678903', name: 'Sparekonto', balance: 20, currency: 'NOK' },
  { number: '12345678909', name: 'Gammel konto', balance: 0, currency: 'NOK' },
  { number: '1234.56.78902', name: 'Driftskonto', currency: 'EUR' },
  { number: '1234567890', name: null, balance: -5 },
  { number: '12345678903', name: 'Twice', balance: 1 },
];

test('mergeAccounts: configured first (config order, its number and name, else the bank\'s name), then the rest in bank order; ignored and unlisted left out', () => {
  assert.deepEqual(mergeAccounts(BANK, CONFIG), [
    { number: '1234.56.78902', name: 'Fake drift', subject: 'firma', paysEfaktura: true, currency: 'EUR' },
    { number: '1234.56.78901', name: 'Brukskonto', subject: 'privat', balance: 10, currency: 'NOK' }, // config 12345678901: one spelling
    { number: '1234.56.78903', name: 'Sparekonto', balance: 20, currency: 'NOK' },
    { number: '1234567890', name: '1234567890', balance: -5 },
  ]);
  assert.deepEqual(mergeAccounts([], CONFIG), []);
  assert.deepEqual(mergeAccounts(BANK.slice(0, 1), []), [{ number: '1234.56.78901', name: 'Brukskonto', balance: 10, currency: 'NOK' }]);
});

test('isAccountNumber / accountKeyOf: one key for every spelling of an account number, nothing else reduced to digits', () => {
  for (const n of ['1234.56.78901', '12345678901', '1234 56 78901', ' 1234.56.78901 ']) {
    assert.equal(isAccountNumber(n), true, n);
    assert.equal(accountKeyOf(n), '12345678901', n);
  }
  for (const n of ['1234.56.78901a', 'x12345678901', '1234..5678901', '1234-56-78901', '', '../1']) {
    assert.equal(isAccountNumber(n), false, n);
    assert.notEqual(accountKeyOf(n), '12345678901', n);
  }
  assert.equal(isIgnored(CONFIG, '1234.56.78909a'), false); // and transactions refuse it as no account number
});

test('payAccountLabel: the config name, else the end of the number', () => {
  assert.equal(payAccountLabel({ name: 'Fake drift', number: '1234.56.78902' }), 'Fake drift');
  assert.equal(payAccountLabel({ number: '1234.56.78902' }), 'the account ending 8902');
});

test('formatAccountNumber / configFor / isIgnored / activeConfigured', () => {
  assert.equal(formatAccountNumber('12345678901'), '1234.56.78901');
  assert.equal(formatAccountNumber('1234 56 78901'), '1234.56.78901');
  assert.equal(formatAccountNumber(' 1234567890 '), '1234567890');
  assert.equal(configFor(CONFIG, '12345678901')?.subject, 'privat');
  assert.equal(configFor(CONFIG, '5555.55.55555'), undefined);
  assert.equal(isIgnored(CONFIG, '12345678909'), true);
  assert.equal(isIgnored(CONFIG, '1234.56.78901'), false);
  assert.deepEqual(activeConfigured(CONFIG).map((c) => c.number), ['1234.56.78902', '12345678901', '1234.56.78999']);
});

test('pay-from: only configured accounts with a subject (never an ignored or a subject-less one)', () => {
  const conns = [{ id: 'a', implementation: 'x', accounts: [...CONFIG, { number: '1234.56.78904', name: 'No subject' }] }];
  assert.deepEqual(allPayAccounts(conns).map((a) => a.number), ['1234.56.78902', '12345678901', '1234.56.78999']);
  assert.equal(payFromAccount(allPayAccounts(conns), undefined).account, null);
  assert.equal(payFromAccount(allPayAccounts(conns), 'privat').account?.number, '12345678901'); // pay paths keep the config's text
});
