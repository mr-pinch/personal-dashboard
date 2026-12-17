// Worker HTTP API (node:http), for the PHP app on pd-bank-ctl. Every request
// needs `Authorization: Bearer <worker-secret>`, else 401.
//
//   GET  /connections            [{id, implementation, features, session, state, lastKeepalive, deadline, busy,
//                                  accounts: [{number, name?, subject?, paysEfaktura, ignore?}] (configured accounts),
//                                  maxPaymentNok, maxBatchNok, maxMcpPaymentNok, maxMcpDailyNok (the pay job's limits, defaults filled in)}]
//   POST /jobs {connection, action, params}   -> Job
//   GET  /jobs/<id>              -> Job
//   GET  /active-payments        -> [{id, connection, action, invoices}] (queued/running pay and payManual jobs)
//   POST /jobs/<id>/input {value, kind?} -> 204, 409 when the job is not waiting (for that kind)
//   POST /signout-all            -> [{connection, logout, cleared, loggedIn}] (see sessions.ts)
//   GET  /screenshot/<connection> -> PNG
//
// Request bodies are never logged (POST /jobs/<id>/input carries what the
// user typed for the bank).
import http from 'node:http';
import crypto from 'node:crypto';
import type { Connection } from './config.ts';
import type { Feature } from './types.ts';
import { ACTIONS, JOB_ID_RE } from './jobs.ts';
import { DEFAULT_MAX_BATCH_NOK, DEFAULT_MAX_MCP_DAILY_NOK, DEFAULT_MAX_MCP_PAYMENT_NOK, DEFAULT_MAX_PAYMENT_NOK } from './payments.ts';
import type { JobRunner, UserAction } from './jobs.ts';

// loggedIn: what isLoggedIn() said after clearing; null when it could not run.
export type SignOutResult = { connection: string; logout: 'ok' | 'failed' | 'skipped'; cleared: boolean; loggedIn: boolean | null };
export type ApiOptions = {
  secret: string;
  connections: Connection[];
  runner: JobRunner;
  features?: (connection: string) => Feature[];
  screenshot?: (connection: string) => Promise<Buffer | null>;
  signOutAll?: () => Promise<SignOutResult[]>;
  // Max session time: when the worker logs the connection out (ISO), or null.
  deadline?: (connection: string) => string | null;
};

const MAX_BODY = 64 * 1024;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function digest(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        // Stop reading; the 413 goes out with Connection: close, and the
        // socket is closed once it has been sent (see the error handler).
        req.off('data', onData);
        req.pause();
        chunks.length = 0;
        reject(new HttpError(413, 'Body too large.'));
        return;
      }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('error', () => reject(new HttpError(400, 'Bad request body.')));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') return resolve({});
      try {
        const v = JSON.parse(text);
        if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
        resolve(v as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, 'Body must be a JSON object.'));
      }
    });
  });
}

