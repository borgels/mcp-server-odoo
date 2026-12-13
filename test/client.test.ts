import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OdooApiError, OdooClient, readOnlyClient } from '../src/odoo/client.js';
import { OdooHttpError, parseRetryAfterMs, SecretRedactor } from '../src/errors.js';
import { USER_AGENT } from '../src/version.js';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

const BASE = 'https://example.odoo.com';

type Handler = (url: string, init?: RequestInit) => Response | unknown | Promise<Response | unknown>;

function makeFetch(handler: Handler) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const result = await handler(String(input), init);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

const noSleep = vi.fn(async (_ms: number) => undefined);

function makeClient(fetchImpl: typeof fetch, extra: Partial<ConstructorParameters<typeof OdooClient>[0]> = {}) {
  return new OdooClient({ apiKey: 'k', baseUrl: BASE, fetchImpl, sleep: noSleep, ...extra });
}

describe('OdooClient (JSON-2)', () => {
  it('posts the named arguments to /json/2/<model>/<method> with the bearer key and never follows redirects', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;
    const fetchImpl = makeFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return [{ id: 1 }];
    });

    const answer = await new OdooClient({ apiKey: 'secret-key', baseUrl: `${BASE}/`, database: 'db1', fetchImpl }).call('res.partner', 'search_read', {
      domain: [['name', 'ilike', 'x']],
      fields: ['name'],
    });

    expect(answer).toEqual([{ id: 1 }]);
    expect(seenUrl).toBe(`${BASE}/json/2/res.partner/search_read`);
    expect(seenInit?.method).toBe('POST');
    expect(JSON.parse(String(seenInit?.body))).toEqual({ domain: [['name', 'ilike', 'x']], fields: ['name'] });
    expect(headersOf(seenInit).Authorization).toBe('bearer secret-key');
    expect(headersOf(seenInit)['X-Odoo-Database']).toBe('db1');
    expect(headersOf(seenInit)['User-Agent']).toBe(USER_AGENT);
    expect(seenInit?.redirect).toBe('manual');
  });

  it('refuses a model or method name that is not one, before sending anything', async () => {
    const fetchImpl = makeFetch(() => ({}));
    const client = makeClient(fetchImpl);
    await expect(client.call('res.partner/../x', 'read')).rejects.toThrow('model name');
    await expect(client.call('res.partner', '_private')).rejects.toThrow('method name');
    await expect(client.call('Res.Partner', 'read')).rejects.toThrow('model name');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('throws before sending anything when the API key or base URL is missing', async () => {
    const fetchImpl = makeFetch(() => ({}));
    delete process.env.ODOO_API_KEY;
    delete process.env.ODOO_BASE_URL;
    await expect(new OdooClient({ baseUrl: BASE, fetchImpl }).call('res.partner', 'read')).rejects.toThrow('ODOO_API_KEY');
    await expect(new OdooClient({ apiKey: 'k', fetchImpl }).call('res.partner', 'read')).rejects.toThrow('ODOO_BASE_URL');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses unsafe base URLs without echoing credentials', () => {
    expect(() => new OdooClient({ apiKey: 'k', baseUrl: 'http://example.odoo.com' })).toThrow('https://');
    expect(() => new OdooClient({ apiKey: 'k', baseUrl: 'not a url' })).toThrow('not a valid URL');
    expect(() => new OdooClient({ apiKey: 'k', baseUrl: 'http://127.0.0.1:8069' })).not.toThrow();
    for (const baseUrl of ['https://user:hunter2@example.odoo.com', 'https://example.odoo.com?x=1', 'https://example.odoo.com#frag']) {
      let message = '';
      try {
        new OdooClient({ apiKey: 'k', baseUrl });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('credentials, a query string or a fragment');
      expect(message).not.toContain('hunter2');
    }
  });

  it('validates numeric environment variables, options and the protocol', () => {
    process.env.ODOO_TIMEOUT_MS = '30s';
    expect(() => new OdooClient({ apiKey: 'k' })).toThrow('ODOO_TIMEOUT_MS');
    delete process.env.ODOO_TIMEOUT_MS;
    process.env.ODOO_MAX_CONCURRENCY = 'many';
    expect(() => new OdooClient({ apiKey: 'k' })).toThrow('ODOO_MAX_CONCURRENCY');
    delete process.env.ODOO_MAX_CONCURRENCY;
    expect(() => new OdooClient({ apiKey: 'k', maxConcurrency: 0 })).toThrow('maxConcurrency');
    expect(() => new OdooClient({ apiKey: 'k', timeoutMs: 2 ** 31 })).toThrow('timeoutMs');
    expect(() => new OdooClient({ apiKey: 'k', protocol: 'soap' as never })).toThrow('ODOO_PROTOCOL');
    expect(() => new OdooClient({ apiKey: 'k', database: 'a\nb' })).toThrow('database');
  });
});

describe('error handling', () => {
  it("gives the status and our own text for Odoo's exception class, never the vendor's message", async () => {
    const fetchImpl = makeFetch(() =>
      jsonResponse({ name: 'odoo.exceptions.UserError', message: 'You cannot do this, Mrs. Secret', arguments: ['x'], debug: 'Traceback ...' }, 422),
    );
    const error = (await makeClient(fetchImpl).call('sale.order', 'action_confirm', { ids: [1] }).catch((e: unknown) => e)) as OdooApiError;
    expect(error).toBeInstanceOf(OdooHttpError);
    expect(error.status).toBe(422);
    expect(error.kind).toBe('user_error');
    expect(error.message).toContain('HTTP 422');
    expect(error.message).toContain('UserError');
    expect(error.message).not.toContain('Mrs. Secret');
    expect(error.message).not.toContain('Traceback');
  });

  it('an exception class outside the fixed list is no kind, and its name is never shown', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ name: 'custom.SecretModuleError', message: 'x' }, 500));
    const error = (await makeClient(fetchImpl, { maxAttempts: 1 }).call('res.partner', 'write', { ids: [1], vals: {} }).catch((e: unknown) => e)) as OdooApiError;
    expect(error.kind).toBeUndefined();
    expect(error.message).not.toContain('custom.SecretModuleError');
  });

  it('never puts an error body in the error', async () => {
    const html = `<html>${'x'.repeat(5000)}</html>`;
    const fetchImpl = makeFetch(() => new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }));
    const error = (await makeClient(fetchImpl, { maxAttempts: 1 }).call('res.partner', 'search_read').catch((e: unknown) => e)) as OdooHttpError;
    expect(error.message).toBe('Odoo API request failed with HTTP 502');
  });

  it('redacts the key wherever it appears in an error', async () => {
    const key = ['very-secret', 'key-123456'].join('-');
    const fetchImpl = makeFetch(() => jsonResponse({ name: key }, 401));
    const error = (await makeClient(fetchImpl, { apiKey: key }).call('res.partner', 'read', { ids: [1] }).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain(key);
  });

  it('redacts the key header by name and the bearer form', () => {
    const client = makeClient(makeFetch(() => ({})), { apiKey: ['abcdef', '1234567890'].join('') });
    expect(client.redactor.redact('Authorization: bearer abcdef1234567890')).not.toContain('abcdef1234567890');
    expect(new SecretRedactor().addHeader('Authorization').redact('Authorization: bearer xyz')).not.toContain('xyz');
  });

  it('parses Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfterMs('3')).toBe(3000);
    expect(parseRetryAfterMs(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(0);
    expect(parseRetryAfterMs('soon')).toBeUndefined();
  });

  it('names only the system error code of a network error, never its message', async () => {
    const fetchImpl = makeFetch(() => {
      throw new TypeError('fetch failed: secret host details', { cause: { code: 'ENOTFOUND', message: 'internal.host' } });
    });
    const error = (await makeClient(fetchImpl).call('res.partner', 'search_read').catch((e: unknown) => e)) as Error;
    expect(error.message).toBe('Network error calling the Odoo API (ENOTFOUND).');
  });

  it('reports timeouts clearly', async () => {
    const fetchImpl = makeFetch(() => {
      const error = new Error('aborted');
      error.name = 'TimeoutError';
      throw error;
    });
    await expect(makeClient(fetchImpl, { timeoutMs: 1234 }).call('res.partner', 'search_read')).rejects.toThrow('timed out after 1234 ms');
  });

  it('caps successful response bodies', async () => {
    const big = makeFetch(() => new Response(JSON.stringify('x'.repeat(100)), { headers: { 'content-type': 'application/json' } }));
    await expect(makeClient(big, { maxResponseBytes: 10 }).call('res.partner', 'search_read')).rejects.toThrow('exceeds the 10 byte limit');
    await expect(makeClient(big, { maxResponseBytes: 1000 }).call('res.partner', 'search_read')).resolves.toBe('x'.repeat(100));
  });

  it('never follows redirects and never quotes the target', async () => {
    const fetchImpl = makeFetch(() => new Response(null, { status: 302, headers: { location: 'https://other.example/secret' } }));
    const message = await makeClient(fetchImpl)
      .call('res.partner', 'search_read')
      .then(
        () => '',
        (e: Error) => e.message,
      );
    expect(message).toContain('redirects are not followed');
    expect(message).not.toContain('other.example');
  });
});

