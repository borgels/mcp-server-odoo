import { z } from 'zod/v4';
import type { Domain } from './records.js';

/**
 * What the generic tools never touch, whatever the user's rights in Odoo. The four fixed limits every borgels server
 * keeps: no change to bank details, the chart of accounts, users, roles, rights, passwords or settings, and no deletion
 * of anything posted, sent or with history. No tool chooses or changes who receives money.
 *
 * The domain tools (sales, invoices, purchase, ...) take only the fields they name, so these lists are for the generic
 * tools (search, read, create, update, archive and delete any model) and for the field lists the AI may give.
 */

/** Models no tool reads: secrets and keys. */
const NEVER_READ_MODELS: ReadonlySet<string> = new Set([
  'ir.config_parameter',
  'res.users.apikeys',
  'res.users.apikeys.description',
  'res.users.apikeys.show',
  'auth_totp.device',
  'res.users.identitycheck',
  'iap.account',
  'fetchmail.server',
  'ir.mail_server',
  'payment.provider',
  'payment.token',
  // The private employee record: personal number, PIN, private address and bank account. Colleagues are read from
  // hr.employee.public (list_employees).
  'hr.employee',
]);

/**
 * Model prefixes no tool reads: the technical models (ir.*, but for the list of models and their fields), sign-in and
 * two-factor setup (auth_totp.wizard holds a new secret), payment providers, mail servers and the like, and the
 * connections to Google and Microsoft.
 */
const NEVER_READ_PREFIXES: readonly string[] = [
  'ir.',
  'auth',
  'base.',
  'bus.',
  'iap.',
  'fetchmail',
  'payment.provider',
  'payment.token',
  'res.users.apikeys',
  'res.users.identitycheck',
  'res.users.settings',
  'google',
  'microsoft',
  'mail.mail',
  // Uploaded certificates and their private keys (e-invoicing, signing).
  'certificate.',
];
const READABLE_IR_MODELS: ReadonlySet<string> = new Set(['ir.model', 'ir.model.fields']);

/** The fields of a user that may be read; everything else on res.users is the user's own settings and tokens. */
const READABLE_USER_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'name',
  'display_name',
  'login',
  'email',
  'active',
  'share',
  'company_id',
  'company_ids',
  'partner_id',
  'employee_ids',
  'tz',
  'lang',
]);

/** A field whose name says it holds a secret, a token or a key, whatever module added it. */
const SECRET_FIELD = /(passw|secret|token|api_?key|apikey|private_key|_key$|^key$|totp|(^|_)otp(_|$)|(^|_)pin($|_)|kiosk|credential|signup|oauth|hash)/;

/** Fields no tool reads: secrets, and file contents (large; a file is read in Odoo). */
const NEVER_READ_FIELDS: ReadonlySet<string> = new Set([
  'password',
  'new_password',
  'totp_secret',
  'api_key_ids',
  'oauth_access_token',
  'signup_token',
  'access_token',
  'datas',
  'db_datas',
  'raw',
]);

/**
 * Models no generic tool changes: users, groups and rights; settings and the technical models (ir.*); the company;
 * the chart of accounts, journals (they hold the bank accounts), taxes and fiscal positions; bank accounts; payments
 * and everything that pays or moves money; payroll and contracts; mail that goes out.
 */
const NEVER_WRITE_MODELS: ReadonlySet<string> = new Set([
  'res.users',
  'res.groups',
  'res.company',
  'res.config',
  'res.config.settings',
  'res.partner.bank',
  'res.bank',
  'res.currency',
  'res.currency.rate',
  'account.account',
  'account.account.tag',
  'account.group',
  'account.journal',
  'account.tax',
  'account.tax.group',
  'account.tax.repartition.line',
  'account.fiscal.position',
  'account.fiscal.position.account',
  'account.fiscal.position.tax',
  'account.payment',
  'account.payment.register',
  'account.payment.method',
  'account.payment.method.line',
  'account.payment.term',
  'account.batch.payment',
  'account.bank.statement',
  'account.bank.statement.line',
  'account.reconcile.model',
  'account.lock_exception',
  'mail.mail',
  'mail.message',
  'mail.followers',
  'mail.notification',
  'mail.compose.message',
  'mail.template',
  'sms.sms',
  'sms.composer',
  'hr.contract',
  'hr.version',
  'hr.payslip',
  'hr.payslip.run',
  'hr.salary.rule',
  'hr.payroll.structure',
  'hr.expense.sheet',
  'website',
  // Writes through to the chart of accounts (its inverse sets account.account.code).
  'account.code.mapping',
  // Settings of approval and accrual: who must approve leave, and how days are earned.
  'hr.leave.type',
  'hr.leave.accrual.plan',
  'hr.leave.accrual.level',
  'hr.employee',
]);

