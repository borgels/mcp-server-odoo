// Answers in a fixed form (outputSchema): a tool that declares one maps the vendor's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { odooGatewayTools, odooToolCatalog } from '../src/gateway.js';
import { amount, date, timestamp } from '../src/odoo/records.js';
import { ODOO_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/odoo.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('ODOO_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const MOVE = {
  id: 9001,
  name: 'INV/2026/00042',
  move_type: 'out_invoice',
  state: 'posted',
  partner_id: [7, 'Demo Byg ApS'],
  invoice_date: '2026-11-27',
  invoice_date_due: '2026-12-11',
  ref: false,
  invoice_origin: 'S00012',
  payment_reference: 'INV/2026/00042',
  currency_id: [1, 'DKK'],
  amount_untaxed: 9920.4,
  amount_tax: 2480.1,
  amount_total: 12400.5,
  amount_residual: 12400.5,
  payment_state: 'not_paid',
  invoice_user_id: false,
  is_move_sent: true,
  invoice_line_ids: [31],
  internal_note: 'not part of the form',
};
const LINE = { id: 31, name: 'Consulting', display_type: 'product', product_id: [5, 'Consulting'], quantity: 8, price_unit: 1240.05, discount: 0, tax_ids: [2], price_subtotal: 9920.4, price_total: 12400.5 };
const IN_FORM = {
  invoice: {
    id: '9001',
    number: 'INV/2026/00042',
    type: 'out_invoice',
    state: 'posted',
    partner: { id: '7', name: 'Demo Byg ApS' },
    invoiceDate: '2026-11-27',
    dueDate: '2026-12-11',
    reference: null,
    origin: 'S00012',
    paymentReference: 'INV/2026/00042',
    currency: 'DKK',
    untaxed: '9920.40',
    tax: '2480.10',
    total: '12400.50',
    amountDue: '12400.50',
    paymentState: 'not_paid',
    salesperson: null,
    sent: true,
  },
  lines: [
    {
      id: '31',
      kind: 'product',
      description: 'Consulting',
      product: { id: '5', name: 'Consulting' },
      quantity: 8,
      unitPrice: '1240.05',
      discountPercent: 0,
      taxIds: ['2'],
      subtotal: '9920.40',
      total: '12400.50',
    },
  ],
};
const ROUTES = {
  [`POST ${BASE}/json/2/account.move/read`]: { body: [MOVE] },
  [`POST ${BASE}/json/2/account.move.line/read`]: { body: [LINE] },
};

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const invoice = odooGatewayTools.find(t => t.name === 'get_invoice')!;
    expect(invoice.outputSchema?.type).toBe('object');
    expect(invoice.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(invoice.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(odooGatewayTools.find(t => t.name === 'read_records')).not.toHaveProperty('outputSchema');
    expect(odooToolCatalog.find(t => t.name === 'get_invoice')?.outputSchema).toEqual(invoice.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of odooGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });

  it('writes amounts as decimal strings, dates as ISO dates and Odoo timestamps in UTC', () => {
    expect(amount(12400.5)).toBe('12400.50');
    expect(amount(-3)).toBe('-3.00');
    expect(amount(0.1 + 0.2)).toBe('0.30');
    expect(amount(1.2345)).toBe('1.2345');
    expect(amount(1e15)).toBeNull();
    expect(amount('12400.50')).toBeNull();
    expect(amount(false)).toBeNull();
    expect(date('2026-11-27')).toBe('2026-11-27');
    expect(date('2026-11-27 10:00:00')).toBe('2026-11-27');
    expect(date('27.11.2026')).toBeNull();
    expect(date(false)).toBeNull();
    expect(timestamp('2026-11-27 10:00:00')).toBe('2026-11-27T10:00:00Z');
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw } = gateway(ROUTES);
    const result = await gw.callTool('get_invoice', { invoiceId: 9001 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(IN_FORM);
    const tool = ODOO_TOOLS.find(t => t.name === 'odoo_get_invoice')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(IN_FORM));
  });

  it("keeps the form for a field Odoo left empty (false): null, never left out", async () => {
    const { gw } = gateway({
      [`POST ${BASE}/json/2/account.move/read`]: { body: [{ id: 9002, move_type: 'out_invoice', name: '/', invoice_line_ids: [] }] },
    });
    const result = await gw.callTool('get_invoice', { invoiceId: 9002 });
    expect(result.structuredContent).toMatchObject({ invoice: { id: '9002', number: null, invoiceDate: null, total: null, sent: false }, lines: [] });
  });

  it('refuses a journal entry that is not an invoice', async () => {
    const { gw } = gateway({ [`POST ${BASE}/json/2/account.move/read`]: { body: [{ id: 9003, move_type: 'entry' }] } });
    const result = await gw.callTool('get_invoice', { invoiceId: 9003 });
    expect(result.isError).toBe(true);
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'odoo_get_invoice')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'odoo_read_records')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'odoo_get_invoice', arguments: { invoiceId: 9001 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(IN_FORM);
    expect(texts(result)[0]).toBe(JSON.stringify(IN_FORM));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = ODOO_TOOLS.find(t => t.name === 'odoo_get_invoice')!;
    const wrong = { ...IN_FORM, invoice: { ...IN_FORM.invoice, total: 12400.5 } };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = ODOO_TOOLS.find(t => t.name === 'odoo_read_records')!;
    expect(mcpToolResult(tool, { records: [] })).not.toHaveProperty('structuredContent');
  });
});
