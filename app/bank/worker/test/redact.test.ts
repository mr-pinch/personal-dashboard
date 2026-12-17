import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bufferContains, permanentValues, redactJwts, redactJwtsDeep, redactString, redactTokens, redactTokensDeep, variants } from '../src/redact.ts';

// Has every character that some encoding treats differently.
export const HARD = `Hemm "el\\ig!'(1)~ *ø`;

const lowerHex = (s: string) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

function encodings(v: string): Record<string, string> {
  const form = new URLSearchParams({ pw: v }).toString().slice(3);
  return {
    raw: v,
    encodeURIComponent: encodeURIComponent(v),
    'form (URLSearchParams)': form,
    'form, lowercase hex': lowerHex(form),
    'strict RFC 3986': encodeURIComponent(v).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()),
    'JSON string': JSON.stringify(v).slice(1, -1),
    'JSON, ASCII only': JSON.stringify(v).slice(1, -1).replace(/[\u0080-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')),
  };
}

test('every encoding of a hard value is redacted, in strings and buffers', () => {
  for (const [name, enc] of Object.entries(encodings(HARD))) {
    const s = `before ${enc} after`;
    assert.equal(redactString(s, [HARD]), 'before [redacted] after', name);
    assert.ok(bufferContains(Buffer.from(s), [HARD]), name);
  }
  assert.ok(!bufferContains(Buffer.from('nothing here'), [HARD]));
});

test('real carriers: URL query, form body, JSON body, error text', () => {
  const url = new URL('https://bank.test/login');
  url.searchParams.set('pw', HARD);
  const form = new URLSearchParams({ user: 'fake', pw: HARD }).toString();
  const json = JSON.stringify({ pw: HARD });
  const err = new Error(`bank refused ${JSON.stringify(HARD)}`).message;
  for (const s of [url.toString(), form, json, err]) {
    const out = redactString(s, [HARD]);
    assert.ok(out.includes('[redacted]'), s);
    for (const v of variants(HARD)) assert.ok(!out.includes(v), `${v} left in ${out}`);
  }
});

test('a lone surrogate does not throw; the value itself is still redacted', () => {
  const lone = 'fake\uD800pw';
  assert.throws(() => encodeURIComponent(lone)); // the case being guarded
  assert.ok(variants(lone).includes(lone));
  assert.equal(redactString(`x ${lone} y`, [lone]), 'x [redacted] y');
});

test('a plain value has a single variant', () => {
  assert.deepEqual(variants('abc123'), ['abc123']);
  assert.deepEqual(variants(''), []);
});

// --- permanent values (explore: the fødselsnummer) ---------------------------

const FNR = '01010112345';
const b64url = (s: string) => Buffer.from(s).toString('base64url');
const fakeJwt = (payload: object) => `${b64url('{"alg":"RS256","typ":"JWT"}')}.${b64url(JSON.stringify(payload))}.c2lnbmF0dXJlLWZha2U`;

test('permanentValues: formatted 6+5 forms (space, hyphen, nbsp) are redacted', () => {
  const all = permanentValues([FNR]);
  for (const f of ['010101 12345', '010101-12345', '010101 12345', '010101&nbsp;12345', '010101%2012345', '010101+12345', '010101%C2%A012345', '010101\\u00a012345']) {
    assert.equal(redactString(`x ${f} y`, all), 'x [redacted] y', f);
  }
  assert.deepEqual(permanentValues([]), []);
  // A value that is not 11 digits gets no formatted forms (base64 ones only).
  assert.ok(!permanentValues(['abc']).some((v) => v.includes(' ')));
});

test('permanentValues: the fnr base64 / base64url encoded at every byte alignment inside a longer string', () => {
  const all = permanentValues([FNR]);
  for (const prefix of ['', 'a', 'ab', 'abc', '{"pid":"', '{"sub":"x', 'zz?']) {
    for (const suffix of ['', '"', '"}', 'xyz']) {
      const raw = Buffer.from(prefix + FNR + suffix);
      for (const enc of [raw.toString('base64'), raw.toString('base64url')]) {
        const s = `token=${enc}&next=1`;
        assert.ok(bufferContains(Buffer.from(s), all), `${prefix}|${suffix}: ${enc}`);
        const out = redactString(s, all);
        assert.ok(out.includes('[redacted]'), out);
        // No piece left decodes back to the fnr, at any offset.
        for (const piece of out.split(/[^A-Za-z0-9+/_-]+/)) {
          for (const off of [0, 1, 2, 3]) {
            assert.ok(!Buffer.from(piece.slice(off), 'base64').toString('latin1').includes(FNR), `${piece} in ${out}`);
          }
        }
      }
    }
  }
  // Another number is not matched (one differing only in its last digit can
  // be: the pieces leave out the boundary character, so that over-redacts).
  assert.ok(!bufferContains(Buffer.from(Buffer.from('nothing 01019912345 here').toString('base64')), all));
});

test('redactJwts: a JWT whose payload carries the fnr is replaced whole; other JWTs and dotted hosts are kept', () => {
  const withFnr = fakeJwt({ pid: FNR, iss: 'https://idp.example.test' });
  const formatted = fakeJwt({ sub: '010101-12345' });
  const other = fakeJwt({ sub: 'fake-user-1' });
  const s = `{"id_token":"${withFnr}","t2":"${formatted}","other":"${other}","host":"bank.example.test"}`;
  assert.equal(redactJwts(s, [FNR]), `{"id_token":"<redacted>","t2":"<redacted>","other":"${other}","host":"bank.example.test"}`);
  assert.equal(redactJwts(`https://x.test/cb?id_token=${withFnr}&a=1`, [FNR]), 'https://x.test/cb?id_token=<redacted>&a=1');
  assert.deepEqual(redactJwtsDeep({ h: { 'x-access-token': withFnr }, l: [withFnr] }, [FNR]), { h: { 'x-access-token': '<redacted>' }, l: ['<redacted>'] });
  assert.equal(redactJwts(s, []), s);
});

test('redactTokens: every JWT, token-named JSON fields and query params; names, numbers and hosts kept', () => {
  const tok = `${b64url('{"alg":"RS256"}')}.${b64url('{"sub":"fake-user-1"}')}.c2ln`;
  const json = JSON.stringify({ access_token: tok, refresh_token: 'opaque-refresh-1', tokenType: 'Bearer', expires_in: 300, note: `Bearer ${tok}`, host: 'bank.example.test' });
  assert.deepEqual(JSON.parse(redactTokens(json)), { access_token: '<redacted>', refresh_token: '<redacted>', tokenType: '<redacted>', expires_in: 300, note: 'Bearer <redacted>', host: 'bank.example.test' });
  assert.equal(redactTokens('https://id.example.test/cb?code=c1&refresh_token=r-1&id_token=x.y.z&state=s1'), 'https://id.example.test/cb?code=c1&refresh_token=<redacted>&id_token=<redacted>&state=s1');
  assert.equal(redactTokens('a {"clientSecret" : "s-1", "password":"p"} b'), 'a {"clientSecret" : "<redacted>", "password":"<redacted>"} b');
});

test('redactTokensDeep: token-named keys (headers too) and JWTs in any string', () => {
  const tok = `${b64url('{"alg":"RS256"}')}.${b64url('{"sub":"u"}')}.c2ln`;
  assert.deepEqual(redactTokensDeep({ url: `https://x.example.test/a?access_token=${tok}`, h: { 'x-xsrf-token': 'csrf-1', accept: 'json', 'X-Auth': `Bearer ${tok}` }, n: 5, refreshTokenExpiresIn: 600 }),
    { url: 'https://x.example.test/a?access_token=<redacted>', h: { 'x-xsrf-token': '<redacted>', accept: 'json', 'X-Auth': 'Bearer <redacted>' }, n: 5, refreshTokenExpiresIn: 600 });
});
