import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, OdooClient } from '../src/odoo/client.js';
import { createOdooGateway, odooGatewayTools, odooToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { ODOO_TOOLS } from '../src/tools/odoo.js';
import { BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odoo-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('ODOO_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = ['envkey', 'ABCDEFGHIJ', '77'].join('-');

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKey and baseUrl and ignores the environment', () => {
    process.env.ODOO_API_KEY = ENV_KEY;
    process.env.ODOO_BASE_URL = BASE;

    expect(() => createOdooGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);
    expect(() => createOdooGateway({ apiKey: KEY_A } as never)).toThrow(/requires options\.baseUrl/);
    expect(() => createOdooGateway({ apiKey: '  ', baseUrl: BASE })).toThrow(/requires options\.apiKey/);
    expect(() => createOdooGateway(undefined as never)).toThrow(/requires options\.apiKey/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, ODOO_API_KEY: ENV_KEY, ODOO_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createOdooGateway({ baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch({ [`POST ${BASE}/json/2/res.partner/read`]: { body: { id: 'i1' } } });
    const gw = createOdooGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('read_records', { model: 'res.partner', ids: [1] });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`bearer ${KEY_A}`);

    expect(reads.has('ODOO_API_KEY')).toBe(false);
    expect(reads.has('ODOO_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.ODOO_API_KEY = ENV_KEY;
    process.env.ODOO_BASE_URL = BASE;
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new OdooClient({ fetchImpl }).call('res.partner', 'read', { ids: [1] });
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(`bearer ${ENV_KEY}`);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createOdooGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createOdooGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('read_records', { model: 'res.partner', ids: [1] })).join(' ');
    const resultB = texts(await b.callTool('read_records', { model: 'res.partner', ids: [1] })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new OdooClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = new OdooClient({ apiKey: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createOdooGateway({ apiKey: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = new OdooClient({ apiKey: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
    // 200 gateways take a few seconds on a busy runner.
  }, 30_000);

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.ODOO_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createOdooGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createOdooGateway({ apiKey: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('read_records', { model: 'res.partner', ids: [1] }, { requestId: 'a' });
    await b.callTool('read_records', { model: 'res.partner', ids: [1] }, { requestId: 'b' });

    const errors = auditLines(process.env.ODOO_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = ODOO_TOOLS.find(t => t.name === 'odoo_read_records')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'odoo_read_records', arguments: { model: 'res.partner', ids: [1] } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createOdooGateway> | undefined = createOdooGateway({
      apiKey: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
const line = { productId: 5, quantity: 1, unitPrice: 10 };
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  find_users: {},
  find_partners: { query: 'a' },
  get_partner: { partnerId: 1 },
  create_partner: { name: 'New partner', countryCode: 'DK' },
  update_partner: { partnerId: 1, countryCode: 'DK' },
  list_sale_orders: {},
  get_sale_order: { orderId: 1 },
  sales_summary: { from: '2026-01-01', to: '2026-12-31' },
  credit_invoice: { invoiceId: 1, reason: 'Fejl i pris' },
  invoice_summary: { side: 'sales', from: '2026-01-01', to: '2026-12-31', groupBy: 'product' },
  my_time_off_balance: {},
  create_quotation: { customerId: 1, lines: [line] },
  add_sale_order_lines: { orderId: 1, lines: [line] },
  update_quotation: { orderId: 1, note: 'n' },
  confirm_sale_order: { orderId: 1 },
  cancel_sale_order: { orderId: 1 },
  invoice_sale_orders: { orderIds: [1] },
  delete_draft_quotation: { orderId: 1 },
  list_invoices: {},
  get_invoice: { invoiceId: 1 },
  receivables: {},
  payables: {},
  list_taxes: {},
  list_payment_journals: {},
  create_invoice: { type: 'out_invoice', partnerId: 1, lines: [{ description: 'x', quantity: 1, unitPrice: 10 }] },
  add_invoice_lines: { invoiceId: 1, lines: [{ description: 'x', quantity: 1, unitPrice: 10 }] },
  update_draft_invoice: { invoiceId: 1, reference: 'r' },
  post_invoices: { invoiceIds: [1] },
  register_payment: { invoiceIds: [1] },
  delete_draft_invoice: { invoiceId: 1 },
  list_purchase_orders: {},
  get_purchase_order: { orderId: 1 },
  create_rfq: { supplierId: 1, lines: [line] },
  add_purchase_lines: { orderId: 1, lines: [line] },
  confirm_purchase_order: { orderId: 1 },
  cancel_purchase_order: { orderId: 1 },
  bill_purchase_order: { orderId: 1 },
  delete_draft_purchase_order: { orderId: 1 },
  find_products: {},
  create_product: { name: 'New product' },
  update_product: { productId: 1, name: 'Renamed' },
  stock_on_hand: {},
  list_transfers: {},
  get_transfer: { transferId: 1 },
  set_transfer_quantities: { transferId: 1, lines: [{ moveId: 1, quantity: 1 }] },
  validate_transfer: { transferId: 1 },
  cancel_transfer: { transferId: 1 },
  list_leads: {},
  get_lead: { leadId: 1 },
  pipeline_summary: {},
  list_crm_stages: {},
  create_lead: { title: 'New lead' },
  update_lead: { leadId: 1, title: 'Renamed' },
  mark_lead_won: { leadId: 1 },
  mark_lead_lost: { leadId: 1 },
  list_projects: {},
  list_tasks: {},
  get_task: { taskId: 1 },
  list_task_stages: {},
  create_task: { title: 'New task', projectId: 1 },
  update_task: { taskId: 1, title: 'Renamed' },
  list_timesheets: {},
  hours_summary: { from: '2026-01-01', to: '2026-12-31' },
  log_timesheet: { date: '2026-12-01', hours: 1, projectId: 1 },
  log_timesheets: { items: [{ date: '2026-12-01', hours: 1, projectId: 1 }] },
  update_timesheet: { timesheetId: 1, hours: 2 },
  delete_timesheet: { timesheetId: 1 },
  list_employees: {},
  list_departments: {},
  list_my_time_off: {},
  list_time_off: {},
  list_leave_types: {},
  request_time_off: { typeId: 1, from: '2026-12-01', to: '2026-12-02' },
  withdraw_my_time_off: { leaveId: 1 },
  approve_time_off: { leaveId: 1 },
  refuse_time_off: { leaveId: 1 },
  list_expenses: {},
  list_expense_categories: {},
  create_my_expense: { description: 'Taxi', categoryId: 1, total: 100, date: '2026-12-01' },
  delete_my_draft_expense: { expenseId: 1 },
  list_my_activities: {},
  schedule_activity: { model: 'crm.lead', recordId: 1, summary: 'Call back' },
  mark_activity_done: { activityId: 1 },
  log_note: { model: 'crm.lead', recordId: 1, note: 'Spoke to them' },
  list_customer_invoices: {},
  get_customer_invoice: { invoiceId: 1 },
  schedule_sales_activity: { model: 'crm.lead', recordId: 1, summary: 'Call back' },
  mark_sales_activity_done: { activityId: 1 },
  log_sales_note: { model: 'crm.lead', recordId: 1, note: 'Spoke to them' },
  schedule_accounting_activity: { model: 'account.move', recordId: 1, summary: 'Call back' },
  mark_accounting_activity_done: { activityId: 1 },
  log_accounting_note: { model: 'account.move', recordId: 1, note: 'Spoke to them' },
  schedule_purchase_activity: { model: 'purchase.order', recordId: 1, summary: 'Call back' },
  mark_purchase_activity_done: { activityId: 1 },
  log_purchase_note: { model: 'purchase.order', recordId: 1, note: 'Spoke to them' },
  schedule_project_activity: { model: 'project.task', recordId: 1, summary: 'Call back' },
  mark_project_activity_done: { activityId: 1 },
  log_project_note: { model: 'project.task', recordId: 1, note: 'Spoke to them' },
  schedule_hr_activity: { model: 'hr.leave', recordId: 1, summary: 'Call back' },
  mark_hr_activity_done: { activityId: 1 },
  log_hr_note: { model: 'hr.leave', recordId: 1, note: 'Spoke to them' },
  list_models: {},
  describe_model: { model: 'res.partner' },
  search_records: { model: 'res.partner' },
  count_records: { model: 'res.partner' },
  read_records: { model: 'res.partner', ids: [1] },
  create_record: { model: 'res.partner', values: { name: 'n' } },
  update_records: { model: 'res.partner', ids: [1], values: { name: 'n' } },
  archive_records: { model: 'res.partner', ids: [1] },
  delete_records: { model: 'sale.order', ids: [1] },
};

/** One record that passes every tool's check: a draft of everything, never posted or sent, someone else's leave. */
const RECORD = {
  id: 1,
  name: 'x',
  display_name: 'x',
  state: 'draft',
  move_type: 'out_invoice',
  posted_before: false,
  is_move_sent: false,
  payment_state: 'not_paid',
  login: 'a@demobyg.odoo',
  email: 'a@demobyg.odoo',
  user_id: [2, 'Someone else'],
  employee_id: [3, 'Someone else'],
  order_line: [1],
  invoice_line_ids: [1],
  move_ids: [1],
  partner_id: [1, 'x'],
  currency_id: [1, 'DKK'],
  amount_total: 10,
  amount_untaxed: 10,
  amount_residual: 10,
  amount_residual_signed: 10,
};

/** What differs from RECORD for a tool whose check wants another state or owner. */
const RECORD_FOR: Record<string, Record<string, unknown>> = {
  register_payment: { state: 'posted', payment_method_line_id: [1, 'Manual'], available_payment_method_line_ids: [1], code: 'manual', payment_token_id: false },
  mark_sales_activity_done: { res_model: 'crm.lead' },
  mark_accounting_activity_done: { res_model: 'account.move' },
  mark_purchase_activity_done: { res_model: 'purchase.order' },
  mark_project_activity_done: { res_model: 'project.task' },
  mark_hr_activity_done: { res_model: 'hr.leave' },
  credit_invoice: { state: 'posted', move_type: 'out_invoice' },
  bill_purchase_order: { state: 'purchase' },
  withdraw_my_time_off: { user_id: [1, 'Me'] },
  approve_time_off: { state: 'confirm' },
  refuse_time_off: { state: 'confirm' },
  delete_my_draft_expense: { user_id: [1, 'Me'] },
};
let record: Record<string, unknown> = RECORD;

/** An Odoo that answers each method with a value of the right shape. */
const odooStandIn = vi.fn(async (url: string | URL | Request) => {
  const path = new URL(String(url)).pathname;
  const method = path.split('/').pop() ?? '';
  if (path === '/web/webclient/version_info') return Response.json({ server_version: '19.0', server_version_info: [19, 0, 0, 'final', 0, ''] });
  if (method === 'context_get') return Response.json({ uid: 1, lang: 'en_US', tz: 'Europe/Copenhagen' });
  if (method === 'search_read' || method === 'read') return Response.json([record]);
  // No history in the chatter, so a draft may be deleted.
  if (method === 'search_count') return Response.json(path.includes('/mail.message/') ? 0 : 1);
  if (method === 'fields_get') {
    return Response.json({ name: { type: 'char' }, receipt_status: { type: 'selection' }, timesheet_invoice_id: { type: 'many2one' }, payment_method_line_id: { type: 'many2one' }, available_payment_method_line_ids: { type: 'many2many' }, payment_token_id: { type: 'many2one' } });
  }
  if (method === 'create') return Response.json([1]);
  if (method === 'create_invoices' || method === 'action_create_invoice' || method === 'refund_moves') return Response.json({ res_id: 1, res_model: 'account.move' });
  return Response.json(true);
});

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(odooToolCatalog.map(entry => entry.name)).toEqual(odooGatewayTools.map(tool => tool.name));
    for (const entry of odooToolCatalog) {
      const { upstream, broad, ...definition } = entry;
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(odooGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.method).toBe('POST');
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      odooToolCatalog.map(entry => `odoo_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = odooToolCatalog.find(e => `odoo_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(odooToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(odooToolCatalog);
    expect(() => {
      (odooToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.ODOO_ENABLE_WRITES = 'true';
    const problems: string[] = [];
    for (const entry of odooToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      odooStandIn.mockClear();
      record = { ...RECORD, ...RECORD_FOR[entry.name] };
      const fetchImpl = odooStandIn;
      const gw = createOdooGateway({ apiKey: KEY_A, baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input!);
      if (result.isError) problems.push(`${entry.name}: ${texts(result).join(' ')}`);
      if (fetchImpl.mock.calls.length === 0) problems.push(`${entry.name}: sent nothing`);

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(input![name] ?? ''))),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: new URL(url).pathname.slice(new URL(BASE).pathname.replace(/\/$/, '').length),
      }));
      for (const request of made) {
        if (!declared.some(d => d.method === request.method && d.path === request.path)) {
          problems.push(`${entry.name} made ${request.method} ${request.path}`);
        }
      }
    }
    expect(problems).toEqual([]);
  }, 30_000);
});
