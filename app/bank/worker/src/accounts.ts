// The account list of a connection: every account the bank reports, merged
// with the config. The config only adds to it: name (overrides the bank's),
// subject, paysEfaktura, and ignore: true (left out of the list, of
// transactions and of Fetch all). Accounts without a subject are listed and
// fetchable, but never pay from anything (payments.ts allPayAccounts).
import type { ConfigAccount } from './config.ts';
import type { Account } from './types.ts';

// One account as the bank lists it (number as the bank gives it, its own name).
export type BankAccount = { number: string; name: string | null; balance?: number; currency?: string };

/** An account number: digits in groups split by single dots or spaces
 * (1234.56.78901, 12345678901, 1234 56 78901). A transactions job's
 * account must be one (jobs.ts). PHP bankIsAccountNumber() is the same. */
export function isAccountNumber(number: string): boolean {
  return /^\d+(?:[. ]\d+)*$/.test(number.trim());
}

/** The key accounts are matched on everywhere (config, the bank's list,
 * transaction directories, the implementations' key maps): an account
 * number's digits (1234.56.78901 = 12345678901); anything else only as
 * itself, lowercased (so 12345678901a never matches 12345678901). PHP
 * bankAccountKey() is the same. */
export function accountKeyOf(number: string): string {
  return isAccountNumber(number) ? number.replace(/\D/g, '') : number.trim().toLowerCase();
}

/** 11 digits -> NNNN.NN.NNNNN (the way the config writes them); anything else as given. */
export function formatAccountNumber(number: string): string {
  const d = number.replace(/\s/g, '');
  return /^\d{11}$/.test(d) ? `${d.substring(0, 4)}.${d.substring(4, 6)}.${d.substring(6)}` : number.trim();
}

/** The config entry of an account (matched on accountKeyOf), or undefined. */
export function configFor(configured: ConfigAccount[], number: string): ConfigAccount | undefined {
  const k = accountKeyOf(number);
  return configured.find((c) => accountKeyOf(c.number) === k);
}

export function isIgnored(configured: ConfigAccount[], number: string): boolean {
  return configFor(configured, number)?.ignore === true;
}

/** The configured accounts that are not ignored, config order. */
export function activeConfigured(configured: ConfigAccount[]): ConfigAccount[] {
  return configured.filter((c) => c.ignore !== true);
}

/**
 * The bank's list merged with the config: ignored accounts left out, each
 * account once (matched on accountKeyOf). Configured accounts first, in
 * config order, then the bank's other accounts in its order; every number
 * written NNNN.NN.NNNNN when it has 11 digits (formatAccountNumber), so one
 * account has one spelling (its transaction directory) whatever the config
 * or the bank writes. Name: the config's, else the bank's, else the number.
 * Configured accounts the bank did not list are not in it.
 */
export function mergeAccounts(bank: BankAccount[], configured: ConfigAccount[]): Account[] {
  const seen = new Set<string>();
  const listed: { b: BankAccount; c: ConfigAccount | undefined }[] = [];
  for (const b of bank) {
    const k = accountKeyOf(b.number);
    if (k === '' || seen.has(k)) continue;
    seen.add(k);
    const c = configFor(configured, b.number);
    if (c?.ignore === true) continue;
    listed.push({ b, c });
  }
  const order = (x: { c: ConfigAccount | undefined }): number => (x.c ? configured.indexOf(x.c) : configured.length);
  return listed
    .map((x, i) => ({ ...x, i }))
    .sort((x, y) => order(x) - order(y) || x.i - y.i)
    .map(({ b, c }): Account => ({
      number: formatAccountNumber(c ? c.number : b.number),
      name: c?.name ?? (b.name !== null && b.name.trim() !== '' ? b.name.trim() : formatAccountNumber(b.number)),
      ...(c?.subject !== undefined ? { subject: c.subject } : {}),
      ...(c?.paysEfaktura !== undefined ? { paysEfaktura: c.paysEfaktura } : {}),
      ...(b.balance !== undefined ? { balance: b.balance } : {}),
      ...(b.currency !== undefined ? { currency: b.currency } : {}),
    }));
}
