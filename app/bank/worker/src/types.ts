// The banking interface: what every bank implementation provides, and the
// job events the worker reports to the app.
import type { Connection } from './config.ts';
import type { HotelTab } from './efaktura-sites.ts';

// manualPayments: pays manual invoices (job payManual, registerManualPayments);
// manualPaymentsMessage: also those with a message instead of a KID.
// bankIdPerPayment: every manual payment is signed with its own BankID
// request whose text shows that payment (amount and account to pay to), and
// approveManual() checks that text exactly against the invoice before BankID
// starts (Flekkefjord). Only such a connection takes a payManual job started
// over MCP (params origin 'mcp'), which skips the app's approve-payment
// question: the BankID app is then the only approval.
export type Feature = 'transactions' | 'keepalive' | 'eFaktura' | 'eFakturaWithoutBankId' | 'payments' | 'batchApprove' | 'manualPayments' | 'manualPaymentsMessage' | 'bankIdPerPayment';
export type Subject = 'privat' | 'firma' | 'firma2';
// One account as accounts() lists it: every account the bank reports (not
// ignored in the config), with the bank's name unless the config gives one;
// subject and paysEfaktura only from the config (no subject: listed and
// fetchable, never a pay-from account). accounts.ts mergeAccounts() builds it.
export type Account = { number: string; name: string; subject?: Subject; paysEfaktura?: boolean; balance?: number; currency?: string };
// reservation: a pending row (not booked yet; it settles or vanishes).
// detailsMissing: the bank has more for this row (a detail call) but it
// could not be fetched this time; the next fetch tries again.
// archiveReference: the bank's archive reference, when it gives one
// (sparebank1: from the detail call). listKey: a key made from the list
// row alone, for a bank whose stable id needs the detail call
// (flekkefjord): saved details are found again by it.
export type Transaction = {
  id: string; account: string; date: string; amount: number; currency: string; text: string; raw: unknown; sourceFile: string;
  reservation?: boolean; detailsMissing?: boolean; archiveReference?: string; listKey?: string;
};
export type SessionInfo = { loggedIn: boolean; expiresAt: number | null; bankSessionId: string | null };
// password / one-time-code / text: typed for the bank (secret: redacted
// everywhere, never logged). approve-payment / confirm-duplicate: the
// owner's answer to the pay job's own questions (jobs.ts #pay), never for
// the bank; only the exact answer "approve:<token>" / "yes:<token>" with the
// token from the event's data counts, anything else is a no.
export type InputKind = 'password' | 'one-time-code' | 'text' | 'approve-payment' | 'confirm-duplicate';
export type JobEvent = { time: string; type: 'started' | 'progress' | 'bankid-waiting' | 'input-needed' | 'input-given' | 'done' | 'failed' | 'interrupted'; message?: string; referenceWord?: string; kind?: InputKind; prompt?: string; data?: unknown };
export type Emit = (e: Omit<JobEvent, 'time'>) => void;
// Resolves with what the user typed; rejects after 2 min. data: shown with
// the question (approve-payment, confirm-duplicate); the implementations'
// ask takes only password / one-time-code / text.
export type Ask = (kind: InputKind, prompt: string, data?: unknown) => Promise<string>;
export interface BankingSolution {
  id: string;                      // implementation id
  features(): Set<Feature>;
  keepaliveSeconds?: number;       // keepalive interval; the connection's config overrides it (default 240)
  maxSessionMinutes?: number;      // the bank's own session limit; the connection's config overrides it (default 240)
  allowlist(): string[];
  login(emit: Emit, ask: Ask): Promise<SessionInfo>;
  isLoggedIn(): Promise<SessionInfo>;
  keepalive(): Promise<SessionInfo>;
  logout(): Promise<void>;
  // The accounts contract: every account the bank reports (deposit accounts
  // and, where the bank lists them, credit cards), each with the bank's own
  // name, merged with the config by accounts.ts mergeAccounts(bank, config):
  // the config only adds name (overrides), subject, paysEfaktura, and
  // ignore: true (left out here, refused by transactions(), not in Fetch
  // all). Build the bank's list as BankAccount[] (accounts.ts) and return
  // mergeAccounts(list, connection.accounts). Keep whatever transactions()
  // needs (account keys) for every listed account, keyed by accountKeyOf().
  accounts(): Promise<Account[]>;
  // Refuses an account the bank did not list, and one ignored in the config
  // (the account comes from the request: never an arbitrary number).
  transactions(account: string, from: string, to: string): Promise<Transaction[]>;
  // Feature eFaktura. eFakturas(): the bank's eFaktura list. openEFaktura():
  // opens the invoice through the bank's own handoff and returns the hotel
  // tab (efaktura-sites.ts openHotelTab()/openHotelUrl() build it, with the
  // downloads it started). Opening never pays, approves or rejects anything.
  eFakturas?(): Promise<EFaktura[]>;
  openEFaktura?(eInvoiceId: string): Promise<HotelTab>;
  // Feature payments (the pay job, jobs.ts #pay, drives these in order; an
  // implementation never decides to sign by itself):
  // registerPayments(): registers each item with the bank (one at a time,
  // in order), calls hooks.registered(item) after each one the bank
  // accepted, and puts them in one bundle. The bank's duplicate warning is
  // never accepted by itself: hooks.confirmDuplicate(item) asks the owner,
  // and only true resends that item with the duplicate accepted (false:
  // throw, nothing more registered).
  // openSigning(): starts signing the bundle and opens the bank's signing
  // page; returns its signing text (raw) and the lines parsed from it
  // (payments.ts parseSigningText). Touches nothing on the page.
  // sign(): only after the job compared the lines with the expected
  // payments and the owner approved. First re-reads the signing text and
  // throws unless it is exactly page.text (nothing ticked then).
  // SigningNotStartedError (payments.ts; the job then marks nothing signed)
  // only from code before the first page action (tick/click), and only when
  // nothing can have been signed: the tab is provably outside the signing
  // flow, or the text check failed. A tab on any other page of the flow
  // (BankID, consent, the way back: someone may have clicked by hand in
  // noVNC), and every failure from the first action on (a failing tick
  // too), is a plain Error: the outcome may be signed (the receipt
  // decides). Never wrap the tick/click in a try that converts. Then ticks
  // accept, starts signing, BankID (app confirmation -> emit
  // bankid-waiting, password via ask('password', ...), consent), and
  // resolves once the bank says the signing completed (else throws).
  // cancelSigning(): leaves the signing flow from wherever it is (the signing
  // page's cancel, BankID's cancel, or away from a BankID wait), best
  // effort; never ticks or approves anything.
  // paymentReceipt(): the bank's receipt of the signed bundle.
  registerPayments?(items: PaymentItem[], hooks: PaymentHooks): Promise<Registered>;
  // Feature manualPayments (the payManual job): registers manual payments
  // (no eFaktura reference; KID, or a message with manualPaymentsMessage) the
  // same way as registerPayments(); openSigning/sign/cancelSigning/
  // paymentReceipt are shared with eFaktura payments.
  registerManualPayments?(items: PaymentItem[], hooks: PaymentHooks): Promise<Registered>;
  openSigning?(registered: Registered): Promise<SigningPage>;
  sign?(page: SigningPage, emit: Emit, ask: Ask): Promise<void>;
  cancelSigning?(page: SigningPage): Promise<void>;
  paymentReceipt?(registered: Registered): Promise<ReceiptItem[]>;
  // Feature payments, one eFaktura per approval (SpareBank 1: the bank
  // approves eFakturas one at a time, each with its own BankID when the bank
  // asks for it). When both are there the pay job (jobs.ts #payEach) uses
  // these instead of registerPayments/openSigning/sign:
  // readApproval(): what the bank shows for approving this one invoice (its
  // own data for it), as a SigningPage with one line whose text
  // payments.ts parseSigningText reads back to that line. Touches nothing.
  // approveEFaktura(): approves that one invoice, only after the job compared
  // page with the expected payment, the owner approved the batch and the
  // job wrote its payment marker. First re-reads the bank's view and throws
  // SigningNotStartedError unless its text is exactly page.text; every
  // failure before the bank's approve call is sent is a
  // SigningNotStartedError, and so is an explicit refusal of that call
  // (4xx; the duplicate warning declined by the owner via
  // hooks.confirmDuplicate), and so is a stop after the bank answered that
  // signing is needed but before any signing began (nothing approved then).
  // From the call on any other failure is a plain Error
  // (the outcome may be "paid": paymentReceipt() decides). BankID: the code
  // word as bankid-waiting referenceWord. Resolves once the bank confirmed
  // the approval. paymentReceipt({bundleId, items: [item]}) then reads that
  // invoice's outcome.
  readApproval?(item: PaymentItem): Promise<SigningPage>;
  approveEFaktura?(item: PaymentItem, page: SigningPage, emit: Emit, ask: Ask, hooks: Pick<PaymentHooks, 'confirmDuplicate'>): Promise<void>;
  // Feature manualPayments, one payment per signing (Flekkefjord: the
  // netbank signs each registered payment with its own BankID). With
  // registerManualPayments, readApproval and approveManual the payManual job
  // (jobs.ts #payEach, kind manual) registers every payment first (as for
  // #pay), then readApproval(item) reads that registered payment back as the
  // bank holds it (one signing line: KID, or "Melding:" for a message) and
  // approveManual() signs it, under the same rules as approveEFaktura (re-read
  // first; SigningNotStartedError only while nothing can have been signed).
  // Before the code word is shown it compares what BankID will be asked to
  // sign with the item exactly and stops on any difference (nothing signed).
  // readApproval's page.data.bankPaymentId (the bank's stable id of the
  // registered payment) goes into the payment marker, so a receipt read after
  // a restart finds that payment by it (PaymentItem.bankPaymentId).
  approveManual?(item: PaymentItem, page: SigningPage, emit: Emit, ask: Ask): Promise<void>;
}
// One payment of an eFaktura (or a manual invoice), built by the pay job
// from the filed invoice's metadata.json (payments.ts buildBatch /
// buildManualBatch). amount in NOK (whole øre), accounts as configured / as
// the bank gave them (compared as digits), paymentDate YYYY-MM-DD (the due
// date, today when overdue). kid null + message: a manual payment with a
// message instead of a KID (never both).
export type PaymentItem = {
  eInvoiceId: string;
  fromAccount: string;
  amount: number;
  currency: string;
  toAccount: string;
  kid: string | null;
  message?: string;
  paymentDate: string;
  sender: string;
  // The bank's own id of this payment, from the payment marker (#resolveMarkers):
  // a receipt read in a later job finds the payment by it (Flekkefjord).
  bankPaymentId?: string;
};
export type PaymentHooks = {
  confirmDuplicate(item: PaymentItem): Promise<boolean>;
  registered(item: PaymentItem): void;
};
// What registerPayments() made: the bundle to sign. data: the
// implementation's own (operations, request id type); stays in memory.
export type Registered = { bundleId: string; items: PaymentItem[]; data?: unknown };
// One payment block of the bank's signing text, the values as the bank
// wrote them ('' when the label is missing). extra: lines inside the block
// that are not one of these labels (fees, notes): any makes it a mismatch.
export type SigningLine = {
  fromAccount: string;
  date: string;
  amount: string;
  toAccount: string;
  kid: string;
  ownText: string;
  paymentType: string;
  extra: string[];
  message?: string; // "Melding:" (a manual payment's message), only when the bank shows it
};
// text: the signing text as read (sign() checks it is unchanged); unknown:
// text outside the payment blocks that is not a known heading.
export type SigningPage = { text: string; lines: SigningLine[]; unknown: string[]; data?: unknown };
// One item of the bank's receipt. status: the bank's word (COMPLETED =
// accepted/scheduled); toAccount/kid/amount/paymentDate/fromAccount (all must
// match) tie it to its payment (eInvoiceId when the bank gives it).
export type ReceiptItem = {
  isSuccess: boolean;
  status: string | null;
  toAccount: string | null;
  kid: string | null;
  amount: number | null;
  paymentDate: string | null;
  fromAccount: string | null;
  eInvoiceId?: string;
  message?: string | null; // a manual payment's message, when the bank gives it
  // false: the bank shows the payment done but names no paying account and
  // this session did not make the approval (fromAccount null then; matched
  // on the rest). note: what to tell the owner about it.
  payerConfirmed?: boolean;
  note?: string;
};
// One eFaktura as the bank lists it (no document yet). eInvoiceId comes from
// the bank: untrusted, checked against EINVOICE_ID_RE (invoices.ts) before
// it is used in a path. Dates YYYY-MM-DD.
export type EFaktura = {
  eInvoiceId: string;
  sender: { name: string; orgNo: string | null };
  amount: number | null;
  currency: string;
  dueDate: string | null;
  kid: string | null;
  creditAccount: string | null;
  status: string | null;
  documentType: string | null;
  raw: unknown;
};
// dataDir: the bank data dir (store.ts layout), for an implementation that
// reuses what earlier fetches saved (sparebank1: transaction details).
export type BankFactory = (ctx: { page: import('playwright-core').Page; connection: Connection; fnr: () => string; dataDir?: string }) => BankingSolution;
