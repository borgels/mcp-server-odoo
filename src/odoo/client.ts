import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { OdooHttpError, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { USER_AGENT } from '../version.js';
import { isPublicAddress, pinnedFetch, systemResolve, type ResolveHost } from './network.js';

export interface OdooClientOptions {
  /** API key of an Odoo user. When omitted, read from ODOO_API_KEY in `credentialEnv`. */
  apiKey?: string;
  /** The Odoo address (https://example.odoo.com). When omitted, read from ODOO_BASE_URL in `credentialEnv`. */
  baseUrl?: string;
  /**
   * The database name. JSON-2 needs it only when the address serves several databases (sent as X-Odoo-Database);
   * the older JSON-RPC needs it always. When omitted, read from ODOO_DATABASE in `credentialEnv`.
   */
  database?: string;
  /**
   * The login of the key's user, for the older JSON-RPC (Odoo 17 and 18) only: JSON-2 knows the user from the key.
   * When omitted, read from ODOO_LOGIN in `credentialEnv`.
   */
  login?: string;
  /**
   * `json2` (Odoo 19 and later), `jsonrpc` (Odoo 17 and 18, and later versions until it is removed) or `auto` (the
   * default): JSON-2 first, and JSON-RPC for a call JSON-2 answers with 404 when a database and a login are given.
   * When omitted, read from ODOO_PROTOCOL in `credentialEnv`.
   */
  protocol?: OdooProtocol;
  /**
   * Where omitted credentials (apiKey, baseUrl, database, login, protocol) are read from. Defaults to process.env for
   * the standalone server. The gateway passes `{}`, so an embedded instance only ever uses what it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /**
   * Gateway only: connections go only to public addresses of the Odoo host, checked for every new connection
   * (network.ts). Injectable for tests. Ignored when `fetchImpl` is given.
   */
  resolveHost?: ResolveHost;
  /** Use the pinned fetch (public addresses only) when no fetchImpl is given. The gateway sets it. */
  pinToPublicAddresses?: boolean;
  /** Per-attempt timeout covering headers and body (default 30 s, env ODOO_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 1, env ODOO_MAX_CONCURRENCY: Odoo Online's acceptable use policy asks for no parallel calls). */
  maxConcurrency?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env ODOO_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for reads on 429/502/503/504 and transient network errors (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow a base URL outside UPSTREAM_HOST_SUFFIXES (env ODOO_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

export type OdooProtocol = 'auto' | 'json2' | 'jsonrpc';
const PROTOCOLS: readonly OdooProtocol[] = ['auto', 'json2', 'jsonrpc'];

/** Named arguments of an ORM method, as JSON-2 takes them: `ids` for a method on records, `context`, and the rest. */
export type CallParams = Record<string, unknown>;

/** The header that carries the API key for JSON-2; error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';

/**
 * Hosts the API key may be sent to (exact host or any subdomain). Empty: any https host, because an Odoo can run on
 * any address (Odoo Online on odoo.com, Odoo.sh on odoo.com, and the customer's own server). Loopback http is always
 * allowed for local mocks.
 */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = [];

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;

/**
 * ORM methods that only read. A read-only tool gets a client that refuses every other method (readOnlyClient), and
 * only these are retried on a transient failure.
 */
export const READ_METHODS: ReadonlySet<string> = new Set([
  'search_read',
  'search_count',
  'read',
  'fields_get',
  'context_get',
  'name_search',
  'search',
]);

/** Largest error body read to find the exception's class name; the rest is discarded unread. */
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * Odoo's exception classes, as the API names them, and our own word for each. The name is matched against this fixed
 * list and never passed on as text; the vendor's message, arguments and traceback are never read into anything.
 */
export const ODOO_ERROR_KINDS: Readonly<Record<string, OdooErrorKind>> = Object.freeze({
  'odoo.exceptions.AccessDenied': 'access_denied',
  'odoo.exceptions.AccessError': 'access_error',
  'odoo.exceptions.MissingError': 'missing',
  'odoo.exceptions.UserError': 'user_error',
  'odoo.exceptions.ValidationError': 'validation',
  'odoo.exceptions.RedirectWarning': 'redirect_warning',
  'odoo.exceptions.CacheMiss': 'bad_value',
  'werkzeug.exceptions.NotFound': 'not_found',
  'werkzeug.exceptions.Unauthorized': 'access_denied',
  'werkzeug.exceptions.Forbidden': 'access_error',
  'werkzeug.exceptions.BadRequest': 'bad_value',
  'werkzeug.exceptions.UnprocessableEntity': 'bad_value',
  'odoo.http.SessionExpiredException': 'access_denied',
  'builtins.ValueError': 'bad_value',
  'builtins.KeyError': 'bad_value',
  'builtins.TypeError': 'bad_value',
  'builtins.AttributeError': 'not_found',
  'psycopg2.IntegrityError': 'integrity',
  'psycopg2.errors.ForeignKeyViolation': 'integrity',
  'psycopg2.errors.UniqueViolation': 'integrity',
  'psycopg2.errors.NotNullViolation': 'integrity',
  'psycopg2.errors.CheckViolation': 'integrity',
});

export type OdooErrorKind =
  | 'access_denied'
  | 'access_error'
  | 'missing'
  | 'user_error'
  | 'validation'
  | 'redirect_warning'
  | 'not_found'
  | 'bad_value'
  | 'integrity';

/** The HTTP status a JSON-RPC error (always HTTP 200) counts as, so a host sees the same status as with JSON-2. */
const KIND_STATUS: Readonly<Record<OdooErrorKind, number>> = Object.freeze({
  access_denied: 401,
  access_error: 403,
  missing: 404,
  user_error: 422,
  validation: 422,
  redirect_warning: 422,
  not_found: 404,
  bad_value: 422,
  integrity: 409,
});

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_ODOO_PRIVATE_ADDRESS',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers: one ORM method on one model per call. Read-only tools get a view that
 * refuses every method outside READ_METHODS (see readOnlyClient), so the write gate does not depend on tool
 * annotations alone.
 */
export interface UpstreamClient {
  call<T>(model: string, method: string, params?: CallParams): Promise<T>;
  /** The server's version (`/web/webclient/version_info`), without the key. */
  version(): Promise<unknown>;
}

/** A view of the client that only allows the methods in READ_METHODS. */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  return {
    call: async <T>(model: string, method: string, params?: CallParams): Promise<T> => {
      if (!READ_METHODS.has(method)) {
        throw new Error(`Read-only tool ${toolName} attempted the Odoo method ${method}; refused.`);
      }
      return client.call<T>(model, method, params);
    },
    version: () => client.version(),
  };
}

const MODEL_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/;
const METHOD_NAME = /^[a-z][a-z0-9_]*$/;

/** An error the Odoo API answered with: the HTTP status, and Odoo's exception class from the fixed list. */
export class OdooApiError extends OdooHttpError {
  readonly kind?: OdooErrorKind;

  constructor(input: { status: number; url: string; retryAfter?: string; requestId?: string; kind?: OdooErrorKind }) {
    super(input);
    this.kind = input.kind;
    if (input.kind) this.message = `${this.message} | ${KIND_TEXT[input.kind]}`;
  }
}

/** Our own text for each kind. */
export const KIND_TEXT: Readonly<Record<OdooErrorKind, string>> = Object.freeze({
  access_denied: 'Odoo refused the key (AccessDenied): it is wrong, expired or revoked, or the database is not the right one.',
  access_error:
    "Odoo refused (AccessError): the key's user has no access to this in Odoo. An Odoo administrator decides the user's access.",
  missing: 'Odoo refused (MissingError): the record does not exist, was deleted, or the user cannot see it.',
  user_error:
    "Odoo refused the change by its own rule (UserError): check the record's state and the values, for example that a quotation has lines before it is confirmed.",
  validation: 'Odoo refused the values (ValidationError): a required field or a rule on the record is not met.',
  redirect_warning: 'Odoo needs a setting or another step first (RedirectWarning), which is done in Odoo itself.',
  not_found: 'Odoo does not have this (NotFound): the app (module) may not be installed, or the version does not have the method.',
  bad_value: 'Odoo could not use the input (ValueError): a field name or a value is not valid for this model.',
  integrity: 'Odoo refused (IntegrityError): the record is still used by other records, or a value must be unique.',
});

/**
 * Client for the Odoo external API. JSON-2 (`POST /json/2/<model>/<method>` with `Authorization: bearer <key>`) is
 * the API from Odoo 19; the older JSON-RPC (`POST /jsonrpc`, `execute_kw` with database, user id and key) is kept for
 * Odoo 17 and 18 and is removed by Odoo in a later version.
 *
 * Redirects are never followed, so the key cannot be forwarded to another origin. Reads are retried with backoff on
 * throttling, gateway errors and transient network failures; changes are never retried. A missing key or base URL only
 * fails when a request is made, so the tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its own key; errors raised by the client, and the audit and tool results of
 * calls made through it, are redacted with it.
 */
export class OdooClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly database?: string;
  private readonly login?: string;
  readonly protocol: OdooProtocol;
  private readonly fetchImpl: typeof fetch;
  /** Set when the host gave its own fetch for an embedded client: the name is then checked before every request. */
  private readonly checkHost?: ResolveHost;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;
  private rpcId = 0;

  constructor(options: OdooClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    this.apiKey = options.apiKey ?? readEnvString('ODOO_API_KEY', credentialEnv);
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.apiKey);
    if (this.apiKey) this.redactor.addDerived(`bearer ${this.apiKey}`);
    const baseUrl = options.baseUrl ?? readEnvString('ODOO_BASE_URL', credentialEnv);
    if (baseUrl !== undefined) {
      this.baseUrl = trimTrailingSlash(baseUrl);
      assertSafeBaseUrl(
        this.baseUrl,
        options.allowCustomBaseUrl ?? readEnvBoolean('ODOO_ALLOW_CUSTOM_BASE_URL', false),
      );
    }
    this.database = cleanName(options.database ?? readEnvString('ODOO_DATABASE', credentialEnv), 'database');
    this.login = cleanName(options.login ?? readEnvString('ODOO_LOGIN', credentialEnv), 'login');
    const protocol = options.protocol ?? readEnvString('ODOO_PROTOCOL', credentialEnv) ?? 'auto';
    if (!(PROTOCOLS as readonly string[]).includes(protocol)) {
      throw new ConfigError('The Odoo protocol must be auto, json2 or jsonrpc (ODOO_PROTOCOL).');
    }
    this.protocol = protocol as OdooProtocol;
    this.fetchImpl =
      options.fetchImpl ?? (options.pinToPublicAddresses ? pinnedFetch(options.resolveHost ?? systemResolve) : fetch);
    // The host's own fetch connects by itself, so the pinned lookup does not apply: the name is checked here instead.
    // That check cannot hold the connection to the addresses it saw; a host that must stop a name changing its answer
    // between the check and the connection (DNS rebinding) pins its own fetch, or gives none and gets the pinned one.
    if (options.fetchImpl && options.pinToPublicAddresses) this.checkHost = options.resolveHost ?? systemResolve;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'ODOO_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'ODOO_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(
      intOption('maxConcurrency', options.maxConcurrency, 'ODOO_MAX_CONCURRENCY', 1, 1, 64),
    );
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  /**
   * Call one ORM method. `params` are its named arguments as JSON-2 takes them: `ids` for a method on records,
   * `context`, and the method's own (`domain`, `fields`, `vals_list`, `vals`, ...).
   */
  async call<T>(model: string, method: string, params: CallParams = {}): Promise<T> {
    if (!MODEL_NAME.test(model) || model.length > 128) throw new Error('Not a valid Odoo model name.');
    if (!METHOD_NAME.test(method) || method.length > 128) throw new Error('Not a valid Odoo method name.');
    // A private method (leading underscore) is refused by Odoo too; the pattern above never lets one through.
    if (this.protocol === 'jsonrpc') return this.callJsonRpc<T>(model, method, params);
    try {
      return await this.callJson2<T>(model, method, params);
    } catch (error) {
      // An Odoo before 19 has no /json/2: it answers 404 without an Odoo exception. Then the older API, when it can be used.
      if (
        this.protocol === 'auto' &&
        error instanceof OdooApiError &&
        error.status === 404 &&
        error.kind === undefined &&
        this.database &&
        this.login
      ) {
        return this.callJsonRpc<T>(model, method, params);
      }
      throw error;
    }
  }

  /** The server's version, from the web client's version route (needs no key; the key is not sent). */
  async version(): Promise<unknown> {
    const url = this.buildUrl('/web/webclient/version_info');
    const answer = await this.send('read', url, { jsonrpc: '2.0', method: 'call', params: {}, id: ++this.rpcId }, false);
    return rpcResult(answer, url);
  }

  buildUrl(path: string): string {
    if (!this.baseUrl) {
      throw new Error('Missing ODOO_BASE_URL. Set it in the MCP server environment.');
    }
    return `${this.baseUrl}${path}`;
  }

  private async callJson2<T>(model: string, method: string, params: CallParams): Promise<T> {
    const url = this.buildUrl(`/json/2/${model}/${method}`);
    return (await this.send(READ_METHODS.has(method) ? 'read' : 'write', url, params, true)) as T;
  }

  private async callJsonRpc<T>(model: string, method: string, params: CallParams): Promise<T> {
    if (!this.database || !this.login) {
      throw new ConfigError('The older Odoo API (JSON-RPC) needs the database and the login of the key\'s user.');
    }
    const url = this.buildUrl('/jsonrpc');
    const uid = rpcResult(
      await this.send('read', url, rpcBody('common', 'authenticate', [this.database, this.login, this.requireKey(), {}], ++this.rpcId), false),
      url,
    );
    if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) {
      throw new OdooApiError({ status: 401, url, kind: 'access_denied' });
    }
    const { ids, ...kwargs } = params;
    let args: unknown[] = ids === undefined ? [] : [ids];
    // Odoo 17 and 18 read create's records from the first positional argument (api.call_kw), not from a keyword.
    if (method === 'create' && 'vals_list' in kwargs) {
      args = [kwargs.vals_list];
      delete kwargs.vals_list;
    }
    const body = rpcBody('object', 'execute_kw', [this.database, uid, this.requireKey(), model, method, args, kwargs], ++this.rpcId);
    return rpcResult(await this.send(READ_METHODS.has(method) ? 'read' : 'write', url, body, false), url) as T;
  }

  private requireKey(): string {
    if (!this.apiKey) {
      throw new Error('Missing ODOO_API_KEY. Set it in the MCP server environment.');
    }
    return this.apiKey;
  }

  private headers(withKey: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': USER_AGENT,
    };
    if (withKey) {
      headers[API_KEY_HEADER] = `bearer ${this.requireKey()}`;
      if (this.database) headers['X-Odoo-Database'] = this.database;
    }
    return headers;
  }

  private async send(access: 'read' | 'write', url: string, body: unknown, withKey: boolean): Promise<unknown> {
    const init: RequestInit = { method: 'POST', headers: this.headers(withKey), body: JSON.stringify(body) };
    return this.execute(access, url, init, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response)), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }

      if (!response.ok) {
        // Only Odoo's exception class is looked for, and only matched against ODOO_ERROR_KINDS: the vendor's message
        // and traceback are never read into an error, a result or an audit record.
        const kind = await errorKindOf(response);
        throw new OdooApiError({
          status: response.status,
          url,
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
          kind,
        });
      }

      return readResponseBody(response, this.maxResponseBytes);
    });
  }

  /**
   * Run one logical request: limit concurrency, apply the timeout, and retry reads on retryable statuses and
   * transient network errors within the retry budget. `handle` runs while the concurrency slot is held, so body reads
   * count against it.
   */
  private async execute<R>(
    access: 'read' | 'write',
    url: string,
    init: RequestInit,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const maxAttempts = access === 'read' ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          if (this.checkHost) await this.assertPublicHost(new URL(url).hostname, signal);
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(error);
          }
        }

        if (response) {
          if (canRetry && RETRYABLE_STATUS.has(response.status)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the concurrency slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  private async assertPublicHost(hostname: string, signal: AbortSignal): Promise<void> {
    let addresses: readonly string[];
    try {
      // The lookup counts against the attempt's timeout: a resolver that hangs does not hold the slot.
      addresses = await new Promise<readonly string[]>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        this.checkHost!(hostname).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
      });
    } catch (error) {
      if (isTimeoutError(error)) throw error;
      // A passing failure of the resolver (EAI_AGAIN) is retried like one from fetch; anything else is "not found".
      const passing = causeCodes(error).includes('EAI_AGAIN');
      throw new TypeError('The Odoo address could not be resolved.', { cause: { code: passing ? 'EAI_AGAIN' : 'ENOTFOUND' } });
    }
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
      throw new Error('Refused private address.', { cause: { code: 'ERR_ODOO_PRIVATE_ADDRESS' } });
    }
  }

  // Our own words only: the address is configuration and is not quoted.
  private transportError(error: unknown): Error {
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`Odoo API request timed out after ${this.timeoutMs} ms.`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    const privateAddress = code === 'ERR_ODOO_PRIVATE_ADDRESS' ? ' The Odoo address points to a private or local network, which is refused.' : '';
    return new Error(this.redactor.redact(`Network error calling the Odoo API${shown}.${privateAddress}`), { cause: error });
  }
}

