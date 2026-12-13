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
]);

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
  if (NEVER_READ_MODELS.has(model)) return `The ${model} model holds secrets and is never read through this server.`;
  return undefined;
}

export function readFieldRefusal(fields: readonly string[]): string | undefined {
  const bad = fields.filter(field => NEVER_READ_FIELDS.has(field.split('.')[0]!));
  return bad.length ? `These fields are never read through this server: ${bad.join(', ')}.` : undefined;
}

/** Why a generic tool may not change the model, or undefined when it may. */
export function writeRefusal(model: string): string | undefined {
  if (NEVER_WRITE_MODELS.has(model) || NEVER_WRITE_PREFIXES.some(prefix => model.startsWith(prefix))) {
    return `The ${model} model is never changed through this server: users, rights, settings, the chart of accounts, journals, taxes, bank details, payments and payroll are changed in Odoo itself.`;
  }
  return undefined;
}

export function isWriteFieldRefused(field: string): boolean {
  const name = field.toLowerCase();
  return (
    NEVER_WRITE_FIELDS.has(name) ||
    NEVER_WRITE_FIELD_PARTS.some(part => name.includes(part)) ||
    NEVER_WRITE_FIELD_PREFIXES.some(prefix => name.startsWith(prefix))
  );
}

/** Why the values may not be written, or undefined. Nested values (lines as commands) are checked too. */
export function valuesRefusal(values: Record<string, unknown>, depth = 0): string | undefined {
  if (depth > 4) return 'The values are nested too deeply.';
  const bad = Object.keys(values).filter(isWriteFieldRefused);
  if (bad.length) {
    return `These fields are never set through this server: ${bad.join(', ')}. States change through the tools for each step; bank details, accounts, the company and rights are changed in Odoo itself.`;
  }
  for (const value of Object.values(values)) {
    // x2many commands: [0, 0, {vals}] create, [1, id, {vals}] update.
    if (Array.isArray(value)) {
      for (const command of value) {
        if (Array.isArray(command) && command.length === 3 && command[2] && typeof command[2] === 'object' && !Array.isArray(command[2])) {
          const nested = valuesRefusal(command[2] as Record<string, unknown>, depth + 1);
          if (nested) return nested;
        }
      }
    }
  }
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

/** Whether a domain names a field no tool reads (a filter on a password could reveal it bit by bit). */
export function domainRefusal(domain: Domain): string | undefined {
  for (const term of domain) {
    if (Array.isArray(term)) {
      const head = term[0].split('.')[0]!;
      if (NEVER_READ_FIELDS.has(head) || NEVER_READ_FIELDS.has(term[0].split('.').pop()!)) {
        return `The field ${term[0]} is never searched through this server.`;
      }
    }
  }
  return undefined;
}

/** A plain value for a field (no nested commands): what the generic create and update take. */
const plainValue = z.union([
  scalar,
  z.array(z.union([z.number().int(), z.string().max(1000)])).max(1000),
  // Lines as Odoo's x2many commands [command, id, values]: a list checked in code rather than a tuple (see domainTerm).
  z
    .array(
      z
        .array(z.union([z.number().int().min(0), z.record(z.string(), z.unknown()), z.array(z.number().int()), z.literal(false)]))
        .min(1)
        .max(3)
        .refine(command => typeof command[0] === 'number' && command[0] <= 6, 'A line command starts with 0 to 6, such as [0, 0, {...}].'),
    )
    .max(500),
]);

export const valuesInput = z
  .record(fieldName, plainValue)
  .refine(values => Object.keys(values).length > 0 && Object.keys(values).length <= 100, 'Give 1 to 100 fields.')
  .describe(
    'Field values by technical name, as Odoo takes them: text, numbers, true/false, a date as "YYYY-MM-DD", a link to another record by its id, and lines as Odoo commands ([[0,0,{...}]] to add a line). Look the fields up with describe_model first.',
  );
