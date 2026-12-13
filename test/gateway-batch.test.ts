// The batch tool through the gateway (src/batch.ts, log_timesheets in src/odoo/project.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { odooToolCatalog, MAX_BATCH_ITEMS } from '../src/gateway.js';
import { BASE, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.ODOO_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('batch tools through the gateway', () => {
  it('exports the limit', () => {
    expect(MAX_BATCH_ITEMS).toBe(200);
  });

  it('publishes the batch in the catalog, with the fields a host may log per row', () => {
    const batch = odooToolCatalog.find(entry => entry.name === 'log_timesheets');
    expect(batch?.batch).toEqual({ itemsField: 'items', maxItems: 100, itemLogFields: ['date', 'hours', 'projectId', 'taskId'] });
    expect(odooToolCatalog.find(entry => entry.name === 'log_timesheet')?.batch).toBeUndefined();
    for (const entry of odooToolCatalog.filter(e => e.batch)) {
      for (const field of entry.batch!.itemLogFields) {
        const items = (entry.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>).items;
        expect(items?.items.properties, `${entry.name}.${field}`).toHaveProperty(field);
      }
    }
  });

  const row = (day: number, hours = 1) => ({ date: `2026-12-0${day}`, hours, projectId: 3 });
  const CREATE = `POST ${BASE}/json/2/account.analytic.line/create`;

  it('refuses a bad row before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('log_timesheets', { items: [row(1), row(2, 25)] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('items[1].hours');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses duplicate rows before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('log_timesheets', { items: [row(1), row(1)] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('Nothing was sent');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('creates each row on its own and answers per row', async () => {
    const { gw, fetchImpl } = gateway({ [CREATE]: { body: [41] } });
    const result = await gw.callTool('log_timesheets', { items: [row(1), row(2), row(3)] });
    expect(result.isError).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({ total: 3, ok: 3, failed: 0, unknown: 0 });
    expect(texts(result)[0]).toContain('All 3 rows were carried out.');
  });

  it('is an error, with the outcome per row, only when every row failed', async () => {
    const { gw } = gateway({ [CREATE]: { status: 422, body: { name: 'odoo.exceptions.ValidationError', message: 'bad' } } });
    const result = await gw.callTool('log_timesheets', { items: [row(1), row(2)] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 2, unknown: 0 });
    expect(texts(result)[0]).toContain('changed nothing');
  });

  it('is not an error when the system answered with a 5xx: the rows may have been carried out', async () => {
    const { gw } = gateway({ [CREATE]: { status: 500, body: {} } });
    const result = await gw.callTool('log_timesheets', { items: [row(1)] });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 0, unknown: 1 });
    expect(texts(result)[0]).not.toContain('changed nothing');
  });
});
