// Odoo's own rules in this server: what is never read or changed, what may be deleted, money that never picks a
// receiver, the person behind the key, and the sums the summaries add up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayJsonObject } from '../src/gateway.js';
import { BASE, gateway, texts, type Stub } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.ODOO_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
  vi.useRealTimers();
});

const at = (model: string, method: string) => `POST ${BASE}/json/2/${model}/${method}`;

/** The requests a stub received, as "model/method" and the JSON body. */
function sent(fetchImpl: { mock: { calls: unknown[][] } }) {
  return fetchImpl.mock.calls.map(([url, init]) => ({
    path: String(url).split('/json/2/')[1] ?? String(url),
    body: JSON.parse(String((init as RequestInit).body ?? '{}')) as Record<string, unknown>,
  }));
}

/** Routes for register_payment: a posted invoice, and a wizard on the manual method (5) beside a provider's (6). */
function paymentRoutes(over: { wizard?: unknown; fields?: unknown } = {}): Record<string, Stub> {
  return {
    [at('account.move', 'read')]: { body: [{ id: 9, state: 'posted', move_type: 'out_invoice', payment_state: 'not_paid' }] },
    [at('account.payment.register', 'fields_get')]: {
      body: over.fields ?? { payment_method_line_id: { type: 'many2one' }, available_payment_method_line_ids: { type: 'many2many' }, payment_token_id: { type: 'many2one' } },
    },
    [at('account.payment.register', 'create')]: { body: [3] },
    [at('account.payment.register', 'read')]: {
      body: over.wizard ?? [{ id: 3, payment_method_line_id: [5, 'Manual'], available_payment_method_line_ids: [5, 6], payment_token_id: false }],
    },
    [at('account.payment.method.line', 'read')]: { body: [{ id: 5, code: 'manual' }, { id: 6, code: 'stripe' }] },
    [at('account.payment.register', 'write')]: { body: true },
    [at('account.payment.register', 'action_create_payments')]: { body: true },
  };
}

async function call(name: string, input: GatewayJsonObject, routes: Record<string, Stub> = {}) {
  const { gw, fetchImpl } = gateway(routes);
  const result = await gw.callTool(name, input);
  return { result, text: texts(result).join(' '), requests: sent(fetchImpl) };
}

