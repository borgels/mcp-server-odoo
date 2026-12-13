import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  amount,
  createOne,
  DECIMAL,
  given,
  idOf,
  num,
  readIds,
  readOne,
  ref,
  refShape,
  searchAll,
  searchPage,
  text,
  timestamp,
  type Domain,
  type OdooRecord,
} from './records.js';

/** Products (product.product), stock on hand (stock.quant) and transfers (stock.picking). */

const PRODUCT_FIELDS = ['name', 'default_code', 'barcode', 'list_price', 'standard_price', 'uom_id', 'categ_id', 'sale_ok', 'purchase_ok', 'active'] as const;

export const productShape = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    internalReference: z.string().nullable(),
    barcode: z.string().nullable(),
    salesPrice: z.string().regex(DECIMAL).nullable().describe("In the company's currency, before tax."),
    cost: z.string().regex(DECIMAL).nullable(),
    unit: refShape,
    category: refShape,
    canBeSold: z.boolean(),
    canBePurchased: z.boolean(),
    active: z.boolean(),
  })
  .strict();

function productOf(r: OdooRecord): z.infer<typeof productShape> {
  return {
    id: idOf(r),
    name: text(r.name),
    internalReference: text(r.default_code),
    barcode: text(r.barcode),
    salesPrice: amount(r.list_price),
    cost: amount(r.standard_price),
    unit: ref(r.uom_id),
    category: ref(r.categ_id),
    canBeSold: r.sale_ok === true,
    canBePurchased: r.purchase_ok === true,
    active: r.active !== false,
  };
}

export const productListShape = { products: z.array(productShape), more: z.boolean() };

export async function findProducts(
  client: UpstreamClient,
  input: { query?: string; saleable?: boolean; purchasable?: boolean; limit?: number; offset?: number },
) {
  const domain: Domain = [];
  if (input.query) {
    domain.push('|', '|', ['name', 'ilike', input.query], ['default_code', 'ilike', input.query], ['barcode', '=', input.query]);
  }
  if (input.saleable) domain.push(['sale_ok', '=', true]);
  if (input.purchasable) domain.push(['purchase_ok', '=', true]);
  const { rows, more } = await searchPage(client, 'product.product', domain, PRODUCT_FIELDS, { ...input, order: 'name asc' });
  return { products: rows.map(productOf), more };
}

export const productValues = {
  name: z.string().trim().min(1).max(200),
  internalReference: z.string().trim().max(64).optional(),
  barcode: z.string().trim().max(64).optional(),
  salesPrice: z.number().finite().min(0).max(1e12).optional(),
  cost: z.number().finite().min(0).max(1e12).optional(),
  canBeSold: z.boolean().optional(),
  canBePurchased: z.boolean().optional(),
};

type ProductInput = { [K in keyof typeof productValues]?: z.infer<(typeof productValues)[K]> };

function productVals(input: ProductInput): Record<string, unknown> {
  return given({
    name: input.name,
    default_code: input.internalReference,
    barcode: input.barcode,
    list_price: input.salesPrice,
    standard_price: input.cost,
    sale_ok: input.canBeSold,
    purchase_ok: input.canBePurchased,
  });
}

export async function createProduct(client: UpstreamClient, input: ProductInput & { name: string }) {
  const id = await createOne(client, 'product.product', productVals(input));
  return productOf(await readOne(client, 'product.product', id, PRODUCT_FIELDS));
}

export async function updateProduct(client: UpstreamClient, input: ProductInput & { productId: number }) {
  const { productId, ...rest } = input;
  const vals = productVals(rest);
  if (Object.keys(vals).length === 0) throw new Error('Give at least one field to change.');
  await client.call('product.product', 'write', { ids: [productId], vals });
  return productOf(await readOne(client, 'product.product', productId, PRODUCT_FIELDS));
}

export const stockShape = {
  rows: z.array(
    z
      .object({
        product: refShape,
        location: refShape,
        lot: refShape,
        onHand: z.number().nullable(),
        reserved: z.number().nullable(),
        available: z.number().nullable(),
      })
      .strict(),
  ),
  truncated: z.boolean(),
};

/** Stock on hand in the company's internal locations, per product, location and lot. */
export async function stockOnHand(client: UpstreamClient, input: { productId?: number; query?: string; locationId?: number }) {
  const domain: Domain = [['location_id.usage', '=', 'internal']];
  if (input.productId) domain.push(['product_id', '=', input.productId]);
  if (input.query) domain.push('|', ['product_id.name', 'ilike', input.query], ['product_id.default_code', 'ilike', input.query]);
  if (input.locationId) domain.push(['location_id', 'child_of', input.locationId]);
  const { rows, truncated } = await searchAll(client, 'stock.quant', domain, ['product_id', 'location_id', 'lot_id', 'quantity', 'reserved_quantity']);
  return {
    rows: rows.map(r => {
      const onHand = num(r.quantity);
      const reserved = num(r.reserved_quantity);
      return {
        product: ref(r.product_id),
        location: ref(r.location_id),
        lot: ref(r.lot_id),
        onHand,
        reserved,
        available: onHand !== null && reserved !== null ? Math.round((onHand - reserved) * 1e6) / 1e6 : null,
      };
    }),
    truncated,
  };
}

const PICKING_FIELDS = [
  'name',
  'state',
  'picking_type_code',
  'picking_type_id',
  'partner_id',
  'origin',
  'scheduled_date',
  'date_deadline',
  'date_done',
  'location_id',
  'location_dest_id',
  'user_id',
] as const;

