import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { refuseWithHistory } from './generic.js';
import {
  amount,
  createOne,
  currencyCode,
  date,
  daysBetween,
  DECIMAL,
  given,
  idOf,
  ISO_DATE,
  num,
  readIds,
  readOne,
  ref,
  refShape,
  searchAll,
  searchPage,
  Sum,
  text,
  today,
  type Domain,
  type OdooRecord,
} from './records.js';

/**
 * Invoices, credit notes and vendor bills (account.move with a move type), their lines, posting, registering a
 * payment in the books, and who owes what. No tool here chooses the bank account a payment goes to
 * (`partner_bank_id`): Odoo sets it from the supplier, and a bill's bank account is changed in Odoo itself.
 */

const MOVE_TYPES = ['out_invoice', 'out_refund', 'in_invoice', 'in_refund'] as const;
export type MoveType = (typeof MOVE_TYPES)[number];
export const moveTypeInput = z.enum(MOVE_TYPES);

const MOVE_FIELDS = [
  'name',
  'move_type',
  'state',
  'partner_id',
  'invoice_date',
  'invoice_date_due',
  'date',
  'ref',
  'invoice_origin',
  'payment_reference',
  'currency_id',
  'amount_untaxed',
  'amount_tax',
  'amount_total',
  'amount_residual',
  'payment_state',
  'invoice_user_id',
  'is_move_sent',
  'invoice_line_ids',
] as const;

const LINE_FIELDS = [
  'name',
  'display_type',
  'product_id',
  'quantity',
  'price_unit',
  'discount',
  'tax_ids',
  'price_subtotal',
  'price_total',
] as const;

export const invoiceShape = z
  .object({
    id: z.string(),
    number: z.string().nullable().describe('The number, or null while a draft has none.'),
    type: z.string().nullable().describe('out_invoice (invoice), out_refund (credit note), in_invoice (vendor bill), in_refund (vendor refund).'),
    state: z.string().nullable().describe('draft, posted or cancel.'),
    partner: refShape,
    invoiceDate: z.string().regex(ISO_DATE).nullable(),
    dueDate: z.string().regex(ISO_DATE).nullable(),
    reference: z.string().nullable().describe("The partner's reference (a vendor bill's number at the supplier)."),
    origin: z.string().nullable().describe('The source document, such as the sales order.'),
    paymentReference: z.string().nullable(),
    currency: z.string().nullable(),
    untaxed: z.string().regex(DECIMAL).nullable(),
    tax: z.string().regex(DECIMAL).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
    amountDue: z.string().regex(DECIMAL).nullable().describe('What is still unpaid, in the invoice currency.'),
    paymentState: z.string().nullable().describe('not_paid, in_payment, paid, partial, reversed, blocked (and invoicing_legacy).'),
    salesperson: refShape,
    sent: z.boolean().describe('The invoice has been sent from Odoo.'),
  })
  .strict();

export const invoiceLineShape = z
  .object({
    id: z.string(),
    kind: z.string(),
    description: z.string().nullable(),
    product: refShape,
    quantity: z.number().nullable(),
    unitPrice: z.string().regex(DECIMAL).nullable(),
    discountPercent: z.number().nullable(),
    taxIds: z.array(z.string()),
    subtotal: z.string().regex(DECIMAL).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
  })
  .strict();

function invoiceOf(r: OdooRecord): z.infer<typeof invoiceShape> {
  return {
    id: idOf(r),
    number: text(r.name) === '/' ? null : text(r.name),
    type: text(r.move_type),
    state: text(r.state),
    partner: ref(r.partner_id),
    invoiceDate: date(r.invoice_date),
    dueDate: date(r.invoice_date_due),
    reference: text(r.ref),
    origin: text(r.invoice_origin),
    paymentReference: text(r.payment_reference),
    currency: currencyCode(r.currency_id),
    untaxed: amount(r.amount_untaxed),
    tax: amount(r.amount_tax),
    total: amount(r.amount_total),
    amountDue: amount(r.amount_residual),
    paymentState: text(r.payment_state),
    salesperson: ref(r.invoice_user_id),
    sent: r.is_move_sent === true,
  };
}

