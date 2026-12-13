import { z } from 'zod/v4';
import { ActAsRefusedError } from '../act-as.js';
import type { UpstreamClient } from './client.js';
import { currentActAs } from './policy.js';

/**
 * Shared helpers for Odoo's records: the answer conventions (src/odoo/invoices.ts in the template has them), Odoo's
 * domains as tool input, and reading many records in a bounded way.
 *
 * - Amounts as decimal strings with a dot ("12400.50"), next to an ISO 4217 code. Odoo gives floats rounded to the
 *   currency; two decimals, more only when the currency has them (a KWD amount keeps its three).
 * - Dates as ISO 8601 dates, timestamps as ISO 8601 in UTC (Odoo keeps them in UTC without an offset).
 * - A value Odoo did not give is `null`; a link to another record is `{ id, name }` or `null`.
 * - Ids as strings.
 */

export const DECIMAL = /^-?\d+\.\d{2,6}$/;
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
export const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** How many records a list tool reads at most, and how many a summary reads before it says it was cut short. */
export const MAX_LIST_LIMIT = 200;
export const DEFAULT_LIST_LIMIT = 50;
/** Records read per page for a summary. */
export const SUMMARY_PAGE = 2000;
/**
 * The most records a summary reads, page by page, before it stops and says it is not complete (`truncated`). Summed in
 * code rather than with read_group, whose name and form differ between Odoo 17, 18, 19 and 20.
 */
export const SUMMARY_READ_LIMIT = 50_000;

export const refShape = z.object({ id: z.string(), name: z.string().nullable() }).strict().nullable();
export type Ref = z.infer<typeof refShape>;

export const limitInput = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIST_LIMIT)
  .optional()
  .describe(`Most records to return (default ${DEFAULT_LIST_LIMIT}, at most ${MAX_LIST_LIMIT}).`);
export const offsetInput = z.number().int().min(0).max(1_000_000).optional().describe('Records to skip, for the next page.');
export const recordId = z.number().int().positive().max(2_147_483_647);
export const idInput = (what: string) => recordId.describe(`The ${what}'s id in Odoo.`);
export const idsInput = (what: string, max = 100) => z.array(recordId).min(1).max(max).describe(`The ${what} ids in Odoo (1 to ${max}).`);
export const dateInput = z.string().regex(ISO_DATE).describe('A date, YYYY-MM-DD.');
export const amountInput = z
  .number()
  .finite()
  .min(-1e12)
  .max(1e12)
  .describe('An amount as a number in the currency (12400.5).');
export const quantityInput = z.number().finite().min(-1e9).max(1e9);
export const shortText = (max = 500) => z.string().trim().min(1).max(max);

/** An amount Odoo gave as a float, as a decimal string; null for anything else. */
export function amount(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) >= 1e15) return null;
  const cents = Math.round(value * 100);
  if (Math.abs(value * 100 - cents) < 1e-6) return (cents / 100).toFixed(2);
  // A currency with more decimals than two: as many as the float has, up to six, never rounded to two.
  const text = value.toFixed(6).replace(/0+$/, '');
  return /\.\d{2,6}$/.test(text) ? text : null;
}

/** A plain number (a quantity, hours, a percentage) as Odoo gave it; null for anything else. */
export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A date Odoo gave ("2026-11-27" or "2026-11-27 10:00:00"), as YYYY-MM-DD; null for false and anything else. */
export function date(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:$|[ T])/.exec(value.trim());
  return match?.[1] ?? null;
}

/** A timestamp Odoo gave in UTC ("2026-11-27 10:00:00"), as ISO 8601 with Z; null for anything else. */
export function timestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(value.trim());
  return match ? `${match[1]}T${match[2]}Z` : null;
}

/** Text Odoo gave; Odoo's `false` for an empty field is null. */
export function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function bool(value: unknown): boolean {
  return value === true;
}

