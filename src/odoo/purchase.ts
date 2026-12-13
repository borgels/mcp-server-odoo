import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { refuseWithHistory } from './generic.js';
import {
  amount,
  createOne,
  currencyCode,
  DECIMAL,
  given,
  idOf,
  num,
  readIds,
  readOne,
  ref,
  refShape,
  searchPage,
  text,
  timestamp,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Requests for quotation and purchase orders (purchase.order, purchase.order.line). */

const ORDER_FIELDS = [
  'name',
  'state',
  'partner_id',
  'partner_ref',
  'date_order',
  'date_planned',
  'date_approve',
  'user_id',
  'currency_id',
  'amount_untaxed',
  'amount_tax',
  'amount_total',
  'invoice_status',
  'receipt_status',
  'order_line',
] as const;

const LINE_FIELDS = [
  'name',
  'display_type',
  'product_id',
  'product_qty',
  'qty_received',
  'qty_invoiced',
  'price_unit',
  'price_subtotal',
  'date_planned',
] as const;

export const purchaseOrderShape = z
  .object({
    id: z.string(),
    number: z.string().nullable(),
    state: z.string().nullable().describe('draft (request for quotation), sent, to approve, purchase (order), done (locked), cancel.'),
    supplier: refShape,
    supplierReference: z.string().nullable(),
    orderDate: z.string().nullable(),
    expectedArrival: z.string().nullable(),
    confirmedAt: z.string().nullable(),
    buyer: refShape,
    currency: z.string().nullable(),
    untaxed: z.string().regex(DECIMAL).nullable(),
    tax: z.string().regex(DECIMAL).nullable(),
    total: z.string().regex(DECIMAL).nullable(),
    billingStatus: z.string().nullable().describe('no, to invoice (bills expected), invoiced.'),
    receiptStatus: z.string().nullable().describe('pending, partial, full (needs Inventory).'),
  })
  .strict();

export const purchaseLineShape = z
  .object({
    id: z.string(),
    kind: z.string(),
    description: z.string().nullable(),
    product: refShape,
    quantity: z.number().nullable(),
    received: z.number().nullable(),
    billed: z.number().nullable(),
    unitPrice: z.string().regex(DECIMAL).nullable(),
    subtotal: z.string().regex(DECIMAL).nullable(),
    expectedArrival: z.string().nullable(),
  })
  .strict();

function orderOf(r: OdooRecord): z.infer<typeof purchaseOrderShape> {
  return {
    id: idOf(r),
    number: text(r.name),
    state: text(r.state),
    supplier: ref(r.partner_id),
    supplierReference: text(r.partner_ref),
    orderDate: timestamp(r.date_order),
    expectedArrival: timestamp(r.date_planned),
    confirmedAt: timestamp(r.date_approve),
    buyer: ref(r.user_id),
    currency: currencyCode(r.currency_id),
    untaxed: amount(r.amount_untaxed),
    tax: amount(r.amount_tax),
    total: amount(r.amount_total),
    billingStatus: text(r.invoice_status),
    receiptStatus: text(r.receipt_status),
  };
}

function lineOf(r: OdooRecord): z.infer<typeof purchaseLineShape> {
  return {
    id: idOf(r),
    kind: text(r.display_type) ?? 'product',
    description: text(r.name),
    product: ref(r.product_id),
    quantity: num(r.product_qty),
    received: num(r.qty_received),
    billed: num(r.qty_invoiced),
    unitPrice: amount(r.price_unit),
    subtotal: amount(r.price_subtotal),
    expectedArrival: timestamp(r.date_planned),
  };
}

export const purchaseListShape = { orders: z.array(purchaseOrderShape), more: z.boolean() };
export const purchaseDetailShape = { order: purchaseOrderShape, lines: z.array(purchaseLineShape) };

const PURCHASE_STATES = ['draft', 'sent', 'to approve', 'purchase', 'done', 'cancel'] as const;
export const purchaseStateInput = z.enum(PURCHASE_STATES);

export async function listPurchaseOrders(
  client: UpstreamClient,
  input: {
    state?: (typeof PURCHASE_STATES)[number][];
    supplierId?: number;
    from?: string;
    to?: string;
    query?: string;
    toBill?: boolean;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [];
  if (input.state?.length) domain.push(['state', 'in', input.state]);
  if (input.supplierId) domain.push(['partner_id', 'child_of', input.supplierId]);
  if (input.from) domain.push(['date_order', '>=', `${input.from} 00:00:00`]);
  if (input.to) domain.push(['date_order', '<=', `${input.to} 23:59:59`]);
  if (input.query) domain.push('|', ['name', 'ilike', input.query], ['partner_ref', 'ilike', input.query]);
  if (input.toBill) domain.push(['invoice_status', '=', 'to invoice']);
  // receipt_status needs Inventory; without it the field is missing, so ask without it.
  const fields = await purchaseFields(client);
  const { rows, more } = await searchPage(client, 'purchase.order', domain, fields, { ...input, order: 'date_order desc' });
  return { orders: rows.map(orderOf), more };
}

async function purchaseFields(client: UpstreamClient): Promise<readonly string[]> {
  const known = (await client.call<Record<string, unknown> | null>('purchase.order', 'fields_get', {
    allfields: ['receipt_status'],
    attributes: ['type'],
  })) ?? {};
  return Object.hasOwn(known, 'receipt_status') ? ORDER_FIELDS : ORDER_FIELDS.filter(f => f !== 'receipt_status');
}

export async function getPurchaseOrder(client: UpstreamClient, input: { orderId: number }) {
  const order = await readOne(client, 'purchase.order', input.orderId, await purchaseFields(client));
  const lineIds = Array.isArray(order.order_line) ? (order.order_line as number[]) : [];
  const lines = await readIds(client, 'purchase.order.line', lineIds.slice(0, 500), LINE_FIELDS);
  return { order: orderOf(order), lines: lines.map(lineOf) };
}

export const purchaseLineInput = z.strictObject({
  productId: z.number().int().positive(),
  quantity: z.number().finite().positive().max(1e9),
  unitPrice: z.number().finite().min(0).max(1e12).optional().describe("Unit price; left out, Odoo uses the supplier's price."),
  description: z.string().trim().min(1).max(2000).optional(),
  expectedArrival: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD.'),
});
export type PurchaseLine = z.infer<typeof purchaseLineInput>;

function lineVals(line: PurchaseLine): Record<string, unknown> {
  return given({
    product_id: line.productId,
    product_qty: line.quantity,
    price_unit: line.unitPrice,
    name: line.description,
    date_planned: line.expectedArrival ? `${line.expectedArrival} 12:00:00` : undefined,
  });
}

export async function createRfq(
  client: UpstreamClient,
  input: { supplierId: number; lines: PurchaseLine[]; supplierReference?: string; note?: string },
) {
  const id = await createOne(
    client,
    'purchase.order',
    given({
      partner_id: input.supplierId,
      partner_ref: input.supplierReference,
      notes: input.note,
      order_line: input.lines.map(line => [0, 0, lineVals(line)]),
    }),
  );
  return getPurchaseOrder(client, { orderId: id });
}

export async function addPurchaseLines(client: UpstreamClient, input: { orderId: number; lines: PurchaseLine[] }) {
  const state = text((await readOne(client, 'purchase.order', input.orderId, ['state'])).state);
  if (state === 'cancel' || state === 'done') throw new Error('The order is cancelled or locked; lines cannot be added.');
  await client.call('purchase.order', 'write', { ids: [input.orderId], vals: { order_line: input.lines.map(l => [0, 0, lineVals(l)]) } });
  return getPurchaseOrder(client, { orderId: input.orderId });
}

export async function confirmPurchaseOrder(client: UpstreamClient, input: { orderId: number }) {
  const state = text((await readOne(client, 'purchase.order', input.orderId, ['state'])).state);
  if (state !== 'draft' && state !== 'sent') throw new Error('Only a request for quotation (draft or sent) can be confirmed.');
  await client.call('purchase.order', 'button_confirm', { ids: [input.orderId] });
  // An order above the company's approval limit goes to "to approve": a manager approves it in Odoo.
  return getPurchaseOrder(client, { orderId: input.orderId });
}

export async function cancelPurchaseOrder(client: UpstreamClient, input: { orderId: number }) {
  await client.call('purchase.order', 'button_cancel', { ids: [input.orderId] });
  return getPurchaseOrder(client, { orderId: input.orderId });
}

/** Draft vendor bills for what was received (or ordered) on confirmed purchase orders, as the button in Odoo. */
export async function billPurchaseOrder(client: UpstreamClient, input: { orderId: number }) {
  const current = await readOne(client, 'purchase.order', input.orderId, ['state', 'invoice_ids']);
  const state = text(current.state);
  if (state !== 'purchase' && state !== 'done') throw new Error('Only a confirmed purchase order can be billed.');
  // Only the bills this call made are answered, not earlier ones on the same order.
  const before = new Set(Array.isArray(current.invoice_ids) ? (current.invoice_ids as number[]) : []);
  await client.call('purchase.order', 'action_create_invoice', { ids: [input.orderId] });
  const [order] = await readIds(client, 'purchase.order', [input.orderId], ['invoice_ids']);
  const ids = (Array.isArray(order?.invoice_ids) ? (order.invoice_ids as number[]) : []).filter(id => !before.has(id));
  const bills = await readIds(client, 'account.move', ids, ['name', 'state', 'amount_total', 'currency_id']);
  return {
    bills: bills.map(r => ({ id: idOf(r), number: text(r.name) === '/' ? null : text(r.name), state: text(r.state), currency: currencyCode(r.currency_id), total: amount(r.amount_total) })),
  };
}

export async function deleteDraftPurchaseOrder(client: UpstreamClient, input: { orderId: number }) {
  const state = text((await readOne(client, 'purchase.order', input.orderId, ['state'])).state);
  if (state !== 'draft') throw new Error('Only a request for quotation that was never sent can be deleted; cancel the order instead.');
  await refuseWithHistory(client, 'purchase.order', [input.orderId]);
  await client.call('purchase.order', 'unlink', { ids: [input.orderId] });
  return { deleted: true, id: String(input.orderId) };
}
