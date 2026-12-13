// Act as a person (src/act-as.ts): the host's verified person reaches the handler through the call scope, a refusal
// comes back as `actAsRefused` with a fixed text, a malformed person refuses the call before anything is sent, and the
// email is never written to the audit or put in a result.
import { describe, expect, it } from 'vitest';
import { ActAsRefusedError, normaliseActAs } from '../src/act-as.js';
import { currentActAs } from '../src/odoo/policy.js';
import { createOdooGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

// A made-up key, built from two halves so that secret scanners do not take it for a real one.
const KEY = ['Zq7pX2vK9mWb4TnR', '8yLc3HdJ6fGs1QeU'].join('');
const EMAIL = 'Mette.Hansen@Demobyg.odoo';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/**
 * A gateway whose Odoo records the person in scope at each request. The key belongs to user 7, whose login is EMAIL:
 * an Odoo key always acts as its own user, so a call for anyone else is refused before anything is changed.
 */
function gateway() {
  const seen: Array<string | undefined> = [];
  const methods: string[] = [];
  const records: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async input => {
    seen.push(currentActAs()?.email);
    const method = String(input).split('/json/2/')[1] ?? '';
    methods.push(method);
    if (method === 'res.users/context_get') return json({ uid: 7, lang: 'en_US' });
    if (method === 'res.users/read') return json([{ id: 7, login: EMAIL, email: false }]);
    if (method.endsWith('/create')) return json([1]);
    if (method.endsWith('/fields_get')) return json({ name: { type: 'char' } });
    return json([{ id: 1, display_name: 'n' }]);
  };
  const gw = createOdooGateway({
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl,
    maxAttempts: 1,
    policy: { enableWrites: true, audit: record => void records.push({ ...record }) },
  });
  return { gw, seen, methods, records };
}

describe('normaliseActAs', () => {
  it('takes a verified email, lowercased and trimmed, with an optional name', () => {
    expect(normaliseActAs(undefined)).toBeUndefined();
    expect(normaliseActAs({ email: `  ${EMAIL} ` })).toEqual({ email: EMAIL.toLowerCase() });
    expect(normaliseActAs({ email: EMAIL, name: ' Mette Hansen ' })).toEqual({ email: EMAIL.toLowerCase(), name: 'Mette Hansen' });
  });

  it('refuses anything that is not one', () => {
    for (const value of [{ email: 'a..b@odoo.test' }, { email: '.a@odoo.test' }, { email: 'a.@odoo.test' }, { email: `${'a'.repeat(65)}@odoo.test` }, null, 'x@y.dk', { email: 'no-at-sign' }, { email: 'a\u0000b@odoo.test' }, { email: 'a b@odoo.test' }, { email: EMAIL, name: null }, { email: 'a@b' }, { email: 7 }, { email: EMAIL, name: '' }, { email: EMAIL, name: 'a\nb' }, [EMAIL]]) {
      expect(() => normaliseActAs(value), JSON.stringify(value)).toThrow(ActAsRefusedError);
    }
  });
});

describe('a gateway call with actAs', () => {
  it("checks the person against the key's own user, and gives the call the person through the call scope", async () => {
    const { gw, seen, methods } = gateway();
    expect((await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { caller: 'p1', actAs: { email: EMAIL } })).isError).toBeUndefined();
    expect(methods).toEqual(['res.users/context_get', 'res.users/read', 'res.partner/fields_get', 'res.partner/create', 'res.partner/read']);
    expect(new Set(seen)).toEqual(new Set([EMAIL.toLowerCase()]));
    seen.length = 0;
    methods.length = 0;
    expect((await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { caller: 'p1' })).isError).toBeUndefined();
    expect(methods).toEqual(['res.partner/fields_get', 'res.partner/create', 'res.partner/read']);
    expect(seen).toEqual([undefined, undefined, undefined]);
  });

  it('refuses a person who is not the key\'s user with actAsRefused and a fixed text, before anything is changed', async () => {
    const { gw, methods } = gateway();
    const other = 'someone.else@demobyg.odoo';
    const result = await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { caller: 'p1', actAs: { email: other } });
    expect(result.isError).toBe(true);
    expect(result.actAsRefused).toBe('not_permitted');
    expect(JSON.stringify(result).toLowerCase()).not.toContain(other);
    expect(methods).toEqual(['res.users/context_get', 'res.users/read']);
  });

  it('refuses a malformed person before anything is sent, null included', async () => {
    for (const actAs of [{ email: 'not an email' }, null, { email: 'a\u0000b@odoo.test' }]) {
      const { gw, seen } = gateway();
      const result = await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { caller: 'p1', actAs: actAs as never });
      expect(result, JSON.stringify(actAs)).toMatchObject({ isError: true, actAsRefused: 'invalid' });
      expect(seen).toEqual([]);
    }
  });

  it('keeps the person of each call to that call when calls run at the same time', async () => {
    const { gw, seen } = gateway();
    await Promise.all([
      gw.callTool('read_records', { model: 'res.partner', ids: [1] }, { actAs: { email: 'a@demobyg.odoo' } }),
      gw.callTool('read_records', { model: 'res.partner', ids: [1] }, { actAs: { email: 'b@demobyg.odoo' } }),
      gw.callTool('read_records', { model: 'res.partner', ids: [1] }),
    ]);
    expect(new Set(seen)).toEqual(new Set(['a@demobyg.odoo', 'b@demobyg.odoo', undefined]));
  });

  it('never writes the email to the audit', async () => {
    const { gw, records } = gateway();
    await gw.callTool('read_records', { model: 'res.partner', ids: [1] }, { caller: 'p1', actAs: { email: EMAIL } });
    await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { caller: 'p1', actAs: { email: EMAIL } });
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records).toLowerCase()).not.toContain(EMAIL.toLowerCase());
  });

  it('keeps actAsRefused only on an error result', async () => {
    const { gw } = gateway();
    const result = await gw.callTool('read_records', { model: 'res.partner', ids: [1] }, { actAs: { email: EMAIL } });
    expect(result.isError).toBeUndefined();
    expect('actAsRefused' in result).toBe(false);
  });
});

describe('the refusal of a malformed person', () => {
  it('is the same fixed result whatever the key, also for a key that shares a piece with a field name', async () => {
    // A key the first filter admits that shares a piece with the result's field name actAsRefused, and one that
    // shares nothing: the refusal is our own text, and it reads the same for both.
    const results = [];
    for (const apiKey of ['Zq7pactAsRK9mWb4TnR8yLc3Hd', 'Zq7pX2vK9mWb4TnR8yLc3HdJ6f']) {
      const gw = createOdooGateway({ apiKey, baseUrl: BASE, fetchImpl: async () => json({}), maxAttempts: 1, policy: { enableWrites: true } });
      const result = await gw.callTool('create_record', { model: 'res.partner', values: { name: 'n' } }, { actAs: null as never });
      expect(result.isError).toBe(true);
      expect(result.actAsRefused).toBe('invalid');
      expect(JSON.stringify(result)).not.toContain(apiKey);
      results.push(result);
    }
    expect(results[0]).toEqual(results[1]);
  });

  it('keeps dotted addresses that are valid', () => {
    expect(normaliseActAs({ email: 'mette.k.hansen@demobyg.odoo' })).toEqual({ email: 'mette.k.hansen@demobyg.odoo' });
  });
});
