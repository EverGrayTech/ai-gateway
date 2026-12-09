import { describe, expect, it } from 'vitest';
import {
  AiGatewayError,
  AiGatewayNetworkError,
  createAiConfigHostedGateway,
} from '../../src/client/index.js';
import {
  type FakeHandler,
  authResponse,
  createFakeFetch,
  createMemoryStore,
  gatewayErrorResponse,
  jsonResponse,
} from './helpers.js';

const okResult = {
  provider: 'openrouter',
  model: 'openai/gpt-4o-mini',
  output: '{"skills":[]}',
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
};

const setup = (handler: FakeHandler) => {
  const { fetchFn, requests } = createFakeFetch(handler);
  const storage = createMemoryStore();
  const connector = createAiConfigHostedGateway({
    baseUrl: 'https://gateway.test/',
    fetch: fetchFn,
    storage,
  });
  return { connector, requests, storage };
};

describe('ai-config hosted gateway connector', () => {
  it('validates the base URL', () => {
    expect(() => createAiConfigHostedGateway({ baseUrl: 'not a url' })).toThrow(TypeError);
  });

  it('exposes a persistent client id from storage', () => {
    const { connector, storage } = setup(() => jsonResponse(200, okResult));

    const clientId = connector.clientId;

    expect(clientId).toMatch(/^[a-z0-9]/);
    expect(connector.clientId).toBe(clientId);
    expect(storage.getItem('evergray:ai-gateway:client-id')).toBe(clientId);
  });

  it('authenticates with the appId and clientId ai-config passes', async () => {
    const issuedAt = Date.parse('2026-12-01T00:00:00.000Z');
    const { connector, requests } = setup(() => authResponse('token-1', issuedAt));

    const result = await connector.gateway.authenticate({
      appId: 'plot-your-path',
      clientId: 'client-1',
    });

    expect(result).toEqual({
      token: 'token-1',
      issuedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2026-12-01T00:05:00.000Z',
    });
    expect(requests[0].url).toBe('https://gateway.test/auth');
    expect(requests[0].body).toEqual({ appId: 'plot-your-path', clientId: 'client-1' });
  });

  it('rejects an auth response without a token', async () => {
    const { connector } = setup(() => jsonResponse(200, { expiresAt: 'soon' }));

    await expect(
      connector.gateway.authenticate({ appId: 'plot-your-path', clientId: 'client-1' }),
    ).rejects.toBeInstanceOf(AiGatewayNetworkError);
  });

  it('turns auth rejections into gateway errors', async () => {
    const { connector } = setup(() =>
      gatewayErrorResponse(403, 'policy-rejected', 'policy', 'App not allowed.'),
    );

    const error = await connector.gateway
      .authenticate({ appId: 'unknown', clientId: 'client-1' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiGatewayError);
    expect(error).toMatchObject({ status: 403, category: 'policy', code: 'policy-rejected' });
  });

  it('sends a hosted request with only the bearer token', async () => {
    const { connector, requests } = setup(() => jsonResponse(200, okResult));

    const result = await connector.gateway.invoke({
      token: 'token-1',
      input: 'Extract skills',
      stream: true,
    });

    expect(result).toEqual(okResult);
    expect(requests[0].url).toBe('https://gateway.test/ai');
    expect(requests[0].headers.authorization).toBe('Bearer token-1');
    expect(requests[0].headers['x-eg-ai-provider-credential']).toBeUndefined();
    expect(requests[0].body).toEqual({ input: 'Extract skills', stream: false });
  });

  it('sends a BYOK request with the credential header and no bearer token', async () => {
    const { connector, requests } = setup(() => jsonResponse(200, okResult));

    await connector.gateway.invoke({
      token: 'token-1',
      provider: 'gemini',
      model: 'gemini-2.0-flash',
      credential: 'user-key',
      input: 'Extract skills',
    });

    expect(requests[0].headers.authorization).toBeUndefined();
    expect(requests[0].headers['x-eg-ai-provider-credential']).toBe('user-key');
    expect(requests[0].body).toEqual({
      provider: 'gemini',
      model: 'gemini-2.0-flash',
      input: 'Extract skills',
      stream: false,
    });
  });

  it('rejects a provider or model without a credential before any request', async () => {
    const { connector, requests } = setup(() => jsonResponse(200, okResult));

    await expect(
      connector.gateway.invoke({
        token: 'token-1',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        input: 'Extract skills',
      }),
    ).rejects.toThrow(/requires your own API key/);
    expect(requests).toHaveLength(0);
  });

  it('rejects a BYOK request missing its model before any request', async () => {
    const { connector, requests } = setup(() => jsonResponse(200, okResult));

    await expect(
      connector.gateway.invoke({
        token: 'token-1',
        provider: 'openai',
        credential: 'user-key',
        input: 'Extract skills',
      }),
    ).rejects.toThrow(TypeError);
    expect(requests).toHaveLength(0);
  });

  it('keeps tokens and credentials out of gateway errors', async () => {
    const { connector } = setup(() =>
      gatewayErrorResponse(
        502,
        'upstream-provider-failed',
        'provider',
        'Key user-key was refused.',
      ),
    );

    const error = (await connector.gateway
      .invoke({
        token: 'token-1',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        credential: 'user-key',
        input: 'x',
      })
      .catch((caught: unknown) => caught)) as AiGatewayError;

    expect(error).toBeInstanceOf(AiGatewayError);
    expect(error.category).toBe('provider');
    expect(error.retryable).toBe(true);
    expect(error.message).not.toContain('user-key');
  });

  it('reports rate limits with retry timing', async () => {
    const { connector } = setup(() =>
      jsonResponse(
        429,
        {
          ok: false,
          code: 'rate-limited',
          category: 'rate-limit',
          message: 'Slow down.',
          status: 429,
          retryable: true,
        },
        { 'retry-after': '12' },
      ),
    );

    const error = (await connector.gateway
      .invoke({ token: 'token-1', input: 'x' })
      .catch((caught: unknown) => caught)) as AiGatewayError;

    expect(error.category).toBe('rate-limit');
    expect(error.retryAfterSeconds).toBe(12);
  });

  it('reports unreachable gateways as network errors', async () => {
    const { connector } = setup(() => {
      throw new TypeError('Failed to fetch');
    });

    const error = await connector.gateway
      .invoke({ token: 'token-1', input: 'x' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiGatewayNetworkError);
    expect((error as AiGatewayNetworkError).reason).toBe('network');
  });

  it('rejects success responses in an unexpected format', async () => {
    const { connector } = setup(() => jsonResponse(200, { output: 42 }));

    await expect(connector.gateway.invoke({ token: 'token-1', input: 'x' })).rejects.toBeInstanceOf(
      AiGatewayNetworkError,
    );
  });

  it('asks ai-config to refresh only for rejected tokens', async () => {
    const { connector } = setup(() =>
      gatewayErrorResponse(401, 'token-invalid', 'authentication', 'Token expired.'),
    );

    const tokenError = await connector.gateway
      .invoke({ token: 'stale', input: 'x' })
      .catch((caught: unknown) => caught);

    expect(connector.shouldRefreshToken(tokenError)).toBe(true);
    expect(connector.shouldRefreshToken(new Error('other'))).toBe(false);
    expect(
      connector.shouldRefreshToken(
        new AiGatewayNetworkError('network', 'Could not reach the gateway.'),
      ),
    ).toBe(false);
  });
});
