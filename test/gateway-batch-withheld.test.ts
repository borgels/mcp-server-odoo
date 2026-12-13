// A batch result withheld by the key check (src/gateway.ts) never reads as if nothing happened. The check itself is
// replaced here so that it finds a key in every batch answer; test/gateway-threat.test.ts tests the real check.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  return {
    ...actual,
    // Any result whose data has a `total` (a batch outcome) or a count of 1 (the count below).
    leaksSecret: (value: unknown, guard: unknown) =>
      (typeof value === 'object' &&
        value !== null &&
        (typeof (value as { structuredContent?: { total?: unknown } }).structuredContent?.total === 'number' ||
          (value as { structuredContent?: { count?: unknown } }).structuredContent?.count === 1)) ||
      actual.leaksSecret(value, guard as never),
  };
});

const { BASE, gateway, texts } = await import('./helpers.js');

const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.ODOO_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

describe('a withheld batch', () => {
  it('says that its rows may have been carried out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/json/2/account.analytic.line/create`]: { body: [41] } });
    const result = await gw.callTool('log_timesheets', { items: [{ date: '2026-12-01', hours: 1, projectId: 3 }] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('rows may have been carried out');
    expect(texts(result)[0]).not.toContain('changed nothing');
    expect(result.structuredContent).toBeUndefined();
  });

  it('keeps the plain text for any other tool', async () => {
    const { gw } = gateway({ [`POST ${BASE}/json/2/res.partner/search_count`]: { body: 1 } });
    const result = await gw.callTool('count_records', { model: 'res.partner' });
    expect(texts(result)[0]).toContain('Withheld');
    expect(texts(result)[0]).not.toContain('batch');
  });
});
