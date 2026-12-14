import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { domainPaths, domainRefusal, fieldWriteRefusal, genericWriteRefusal, orderFields, readFieldRefusal, readRefusal, valuesRefusal, writeRefusal } from './guard.js';
import {
  createdIds,
  currencyCode,
  currentUid,
  date,
  DEFAULT_LIST_LIMIT,
  idOf,
  readIds,
  records,
  ref,
  refShape,
  searchPage,
  text,
  type Domain,
  type OdooRecord,
} from './records.js';

/**
 * The generic tools: any model by its technical name, with Odoo's own access rights and the fixed limits in guard.ts.
 * For what the domain tools do not cover (a module the company has added, a field of its own, a report model).
 */

function refuseRead(model: string, fields: readonly string[] = [], domain: Domain = [], order?: string): void {
  const reason = readRefusal(model) ?? readFieldRefusal([...fields, ...orderFields(order)], model) ?? domainRefusal(domain, model);
  if (reason) throw new Error(reason);
}

function refuseWrite(model: string, values?: Record<string, unknown>): void {
  const reason = writeRefusal(model) ?? (values ? valuesRefusal(values) : undefined);
  if (reason) throw new Error(reason);
}

/** The generic create, update and archive: the fixed lists, then the reviewed models or the company's own fields. */
function refuseGenericWrite(model: string, values: Record<string, unknown> | 'archive'): void {
  const reason = values === 'archive' ? genericWriteRefusal(model, 'archive') : (genericWriteRefusal(model, Object.keys(values)) ?? valuesRefusal(values));
  if (reason) throw new Error(reason);
}

type FieldDescriptions = Record<string, Record<string, unknown>>;

async function describeFields(client: UpstreamClient, model: string, attributes: string[]): Promise<FieldDescriptions> {
  const answer = await client.call<FieldDescriptions | null>(model, 'fields_get', { attributes });
  return answer && typeof answer === 'object' ? answer : {};
}

/**
 * Follows each dotted path of a domain through Odoo's description of the fields and refuses one that passes through a
 * model no tool reads (a filter on provider_id.secret_key reveals the key bit by bit) or through a field Odoo does not
 * have. A path of one field needs no lookup: the model itself was checked.
 */
async function refuseDomainPaths(client: UpstreamClient, model: string, domain: Domain): Promise<void> {
  const dotted = domainPaths(domain).filter(path => path.includes('.'));
  if (!dotted.length) return;
  const known = new Map<string, FieldDescriptions>();
  const fieldsOf = async (m: string) => {
    let found = known.get(m);
    if (!found) {
      found = await describeFields(client, m, ['type', 'relation']);
      known.set(m, found);
    }
    return found;
  };
  for (const path of dotted) {
    let current = model;
    const parts = path.split('.');
    for (let i = 0; i < parts.length - 1; i++) {
      const relation = (await fieldsOf(current))[parts[i]!]?.relation;
      if (typeof relation !== 'string' || !relation) throw new Error('A field in the filter is not a link Odoo knows. Look the fields up with describe_model.');
      if (readRefusal(relation) || readFieldRefusal([parts[i + 1]!], relation)) {
        throw new Error('The filter reaches a model or field that is never read or searched through this server.');
      }
      current = relation;
    }
  }
}

/**
 * Checks every value against Odoo's own description of the field before a generic create or update: the field exists,
 * it is not read-only or related (a related field writes through to another record), it is not lines, and it does not
 * link to a bank account or to rights. Odoo would otherwise also take pseudo-fields such as a user's in_group_<id>.
 */
async function refuseFields(client: UpstreamClient, model: string, values: Record<string, unknown>): Promise<void> {
  const described = await describeFields(client, model, ['type', 'relation', 'readonly', 'related']);
  for (const [name, value] of Object.entries(values)) {
    const reason = fieldWriteRefusal(name, Object.hasOwn(described, name) ? described[name] : undefined, value);
    if (reason) throw new Error(reason);
  }
}

export const connectionShape = {
  connected: z.literal(true),
  user: z.object({ id: z.string(), name: z.string().nullable() }).strict(),
  company: refShape,
  companies: z.array(
    z
      .object({
        id: z.string(),
        name: z.string().nullable(),
        currency: z.string().nullable(),
        fiscalYearEnds: z.string().nullable().describe('The last day of the fiscal year as MM-DD (12-31 for the calendar year); null without accounting.'),
      })
      .strict(),
  ),
  version: z.string().nullable().describe('The Odoo version, such as 19.0 or saas~19.4.'),
  language: z.string().nullable(),
  timezone: z.string().nullable(),
};