/** Model prefixes no generic tool changes. */
const NEVER_WRITE_PREFIXES: readonly string[] = [
  'ir.',
  'base.',
  'base_import.',
  'res.users',
  'res.groups',
  'auth',
  'payment.',
  'account.payment',
  'account.online',
  'account_online',
  'hr.payroll',
  'hr.payslip',
  'hr.salary',
  'hr.contract',
  'l10n_',
  'iap.',
  'bus.',
  'web_editor.',
  'website.',
  'digest.',
  // Mail, activities, followers and notes: only through the tools for activities and notes, which never send mail.
  'mail.',
];

/**
 * Fields no generic tool sets on any model: the state (a document changes state only through the domain tools, which
 * use Odoo's own steps), bank details, the receiver of a payment, users' groups and passwords, the company and the
 * accounts of the chart. And fields Odoo manages itself (messages, followers, activities).
 */
const NEVER_WRITE_FIELDS: ReadonlySet<string> = new Set([
  'state',
  'password',
  'new_password',
  'groups_id',
  'group_ids',
  'all_group_ids',
  'share',
  'company_ids',
  'bank_ids',
  'bank_account_id',
  'partner_bank_id',
  'acc_number',
  'payment_method_line_id',
  'property_account_receivable_id',
  'property_account_payable_id',
  'property_account_income_id',
  'property_account_expense_id',
  'property_account_position_id',
  'posted_before',
  'is_move_sent',
  // Who may see a record: a project's visibility and its collaborators, and the company a record belongs to.
  'privacy_visibility',
  'collaborator_ids',
  'company_id',
  'payment_state',
  'access_token',
  'create_uid',
  'write_uid',
  'create_date',
  'write_date',
  'id',
]);

const NEVER_WRITE_FIELD_PARTS: readonly string[] = ['bank', 'password', 'iban', 'api_key', 'token', 'secret'];
const NEVER_WRITE_FIELD_PREFIXES: readonly string[] = ['message_', 'activity_', 'website_message', 'property_account', '__'];

export function readRefusal(model: string): string | undefined {
  if (READABLE_IR_MODELS.has(model)) return undefined;
  if (NEVER_READ_MODELS.has(model) || NEVER_READ_PREFIXES.some(prefix => model.startsWith(prefix))) {
    return 'That model holds secrets or settings and is never read through this server.';
  }
  return undefined;
}

/** Whether a field (one segment of a path) is never read or searched. */
export function isReadFieldRefused(field: string, model?: string): boolean {
  const name = field.toLowerCase();
  if (NEVER_READ_FIELDS.has(name) || SECRET_FIELD.test(name)) return true;
  return model === 'res.users' && !READABLE_USER_FIELDS.has(name);
}

/** Why one of the fields (or a segment of a dotted path) is never read on the model, or undefined. */
export function readFieldRefusal(fields: readonly string[], model?: string): string | undefined {
  const bad = fields.filter(field => {
    const parts = field.split('.');
    return parts.some((part, i) => isReadFieldRefused(part, i === 0 ? model : undefined));
  });
  return bad.length ? 'Some of these fields are never read or searched through this server: passwords, keys, tokens and settings.' : undefined;
}

/** An order for a search: field names with asc or desc, separated by commas. Never a dotted path. */
export const orderInput = z
  .string()
  .max(200)
  .regex(/^\s*[a-z_][a-z0-9_]*(\s+(asc|desc))?(\s*,\s*[a-z_][a-z0-9_]*(\s+(asc|desc))?){0,4}\s*$/i)
  .describe('Sort order, such as "date_order desc, id desc".');

/** The field names of an order. */
export function orderFields(order: string | undefined): string[] {
  if (!order) return [];
  return order.split(',').map(part => part.trim().split(/\s+/)[0]!.toLowerCase());
}

