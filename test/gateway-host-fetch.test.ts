// The host's own fetch (an embedded gateway given fetchImpl) connects by itself, so the pinned lookup does not apply:
// the gateway resolves the name before every request and sends nothing to a private or local network.
import { describe, expect, it } from 'vitest';
import { createOdooGateway } from '../src/gateway.js';
import { BASE } from './helpers.js';

const PUBLIC_IP = '93.184.216.34'; // A public unicast test address, never contacted. hygiene:allow
const KEY = ['host-fetch', 'test-key', '0123'].join('-');

function gateway(addresses: readonly string[] | Error | 'hang' | (() => Promise<readonly string[]>), timeoutMs?: number, maxAttempts = 1) {
  const seen: string[] = [];
  const gw = createOdooGateway({
    apiKey: KEY,
    baseUrl: BASE,
    maxAttempts,
    retryBaseDelayMs: 0,
    ...(timeoutMs ? { timeoutMs } : {}),
    resolveHost: async () => {
      if (typeof addresses === 'function') return addresses();
      if (addresses === 'hang') return new Promise<readonly string[]>(() => {});
      if (addresses instanceof Error) throw addresses;
      return addresses;
    },
    fetchImpl: async (input: string | URL | Request) => {
      seen.push(String(input));
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  return { seen, run: () => gw.callTool('find_partners', {}) };
}

describe('the host fetch', () => {
  it('sends nothing when the name points to a private network', async () => {
    const { seen, run } = gateway(['10.0.0.5']);
    const result = await run();
    expect(result.isError).toBe(true);
    expect(seen).toEqual([]);
    expect(JSON.stringify(result.content)).toMatch(/private or local network/);
  });

  it('sends nothing when the name does not resolve', async () => {
    const { seen, run } = gateway(new Error('lookup failed'));
    expect((await run()).isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it('sends the request when every address is public', async () => {
    const { seen, run } = gateway([PUBLIC_IP]);
    expect((await run()).isError).toBeUndefined();
    expect(seen.length).toBeGreaterThan(0);
  });

  it('gives up on a lookup that hangs when the attempt times out', async () => {
    const { seen, run } = gateway('hang', 50);
    const result = await run();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(/timed out/);
    expect(seen).toEqual([]);
  });

  it('tries a read again after a passing failure of the lookup', async () => {
    let lookups = 0;
    const flaky = async () => {
      lookups += 1;
      if (lookups === 1) throw Object.assign(new Error('try again'), { code: 'EAI_AGAIN' });
      return [PUBLIC_IP];
    };
    const { seen, run } = gateway(flaky, undefined, 3);
    expect((await run()).isError).toBeUndefined();
    expect(lookups).toBe(2);
    expect(seen.length).toBe(1);
  });
});
