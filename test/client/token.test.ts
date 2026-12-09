import { describe, expect, it } from 'vitest';
import { AiGatewayError, AiGatewayNetworkError } from '../../src/client/errors.js';
import { ClientIdentity } from '../../src/client/identity.js';
import { TokenManager } from '../../src/client/token.js';
import type { AiGatewayDebugEvent } from '../../src/client/types.js';
import {
  type FakeHandler,
  authResponse,
  createFakeFetch,
  createMemoryStore,
  gatewayErrorResponse,
  jsonResponse,
} from './helpers.js';

const setup = (handler: FakeHandler, refreshMarginMs = 30_000) => {
  const clock = { now: 1_000_000 };
  const { fetchFn, requests } = createFakeFetch(handler);
  const events: AiGatewayDebugEvent[] = [];
  const manager = new TokenManager({
    baseUrl: 'https://gateway.test/',
    appId: 'plot-your-path',
    identity: new ClientIdentity(createMemoryStore(), 'key'),
    fetchFn: () => fetchFn,
    refreshMarginMs,
    now: () => clock.now,
    debug: (event) => events.push(event),
  });
  return { clock, events, manager, requests };
};

describe('token manager', () => {
  it('requests a token with appId and clientId and caches it', async () => {
    let issued = 0;
    const { manager, requests } = setup(() => {
      issued += 1;
      return authResponse(`token-${issued}`, 1_000_000);
    });

    expect(await manager.getToken()).toBe('token-1');
    expect(await manager.getToken()).toBe('token-1');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('https://gateway.test/auth');
    expect(requests[0].method).toBe('POST');
    expect(requests[0].body).toEqual({
      appId: 'plot-your-path',
      clientId: expect.any(String),
    });
  });

  it('refreshes shortly before expiry, measured from the issue time', async () => {
    let issued = 0;
    // The server clock is an hour ahead of the local clock: only the lifetime matters.
    const { clock, manager, requests } = setup(() => {
      issued += 1;
      return authResponse(`token-${issued}`, 1_000_000 + 3_600_000, 300);
    });

    await manager.getToken();
    clock.now += 269_000;
    expect(await manager.getToken()).toBe('token-1');
    clock.now += 2_000;
    expect(await manager.getToken()).toBe('token-2');
    expect(requests).toHaveLength(2);
  });

  it('caps the refresh margin at half the token lifetime', async () => {
    let issued = 0;
    const { clock, manager } = setup(() => {
      issued += 1;
      return authResponse(`token-${issued}`, 1_000_000, 60);
    }, 120_000);

    await manager.getToken();
    clock.now += 29_000;
    expect(await manager.getToken()).toBe('token-1');
    clock.now += 2_000;
    expect(await manager.getToken()).toBe('token-2');
  });

  it('shares one in-flight request between concurrent callers', async () => {
    let release: (() => void) | undefined;
    const { manager, requests } = setup(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(authResponse('shared', 1_000_000));
        }),
    );

    const pending = Promise.all([manager.getToken(), manager.getToken(), manager.getToken()]);
    await Promise.resolve();
    release?.();

    expect(await pending).toEqual(['shared', 'shared', 'shared']);
    expect(requests).toHaveLength(1);
  });

  it('requests a new token after invalidation', async () => {
    let issued = 0;
    const { events, manager } = setup(() => {
      issued += 1;
      return authResponse(`token-${issued}`, 1_000_000);
    });

    await manager.getToken();
    manager.invalidate('token-invalid');

    expect(await manager.getToken()).toBe('token-2');
    expect(events.map((event) => event.type)).toEqual([
      'auth.request',
      'auth.success',
      'auth.invalidated',
      'auth.request',
      'auth.success',
    ]);
  });

  it('lets one caller abort without cancelling the shared request', async () => {
    let release: (() => void) | undefined;
    const { manager } = setup(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(authResponse('shared', 1_000_000));
        }),
    );
    const controller = new AbortController();

    const aborted = manager.getToken(controller.signal);
    const other = manager.getToken();
    controller.abort();
    release?.();

    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(await other).toBe('shared');
  });

  it('surfaces /auth gateway errors as typed errors', async () => {
    const { manager } = setup(() =>
      gatewayErrorResponse(429, 'rate-limited', 'rate-limit', 'Retry after 12 seconds', {
        retryAfterSeconds: 12,
      }),
    );

    const error = await manager.getToken().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiGatewayError);
    expect(error).toMatchObject({ code: 'rate-limited', status: 429, retryAfterSeconds: 12 });
  });

  it('rejects malformed /auth payloads and retries on the next call', async () => {
    let calls = 0;
    const { manager } = setup(() => {
      calls += 1;
      return calls === 1
        ? jsonResponse(200, { token: '', expiresAt: 'soon' })
        : authResponse('good', 1_000_000);
    });

    await expect(manager.getToken()).rejects.toMatchObject({
      name: 'AiGatewayNetworkError',
      reason: 'unexpected-response',
    });
    expect(await manager.getToken()).toBe('good');
  });

  it('accepts a payload without issuedAt', async () => {
    const { manager } = setup(() =>
      jsonResponse(200, {
        token: 'no-issued-at',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }),
    );

    expect(await manager.getToken()).toBe('no-issued-at');
  });

  it('reports unreachable gateways as network errors', async () => {
    const { manager } = setup(() => {
      throw new TypeError('Failed to fetch');
    });

    const error = await manager.getToken().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AiGatewayNetworkError);
    expect((error as AiGatewayNetworkError).message).toContain('AI_GATEWAY_ALLOWED_ORIGINS');
  });

  it('never includes the token in debug events', async () => {
    const { events, manager } = setup(() => authResponse('very-secret-token', 1_000_000));

    await manager.getToken();
    await manager.getToken();

    expect(JSON.stringify(events)).not.toContain('very-secret-token');
  });
});