/** Why a generic tool may not change the model, or undefined when it may. */
export function writeRefusal(model: string): string | undefined {
  if (NEVER_WRITE_MODELS.has(model) || NEVER_WRITE_PREFIXES.some(prefix => model.startsWith(prefix))) {
    return `The ${model} model is never changed through this server: users, rights, settings, the chart of accounts, journals, taxes, bank details, payments and payroll are changed in Odoo itself.`;
  }
  return undefined;
}

/**
 * The business records the generic create, update and archive change with their ordinary fields: contacts, products,
 * leads, projects and tasks, orders, and the records of the common apps a company adds (fleet, maintenance, helpdesk,
 * repairs, manufacturing, events, recruitment, calendar). Reviewed one by one: none of them is a setting, a right or
 * something that writes through to one. On any other model only the company's own fields (x_..., from Odoo Studio)
 * are set, and the company's own models (x_...) take any ordinary field. Everything else has its own tool, or is done in
 * Odoo itself.
 */
const GENERIC_WRITE_MODELS: ReadonlySet<string> = new Set([
  'res.partner',
  'res.partner.category',
  'product.template',
  'product.product',
  'product.category',
  'product.tag',
  'crm.lead',
  'crm.tag',
  'project.project',
  'project.task',
  'project.tags',
  'project.milestone',
  'sale.order',
  'purchase.order',
  'account.analytic.account',
  'calendar.event',
  'fleet.vehicle',
  'fleet.vehicle.log.services',
  'maintenance.request',
  'maintenance.equipment',
  'helpdesk.ticket',
  'repair.order',
  'mrp.production',
  'event.event',
  'event.registration',
  'hr.applicant',
  'note.note',
]);

const CUSTOM = /^x_/;

/**
 * Why a generic create, update or archive may not change these fields on the model, or undefined. A model of the
 * company's own (x_...) or a reviewed business record takes ordinary fields; any other model only the company's own
 * fields (x_...). The fixed lists above apply first.
 */
export function genericWriteRefusal(model: string, fields: readonly string[] | 'archive'): string | undefined {
  const fixed = writeRefusal(model);
  if (fixed) return fixed;
  if (CUSTOM.test(model) || GENERIC_WRITE_MODELS.has(model)) return undefined;
  if (fields === 'archive') {
    return `Records of ${model} are not archived through this server; that is done in Odoo itself.`;
  }
  if (fields.every(field => CUSTOM.test(field))) return undefined;
  return `On ${model} this server sets only the company's own fields (x_...). Contacts, products, leads, projects, tasks, orders and the company's own models take ordinary fields; the rest is done with the tools for each step or in Odoo itself.`;
}

export function isWriteFieldRefused(field: string): boolean {
  const name = field.toLowerCase();
  return (
    NEVER_WRITE_FIELDS.has(name) ||
    NEVER_WRITE_FIELD_PARTS.some(part => name.includes(part)) ||
    NEVER_WRITE_FIELD_PREFIXES.some(prefix => name.startsWith(prefix))
  );
}

/**
 * Why the values may not be written, or undefined. The generic tools take plain values only (valuesInput: no nested
 * commands), so this checks the names; generic.ts checks each field against Odoo's own description before a write.
 */
export function valuesRefusal(values: Record<string, unknown>): string | undefined {
  const bad = Object.keys(values).filter(isWriteFieldRefused);
  if (bad.length) {
    return 'Some of these fields are never set through this server. States change through the tools for each step; bank details, accounts, the company and rights are changed in Odoo itself.';
  }
  for (const value of Object.values(values)) {
    if (Array.isArray(value) && value.some(item => typeof item !== 'number')) {
      return 'A list of values is taken only as record ids (a set of links). Lines are changed through the tools for each document.';
    }
  }
  return undefined;
}

/** Models a link may never be set to by a generic write: who receives money, and users' rights. */
const NEVER_LINK_MODELS: ReadonlySet<string> = new Set(['res.partner.bank', 'res.bank', 'res.groups', 'account.payment.method.line']);

/**
 * Why a field, as Odoo describes it (fields_get: type, relation, readonly, related), may not be written by a generic
 * tool: a field Odoo does not have (Odoo would also take group pseudo-fields on users), a read-only or related field (a
 * related field writes through to another record), lines (one2many: changed through the tools for each document), and a
 * link to a bank account or to users and groups.
 */
