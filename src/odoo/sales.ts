import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { refuseWithHistory } from './generic.js';
import {
  amount,
  currencyCode,
  date,
  DECIMAL,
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
  timestamp,
  createOne,
  given,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Quotations and sales orders (sale.order, sale.order.line). */

const ORDER_FIELDS = [
  'name',
  'state',
  'partner_id',
  'date_order',
  'validity_date',
  'commitment_date',
  'client_order_ref',
  'user_id',
  'team_id',
  'currency_id',
  'amount_untaxed',
  'amount_tax',
  'amount_total',
  'invoice_status',
  'order_line',
] as const;

const LINE_FIELDS = [
  'name',
  'display_type',
  'product_id',
  'product_uom_qty',
  'qty_delivered',
  'qty_invoiced',
  'price_unit',
  'discount',
  'price_subtotal',
  'price_total',
] as const;

const SALE_STATES = ['draft', 'sent', 'sale', 'done', 'cancel'] as const;

export const saleOrderShape = z
  .object({
    id: z.string(),
    number: z.string().nullable(),
    state: z
      .string()
      .nullable()
      .describe('draft (quotation), sent (quotation sent), sale (sales order), done (locked, older versions), cancel.'),
    customer: refShape,
    orderDate: z.string().nullable().describe('ISO 8601 timestamp in UTC.'),
    validUntil: z.string().regex(ISO_DATE).nullable(),
    deliveryDate: z.string().nullable().describe('The promised delivery date, ISO 8601 timestamp in UTC.'),
    customerReference: z.string().nullable(),
    salesperson: refShape,
    salesTeam: refShape,
    currency: z.string().nullable(),
    untaxed: z.string().regex(DECIMAL).nullable(),
    tax: z.string().regex(DECIMAL).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
    invoiceStatus: z.string().nullable().describe('no, to invoice, invoiced, upselling.'),
  })
  .strict();

export const saleLineShape = z
  .object({
    id: z.string(),
    kind: z.string().describe('product, or line_section / line_note for a heading or note.'),
    description: z.string().nullable(),
    product: refShape,
    quantity: z.number().nullable(),
    delivered: z.number().nullable(),
    invoiced: z.number().nullable(),
    unitPrice: z.string().regex(DECIMAL).nullable(),
    discountPercent: z.number().nullable(),
    subtotal: z.string().regex(DECIMAL).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
  })
  .strict();

function orderOf(r: OdooRecord): z.infer<typeof saleOrderShape> {
  return {
    id: idOf(r),
    number: text(r.name),
    state: text(r.state),
    customer: ref(r.partner_id),
    orderDate: timestamp(r.date_order),
    validUntil: date(r.validity_date),
    deliveryDate: timestamp(r.commitment_date),
    customerReference: text(r.client_order_ref),
    salesperson: ref(r.user_id),
    salesTeam: ref(r.team_id),
    currency: currencyCode(r.currency_id),
    untaxed: amount(r.amount_untaxed),
    tax: amount(r.amount_tax),
    total: amount(r.amount_total),
    invoiceStatus: text(r.invoice_status),
  };
}

function lineOf(r: OdooRecord): z.infer<typeof saleLineShape> {
  return {
    id: idOf(r),
    kind: text(r.display_type) ?? 'product',
    description: text(r.name),
    product: ref(r.product_id),
    quantity: num(r.product_uom_qty),
    delivered: num(r.qty_delivered),
    invoiced: num(r.qty_invoiced),
    unitPrice: amount(r.price_unit),
    discountPercent: num(r.discount),
    subtotal: amount(r.price_subtotal),
    total: amount(r.price_total),
  };
}

export const saleOrderListShape = { orders: z.array(saleOrderShape), more: z.boolean() };
export const saleOrderDetailShape = { order: saleOrderShape, lines: z.array(saleLineShape) };

export const saleStateInput = z.enum(SALE_STATES);

export async function listSaleOrders(
  client: UpstreamClient,
  input: {
    state?: (typeof SALE_STATES)[number][];
    customerId?: number;
    salespersonId?: number;
    from?: string;
    to?: string;
    query?: string;
    toInvoice?: boolean;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [];
  if (input.state?.length) domain.push(['state', 'in', input.state]);
  if (input.customerId) domain.push(['partner_id', 'child_of', input.customerId]);
  if (input.salespersonId) domain.push(['user_id', '=', input.salespersonId]);
  if (input.from) domain.push(['date_order', '>=', `${input.from} 00:00:00`]);
  if (input.to) domain.push(['date_order', '<=', `${input.to} 23:59:59`]);
  if (input.query) domain.push('|', ['name', 'ilike', input.query], ['client_order_ref', 'ilike', input.query]);
  if (input.toInvoice) domain.push(['invoice_status', '=', 'to invoice']);
  const { rows, more } = await searchPage(client, 'sale.order', domain, ORDER_FIELDS, { ...input, order: 'date_order desc' });
  return { orders: rows.map(orderOf), more };
}

export async function getSaleOrder(client: UpstreamClient, input: { orderId: number }) {
  const order = await readOne(client, 'sale.order', input.orderId, ORDER_FIELDS);
  const lineIds = Array.isArray(order.order_line) ? (order.order_line as number[]) : [];
  const lines = await readIds(client, 'sale.order.line', lineIds.slice(0, 500), LINE_FIELDS);
  return { order: orderOf(order), lines: lines.map(lineOf) };
}

export const orderLineInput = z.strictObject({
  productId: z.number().int().positive().describe('The product id (find_products).'),
  quantity: z.number().finite().positive().max(1e9),
  unitPrice: z.number().finite().min(0).max(1e12).optional().describe("Unit price; left out, Odoo uses the product's price."),
  discountPercent: z.number().finite().min(0).max(100).optional(),
  description: z.string().trim().min(1).max(2000).optional().describe("Line text; left out, Odoo uses the product's."),
});
export type OrderLine = z.infer<typeof orderLineInput>;

function saleLineVals(line: OrderLine): Record<string, unknown> {
  return given({
    product_id: line.productId,
    product_uom_qty: line.quantity,
    price_unit: line.unitPrice,
    discount: line.discountPercent,
    name: line.description,
  });
}

export async function createQuotation(
  client: UpstreamClient,
  input: { customerId: number; lines: OrderLine[]; validUntil?: string; customerReference?: string; note?: string },
) {
  const id = await createOne(
    client,
    'sale.order',
    given({
      partner_id: input.customerId,
      validity_date: input.validUntil,
      client_order_ref: input.customerReference,
      note: input.note,
      order_line: input.lines.map(line => [0, 0, saleLineVals(line)]),
    }),
  );
  return getSaleOrder(client, { orderId: id });
}

async function orderState(client: UpstreamClient, model: string, id: number): Promise<string | null> {
  return text((await readOne(client, model, id, ['state'])).state);
}

export async function addSaleOrderLines(client: UpstreamClient, input: { orderId: number; lines: OrderLine[] }) {
  const state = await orderState(client, 'sale.order', input.orderId);
  if (state === 'cancel' || state === 'done') throw new Error('The order is cancelled or locked; lines cannot be added.');
  await client.call('sale.order', 'write', {
    ids: [input.orderId],
    vals: { order_line: input.lines.map(line => [0, 0, saleLineVals(line)]) },
  });
  return getSaleOrder(client, { orderId: input.orderId });
}

export async function updateQuotation(
  client: UpstreamClient,
  input: { orderId: number; validUntil?: string; customerReference?: string; deliveryDate?: string; note?: string },
) {
  const vals = given({
    validity_date: input.validUntil,
    client_order_ref: input.customerReference,
    commitment_date: input.deliveryDate ? `${input.deliveryDate} 12:00:00` : undefined,
    note: input.note,
  });
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('sale.order', 'write', { ids: [input.orderId], vals });
  return getSaleOrder(client, { orderId: input.orderId });
}

export async function confirmSaleOrder(client: UpstreamClient, input: { orderId: number }) {
  const state = await orderState(client, 'sale.order', input.orderId);
  if (state !== 'draft' && state !== 'sent') throw new Error('Only a quotation (draft or sent) can be confirmed.');
  await client.call('sale.order', 'action_confirm', { ids: [input.orderId] });
  return getSaleOrder(client, { orderId: input.orderId });
}

export async function cancelSaleOrder(client: UpstreamClient, input: { orderId: number }) {
  const state = await orderState(client, 'sale.order', input.orderId);
  if (state === 'cancel') throw new Error('The order is already cancelled.');
  // action_cancel may answer with a wizard (a confirmation e-mail to the customer) instead of cancelling; then nothing
  // has happened and the step is done in Odoo.
  const answer = await client.call('sale.order', 'action_cancel', { ids: [input.orderId], context: { disable_cancel_warning: true } });
  const after = await getSaleOrder(client, { orderId: input.orderId });
  return { ...after, cancelled: after.order.state === 'cancel', needsStepInOdoo: after.order.state !== 'cancel' && answer !== true };
}

export async function invoiceSaleOrders(client: UpstreamClient, input: { orderIds: number[] }) {
  // _create_invoices is private; the public way through the API is the advance payment wizard with "regular invoice".
  // Only the invoices this call made are answered, not earlier ones on the same orders.
  const before = new Set(
    (await readIds(client, 'sale.order', input.orderIds, ['invoice_ids'])).flatMap(o => (Array.isArray(o.invoice_ids) ? (o.invoice_ids as number[]) : [])),
  );
  const wizardId = await createOne(
    client,
    'sale.advance.payment.inv',
    { advance_payment_method: 'delivered' },
    { active_model: 'sale.order', active_ids: input.orderIds, active_id: input.orderIds[0] },
  );
  await client.call('sale.advance.payment.inv', 'create_invoices', {
    ids: [wizardId],
    context: { active_model: 'sale.order', active_ids: input.orderIds, active_id: input.orderIds[0] },
  });
  const orders = await readIds(client, 'sale.order', input.orderIds, ['invoice_ids']);
  const invoiceIds = [...new Set(orders.flatMap(o => (Array.isArray(o.invoice_ids) ? (o.invoice_ids as number[]) : [])))].filter(id => !before.has(id));
  const invoices = await readIds(client, 'account.move', invoiceIds, ['name', 'state', 'amount_total', 'currency_id', 'partner_id']);
  return {
    invoices: invoices.map(r => ({
      id: idOf(r),
      number: text(r.name),
      state: text(r.state),
      customer: ref(r.partner_id),
      currency: currencyCode(r.currency_id),
      total: amount(r.amount_total),
    })),
  };
}

export const salesSummaryShape = {
  from: z.string().regex(ISO_DATE),
  to: z.string().regex(ISO_DATE),
  groupBy: z.enum(['month', 'customer', 'salesperson']),
  rows: z.array(
    z
      .object({
        key: z.string().describe('The month (YYYY-MM), or the customer or salesperson name.'),
        id: z.string().nullable().describe('The customer or salesperson id; null by month.'),
        currency: z.string().nullable(),
        orders: z.number().int(),
        untaxed: z.string().regex(DECIMAL),
      })
      .strict(),
  ),
  truncated: z.boolean().describe('True when there were more orders than the summary reads; the sums are then too low.'),
};

export async function salesSummary(
  client: UpstreamClient,
  input: { from: string; to: string; groupBy?: 'month' | 'customer' | 'salesperson' },
) {
  const groupBy = input.groupBy ?? 'month';
  const { rows, truncated } = await searchAll(
    client,
    'sale.order',
    [
      ['state', 'in', ['sale', 'done']],
      ['date_order', '>=', `${input.from} 00:00:00`],
      ['date_order', '<=', `${input.to} 23:59:59`],
    ],
    ['date_order', 'partner_id', 'user_id', 'currency_id', 'amount_untaxed'],
    'date_order asc',
  );
  const groups = new Map<string, { key: string; id: string | null; currency: string | null; orders: number; sum: Sum }>();
  for (const r of rows) {
    const currency = currencyCode(r.currency_id);
    let key: string;
    let id: string | null = null;
    if (groupBy === 'month') key = (date(r.date_order) ?? '').slice(0, 7) || 'unknown';
    else {
      const who = ref(groupBy === 'customer' ? r.partner_id : r.user_id);
      key = who?.name ?? 'none';
      id = who?.id ?? null;
    }
    const mapKey = `${key}|${id}|${currency}`;
    const group = groups.get(mapKey) ?? { key, id, currency, orders: 0, sum: new Sum() };
    group.orders += 1;
    group.sum.add(r.amount_untaxed);
    groups.set(mapKey, group);
  }
  return {
    from: input.from,
    to: input.to,
    groupBy,
    rows: [...groups.values()].map(g => ({ key: g.key, id: g.id, currency: g.currency, orders: g.orders, untaxed: g.sum.toString() })),
    truncated,
  };
}

/** Delete a quotation that was never sent or confirmed. Checked right before deleting. */
export async function deleteDraftQuotation(client: UpstreamClient, input: { orderId: number }) {
  const state = await orderState(client, 'sale.order', input.orderId);
  if (state !== 'draft') throw new Error('Only a quotation that was never sent or confirmed can be deleted; cancel the order instead.');
  await refuseWithHistory(client, 'sale.order', [input.orderId]);
  await client.call('sale.order', 'unlink', { ids: [input.orderId] });
  return { deleted: true, id: String(input.orderId) };
}