/** A many2one value (`[id, "name"]`, or an id alone, or `false`) as `{ id, name }` or null. */
export function ref(value: unknown): Ref {
  if (Array.isArray(value) && typeof value[0] === 'number') {
    return { id: String(value[0]), name: typeof value[1] === 'string' ? value[1] : null };
  }
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return { id: String(value), name: null };
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'number') {
    const { id, display_name: name } = value as { id: number; display_name?: unknown };
    return { id: String(id), name: typeof name === 'string' ? name : null };
  }
  return null;
}

/** The id of a many2one value, or null. */
export function refId(value: unknown): number | null {
  const found = ref(value);
  return found ? Number(found.id) : null;
}

/** The currency code of a many2one to res.currency (its name is the ISO code). */
export function currencyCode(value: unknown): string | null {
  const found = ref(value);
  const code = found?.name?.trim().toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : null;
}

/** A list of ids (one2many or many2many) as strings. */
export function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number').map(String) : [];
}

export type OdooRecord = Record<string, unknown>;

/** The records in an answer from search_read or read; anything else is an empty list. */
export function records(value: unknown): OdooRecord[] {
  if (Array.isArray(value)) return value.filter((v): v is OdooRecord => !!v && typeof v === 'object' && !Array.isArray(v));
  // web_search_read and some versions answer { records: [...] }.
  if (value && typeof value === 'object' && Array.isArray((value as { records?: unknown }).records)) {
    return records((value as { records: unknown }).records);
  }
  return [];
}

/** A record's id as text. Only a whole number is taken; anything else from upstream becomes "?", never its text. */
export function idOf(record: OdooRecord): string {
  return typeof record.id === 'number' && Number.isInteger(record.id) ? String(record.id) : '?';
}

/** A term of a domain as Odoo takes it. */
export type DomainTerm = '&' | '|' | '!' | [string, string, unknown];
export type Domain = DomainTerm[];

export interface ListOptions {
  limit?: number;
  offset?: number;
  order?: string;
  context?: Record<string, unknown>;
}

/**
 * One page of records with the fields asked for, and whether there are more. One more record than the limit is read,
 * so "more" is certain without a count.
 */
export async function searchPage(
  client: UpstreamClient,
  model: string,
  domain: Domain,
  fields: readonly string[],
  options: ListOptions = {},
): Promise<{ rows: OdooRecord[]; more: boolean }> {
  const limit = options.limit ?? DEFAULT_LIST_LIMIT;
  const answer = await client.call(model, 'search_read', {
    domain,
    fields: [...fields],
    limit: limit + 1,
    offset: options.offset ?? 0,
    ...(options.order ? { order: options.order } : {}),
    ...(options.context ? { context: options.context } : {}),
  });
  const rows = records(answer);
  return { rows: rows.slice(0, limit), more: rows.length > limit };
}

/**
 * Every record of a domain, read in pages of SUMMARY_PAGE up to SUMMARY_READ_LIMIT, for a summary; `truncated` when
 * there were more (the totals then cover only what was read, and the answer says so). The order ends in the id, so the
 * pages neither skip nor repeat a record.
 */