export function fieldWriteRefusal(name: string, description: Record<string, unknown> | undefined, value: unknown): string | undefined {
  if (!description) return 'Odoo has no such field on this model. Look the fields up with describe_model.';
  if (description.readonly === true || (typeof description.related === 'string' && description.related !== '') || (Array.isArray(description.related) && description.related.length > 0)) {
    return 'That field is read-only or belongs to another record, so it is not set here.';
  }
  const type = description.type;
  if (type === 'one2many') return 'Lines are changed through the tools for each document, not by setting them directly.';
  const relation = typeof description.relation === 'string' ? description.relation : '';
  if ((type === 'many2one' || type === 'many2many') && NEVER_LINK_MODELS.has(relation)) {
    return 'That link is never set through this server: bank accounts, users and rights are changed in Odoo itself.';
  }
  if (Array.isArray(value) && type !== 'many2many') return `The field ${name} does not take a list.`;
  return undefined;
}

const FIELD_PATH = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*){0,3}$/;
export const fieldName = z.string().regex(/^[a-z_][a-z0-9_]*$/).max(128);
export const fieldPath = z.string().regex(FIELD_PATH).max(256);
export const modelName = z
  .string()
  .regex(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/)
  .max(128)
  .describe("The Odoo model's technical name, such as res.partner, sale.order or account.move.");

const OPERATORS = [
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'like',
  'not like',
  'ilike',
  'not ilike',
  '=like',
  '=ilike',
  'in',
  'not in',
  'child_of',
  'parent_of',
] as const;

const scalar = z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]);
const termValue = z.union([scalar, z.array(z.union([z.string().max(1000), z.number().finite(), z.boolean()])).max(1000)]);

/**
 * One term `[field, operator, value]`. Written as a list of three checked in code rather than as a tuple, so the JSON
 * Schema has no `prefixItems`, which some AI clients and draft-07 validators do not take.
 */
const domainTerm = z
  .array(termValue)
  .min(3)
  .max(3)
  .refine(term => fieldPath.safeParse(term[0]).success, 'The first item of a term is a field name, such as "partner_id.name".')
  .refine(term => (OPERATORS as readonly unknown[]).includes(term[1]), `The second item of a term is one of: ${OPERATORS.join(' ')}.`);

/** An Odoo domain as tool input: a list of terms `[field, operator, value]` and the prefix operators `&`, `|`, `!`. */
export const domainInput = (z
  .array(z.union([z.enum(['&', '|', '!']), domainTerm]))
  .max(50) as unknown as z.ZodType<Array<'&' | '|' | '!' | [string, (typeof OPERATORS)[number], z.infer<typeof termValue>]>> & z.ZodArray)
  .describe(
    'An Odoo domain: terms [field, operator, value] joined by AND, with "|" or "!" in front for OR and NOT (Polish notation), e.g. [["state","=","sale"],["date_order",">=","2026-01-01"]]. Operators: = != > >= < <= like ilike not ilike in not in child_of parent_of.',
  );

/** The field paths of a domain's terms. */
export function domainPaths(domain: Domain): string[] {
  return domain.flatMap(term => (Array.isArray(term) ? [term[0]] : []));
}

/**
 * Whether a domain names a field no tool reads (a filter on a password could reveal it bit by bit). generic.ts also
 * follows each dotted path through Odoo's description and refuses one that passes through a model no tool reads.
 */
export function domainRefusal(domain: Domain, model?: string): string | undefined {
  return readFieldRefusal(domainPaths(domain), model);
}

/** A plain value for a field (no nested commands): what the generic create and update take. */
const plainValue = z.union([scalar, z.array(z.number().int().positive()).max(1000)]);

export const valuesInput = z
  .record(fieldName, plainValue)
  .refine(values => Object.keys(values).length > 0 && Object.keys(values).length <= 100, 'Give 1 to 100 fields.')
  .describe(
    'Field values by technical name: text, numbers, true/false, a date as "YYYY-MM-DD", a link to another record by its id, and a list of ids for a many2many field (it replaces the links). Lines are not set here. Look the fields up with describe_model first.',
  );
