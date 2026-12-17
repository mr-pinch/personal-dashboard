// Redaction of values the user typed for input-needed: as typed, and in the
// URL/form encodings they take in query strings and request bodies.
export const REDACTED = '[redacted]';

const lowerHex = (s: string): string => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
const hex = (c: string): string => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');

// Every form the value takes in a URL, a form body or JSON text, longest
// first (so a longer encoding is replaced before a shorter one inside it).
export function variants(value: string): string[] {
  if (value === '') return [];
  const json = JSON.stringify(value).slice(1, -1);                // \" \\ \n \uXXXX
  const jsonAscii = json.replace(/[\u0080-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  let encoded: string[] = [];
  try {
    const enc = encodeURIComponent(value);                         // !'()*~ left as is; throws on a lone surrogate
    const strict = enc.replace(/[!'()*~]/g, hex);                   // RFC 3986 strict
    const form = new URLSearchParams({ x: value }).toString().slice(2); // x-www-form-urlencoded (forms, URLSearchParams)
    encoded = [enc, enc.replace(/%20/g, '+'), strict, strict.replace(/%20/g, '+'), form, form.replace(/\+/g, '%20')];
  } catch {
    // No URL encoding of this value exists; the other forms still apply.
  }
  const all = [value, json, jsonAscii, jsonAscii.replace(/\\u([0-9a-f]{4})/g, (_m, h: string) => '\\u' + h.toUpperCase()), ...encoded, ...encoded.map(lowerHex)];
  return [...new Set(all)].filter((x) => x !== '').sort((a, b) => b.length - a.length);
}

export function redactString(s: string, values: Iterable<string>): string {
  let out = s;
  for (const v of values) for (const x of variants(v)) out = out.split(x).join(REDACTED);
  return out;
}

// Copy of a JSON-like value with every string (keys too) redacted.
export function redactValue(v: unknown, values: Iterable<string>): unknown {
  const list = [...values];
  if (list.length === 0) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return redactString(x, list);
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === 'object' && x !== null) {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [redactString(k, list), walk(y)]));
    }
    return x;
  };
  return walk(v);
}

export function bufferContains(buf: Buffer, values: Iterable<string>): boolean {
  for (const v of values) for (const x of variants(v)) if (buf.includes(Buffer.from(x, 'utf8'))) return true;
  return false;
}

// --- permanent values (explore connections: the fødselsnummer) ------------
//
// Redacted for the worker's lifetime, so more forms are covered than for
// typed input: the 6+5 written forms of an 11-digit number, and each form
// base64 / base64url encoded at the three byte alignments (so it is found
// inside a longer encoded string, such as a JWT payload). A base64 piece is
// the characters that depend on the value's bytes only.

const FNR_RE = /^[0-9]{11}$/;

function formatted(value: string): string[] {
  if (!FNR_RE.test(value)) return [value];
  const a = value.slice(0, 6), b = value.slice(6);
  return [value, `${a} ${b}`, `${a}-${b}`, `${a} ${b}`, `${a}&nbsp;${b}`, `${a}&#160;${b}`];
}

function base64Pieces(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const out: string[] = [];
  for (let k = 0; k < 3; k++) {
    // k unknown bytes before the value: the first 0/2/3 characters mix with
    // them; at the end, a partial 3-byte group mixes with what follows.
    const enc = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64').replace(/=+$/, '');
    const start = [0, 2, 3][k];
    const end = (k + bytes.length) % 3 === 0 ? enc.length : enc.length - 1;
    const piece = enc.slice(start, end);
    if (piece.length >= 8) out.push(piece, piece.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return out;
}

// Every value to hand to redactString()/redactValue()/bufferContains() for
// these permanent values.
export function permanentValues(values: string[]): string[] {
  const out = new Set<string>();
  for (const v of values) {
    if (v === '') continue;
    for (const f of formatted(v)) {
      out.add(f);
      for (const p of base64Pieces(f)) out.add(p);
    }
  }
  return [...out];
}

export const TOKEN_REDACTED = '<redacted>';
const JWT_RE = /[A-Za-z0-9_-]{4,}\.([A-Za-z0-9_-]{4,})\.[A-Za-z0-9_-]*/g;

// A JWT-shaped token (three base64url segments) whose decoded payload holds
// one of the values (any written form) becomes <redacted>, whole.
export function redactJwts(s: string, values: string[]): string {
  if (values.length === 0 || !s.includes('.')) return s;
  const forms = values.filter((v) => v !== '').flatMap(formatted);
  return s.replace(JWT_RE, (tok, payload: string) => {
    const text = Buffer.from(payload, 'base64url');
    return bufferContains(text, forms) ? TOKEN_REDACTED : tok;
  });
}

// redactJwts() on every string (keys too) of a JSON-like value.
export function redactJwtsDeep(v: unknown, values: string[]): unknown {
  if (values.length === 0) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return redactJwts(x, values);
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === 'object' && x !== null) {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [redactJwts(k, values), walk(y)]));
    }
    return x;
  };
  return walk(v);
}

// Explore recordings (redactTokens option): live credentials are never
// written. Every JWT (header segment starts "eyJ"), and the string value of
// any JSON field, query parameter or header whose name holds token, secret,
// password, assertion or verifier, becomes <redacted>. Names, numbers
// (expiresIn) and other values are kept.
const TOKEN_NAME = /token|secret|password|assertion|verifier/i;
const ANY_JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const JSON_FIELD_RE = /("([^"\\]*)"\s*:\s*")((?:[^"\\]|\\.)*)"/g;
const QUERY_RE = /([?&;]([^=&#?;\s"']*)=)([^&#;\s"']*)/g;

export function redactTokens(s: string): string {
  return s
    .replace(ANY_JWT_RE, TOKEN_REDACTED)
    .replace(JSON_FIELD_RE, (m, pre: string, name: string) => (TOKEN_NAME.test(name) ? `${pre}${TOKEN_REDACTED}"` : m))
    .replace(QUERY_RE, (m, pre: string, name: string) => (TOKEN_NAME.test(decodeName(name)) ? `${pre}${TOKEN_REDACTED}` : m));
}

function decodeName(n: string): string {
  try { return decodeURIComponent(n); } catch { return n; }
}

// redactTokens() on every string of a JSON-like value; a string under a
// token-named key (header names included) is replaced whole.
export function redactTokensDeep(v: unknown): unknown {
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return redactTokens(x);
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === 'object' && x !== null) {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, typeof y === 'string' && TOKEN_NAME.test(k) ? TOKEN_REDACTED : walk(y)]));
    }
    return x;
  };
  return walk(v);
}