export const transferShape = z
  .object({
    id: z.string(),
    number: z.string().nullable(),
    state: z.string().nullable().describe('draft, waiting, confirmed (waiting for stock), assigned (ready), done, cancel.'),
    kind: z.string().nullable().describe('incoming (receipt), outgoing (delivery), internal.'),
    operationType: refShape,
    partner: refShape,
    source: z.string().nullable().describe('The source document, such as the sales or purchase order.'),
    scheduled: z.string().nullable(),
    deadline: z.string().nullable(),
    doneAt: z.string().nullable(),
    from: refShape,
    to: refShape,
    responsible: refShape,
  })
  .strict();

function transferOf(r: OdooRecord): z.infer<typeof transferShape> {
  return {
    id: idOf(r),
    number: text(r.name),
    state: text(r.state),
    kind: text(r.picking_type_code),
    operationType: ref(r.picking_type_id),
    partner: ref(r.partner_id),
    source: text(r.origin),
    scheduled: timestamp(r.scheduled_date),
    deadline: timestamp(r.date_deadline),
    doneAt: timestamp(r.date_done),
    from: ref(r.location_id),
    to: ref(r.location_dest_id),
    responsible: ref(r.user_id),
  };
}

export const transferListShape = { transfers: z.array(transferShape), more: z.boolean() };

export const transferMoveShape = z
  .object({
    id: z.string(),
    product: refShape,
    demand: z.number().nullable(),
    quantity: z.number().nullable().describe('The quantity picked or received so far.'),
    unit: refShape,
    state: z.string().nullable(),
  })
  .strict();
export const transferDetailShape = { transfer: transferShape, moves: z.array(transferMoveShape) };

export async function listTransfers(
  client: UpstreamClient,
  input: {
    kind?: 'incoming' | 'outgoing' | 'internal';
    state?: Array<'draft' | 'waiting' | 'confirmed' | 'assigned' | 'done' | 'cancel'>;
    partnerId?: number;
    source?: string;
    late?: boolean;
    limit?: number;
    offset?: number;
  },
) {
  const domain: Domain = [];
  if (input.kind) domain.push(['picking_type_code', '=', input.kind]);
  if (input.state?.length) domain.push(['state', 'in', input.state]);
  if (input.partnerId) domain.push(['partner_id', 'child_of', input.partnerId]);
  if (input.source) domain.push(['origin', 'ilike', input.source]);
  if (input.late) {
    domain.push(['state', 'in', ['waiting', 'confirmed', 'assigned']], ['scheduled_date', '<', new Date().toISOString().slice(0, 19).replace('T', ' ')]);
  }
  const { rows, more } = await searchPage(client, 'stock.picking', domain, PICKING_FIELDS, { ...input, order: 'scheduled_date asc' });
  return { transfers: rows.map(transferOf), more };
}

export async function getTransfer(client: UpstreamClient, input: { transferId: number }) {
  const picking = await readOne(client, 'stock.picking', input.transferId, [...PICKING_FIELDS, 'move_ids']);
  const moveIds = Array.isArray(picking.move_ids) ? (picking.move_ids as number[]) : [];
  const moves = await readIds(client, 'stock.move', moveIds.slice(0, 500), ['product_id', 'product_uom_qty', 'quantity', 'product_uom', 'state']);
  return {
    transfer: transferOf(picking),
    moves: moves.map(m => ({
      id: idOf(m),
      product: ref(m.product_id),
      demand: num(m.product_uom_qty),
      quantity: num(m.quantity),
      unit: ref(m.product_uom),
      state: text(m.state),
    })),
  };
}

/**
 * Validate a transfer (receive or deliver), as the button in Odoo. With backorder true, what is missing becomes a new
 * transfer; with false, it is dropped. When Odoo asks for another step (lots or serial numbers, a quality check), the
 * transfer is left as it is and the answer says so.
 */
export async function validateTransfer(client: UpstreamClient, input: { transferId: number; backorder?: boolean }) {
  const picking = await readOne(client, 'stock.picking', input.transferId, ['state']);
  if (picking.state === 'done' || picking.state === 'cancel') throw new Error(`The transfer is already ${String(picking.state)}.`);
  const context: Record<string, unknown> = { skip_backorder: true, skip_sms: true };
  if (input.backorder === false) context.picking_ids_not_to_backorder = [input.transferId];
  const answer = await client.call('stock.picking', 'button_validate', { ids: [input.transferId], context });
  const after = await getTransfer(client, { transferId: input.transferId });
  const done = after.transfer.state === 'done';
  return { ...after, validated: done, needsStepInOdoo: !done && answer !== true };
}

/** Set the quantity done on a transfer's moves (what was actually picked or received) before validating it. */
export async function setTransferQuantities(
  client: UpstreamClient,
  input: { transferId: number; lines: Array<{ moveId: number; quantity: number }> },
) {
  const picking = await readOne(client, 'stock.picking', input.transferId, ['state', 'move_ids']);
  if (picking.state === 'done' || picking.state === 'cancel') throw new Error(`The transfer is already ${String(picking.state)}.`);
  const own = new Set(Array.isArray(picking.move_ids) ? (picking.move_ids as number[]) : []);
  const foreign = input.lines.filter(line => !own.has(line.moveId));
  if (foreign.length) throw new Error('Every move must belong to the transfer.');
  for (const line of input.lines) {
    await client.call('stock.move', 'write', { ids: [line.moveId], vals: { quantity: line.quantity, picked: true } });
  }
  return getTransfer(client, { transferId: input.transferId });
}

/** Cancel a transfer that is not done. */
export async function cancelTransfer(client: UpstreamClient, input: { transferId: number }) {
  const picking = await readOne(client, 'stock.picking', input.transferId, ['state']);
  if (picking.state === 'done') throw new Error('A done transfer cannot be cancelled; it is returned in Odoo.');
  await client.call('stock.picking', 'action_cancel', { ids: [input.transferId] });
  return getTransfer(client, { transferId: input.transferId });
}