describe('what is never read', () => {
  it('refuses models with keys, secrets or system settings, before anything is sent', async () => {
    for (const model of ['res.users.apikeys', 'ir.config_parameter', 'payment.provider', 'ir.mail_server']) {
      const { result, requests } = await call('search_records', { model });
      expect(result.isError, model).toBe(true);
      expect(requests, model).toEqual([]);
    }
  });

  it('refuses fields with passwords, keys and tokens, also as a filter', async () => {
    for (const input of <GatewayJsonObject[]>[
      { model: 'res.users', fields: ['password'] },
      { model: 'res.users', fields: ['api_key_ids'] },
      { model: 'res.partner', domain: [['user_ids.password', '=', 'x']] },
      { model: 'res.users', domain: [['totp_secret', '!=', false]] },
    ]) {
      const { result, requests } = await call('search_records', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
      expect(requests).toEqual([]);
    }
  });

  it('refuses a domain term that is not a field, an operator and a value', async () => {
    for (const domain of [[['name', 'drop', 'x']], [['name', '=']], [['../x', '=', 1]], ['&&']]) {
      const { result, requests } = await call('search_records', { model: 'res.partner', domain });
      expect(result.isError, JSON.stringify(domain)).toBe(true);
      expect(requests).toEqual([]);
    }
  });

  it('passes a valid domain on as it came', async () => {
    const domain = ['|', ['name', 'ilike', 'demo'], ['ref', 'in', ['A1', 'A2']]];
    const { result, requests } = await call('search_records', { model: 'res.partner', domain }, { [at('res.partner', 'search_read')]: { body: [] } });
    expect(result.isError).toBeUndefined();
    expect(requests[0]?.body.domain).toEqual(domain);
  });
});

describe('what is never changed', () => {
  it('refuses bank details, the chart of accounts, users, rights and settings', async () => {
    for (const model of ['res.partner.bank', 'account.account', 'res.users', 'res.groups', 'res.config.settings', 'ir.rule', 'account.journal', 'account.tax']) {
      const { result, requests } = await call('create_record', { model, values: { name: 'x' } });
      expect(result.isError, model).toBe(true);
      expect(requests, model).toEqual([]);
    }
  });

  it('refuses fields that move a record past its workflow or carry bank details, also inside lines', async () => {
    for (const values of <GatewayJsonObject[]>[
      { state: 'posted' },
      { partner_bank_id: 4 },
      { bank_ids: [[0, 0, { acc_number: 'DK00' }]] },
      { child_ids: [[0, 0, { name: 'x', bank_ids: [[0, 0, { acc_number: 'DK00' }]] }]] },
      { group_ids: [[4, 1]] },
      { property_account_receivable_id: 3 },
    ]) {
      const { result, requests } = await call('update_records', { model: 'res.partner', ids: [1], values });
      expect(result.isError, JSON.stringify(values)).toBe(true);
      expect(requests).toEqual([]);
    }
  });

  it('refuses a line command that is not one of Odoo\'s', async () => {
    const { result, requests } = await call('update_records', { model: 'sale.order', ids: [1], values: { order_line: [[9, 0, {}]] } });
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('writes ordinary fields', async () => {
    const { result, requests } = await call(
      'update_records',
      { model: 'res.partner', ids: [1], values: { phone: '+45 12 34 56 78' } },
      { [at('res.partner', 'fields_get')]: { body: { phone: { type: 'char' } } }, [at('res.partner', 'write')]: { body: true } },
    );
    expect(result.isError).toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['res.partner/fields_get', 'res.partner/write']);
    expect(requests[1]).toEqual({ path: 'res.partner/write', body: { ids: [1], vals: { phone: '+45 12 34 56 78' } } });
  });
});

describe('timesheet lines', () => {
  const fieldsGet = { body: { timesheet_invoice_id: { type: 'many2one' }, validated: { type: 'boolean' } } };
  const line = { id: 1, project_id: [3, 'Kunde A'], timesheet_invoice_id: false, validated: false, date: '2026-12-10', unit_amount: 2, name: 'x' };

  it('corrects a line that is not invoiced or validated, checked right before the change', async () => {
    const { result, requests } = await call('update_timesheet', { timesheetId: 1, hours: 3 }, {
      [at('account.analytic.line', 'fields_get')]: fieldsGet,
      [at('account.analytic.line', 'read')]: { body: [line] },
      [at('account.analytic.line', 'write')]: { body: true },
    });
    expect(result.isError).toBeUndefined();
    expect(requests.map(r => r.path)).toEqual([
      'account.analytic.line/fields_get',
      'account.analytic.line/read',
      'account.analytic.line/write',
      'account.analytic.line/read',
    ]);
  });

  it('never changes or deletes a line that is validated or invoiced', async () => {
    for (const [name, input] of [['update_timesheet', { timesheetId: 1, hours: 3 }], ['delete_timesheet', { timesheetId: 1 }]] as const) {
      for (const locked of [{ validated: true }, { timesheet_invoice_id: [9, 'INV/2026/0001'] }, { validated: undefined }]) {
        const { result, text, requests } = await call(name, input, {
          [at('account.analytic.line', 'fields_get')]: fieldsGet,
          [at('account.analytic.line', 'read')]: { body: [{ ...line, ...locked }] },
          [at('account.analytic.line', 'write')]: { body: true },
          [at('account.analytic.line', 'unlink')]: { body: true },
        });
        expect(result.isError, `${name} ${JSON.stringify(locked)}`).toBe(true);
        expect(text).toContain('invoiced or validated');
        expect(requests.map(r => r.path)).not.toContain('account.analytic.line/write');
        expect(requests.map(r => r.path)).not.toContain('account.analytic.line/unlink');
      }
    }
  });
});

describe('deleting', () => {
  it('deletes a quotation that is still a draft, and nothing else', async () => {
    const draft = await call('delete_records', { model: 'sale.order', ids: [1] }, {
      [at('sale.order', 'read')]: { body: [{ id: 1, state: 'draft' }] },
      [at('mail.message', 'search_count')]: { body: 0 },
      [at('sale.order', 'unlink')]: { body: true },
    });
    expect(draft.result.isError).toBeUndefined();
    expect(draft.requests.map(r => r.path)).toEqual(['sale.order/read', 'mail.message/search_count', 'sale.order/unlink']);

    // A draft set back from sent or confirmed has history in the chatter, and is kept.
    const reset = await call('delete_records', { model: 'sale.order', ids: [1] }, {
      [at('sale.order', 'read')]: { body: [{ id: 1, state: 'draft' }] },
      [at('mail.message', 'search_count')]: { body: 2 },
    });
    expect(reset.result.isError).toBe(true);
    expect(reset.requests.map(r => r.path)).toEqual(['sale.order/read', 'mail.message/search_count']);

    const confirmed = await call('delete_records', { model: 'sale.order', ids: [1, 2] }, {
      [at('sale.order', 'read')]: { body: [{ id: 1, state: 'draft' }, { id: 2, state: 'sale' }] },
    });
    expect(confirmed.result.isError).toBe(true);
    expect(confirmed.text).toContain('Nothing was deleted');
    expect(confirmed.requests.map(r => r.path)).toEqual(['sale.order/read']);
  });

  it('never deletes an invoice that was posted or sent once, even when it is a draft again', async () => {
    for (const record of [
      { id: 1, state: 'posted' },
      { id: 1, state: 'draft', posted_before: true },
      { id: 1, state: 'draft', is_move_sent: true },
    ]) {
      const { result, requests } = await call('delete_records', { model: 'account.move', ids: [1] }, { [at('account.move', 'read')]: { body: [record] } });
      expect(result.isError, JSON.stringify(record)).toBe(true);
      expect(requests.map(r => r.path)).not.toContain('account.move/unlink');
    }
  });

  it('refuses a record it cannot see, and a model without a rule (archive instead)', async () => {
    const missing = await call('delete_records', { model: 'sale.order', ids: [5] }, { [at('sale.order', 'read')]: { body: [] } });
    expect(missing.result.isError).toBe(true);
    for (const model of ['res.partner', 'product.product', 'crm.lead', 'project.task']) {
      const { result, requests } = await call('delete_records', { model, ids: [1] }, { [at(model, 'read')]: { body: [{ id: 1 }] } });
      expect(result.isError, model).toBe(true);
      expect(requests.map(r => r.path), model).not.toContain(`${model}/unlink`);
    }
  });
});

describe('money', () => {
  it('creates an invoice without a bank account: Odoo takes the company\'s own', async () => {
    const { requests } = await call(
      'create_invoice',
      { type: 'out_invoice', partnerId: 7, lines: [{ description: 'Work', quantity: 1, unitPrice: 100 }] },
      { [at('account.move', 'create')]: { body: [9] }, [at('account.move', 'read')]: { body: [{ id: 9, move_type: 'out_invoice' }] } },
    );
    const create = requests.find(r => r.path === 'account.move/create');
    expect(create).toBeDefined();
    expect(JSON.stringify(create?.body)).not.toMatch(/bank/);
  });

  it('registers a payment against posted invoices only, and never picks a bank account', async () => {
    const draft = await call('register_payment', { invoiceIds: [9] }, { [at('account.move', 'read')]: { body: [{ id: 9, state: 'draft', move_type: 'out_invoice' }] } });
    expect(draft.result.isError).toBe(true);
    expect(draft.requests.map(r => r.path)).toEqual(['account.move/read']);

    const posted = await call('register_payment', { invoiceIds: [9] }, paymentRoutes());
    expect(posted.result.isError, posted.text).toBeUndefined();
    const wizard = posted.requests.find(r => r.path === 'account.payment.register/create');
    expect(JSON.stringify(wizard?.body)).not.toMatch(/bank/);
    expect(posted.requests.map(r => r.path)).toContain('account.payment.register/action_create_payments');
  });

  it('registers a payment with the manual method only, and never with a saved card', async () => {
    // Odoo proposes the provider's method (6) with a saved card: the server picks the manual one (5) and clears the card.
    const ok = await call('register_payment', { invoiceIds: [9] }, paymentRoutes({
      wizard: [{ id: 3, payment_method_line_id: [5, 'Manual'], available_payment_method_line_ids: [6, 5], payment_token_id: false }],
    }));
    expect(ok.result.isError, ok.text).toBeUndefined();
    const write = ok.requests.find(r => r.path === 'account.payment.register/write');
    expect(write?.body).toEqual({ ids: [3], vals: { payment_method_line_id: 5, payment_token_id: false } });
    const paths = ok.requests.map(r => r.path);
    expect(paths.indexOf('account.payment.register/write')).toBeLessThan(paths.indexOf('account.payment.register/action_create_payments'));

    for (const [why, routes] of [
      ['only a provider method', paymentRoutes({ wizard: [{ id: 3, payment_method_line_id: [6, 'Stripe'], available_payment_method_line_ids: [6], payment_token_id: false }] })],
      ['a saved card is still used', paymentRoutes({ wizard: [{ id: 3, payment_method_line_id: [5, 'Manual'], available_payment_method_line_ids: [5], payment_token_id: [4, 'Card'] }] })],
      ['still the provider method', paymentRoutes({ wizard: [{ id: 3, payment_method_line_id: [6, 'Stripe'], available_payment_method_line_ids: [5, 6], payment_token_id: false }] })],
      ['no method field', paymentRoutes({ fields: { payment_token_id: { type: 'many2one' } } })],
    ] as const) {
      const refused = await call('register_payment', { invoiceIds: [9] }, routes);
      expect(refused.result.isError, why).toBe(true);
      expect(refused.requests.map(r => r.path), why).not.toContain('account.payment.register/action_create_payments');
    }
    // An invoice and a credit note together would be paid in both directions: refused before the wizard is made.
    const mixed = await call('register_payment', { invoiceIds: [9, 10] }, {
      ...paymentRoutes(),
      [at('account.move', 'read')]: {
        body: [{ id: 9, state: 'posted', move_type: 'out_invoice', payment_state: 'not_paid' }, { id: 10, state: 'posted', move_type: 'out_refund', payment_state: 'not_paid' }],
      },
    });
    expect(mixed.result.isError).toBe(true);
    expect(mixed.requests.map(r => r.path)).toEqual(['account.move/read']);
  });

  it('has no input that names a receiver or a bank account on any tool', async () => {
    const { odooToolCatalog } = await import('../src/gateway.js');
    for (const tool of odooToolCatalog) {
      const fields = JSON.stringify(tool.inputSchema.properties ?? {});
      expect(fields, tool.name).not.toMatch(/bank|iban|acc_number|account_number|recipient|payee/i);
    }
  });
});

describe('aged balance', () => {
  it('sums what is open per customer in age buckets, exactly', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T09:00:00Z'));
    const row = (id: number, partner: number, due: string, residual: number) => ({
      id,
      partner_id: [partner, `Partner ${partner}`],
      commercial_partner_id: [partner, `Partner ${partner}`],
      invoice_date_due: due,
      amount_residual_signed: residual,
      company_currency_id: [1, 'DKK'],
    });
    const { result } = await call('receivables', {}, {
      [at('account.move', 'search_read')]: {
        body: [row(1, 7, '2026-12-20', 0.1), row(2, 7, '2026-12-01', 0.2), row(3, 7, '2026-08-01', 1000), row(4, 8, '2026-11-01', -50.5)],
      },
    });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as { total: string; currency: string; partners: Array<Record<string, unknown>> };
    expect(data.total).toBe('949.80');
    expect(data.currency).toBe('DKK');
    expect(data.partners[0]).toMatchObject({ partner: { id: '7' }, total: '1000.30', notDue: '0.10', days1to30: '0.20', over90: '1000.00', invoices: 3 });
    expect(data.partners[1]).toMatchObject({ partner: { id: '8' }, days31to60: '-50.50' });
  });
});

describe('the person behind the key', () => {
  const me = { [at('res.users', 'context_get')]: { body: { uid: 2 } } };

  it('never lets a manager approve their own time off', async () => {
    const { result, requests } = await call('approve_time_off', { leaveId: 4 }, {
      ...me,
      [at('hr.leave', 'read')]: { body: [{ id: 4, state: 'confirm', user_id: [2, 'Me'] }] },
    });
    expect(result.isError).toBe(true);
    expect(requests.map(r => r.path)).not.toContain('hr.leave/action_approve');
  });

  it('approves someone else\'s request that waits for approval', async () => {
    const { result, requests } = await call('approve_time_off', { leaveId: 4 }, {
      ...me,
      [at('hr.leave', 'read')]: { body: [{ id: 4, state: 'confirm', user_id: [3, 'Colleague'] }] },
      [at('hr.leave', 'action_approve')]: { body: true },
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(requests.map(r => r.path)).toContain('hr.leave/action_approve');
  });

  it('withdraws only the person\'s own request', async () => {
    const { result, requests } = await call('withdraw_my_time_off', { leaveId: 4 }, {
      ...me,
      [at('hr.leave', 'read')]: { body: [{ id: 4, state: 'confirm', user_id: [3, 'Colleague'] }] },
    });
    expect(result.isError).toBe(true);
    expect(requests.map(r => r.path)).not.toContain('hr.leave/unlink');
  });

  it("never shows the type of other people's time off (it can be health data)", async () => {
    const { result, requests } = await call('list_time_off', {}, { [at('hr.leave', 'search_read')]: { body: [] } });
    expect(result.isError).toBeUndefined();
    expect(requests[0]?.body.fields).not.toContain('holiday_status_id');
  });

  it('reads colleagues from the public employee records only', async () => {
    const { requests } = await call('list_employees', {}, { [at('hr.employee.public', 'search_read')]: { body: [] } });
    expect(requests.map(r => r.path)).toEqual(['hr.employee.public/search_read']);
  });
});

describe('each role stays in its own area', () => {
  it('gives a vendor bill to no one asking for customer invoices: not its lines, not its totals', async () => {
    const { result, text, requests } = await call('get_customer_invoice', { invoiceId: 5 }, {
      [at('account.move', 'read')]: { body: [{ id: 5, move_type: 'in_invoice', name: 'BILL/1', invoice_line_ids: [9], amount_total: 900 }] },
    });
    expect(result.isError).toBe(true);
    expect(text).not.toContain('BILL/1');
    expect(requests.map(r => r.path)).toEqual(['account.move/read']);
  });

  it('reads a customer invoice with its lines', async () => {
    const { result, requests } = await call('get_customer_invoice', { invoiceId: 5 }, {
      [at('account.move', 'read')]: { body: [{ id: 5, move_type: 'out_invoice', name: 'INV/1', invoice_line_ids: [9] }] },
      [at('account.move.line', 'read')]: { body: [{ id: 9, name: 'Line' }] },
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(requests.map(r => r.path)).toEqual(['account.move/read', 'account.move.line/read']);
  });

  it('lists customer invoices and credit notes only, and refuses to be asked for vendor bills', async () => {
    const { requests } = await call('list_customer_invoices', {}, { [at('account.move', 'search_read')]: { body: [] } });
    expect(JSON.stringify(requests[0]?.body.domain)).toContain('["move_type","in",["out_invoice","out_refund"]]');
    for (const types of [['in_invoice'], ['in_refund'], ['out_invoice', 'in_invoice']]) {
      const refused = await call('list_customer_invoices', { types });
      expect(refused.result.isError, JSON.stringify(types)).toBe(true);
      expect(refused.requests).toEqual([]);
    }
  });

  it("refuses a note or an activity on another area's record before anything is sent", async () => {
    for (const [name, input] of <Array<[string, GatewayJsonObject]>>[
      ['log_hr_note', { model: 'account.move', recordId: 1, note: 'x' }],
      ['log_sales_note', { model: 'hr.leave', recordId: 1, note: 'x' }],
      ['log_hr_note', { model: 'hr.employee', recordId: 1, note: 'x' }],
      ['log_project_note', { model: 'res.partner', recordId: 1, note: 'x' }],
      ['log_sales_note', { model: 'res.partner', recordId: 1, note: 'x' }],
      ['schedule_accounting_activity', { model: 'res.partner', recordId: 1, summary: 'x' }],
      ['schedule_hr_activity', { model: 'account.move', recordId: 1, summary: 'x' }],
      ['schedule_purchase_activity', { model: 'hr.leave', recordId: 1, summary: 'x' }],
    ]) {
      const { result, requests } = await call(name, input);
      expect(result.isError, name).toBe(true);
      expect(requests, name).toEqual([]);
    }
  });

  it('puts no model in two areas, so no area can reach what another works on', async () => {
    const { ACTIVITY_AREAS } = await import('../src/odoo/generic.js');
    const all = Object.values(ACTIVITY_AREAS).flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain('res.partner');
  });

  it("never finishes an activity on another area's record", async () => {
    const { result, requests } = await call('mark_hr_activity_done', { activityId: 3 }, {
      [at('mail.activity', 'read')]: { body: [{ id: 3, res_model: 'account.move' }] },
    });
    expect(result.isError).toBe(true);
    expect(requests.map(r => r.path)).toEqual(['mail.activity/read']);
  });

  it("finishes an activity on the area's own record, and writes a note on it", async () => {
    const done = await call('mark_hr_activity_done', { activityId: 3 }, {
      [at('mail.activity', 'read')]: { body: [{ id: 3, res_model: 'hr.leave' }] },
      [at('mail.activity', 'action_feedback')]: { body: true },
    });
    expect(done.result.isError, done.text).toBeUndefined();
    expect(done.requests.map(r => r.path)).toEqual(['mail.activity/read', 'mail.activity/action_feedback']);
    const note = await call('log_hr_note', { model: 'hr.leave', recordId: 1, note: 'Talked' }, { [at('hr.leave', 'message_post')]: { body: [12] } });
    expect(note.result.isError, note.text).toBeUndefined();
    expect(note.requests.map(r => r.path)).toEqual(['hr.leave/message_post']);
  });
});