function rpcBody(service: string, method: string, args: unknown[], id: number) {
  return { jsonrpc: '2.0', method: 'call', params: { service, method, args }, id };
}

/** The result of a JSON-RPC answer, or an OdooApiError with the exception's kind from the fixed list. */
function rpcResult(answer: unknown, url: string): unknown {
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
    throw new Error('The Odoo API answered in a form this server does not know.');
  }
  const { result, error } = answer as { result?: unknown; error?: unknown };
  if (error !== undefined && error !== null) {
    const name = (error as { data?: { name?: unknown } }).data?.name;
    const kind = typeof name === 'string' && Object.hasOwn(ODOO_ERROR_KINDS, name) ? ODOO_ERROR_KINDS[name] : undefined;
    throw new OdooApiError({ status: kind ? KIND_STATUS[kind] : 500, url, kind });
  }
  return result ?? null;
}

/** Odoo's exception class in an error body, matched against the fixed list; undefined for anything else. */
async function errorKindOf(response: Response): Promise<OdooErrorKind | undefined> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    await discardBody(response);
    return undefined;
  }
  let text: string;
  try {
    const { bytes, exceeded } = await readUpTo(response, MAX_ERROR_BYTES);
    if (exceeded) return undefined;
    text = new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
  try {
    const body = JSON.parse(text) as { name?: unknown; error?: { data?: { name?: unknown } } };
    const name = typeof body.name === 'string' ? body.name : body.error?.data?.name;
    return typeof name === 'string' && Object.hasOwn(ODOO_ERROR_KINDS, name) ? ODOO_ERROR_KINDS[name] : undefined;
  } catch {
    return undefined;
  }
}

/** A database name or login as given, or undefined. Never quoted in an error. */
function cleanName(value: string | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > 254 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ConfigError(`The Odoo ${what} is not valid.`);
  }
  return trimmed;
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status. */
function redirectRefusedMessage(response: Response): string {
  return `Odoo API responded with a redirect (HTTP ${response.status}); redirects are not followed. Check the Odoo address.`;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Odoo API response of ${declared} bytes exceeds the ${maxBytes} byte limit (ODOO_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Odoo API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Odoo API response exceeds the ${maxBytes} byte limit (ODOO_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('ODOO_BASE_URL is not a valid URL.');
  }

  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#')) {
    throw new ConfigError('ODOO_BASE_URL must not contain credentials, a query string or a fragment.');
  }

  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return;
  }

  if (parsed.protocol !== 'https:') {
    throw new ConfigError(
      // The scheme is not quoted: it is part of a configuration value.
      'Refusing to send the API key over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).',
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (
    UPSTREAM_HOST_SUFFIXES.length === 0 ||
    allowCustomHost ||
    UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))
  ) {
    return;
  }

  // The host is not quoted: it is a configuration value.
  throw new ConfigError(
    `Refusing to send the API key to that host: ODOO_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set ODOO_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