/** Who the key belongs to, the companies the user works in and the Odoo version: the connection check. */
export async function checkConnection(client: UpstreamClient) {
  const context = (await client.call<Record<string, unknown> | null>('res.users', 'context_get', {})) ?? {};
  const uid = typeof context.uid === 'number' ? context.uid : await currentUid(client);
  const [user] = await readIds(client, 'res.users', [uid], ['name', 'company_id', 'company_ids']);
  const companyIds = Array.isArray(user?.company_ids) ? (user.company_ids as number[]) : [];
  const ids = companyIds.slice(0, 50);
  const companies = ids.length ? await readIds(client, 'res.company', ids, ['name', 'currency_id']) : [];
  // The fiscal year is the accounting app's; without it the fields do not exist.
  const fiscal = new Map<number, string>();
  if (ids.length) {
    try {
      for (const c of await readIds(client, 'res.company', ids, ['fiscalyear_last_day', 'fiscalyear_last_month'])) {
        const day = Number(c.fiscalyear_last_day);
        const month = Number(c.fiscalyear_last_month);
        if (Number.isInteger(day) && Number.isInteger(month) && day >= 1 && month >= 1 && month <= 12) {
          fiscal.set(c.id as number, `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);
        }
      }
    } catch {
      // No accounting app: no fiscal year.
    }
  }
  let version: string | null = null;
  try {
    const info = (await client.version()) as { server_serie?: unknown; server_version?: unknown } | null;
    version = text(info?.server_serie) ?? text(info?.server_version);
  } catch {
    // The version is a courtesy: a server that does not give it is still connected.
  }
  return {
    connected: true as const,
    user: { id: String(uid), name: text(user?.name) },
    company: ref(user?.company_id),
    companies: companies.map(c => ({
      id: idOf(c),
      name: text(c.name),
      currency: currencyCode(c.currency_id),
      fiscalYearEnds: fiscal.get(c.id as number) ?? null,
    })),
    version,
    language: text(context.lang),
    timezone: text(context.tz),
  };
}

export const modelListShape = {
  models: z.array(z.object({ model: z.string().nullable(), name: z.string().nullable() }).strict()),
  more: z.boolean(),
};

/** Models installed in this Odoo, by name or technical name; wizards and abstract models are left out. */
export async function listModels(client: UpstreamClient, input: { query?: string; limit?: number; offset?: number }) {
  const domain: Domain = [['transient', '=', false]];
  if (input.query) domain.push('|', ['model', 'ilike', input.query], ['name', 'ilike', input.query]);
  const { rows, more } = await searchPage(client, 'ir.model', domain, ['model', 'name'], { ...input, order: 'model asc' });
  return { models: rows.map(r => ({ model: text(r.model), name: text(r.name) })), more };
}

export const describeModelShape = {
  model: z.string(),
  fields: z.array(
    z
      .object({
        name: z.string(),
        label: z.string().nullable(),
        type: z.string().nullable(),
        required: z.boolean(),
        readonly: z.boolean(),
        relation: z.string().nullable().describe('The model a link points to.'),
        choices: z.array(z.object({ value: z.string(), label: z.string() }).strict()).nullable().describe('The values of a selection field.'),
      })
      .strict(),
  ),
};

/** The fields of a model: name, label, type, whether required or read-only, and links and choices. */
export async function describeModel(client: UpstreamClient, input: { model: string; query?: string }) {
  refuseRead(input.model);
  const answer =
    (await client.call<Record<string, Record<string, unknown>> | null>(input.model, 'fields_get', {
      attributes: ['string', 'type', 'required', 'readonly', 'relation', 'selection'],
    })) ?? {};
  const query = input.query?.toLowerCase();
  const fields = Object.entries(answer)
    .filter(([name]) => !readFieldRefusal([name]))
    .filter(([name, f]) => !query || name.includes(query) || String(f.string ?? '').toLowerCase().includes(query))
    .map(([name, f]) => ({
      name,
      label: text(f.string),
      type: text(f.type),
      required: f.required === true,
      readonly: f.readonly === true,
      relation: text(f.relation),
      choices: Array.isArray(f.selection)
        ? (f.selection as unknown[]).filter((c): c is [string, string] => Array.isArray(c) && c.length === 2).map(c => ({ value: String(c[0]), label: String(c[1]) }))
        : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { model: input.model, fields };
}

/** Records of any model that match a domain, with the fields asked for (by default only their names). */
export async function searchRecords(
  client: UpstreamClient,
  input: { model: string; domain?: Domain; fields?: string[]; order?: string; limit?: number; offset?: number; includeArchived?: boolean },
) {
  const fields = input.fields?.length ? input.fields : ['display_name'];
  refuseRead(input.model, fields, input.domain ?? [], input.order);
  await refuseDomainPaths(client, input.model, input.domain ?? []);
  const { rows, more } = await searchPage(client, input.model, input.domain ?? [], fields, {
    limit: input.limit ?? DEFAULT_LIST_LIMIT,
    offset: input.offset,
    order: input.order,
    ...(input.includeArchived ? { context: { active_test: false } } : {}),
  });
  return { records: rows, more };
}

export async function countRecords(client: UpstreamClient, input: { model: string; domain?: Domain; includeArchived?: boolean }) {
  refuseRead(input.model, [], input.domain ?? []);
  await refuseDomainPaths(client, input.model, input.domain ?? []);
  const count = await client.call<unknown>(input.model, 'search_count', {
    domain: input.domain ?? [],
    ...(input.includeArchived ? { context: { active_test: false } } : {}),
  });
  if (typeof count !== 'number') throw new Error('Odoo did not give a count.');
  return { model: input.model, count };
}

export async function readRecords(client: UpstreamClient, input: { model: string; ids: number[]; fields?: string[] }) {
  const fields = input.fields?.length ? input.fields : ['display_name'];
  refuseRead(input.model, fields);
  // Passed on as Odoo gave it: a list of records with the fields asked for.
  const answer = await client.call<unknown>(input.model, 'read', { ids: input.ids, fields });
  const rows = Array.isArray(answer) ? (answer as OdooRecord[]) : [];
  return {
    records: answer ?? [],
    missingIds: input.ids.filter(id => !rows.some(r => r && typeof r === 'object' && r.id === id)).map(String),
  };
}

export async function createRecord(client: UpstreamClient, input: { model: string; values: Record<string, unknown> }) {
  refuseGenericWrite(input.model, input.values);
  await refuseFields(client, input.model, input.values);
  const [id] = createdIds(await client.call(input.model, 'create', { vals_list: [input.values] }));
  if (id === undefined) throw new Error('Odoo did not give the id of the new record; it may have been created.');
  // The name is read back as a courtesy: the record exists whether or not it can be read.
  const created = await readIds(client, input.model, [id], ['display_name']).then(
    rows => rows[0],
    () => undefined,
  );
  return { id: String(id), name: text(created?.display_name) };
}

export async function updateRecords(client: UpstreamClient, input: { model: string; ids: number[]; values: Record<string, unknown> }) {
  refuseGenericWrite(input.model, input.values);
  await refuseFields(client, input.model, input.values);
  await client.call(input.model, 'write', { ids: input.ids, vals: input.values });
  return { updated: input.ids.map(String) };
}

/** Archive (or restore) records of a model that has Odoo's active field. Reversible. */
export async function archiveRecords(client: UpstreamClient, input: { model: string; ids: number[]; restore?: boolean }) {
  refuseGenericWrite(input.model, 'archive');
  await client.call(input.model, input.restore ? 'action_unarchive' : 'action_archive', { ids: input.ids });
  return { [input.restore ? 'restored' : 'archived']: input.ids.map(String) };
}

/**
 * The models a record may be deleted from through the generic tool, each with the fields to read and the check that
 * it never had any effect outside Odoo. Anything else is refused: archive it instead.
 */
const DELETE_RULES: Readonly<Record<string, { fields: string[]; ok: (r: OdooRecord) => boolean; rule: string; history?: boolean }>> = Object.freeze({
  'sale.order': { fields: ['state'], ok: r => r.state === 'draft', rule: 'a quotation never sent or confirmed', history: true },
  'purchase.order': { fields: ['state'], ok: r => r.state === 'draft', rule: 'a request for quotation never sent', history: true },
  'account.move': {
    fields: ['state', 'posted_before', 'is_move_sent'],
    ok: r => r.state === 'draft' && r.posted_before !== true && r.is_move_sent !== true,
    rule: 'a draft never posted or sent',
    history: true,
  },
  'stock.picking': { fields: ['state'], ok: r => r.state === 'draft', rule: 'a draft transfer', history: true },
  'hr.expense': { fields: ['state'], ok: r => r.state === 'draft', rule: 'a draft expense', history: true },
  'crm.lead': { fields: ['type', 'stage_id', 'message_ids'], ok: () => false, rule: 'never (archive or mark it lost instead)' },
});

export async function deleteRecords(client: UpstreamClient, input: { model: string; ids: number[] }) {
  refuseWrite(input.model);
  const rule = Object.hasOwn(DELETE_RULES, input.model) ? DELETE_RULES[input.model] : undefined;
  if (!rule) {
    throw new Error(`Records of ${input.model} are not deleted through this server, because they can have history. Archive them instead (archive_records).`);
  }
  const rows = await readIds(client, input.model, input.ids, rule.fields);
  const missing = input.ids.filter(id => !rows.some(r => r.id === id));
  if (missing.length) throw new Error(`Not found, or the user cannot see them: ${missing.join(', ')}. Nothing was deleted.`);
  const refused = rows.filter(r => !rule.ok(r));
  if (refused.length) {
    throw new Error(`Only ${rule.rule} can be deleted; not ${refused.map(r => (Number.isInteger(r.id) ? String(r.id) : '?')).join(', ')}. Nothing was deleted.`);
  }
  if (rule.history) await refuseWithHistory(client, input.model, input.ids);
  await client.call(input.model, 'unlink', { ids: input.ids });
  return { deleted: input.ids.map(String) };
}

/**
 * A draft today may have been sent or confirmed before and set back to draft, or discussed. Odoo keeps that in the
 * chatter: a mail sent from the record, a message or note someone wrote, a completed activity, or a tracked change of a
 * field such as the state.
 * A record with any of them is not deleted. Odoo's own automatic message on creation is a notification, not history.
 */
export async function refuseWithHistory(client: UpstreamClient, model: string, ids: readonly number[]): Promise<void> {
  const count = await client.call<unknown>('mail.message', 'search_count', {
    domain: [
      ['model', '=', model],
      ['res_id', 'in', [...ids]],
      '|',
      '|',
      ['message_type', 'in', ['email', 'email_outgoing', 'comment']],
      ['tracking_value_ids', '!=', false],
      // A completed activity is logged as a notification with its activity type.
      ['mail_activity_type_id', '!=', false],
    ],
  });
  if (typeof count !== 'number') throw new Error('Odoo did not say whether the record has history, so nothing was deleted.');
  if (count > 0) {
    throw new Error('The record has history in Odoo (it was sent, someone wrote on it, or its state or other tracked fields changed), so it is not deleted. Cancel or archive it instead. Nothing was deleted.');
  }
}

export const activityShape = z
  .object({
    id: z.string(),
    type: refShape,
    summary: z.string().nullable(),
    deadline: z.string().nullable(),
    model: z.string().nullable(),
    recordId: z.string().nullable(),
    recordName: z.string().nullable(),
    assignedTo: refShape,
  })
  .strict();

export const activityListShape = { activities: z.array(activityShape), more: z.boolean() };

/** The person's planned activities (to-dos, calls, meetings), the overdue ones first. */
export async function listMyActivities(client: UpstreamClient, input: { uid: number; overdueOnly?: boolean; limit?: number; offset?: number }) {
  const domain: Domain = [['user_id', '=', input.uid]];
  if (input.overdueOnly) domain.push(['date_deadline', '<', new Date().toISOString().slice(0, 10)]);
  const { rows, more } = await searchPage(client, 'mail.activity', domain, ['activity_type_id', 'summary', 'date_deadline', 'res_model', 'res_id', 'res_name', 'user_id'], {
    ...input,
    order: 'date_deadline asc',
  });
  return {
    activities: rows.map(r => ({
      id: idOf(r),
      type: ref(r.activity_type_id),
      summary: text(r.summary),
      deadline: date(r.date_deadline),
      model: text(r.res_model),
      recordId: typeof r.res_id === 'number' ? String(r.res_id) : null,
      recordName: text(r.res_name),
      assignedTo: ref(r.user_id),
    })),
    more,
  };
}

/** Plan an activity on a record (a to-do, a call), for the person or someone else. */
export async function scheduleActivity(
  client: UpstreamClient,
  input: { model: string; recordId: number; summary: string; deadline?: string; note?: string; assignToUserId?: number; activityTypeId?: number },
) {
  refuseWrite(input.model);
  const [model] = records(await client.call('ir.model', 'search_read', { domain: [['model', '=', input.model]], fields: ['id'], limit: 1 }));
  if (!model) throw new Error('That model is not installed in this Odoo.');
  const [id] = createdIds(
    await client.call('mail.activity', 'create', {
      // Odoo's own switch for creating an activity without notifying the assignee by mail.
      context: { mail_activity_quick_update: true },
      vals_list: [
        {
          res_model_id: model.id,
          res_id: input.recordId,
          summary: input.summary,
          ...(input.deadline ? { date_deadline: input.deadline } : {}),
          ...(input.note ? { note: input.note } : {}),
          ...(input.assignToUserId ? { user_id: input.assignToUserId } : {}),
          ...(input.activityTypeId ? { activity_type_id: input.activityTypeId } : {}),
        },
      ],
    }),
  );
  if (id === undefined) throw new Error('Odoo did not give the id of the new activity; it may have been created.');
  return { id: String(id) };
}

export async function markActivityDone(client: UpstreamClient, input: { activityId: number; feedback?: string }) {
  await client.call('mail.activity', 'action_feedback', { ids: [input.activityId], ...(input.feedback ? { feedback: input.feedback } : {}) });
  return { done: true, id: String(input.activityId) };
}

/**
 * Write an internal note in a record's chatter, as Odoo's own Log note button does (subtype mail.mt_note). A note never
 * goes to the customer or other outside followers; internal followers are told as each has chosen in Odoo, as for a note
 * written in Odoo itself.
 */
export async function logNote(client: UpstreamClient, input: { model: string; recordId: number; note: string }) {
  refuseWrite(input.model);
  const answer = await client.call(input.model, 'message_post', {
    ids: [input.recordId],
    body: input.note,
    message_type: 'comment',
    subtype_xmlid: 'mail.mt_note',
  });
  const id = Array.isArray(answer) ? answer[0] : answer;
  return { id: typeof id === 'number' ? String(id) : null };
}

/** The users of the company, by name: for assigning a task, a lead or an activity. Name and id only. */
export async function findUsers(client: UpstreamClient, input: { query?: string; limit?: number }) {
  const domain: Domain = [['share', '=', false]];
  if (input.query) domain.push(['name', 'ilike', input.query]);
  const { rows, more } = await searchPage(client, 'res.users', domain, ['name'], { limit: input.limit ?? 50, order: 'name asc' });
  return { users: rows.map(r => ({ id: idOf(r), name: text(r.name) })), more };
}

export const userListShape = { users: z.array(z.object({ id: z.string(), name: z.string().nullable() }).strict()), more: z.boolean() };

/**
 * The models each area works with, for the activity and note tools of that area. A role is given the tools of its own
 * area only, so an activity or a note can never reach a record of another area (an HR note on an invoice) even though
 * every call goes as the same Odoo user. No model is in two areas, so an activity on one area's record is never another
 * area's: contacts, which every area uses, have no area tools.
 */
export const ACTIVITY_AREAS = {
  sales: ['sale.order', 'crm.lead'],
  accounting: ['account.move'],
  purchase: ['purchase.order', 'stock.picking', 'product.template', 'product.product'],
  project: ['project.project', 'project.task'],
  hr: ['hr.leave', 'hr.expense'],
} as const satisfies Record<string, readonly string[]>;
export type ActivityArea = keyof typeof ACTIVITY_AREAS;

function refuseOutsideArea(area: ActivityArea, model: unknown): void {
  if (typeof model !== 'string' || !(ACTIVITY_AREAS[area] as readonly string[]).includes(model)) {
    throw new Error('Only a record of this area can be given an activity or a note here; nothing was changed.');
  }
}

export async function scheduleAreaActivity(
  client: UpstreamClient,
  area: ActivityArea,
  input: { model: string; recordId: number; summary: string; deadline?: string; note?: string; assignToUserId?: number; activityTypeId?: number },
) {
  refuseOutsideArea(area, input.model);
  return scheduleActivity(client, input);
}

/**
 * Mark an activity done, only when it is on a record of the area: read first, refused before anything is changed. Odoo
 * finishes an activity by id, so the check and the change are two calls. Which record an activity is on is never changed
 * through this server (the generic tools never write mail models), and Odoo's own screens do not move an activity to
 * another record; only someone with direct rights in Odoo could do it between the two calls, and they need no tool here.
 */
export async function markAreaActivityDone(client: UpstreamClient, area: ActivityArea, input: { activityId: number; feedback?: string }) {
  const [activity] = records(await client.call('mail.activity', 'read', { ids: [input.activityId], fields: ['res_model'] }));
  if (!activity) throw new Error('No activity with that id was found, or the user cannot see it.');
  refuseOutsideArea(area, activity.res_model);
  return markActivityDone(client, input);
}

export async function logAreaNote(client: UpstreamClient, area: ActivityArea, input: { model: string; recordId: number; note: string }) {
  refuseOutsideArea(area, input.model);
  return logNote(client, input);
}