function lineOf(r: OdooRecord): z.infer<typeof invoiceLineShape> {
  return {
    id: idOf(r),
    kind: text(r.display_type) ?? 'product',
    description: text(r.name),
    product: ref(r.product_id),
    quantity: num(r.quantity),
    unitPrice: amount(r.price_unit),
    discountPercent: num(r.discount),
    taxIds: Array.isArray(r.tax_ids) ? (r.tax_ids as unknown[]).filter(v => typeof v === 'number').map(String) : [],
    subtotal: amount(r.price_subtotal),
    total: amount(r.price_total),
  };
}

export const invoiceListShape = { invoices: z.array(invoiceShape), more: z.boolean() };
export const invoiceDetailShape = { invoice: invoiceShape, lines: z.array(invoiceLineShape) };

export async function listInvoices(
  client: UpstreamClient,
  input: {
    types?: MoveType[];
    state?: Array<'draft' | 'posted' | 'cancel'>;
    paymentState?: Array<'not_paid' | 'in_payment' | 'paid' | 'partial' | 'reversed'>;
    partnerId?: number;
    overdue?: boolean;
    from?: string;
    to?: string;
    dueFrom?: string;
    dueTo?: string;
    query?: string;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [['move_type', 'in', input.types?.length ? input.types : ['out_invoice', 'out_refund']]];
  // Drafts and cancelled invoices are not what was invoiced: without a state, only posted ones are listed.
  domain.push(['state', 'in', input.state?.length ? input.state : ['posted']]);
  if (input.paymentState?.length) domain.push(['payment_state', 'in', input.paymentState]);
  if (input.partnerId) domain.push(['partner_id', 'child_of', input.partnerId]);
  if (input.overdue) {
    domain.push(['state', '=', 'posted'], ['payment_state', 'in', ['not_paid', 'partial']], ['invoice_date_due', '<', today()]);
  }
  if (input.from) domain.push(['invoice_date', '>=', input.from]);
  if (input.to) domain.push(['invoice_date', '<=', input.to]);
  if (input.dueFrom) domain.push(['invoice_date_due', '>=', input.dueFrom]);
  if (input.dueTo) domain.push(['invoice_date_due', '<=', input.dueTo]);
  if (input.query) domain.push('|', '|', ['name', 'ilike', input.query], ['ref', 'ilike', input.query], ['payment_reference', 'ilike', input.query]);
  const { rows, more } = await searchPage(client, 'account.move', domain, MOVE_FIELDS, {
    ...input,
    order: 'invoice_date desc, id desc',
  });
  return { invoices: rows.map(invoiceOf), more };
}

/** The customer side only: invoices and credit notes to customers, never vendor bills. */
export const CUSTOMER_MOVE_TYPES = ['out_invoice', 'out_refund'] as const;
export const customerMoveTypeInput = z.enum(CUSTOMER_MOVE_TYPES);

export async function getInvoice(client: UpstreamClient, input: { invoiceId: number }, customerOnly = false) {
  const move = await readOne(client, 'account.move', input.invoiceId, MOVE_FIELDS);
  if (!(MOVE_TYPES as readonly unknown[]).includes(move.move_type)) {
    throw new Error('That record is a journal entry, not an invoice, credit note or bill.');
  }
  // Nothing of a vendor bill is given: not its lines, not its totals.
  if (customerOnly && !(CUSTOMER_MOVE_TYPES as readonly unknown[]).includes(move.move_type)) {
    throw new Error('That record is a vendor bill, not a customer invoice or credit note.');
  }
  const lineIds = Array.isArray(move.invoice_line_ids) ? (move.invoice_line_ids as number[]) : [];
  const lines = await readIds(client, 'account.move.line', lineIds.slice(0, 500), LINE_FIELDS);
  return { invoice: invoiceOf(move), lines: lines.map(lineOf) };
}

export const invoiceLineInput = z.strictObject({
  productId: z.number().int().positive().optional().describe('The product id; leave out for a line with text only.'),
  description: z.string().trim().min(1).max(2000).optional().describe("Line text; required without a product."),
  quantity: z.number().finite().min(-1e9).max(1e9).optional().describe('Default 1.'),
  unitPrice: z.number().finite().min(-1e12).max(1e12).optional().describe("Unit price; left out, Odoo uses the product's."),
  discountPercent: z.number().finite().min(0).max(100).optional(),
  taxIds: z.array(z.number().int().positive()).max(10).optional().describe("Taxes by id; left out, Odoo uses the product's."),
});
export type InvoiceLine = z.infer<typeof invoiceLineInput>;

function invoiceLineVals(line: InvoiceLine): Record<string, unknown> {
  if (line.productId === undefined && line.description === undefined) {
    throw new Error('A line needs a product or a description.');
  }
  return given({
    product_id: line.productId,
    name: line.description,
    quantity: line.quantity ?? 1,
    price_unit: line.unitPrice,
    discount: line.discountPercent,
    tax_ids: line.taxIds ? [[6, 0, line.taxIds]] : undefined,
  });
}

/** A draft invoice, credit note or vendor bill. Nothing is posted or sent. */
export async function createInvoice(
  client: UpstreamClient,
  input: {
    type: MoveType;
    partnerId: number;
    lines: InvoiceLine[];
    invoiceDate?: string;
    dueDate?: string;
    reference?: string;
    paymentReference?: string;
    currencyCode?: string;
  },
) {
  let currencyId: number | undefined;
  if (input.currencyCode) {
    const rows = await client.call<OdooRecord[]>('res.currency', 'search_read', {
      domain: [['name', '=', input.currencyCode.toUpperCase()]],
      fields: ['id'],
      limit: 1,
    });
    const found = Array.isArray(rows) ? rows[0] : undefined;
    if (typeof found?.id !== 'number') throw new Error('No active currency with that code was found in Odoo.');
    currencyId = found.id;
  }
  const id = await createOne(
    client,
    'account.move',
    given({
      move_type: input.type,
      partner_id: input.partnerId,
      invoice_date: input.invoiceDate,
      invoice_date_due: input.dueDate,
      ref: input.reference,
      payment_reference: input.paymentReference,
      currency_id: currencyId,
      invoice_line_ids: input.lines.map(line => [0, 0, invoiceLineVals(line)]),
    }),
    { default_move_type: input.type },
  );
  return getInvoice(client, { invoiceId: id });
}

async function readMove(client: UpstreamClient, id: number): Promise<OdooRecord> {
  const move = await readOne(client, 'account.move', id, ['move_type', 'state', 'posted_before', 'is_move_sent', 'name', 'payment_state']);
  if (!(MOVE_TYPES as readonly unknown[]).includes(move.move_type)) {
    throw new Error('That record is a journal entry, not an invoice, credit note or bill.');
  }
  return move;
}

export async function addInvoiceLines(client: UpstreamClient, input: { invoiceId: number; lines: InvoiceLine[] }) {
  const move = await readMove(client, input.invoiceId);
  if (move.state !== 'draft') throw new Error('Lines can only be added while the invoice is a draft.');
  await client.call('account.move', 'write', {
    ids: [input.invoiceId],
    vals: { invoice_line_ids: input.lines.map(line => [0, 0, invoiceLineVals(line)]) },
  });
  return getInvoice(client, { invoiceId: input.invoiceId });
}

export async function updateDraftInvoice(
  client: UpstreamClient,
  input: { invoiceId: number; invoiceDate?: string; dueDate?: string; reference?: string; paymentReference?: string; partnerId?: number },
) {
  const move = await readMove(client, input.invoiceId);
  if (move.state !== 'draft') throw new Error('Only a draft can be changed here; a posted invoice is corrected with a credit note.');
  const vals = given({
    invoice_date: input.invoiceDate,
    invoice_date_due: input.dueDate,
    ref: input.reference,
    payment_reference: input.paymentReference,
    partner_id: input.partnerId,
  });
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('account.move', 'write', { ids: [input.invoiceId], vals });
  return getInvoice(client, { invoiceId: input.invoiceId });
}

/** Post (confirm) drafts: they get their number and are booked. */
export async function postInvoices(client: UpstreamClient, input: { invoiceIds: number[] }) {
  const moves = await readIds(client, 'account.move', input.invoiceIds, ['move_type', 'state']);
  if (moves.length !== input.invoiceIds.length) throw new Error('Not every invoice was found, or the user cannot see it.');
  const notDraft = moves.filter(m => m.state !== 'draft' || !(MOVE_TYPES as readonly unknown[]).includes(m.move_type));
  if (notDraft.length) throw new Error(`Only draft invoices, credit notes and bills can be posted; not ${notDraft.map(idOf).join(', ')}.`);
  await client.call('account.move', 'action_post', { ids: input.invoiceIds });
  const after = await readIds(client, 'account.move', input.invoiceIds, MOVE_FIELDS);
  return { invoices: after.map(invoiceOf) };
}

/**
 * Credit a posted invoice or bill with Odoo's own Credit Note button (account.move.reversal): a draft credit note for
 * the whole invoice, with the reason, which can be changed and posted afterwards. Nothing is sent, and no money moves.
 */
export async function creditInvoice(client: UpstreamClient, input: { invoiceId: number; reason: string; date?: string }) {
  // A future date would make Odoo post the credit note by itself on that day (auto_post); it stays a draft until posted.
  if (input.date && input.date > today()) throw new Error('A credit note is dated today or earlier; it is posted afterwards with post_invoices.');
  const move = await readMove(client, input.invoiceId);
  if (move.state !== 'posted' || !(MOVE_TYPES as readonly unknown[]).includes(move.move_type)) {
    throw new Error('Only a posted invoice or bill can be credited. A draft is changed or deleted instead.');
  }
  const context = { active_model: 'account.move', active_ids: [input.invoiceId], active_id: input.invoiceId };
  const wizardId = await createOne(client, 'account.move.reversal', given({ reason: input.reason, date: input.date }), context);
  const action = await client.call<Record<string, unknown> | null>('account.move.reversal', 'refund_moves', { ids: [wizardId], context });
  // The action opens the new credit note: by res_id, or by a domain of ids when there are several.
  let ids: number[] = [];
  if (action && typeof action.res_id === 'number' && action.res_id > 0) ids = [action.res_id];
  else if (action && Array.isArray(action.domain)) {
    for (const term of action.domain) {
      if (Array.isArray(term) && term[0] === 'id' && term[1] === 'in' && Array.isArray(term[2])) ids = term[2].filter((id): id is number => Number.isInteger(id));
    }
  }
  if (!ids.length) throw new Error('Odoo did not say which credit note it made; look for it on the invoice in Odoo before trying again.');
  // Odoo's wizard sets a credit note dated after the user's today to post itself on that day; it stays a draft instead.
  await client.call('account.move', 'write', { ids, vals: { auto_post: 'no' } });
  const notes = await readIds(client, 'account.move', ids, MOVE_FIELDS);
  return { creditNotes: notes.map(invoiceOf) };
}

const NO_MANUAL_METHOD =
  'Refused: the journal has no manual payment method, only one through a payment provider, which could charge a saved card. Register the payment in Odoo. Nothing was registered.';

/** Moves paid by money coming in; the others (vendor bills, customer credit notes) are paid by money going out. */
const INBOUND_TYPES: ReadonlySet<string> = new Set(['out_invoice', 'in_refund', 'out_receipt']);

/** The id of a many2one value as Odoo reads it ([id, name] or false). */
function m2oId(value: unknown): number | undefined {
  if (Array.isArray(value) && typeof value[0] === 'number') return value[0];
  return typeof value === 'number' ? value : undefined;
}

/**
 * Register a payment in the books against posted invoices or bills (account.payment.register), as the button in Odoo
 * does. Nothing is paid: money does not leave any account. The journal is the company's bank or cash journal; the
 * receiver's bank account is never chosen here. The payment method is always a manual one (a registration in the
 * books): a method through a payment provider (Stripe, Adyen and the like) could charge the customer's saved card, so
 * a saved card (payment_token_id) is never set, and the call is refused when only a provider's method is available or
 * Odoo would still use a saved card. Checked on the wizard right before the payment is created.
 */
export async function registerPayment(
  client: UpstreamClient,
  input: { invoiceIds: number[]; paymentDate?: string; amount?: number; journalId?: number; memo?: string },
) {
  // One amount for several invoices is ambiguous in Odoo's wizard (grouped or not): an amount goes with one invoice only.
  if (input.amount !== undefined && input.invoiceIds.length > 1) throw new Error('Give an amount only with one invoice; without it every invoice is paid in full.');
  const moves = await readIds(client, 'account.move', input.invoiceIds, ['move_type', 'state', 'payment_state']);
  if (moves.length !== input.invoiceIds.length) throw new Error('Not every invoice was found, or the user cannot see it.');
  for (const m of moves) {
    if (!(MOVE_TYPES as readonly unknown[]).includes(m.move_type) || m.state !== 'posted') {
      throw new Error('A payment is registered only against posted invoices, credit notes or bills.');
    }
    if (m.payment_state === 'paid' || m.payment_state === 'in_payment') throw new Error('One of the invoices is already paid.');
  }
  // Payments in both directions (an invoice and a credit note) make Odoo pick the journal's first method for the other
  // direction, which may be a provider's: only one direction per call, so the manual method checked below is the one used.
  const directions = new Set(moves.map(m => (INBOUND_TYPES.has(String(m.move_type)) ? 'in' : 'out')));
  if (directions.size > 1) {
    throw new Error('Refused: register money in and money out separately, for example invoices in one call and credit notes in another. Nothing was registered.');
  }
  const fields = (await client.call<Record<string, unknown> | null>('account.payment.register', 'fields_get', {
    allfields: ['payment_method_line_id', 'available_payment_method_line_ids', 'payment_token_id'],
    attributes: ['type'],
  })) ?? {};
  if (!Object.hasOwn(fields, 'payment_method_line_id') || !Object.hasOwn(fields, 'available_payment_method_line_ids')) {
    throw new Error('Refused: Odoo does not say which payment method it would use, so the payment is not registered here. Nothing was registered.');
  }
  const hasToken = Object.hasOwn(fields, 'payment_token_id');
  const context = { active_model: 'account.move', active_ids: input.invoiceIds, active_id: input.invoiceIds[0] };
  const wizardId = await createOne(
    client,
    'account.payment.register',
    given({ payment_date: input.paymentDate, amount: input.amount, journal_id: input.journalId, communication: input.memo }),
    context,
  );
  const wizardFields = ['payment_method_line_id', 'available_payment_method_line_ids', ...(hasToken ? ['payment_token_id'] : [])];
  const [wizard] = await readIds(client, 'account.payment.register', [wizardId], wizardFields);
  const available = Array.isArray(wizard?.available_payment_method_line_ids)
    ? wizard.available_payment_method_line_ids.filter((id): id is number => Number.isInteger(id))
    : [];
  const lines = await readIds(client, 'account.payment.method.line', available, ['code']);
  // Only Odoo's manual method registers the payment in the books without asking a provider for money.
  const manual = lines.filter(line => line.code === 'manual').map(line => line.id as number);
  const current = m2oId(wizard?.payment_method_line_id);
  const chosen = current !== undefined && manual.includes(current) ? current : manual[0];
  if (chosen === undefined) throw new Error(NO_MANUAL_METHOD);
  await client.call('account.payment.register', 'write', {
    ids: [wizardId],
    vals: { payment_method_line_id: chosen, ...(hasToken ? { payment_token_id: false } : {}) },
  });
  const [check] = await readIds(client, 'account.payment.register', [wizardId], wizardFields);
  if (m2oId(check?.payment_method_line_id) !== chosen || (hasToken && check?.payment_token_id !== false)) {
    throw new Error('Refused: Odoo would still use a saved card or another payment method, so the payment is not registered here. Nothing was registered.');
  }
  await client.call('account.payment.register', 'action_create_payments', { ids: [wizardId], context });
  const after = await readIds(client, 'account.move', input.invoiceIds, MOVE_FIELDS);
  return { invoices: after.map(invoiceOf) };
}

/** Delete a draft that never had any effect outside Odoo: never posted, never sent. Checked right before deleting. */
export async function deleteDraftInvoice(client: UpstreamClient, input: { invoiceId: number }) {
  const move = await readMove(client, input.invoiceId);
  if (move.state !== 'draft' || move.posted_before === true || move.is_move_sent === true) {
    throw new Error('Only a draft that was never posted or sent can be deleted. A posted invoice is corrected with a credit note.');
  }
  await refuseWithHistory(client, 'account.move', [input.invoiceId]);
  await client.call('account.move', 'unlink', { ids: [input.invoiceId] });
  return { deleted: true, id: String(input.invoiceId) };
}

const AGE_BUCKETS = ['notDue', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;

const agedRow = z
  .object({
    partner: refShape,
    currency: z.string().nullable().describe("The company's currency: the sums are in it."),
    total: z.string().regex(DECIMAL),
    notDue: z.string().regex(DECIMAL),
    days1to30: z.string().regex(DECIMAL),
    days31to60: z.string().regex(DECIMAL),
    days61to90: z.string().regex(DECIMAL),
    over90: z.string().regex(DECIMAL),
    invoices: z.number().int(),
    oldestDueDate: z.string().regex(ISO_DATE).nullable(),
  })
  .strict();

export const agedShape = {
  asOf: z.string().regex(ISO_DATE),
  partners: z.array(agedRow).describe('Largest total first.'),
  total: z.string().regex(DECIMAL),
  currency: z.string().nullable(),
  truncated: z.boolean().describe('True when there were more open invoices than the summary reads; the sums are then too low.'),
};

/**
 * What is open on posted invoices (receivable) or bills (payable), by partner and by age after the due date, in the
 * company currency (amount_residual_signed). Credit notes count against.
 */
export async function agedBalance(
  client: UpstreamClient,
  input: { side: 'receivable' | 'payable'; partnerId?: number; overdueOnly?: boolean },
) {
  const asOf = today();
  const types = input.side === 'receivable' ? ['out_invoice', 'out_refund'] : ['in_invoice', 'in_refund'];
  const domain: Domain = [
    ['move_type', 'in', types],
    ['state', '=', 'posted'],
    ['payment_state', 'in', ['not_paid', 'partial']],
  ];
  if (input.partnerId) domain.push(['partner_id', 'child_of', input.partnerId]);
  if (input.overdueOnly) domain.push(['invoice_date_due', '<', asOf]);
  const { rows, truncated } = await searchAll(
    client,
    'account.move',
    domain,
    ['partner_id', 'commercial_partner_id', 'invoice_date_due', 'amount_residual_signed', 'company_currency_id'],
    'invoice_date_due asc',
  );
  const sign = input.side === 'payable' ? -1 : 1;
  const byPartner = new Map<string, { partner: ReturnType<typeof ref>; currency: string | null; sums: Record<string, Sum>; total: Sum; invoices: number; oldest: string | null }>();
  const grand = new Sum();
  let currency: string | null = null;
  for (const r of rows) {
    const partner = ref(r.commercial_partner_id) ?? ref(r.partner_id);
    const key = partner?.id ?? 'none';
    const due = date(r.invoice_date_due);
    const days = due ? daysBetween(due, asOf) : 0;
    const bucket = days <= 0 ? 'notDue' : days <= 30 ? 'days1to30' : days <= 60 ? 'days31to60' : days <= 90 ? 'days61to90' : 'over90';
    const value = typeof r.amount_residual_signed === 'number' ? r.amount_residual_signed * sign : null;
    const group =
      byPartner.get(key) ??
      { partner, currency: currencyCode(r.company_currency_id), sums: Object.fromEntries(AGE_BUCKETS.map(b => [b, new Sum()])), total: new Sum(), invoices: 0, oldest: null };
    group.sums[bucket]!.add(value);
    group.total.add(value);
    group.invoices += 1;
    if (due && (group.oldest === null || due < group.oldest)) group.oldest = due;
    byPartner.set(key, group);
    grand.add(value);
    currency ??= currencyCode(r.company_currency_id);
  }
  const partners = [...byPartner.values()]
    .map(g => ({
      partner: g.partner,
      currency: g.currency,
      total: g.total.toString(),
      notDue: g.sums.notDue!.toString(),
      days1to30: g.sums.days1to30!.toString(),
      days31to60: g.sums.days31to60!.toString(),
      days61to90: g.sums.days61to90!.toString(),
      over90: g.sums.over90!.toString(),
      invoices: g.invoices,
      oldestDueDate: g.oldest,
    }))
    .sort((a, b) => Number(b.total) - Number(a.total));
  return { asOf, partners, total: grand.toString(), currency, truncated };
}

/** The company's bank and cash journals, for registering a payment. Names only: no account numbers. */
export async function listPaymentJournals(client: UpstreamClient) {
  const { rows } = await searchPage(client, 'account.journal', [['type', 'in', ['bank', 'cash']]], ['name', 'type', 'currency_id'], { limit: 100 });
  return {
    journals: rows.map(r => ({ id: idOf(r), name: text(r.name), type: text(r.type), currency: currencyCode(r.currency_id) })),
  };
}

export const journalListShape = {
  journals: z.array(z.object({ id: z.string(), name: z.string().nullable(), type: z.string().nullable(), currency: z.string().nullable() }).strict()),
};

/** Taxes for sales or purchases, so a line can name its tax. */
export async function listTaxes(client: UpstreamClient, input: { use?: 'sale' | 'purchase' }) {
  const domain: Domain = input.use ? [['type_tax_use', '=', input.use]] : [];
  const { rows } = await searchPage(client, 'account.tax', domain, ['name', 'type_tax_use', 'amount', 'amount_type', 'price_include'], { limit: 200 });
  return {
    taxes: rows.map(r => ({
      id: idOf(r),
      name: text(r.name),
      use: text(r.type_tax_use),
      rate: num(r.amount),
      kind: text(r.amount_type),
      includedInPrice: r.price_include === true,
    })),
  };
}

export const taxListShape = {
  taxes: z.array(
    z
      .object({
        id: z.string(),
        name: z.string().nullable(),
        use: z.string().nullable(),
        rate: z.number().nullable(),
        kind: z.string().nullable(),
        includedInPrice: z.boolean(),
      })
      .strict(),
  ),
};

const SUMMARY_GROUPS = ['month', 'partner', 'salesperson', 'product', 'category'] as const;

export const invoiceSummaryShape = {
  side: z.enum(['sales', 'purchases']),
  from: z.string().regex(ISO_DATE),
  to: z.string().regex(ISO_DATE),
  groupBy: z.enum(SUMMARY_GROUPS),
  currency: z.string().nullable().describe("The company's currency; every amount is in it."),
  total: z.string().regex(DECIMAL).describe('Untaxed, credit notes and refunds subtracted.'),
  rows: z.array(
    z
      .object({
        key: z.string().describe('The month (YYYY-MM), or the name of the partner, salesperson, product or category.'),
        id: z.string().nullable().describe('The id of the partner, salesperson, product or category; null by month.'),
        untaxed: z.string().regex(DECIMAL),
      })
      .strict(),
  ),
  truncated: z.boolean().describe('True when there were more lines than the summary reads; the sums are then too low.'),
};

/**
 * Invoiced revenue (sales) or spend (purchases) in a period, from Odoo's own invoice analysis (account.invoice.report):
 * posted invoices only, untaxed, in the company's currency, with credit notes and refunds subtracted, by month, partner
 * (the company, not its contact people), salesperson, product or product category. Months by invoice date.
 */
export async function invoiceSummary(
  client: UpstreamClient,
  input: { side: 'sales' | 'purchases'; from: string; to: string; groupBy?: (typeof SUMMARY_GROUPS)[number] },
) {
  const groupBy = input.groupBy ?? 'month';
  const types = input.side === 'sales' ? ['out_invoice', 'out_refund'] : ['in_invoice', 'in_refund'];
  const { rows, truncated } = await searchAll(
    client,
    'account.invoice.report',
    [
      ['state', '=', 'posted'],
      ['move_type', 'in', types],
      ['invoice_date', '>=', input.from],
      ['invoice_date', '<=', input.to],
    ],
    ['invoice_date', 'move_type', 'partner_id', 'invoice_user_id', 'product_id', 'product_categ_id', 'price_subtotal', 'company_currency_id'],
    'invoice_date asc',
  );
  const field = { partner: 'partner_id', salesperson: 'invoice_user_id', product: 'product_id', category: 'product_categ_id' } as const;
  // The analysis gives purchases as negative amounts (money out); spend is answered as a positive amount, a refund less.
  const sign = input.side === 'purchases' ? -1 : 1;
  const groups = new Map<string, { key: string; id: string | null; sum: Sum }>();
  const total = new Sum();
  let currency: string | null = null;
  for (const r of rows) {
    let key: string;
    let id: string | null = null;
    if (groupBy === 'month') key = (date(r.invoice_date) ?? '').slice(0, 7) || 'unknown';
    else {
      const who = ref(r[field[groupBy]]);
      key = who?.name ?? 'none';
      id = who?.id ?? null;
    }
    const mapKey = `${key}|${id}`;
    const group = groups.get(mapKey) ?? { key, id, sum: new Sum() };
    const value = typeof r.price_subtotal === 'number' ? r.price_subtotal * sign : r.price_subtotal;
    group.sum.add(value);
    groups.set(mapKey, group);
    total.add(value);
    currency ??= currencyCode(r.company_currency_id);
  }
  const list = [...groups.values()].map(g => ({ key: g.key, id: g.id, untaxed: g.sum.toString() }));
  if (groupBy === 'month') list.sort((a, b) => a.key.localeCompare(b.key));
  else list.sort((a, b) => Number(b.untaxed) - Number(a.untaxed));
  return { side: input.side, from: input.from, to: input.to, groupBy, currency, total: total.toString(), rows: list, truncated };
}