export function createApi(opts: ApiOptions): http.Server {
  if (opts.secret === '') throw new Error('createApi: empty secret');
  const secretDigest = digest(opts.secret);
  const byId = new Map(opts.connections.map((c) => [c.id, c]));

  const authorized = (req: http.IncomingMessage): boolean => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    // Equal-length digests, so the comparison takes the same time whatever
    // was sent.
    return m !== null && crypto.timingSafeEqual(digest(m[1]), secretDigest);
  };

  const send = (res: http.ServerResponse, status: number, body?: unknown): void => {
    if (body === undefined) {
      res.writeHead(status);
      res.end();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body) + '\n');
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> => {
    const method = req.method ?? 'GET';
    let m: RegExpExecArray | null;

    if (method === 'GET' && pathname === '/connections') {
      return send(res, 200, opts.connections.map((c) => {
        const s = opts.runner.connectionStatus(c.id);
        return {
          id: c.id,
          implementation: c.implementation,
          features: opts.features?.(c.id) ?? [],
          session: s.session,
          state: s.state,
          lastKeepalive: s.lastKeepalive,
          deadline: opts.deadline?.(c.id) ?? null,
          busy: opts.runner.hasActiveJob?.(c.id) ?? false,
          // The configured accounts: PHP picks the account that pays an
          // eFaktura from these (by subject, paysEfaktura), and leaves the
          // ignored ones out of the account list. name/subject only when set.
          accounts: c.accounts.map((a) => ({
            number: a.number, ...(a.name !== undefined ? { name: a.name } : {}), ...(a.subject !== undefined ? { subject: a.subject } : {}),
            paysEfaktura: a.paysEfaktura === true, ...(a.ignore === true ? { ignore: true } : {}),
          })),
          // The pay job's limits (config, else the defaults): PHP marks an
          // invoice over maxPaymentNok as not payable, the app keeps a batch
          // within maxBatchNok. The job checks them again itself.
          maxPaymentNok: c.maxPaymentNok ?? DEFAULT_MAX_PAYMENT_NOK,
          maxBatchNok: c.maxBatchNok ?? DEFAULT_MAX_BATCH_NOK,
          // A pay job started over MCP (origin mcp): per payment and per batch.
          maxMcpPaymentNok: c.maxMcpPaymentNok ?? DEFAULT_MAX_MCP_PAYMENT_NOK,
          // ... and in any 24 hours (PHP counts the markers too; the job checks again).
          maxMcpDailyNok: c.maxMcpDailyNok ?? DEFAULT_MAX_MCP_DAILY_NOK,
        };
      }));
    }

    if (method === 'POST' && pathname === '/jobs') {
      const body = await readJson(req);
      const connection = body.connection;
      const action = body.action;
      const params = body.params ?? {};
      if (typeof connection !== 'string' || !byId.has(connection)) throw new HttpError(404, 'Unknown connection.');
      if (typeof action !== 'string' || !ACTIONS.includes(action as UserAction)) throw new HttpError(400, 'Unknown action.');
      if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new HttpError(400, 'params must be an object.');
      // origin 'mcp' (set only by PHP's MCP pay tools): only on a pay job, only that value.
      if ('origin' in params && ((action !== 'pay' && action !== 'payManual') || (params as { origin?: unknown }).origin !== 'mcp')) {
        throw new HttpError(400, 'params.origin is only "mcp", on a pay or payManual job.');
      }
      return send(res, 200, opts.runner.submit(connection, action as UserAction, params));
    }

    if (method === 'GET' && pathname === '/active-payments') {
      return send(res, 200, opts.runner.activePayments());
    }

    if (method === 'GET' && (m = /^\/jobs\/([^/]+)$/.exec(pathname))) {
      const job = JOB_ID_RE.test(m[1]) ? opts.runner.get(m[1]) : undefined;
      if (!job) throw new HttpError(404, 'No such job.');
      return send(res, 200, job);
    }

    if (method === 'POST' && (m = /^\/jobs\/([^/]+)\/input$/.exec(pathname))) {
      const id = m[1];
      if (!JOB_ID_RE.test(id) || !opts.runner.get(id)) throw new HttpError(404, 'No such job.');
      const body = await readJson(req);
      if (typeof body.value !== 'string') throw new HttpError(400, 'value must be a string.');
      if (body.kind !== undefined && typeof body.kind !== 'string') throw new HttpError(400, 'kind must be a string.');
      // kind: the question answered; another one pending -> 409 (jobs.ts provideInput).
      const r = opts.runner.provideInput(id, body.value, body.kind as string | undefined);
      return r === 'ok' ? send(res, 204) : send(res, 409, { error: 'The job is not waiting for input.' });
    }

    if (method === 'POST' && pathname === '/signout-all') {
      if (!opts.signOutAll) throw new HttpError(501, 'Sign out of all banks is not implemented yet.');
      return send(res, 200, await opts.signOutAll());
    }

    if (method === 'GET' && (m = /^\/screenshot\/([^/]+)$/.exec(pathname))) {
      if (!byId.has(m[1])) throw new HttpError(404, 'Unknown connection.');
      const png = opts.screenshot ? await opts.screenshot(m[1]) : null;
      if (!png) throw new HttpError(503, 'No browser page for this connection yet.');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(png);
      return;
    }

    throw new HttpError(404, 'Not found.');
  };

  return http.createServer((req, res) => {
    // A malformed request target (e.g. `//`) makes new URL() throw; outside
    // the promise chain that would crash the worker.
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://worker').pathname;
    } catch {
      req.resume();
      send(res, 400, { error: 'Bad request.' });
      return;
    }
    if (!authorized(req)) {
      req.resume();
      send(res, 401, { error: 'Unauthorized.' });
      return;
    }
    handle(req, res, pathname).catch((e: unknown) => {
      if (e instanceof HttpError) {
        if (e.status === 413) {
          res.setHeader('Connection', 'close');
          res.on('finish', () => req.destroy());
        }
        send(res, e.status, { error: e.message });
        return;
      }
      // Only the path, never the body or the error text (it could come from
      // anything the request carried).
      console.error(`bank-worker: ${req.method} ${pathname}: internal error`);
      send(res, 500, { error: 'Internal error.' });
    });
  });
}