describe('retries', () => {
  it('retries reads on 429/502/503/504 honouring Retry-After', async () => {
    let calls = 0;
    const fetchImpl = makeFetch(() => (++calls < 3 ? jsonResponse({}, calls === 1 ? 429 : 503, { 'retry-after': '1' }) : { ok: true }));
    await expect(makeClient(fetchImpl).call('res.partner', 'search_read')).resolves.toEqual({ ok: true });
    expect(calls).toBe(3);
  });

  it('never retries a change', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({}, 503));
    await expect(makeClient(fetchImpl).call('res.partner', 'write', { ids: [1], vals: { name: 'x' } })).rejects.toBeInstanceOf(OdooHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const failing = makeFetch(() => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    });
    await expect(makeClient(failing).call('res.partner', 'create', { vals_list: [{}] })).rejects.toThrow('Network error');
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('limits concurrent requests to one by default', async () => {
    let active = 0;
    let peak = 0;
    const fetchImpl = makeFetch(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return { ok: true };
    });
    const client = makeClient(fetchImpl);
    await Promise.all(Array.from({ length: 5 }, () => client.call('res.partner', 'search_read')));
    expect(peak).toBe(1);
  });
});

describe('JSON-RPC (Odoo 17 and 18)', () => {
  it('authenticates with database, login and key, then calls execute_kw with ids first', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = makeFetch((url, init) => {
      expect(url).toBe(`${BASE}/jsonrpc`);
      const body = JSON.parse(String(init?.body)) as { params: { service: string } };
      bodies.push(body);
      if (body.params.service === 'common') return { jsonrpc: '2.0', id: 1, result: 7 };
      return { jsonrpc: '2.0', id: 2, result: true };
    });
    const client = makeClient(fetchImpl, { protocol: 'jsonrpc', database: 'db1', login: 'user@example.org' });
    await expect(client.call('sale.order', 'action_confirm', { ids: [3], context: { lang: 'en_US' } })).resolves.toBe(true);
    expect(bodies[0]).toMatchObject({ params: { service: 'common', method: 'authenticate', args: ['db1', 'user@example.org', 'k', {}] } });
    expect(bodies[1]).toMatchObject({
      params: { service: 'object', method: 'execute_kw', args: ['db1', 7, 'k', 'sale.order', 'action_confirm', [[3]], { context: { lang: 'en_US' } }] },
    });
    // No Authorization header on JSON-RPC: the key is in the body only.
    expect(headersOf(fetchImpl.mock.calls[1]![1] as RequestInit).Authorization).toBeUndefined();
  });

  it('gives create its records as the first positional argument, as Odoo 17 and 18 read them', async () => {
    const bodies: Array<{ params: { service: string; args: unknown[] } }> = [];
    const fetchImpl = makeFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { params: { service: string; args: unknown[] } };
      bodies.push(body);
      if (body.params.service === 'common') return { result: 7 };
      return { result: [12] };
    });
    const client = makeClient(fetchImpl, { protocol: 'jsonrpc', database: 'db1', login: 'u' });
    await expect(client.call('res.partner', 'create', { vals_list: [{ name: 'n' }], context: { lang: 'en_US' } })).resolves.toEqual([12]);
    expect(bodies[1]!.params.args).toEqual(['db1', 7, 'k', 'res.partner', 'create', [[{ name: 'n' }]], { context: { lang: 'en_US' } }]);
  });

  it('maps a JSON-RPC error to the kind and its status, never the message', async () => {
    const fetchImpl = makeFetch((_url, init) => {
      const body = JSON.parse(String(init?.body)) as { params: { service: string } };
      if (body.params.service === 'common') return { result: 7 };
      return { error: { code: 200, message: 'Odoo Server Error', data: { name: 'odoo.exceptions.AccessError', message: 'Secret record of Mr. X' } } };
    });
    const client = makeClient(fetchImpl, { protocol: 'jsonrpc', database: 'db1', login: 'u' });
    const error = (await client.call('res.partner', 'read', { ids: [1] }).catch((e: unknown) => e)) as OdooApiError;
    expect(error.status).toBe(403);
    expect(error.kind).toBe('access_error');
    expect(error.message).not.toContain('Mr. X');
  });

  it('refuses a key that does not authenticate', async () => {
    const fetchImpl = makeFetch(() => ({ result: false }));
    const client = makeClient(fetchImpl, { protocol: 'jsonrpc', database: 'db1', login: 'u' });
    const error = (await client.call('res.partner', 'read', { ids: [1] }).catch((e: unknown) => e)) as OdooApiError;
    expect(error.status).toBe(401);
    expect(error.kind).toBe('access_denied');
  });

  it('auto falls back to JSON-RPC when /json/2 is missing (404 without an Odoo exception)', async () => {
    const fetchImpl = makeFetch((url, init) => {
      if (url.includes('/json/2/')) return new Response('<html>Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } });
      const body = JSON.parse(String(init?.body)) as { params: { service: string } };
      return body.params.service === 'common' ? { result: 7 } : { result: [{ id: 1 }] };
    });
    await expect(makeClient(fetchImpl, { database: 'db1', login: 'u' }).call('res.partner', 'search_read', {})).resolves.toEqual([{ id: 1 }]);
    // Without a database and login there is nothing to fall back to.
    await expect(makeClient(fetchImpl).call('res.partner', 'search_read', {})).rejects.toBeInstanceOf(OdooHttpError);
  });

  it('does not fall back on a 404 that is an Odoo exception (a missing record)', async () => {
    const fetchImpl = makeFetch(() => jsonResponse({ name: 'odoo.exceptions.MissingError' }, 404));
    const error = (await makeClient(fetchImpl, { database: 'db1', login: 'u' }).call('res.partner', 'read', { ids: [1] }).catch((e: unknown) => e)) as OdooApiError;
    expect(error.kind).toBe('missing');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('readOnlyClient', () => {
  it('allows only read methods', async () => {
    const fetchImpl = makeFetch(() => []);
    const client = readOnlyClient(makeClient(fetchImpl), 'odoo_x');
    await expect(client.call('res.partner', 'search_read')).resolves.toEqual([]);
    await expect(client.call('res.partner', 'write', { ids: [1], vals: {} })).rejects.toThrow('refused');
    await expect(client.call('res.partner', 'unlink', { ids: [1] })).rejects.toThrow('refused');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('against a local upstream (real sockets)', () => {
  let upstream: Server | undefined;

  afterEach(async () => {
    await new Promise<void>(resolve => (upstream ? upstream.close(() => resolve()) : resolve()));
    upstream = undefined;
  });

  async function listen(handler: Parameters<typeof createHttpServer>[1]): Promise<string> {
    upstream = createHttpServer(handler);
    await new Promise<void>(resolve => upstream?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  }

  it('sends the key, refuses a redirect and does not contact the redirect target', async () => {
    const seen: Array<{ url?: string; key?: string }> = [];
    const base = await listen((req, res) => {
      seen.push({ url: req.url, key: req.headers.authorization });
      if (req.url === '/json/2/res.partner/read') {
        res.writeHead(200, { 'content-type': 'application/json' }).end('[{"id":1}]');
        return;
      }
      res.writeHead(302, { location: `${base}/json/2/res.partner/read` }).end();
    });
    const client = new OdooClient({ apiKey: 'local-key-123456', baseUrl: base });
    await expect(client.call('res.partner', 'read', { ids: [1] })).resolves.toEqual([{ id: 1 }]);
    await expect(client.call('res.partner', 'search_read')).rejects.toThrow('redirects are not followed');
    expect(seen).toEqual([
      { url: '/json/2/res.partner/read', key: 'bearer local-key-123456' },
      { url: '/json/2/res.partner/search_read', key: 'bearer local-key-123456' },
    ]);
  });
});