export async function searchAll(
  client: UpstreamClient,
  model: string,
  domain: Domain,
  fields: readonly string[],
  order?: string,
): Promise<{ rows: OdooRecord[]; truncated: boolean }> {
  const stable = order ? (/\bid\b/.test(order) ? order : `${order}, id asc`) : 'id asc';
  const rows: OdooRecord[] = [];
  for (let offset = 0; offset < SUMMARY_READ_LIMIT; offset += SUMMARY_PAGE) {
    const page = await searchPage(client, model, domain, fields, { limit: SUMMARY_PAGE, offset, order: stable });
    rows.push(...page.rows);
    if (!page.more) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

/** Records by id with the fields asked for. A record the user cannot see or that does not exist is left out by Odoo. */
export async function readIds(
  client: UpstreamClient,
  model: string,
  ids: readonly number[],
  fields: readonly string[],
): Promise<OdooRecord[]> {
  if (ids.length === 0) return [];
  return records(await client.call(model, 'read', { ids: [...ids], fields: [...fields] }));
}

/** One record by id, or an error saying it was not found. */
export async function readOne(client: UpstreamClient, model: string, id: number, fields: readonly string[]): Promise<OdooRecord> {
  const [found] = await readIds(client, model, [id], fields);
  if (!found) throw new Error(`No ${model} record with id ${id} was found, or the user cannot see it.`);
  return found;
}

/** The ids create answered with (a list of ids, or one id from an older version). */
export function createdIds(value: unknown): number[] {
  if (Array.isArray(value)) return value.filter((v): v is number => typeof v === 'number' && Number.isInteger(v));
  return typeof value === 'number' && Number.isInteger(value) ? [value] : [];
}

/** Create one record and give its id. */
export async function createOne(client: UpstreamClient, model: string, vals: Record<string, unknown>, context?: Record<string, unknown>): Promise<number> {
  const ids = createdIds(await client.call(model, 'create', { vals_list: [vals], ...(context ? { context } : {}) }));
  const [id] = ids;
  if (id === undefined) throw new Error('Odoo did not give the id of the new record; it may have been created.');
  return id;
}

/** Leave out the values that were not given, so nothing is overwritten by mistake. */
export function given<T extends Record<string, unknown>>(values: T): Partial<T> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** The key's own user: its id, from context_get (Odoo gives the uid there). */
export async function currentUid(client: UpstreamClient): Promise<number> {
  const context = (await client.call<Record<string, unknown> | null>('res.users', 'context_get', {})) ?? {};
  const uid = context.uid;
  if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) {
    throw new Error("Odoo did not say which user the key belongs to.");
  }
  return uid;
}

/**
 * The person the host makes the call for (src/act-as.ts), checked against the key's own user: an Odoo key always acts
 * as its own user, so a call for anyone else is refused before anything is sent. Without actAs the key's user is the
 * person. Gives the user's id.
 */
export async function personUid(client: UpstreamClient): Promise<number> {
  const uid = await currentUid(client);
  const actAs = currentActAs();
  if (!actAs) return uid;
  const [user] = await readIds(client, 'res.users', [uid], ['login', 'email']);
  const addresses = [user?.login, user?.email]
    .filter((v): v is string => typeof v === 'string')
    .map(v => v.trim().toLowerCase());
  if (!addresses.includes(actAs.email)) throw new ActAsRefusedError('not_permitted');
  return uid;
}

/** The key's user's own employee in Odoo (hr.employee with user_id), or an error. */
export async function ownEmployeeId(client: UpstreamClient, uid: number): Promise<number> {
  const rows = records(
    await client.call('hr.employee.public', 'search_read', { domain: [['user_id', '=', uid]], fields: ['id'], limit: 2 }),
  );
  if (rows.length !== 1 || typeof rows[0]?.id !== 'number') {
    throw new Error('The Odoo user behind the key has no single employee in this company.');
  }
  return rows[0].id as number;
}

/** Today in UTC as YYYY-MM-DD (injectable for tests through `now`). */
export function today(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Add exact decimal strings (as hundredths and beyond) without float drift: sums are kept in micro-units. */
export class Sum {
  private micros = 0n;
  add(value: unknown): void {
    const text = amount(value);
    if (text === null) return;
    const [whole, frac = ''] = text.split('.');
    const negative = whole!.startsWith('-');
    const units = BigInt(whole!.replace('-', '')) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
    this.micros += negative ? -units : units;
  }
  toString(): string {
    const negative = this.micros < 0n;
    const abs = negative ? -this.micros : this.micros;
    const whole = abs / 1_000_000n;
    let frac = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
    if (frac.length < 2) frac = frac.padEnd(2, '0');
    return `${negative ? '-' : ''}${whole}.${frac}`;
  }
}
