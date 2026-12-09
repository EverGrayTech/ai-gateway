import { describe, expect, it } from 'vitest';
import {
  type AiGatewayDebugEvent,
  AiGatewayError,
  AiGatewayNetworkError,
  createAiConfigHostedGateway,
  createAiGatewayClient,
} from '../../src/client/index.js';
import {
  type ConsoleLike,
  NoopTelemetry,
  type ProviderExecutorPort,
  createLogger,
  createServerlessHandler,
  loadGatewayConfig,
} from '../../src/index.js';
import { createMemoryStore } from '../client/helpers.js';

const PAGE_ORIGIN = 'http://localhost:3000';
const BYOK_CREDENTIAL = 'sk-byok-integration-secret';

type ExecuteInput = Parameters<ProviderExecutorPort['execute']>[0] & {
  credentialsOverride?: { apiKey: string };
};

/** Records what the gateway asked the provider to do and answers with multi-line output. */
const createRecordingExecutor = () => {
  const calls: ExecuteInput[] = [];
  const executor: ProviderExecutorPort = {
    async execute(input) {
      calls.push(input as ExecuteInput);
      const output = `answer from ${input.provider}/${input.model}\nsecond line`;
      return {
        output,
        usage: { inputTokens: 2, outputTokens: 6, totalTokens: 8 },
        stream: input.stream
          ? (async function* () {
              yield { event: 'message', data: `answer from ${input.provider}` };
              yield { event: 'message', data: '\nsecond line' };
            })()
          : undefined,
      };
    },
  };
  return { calls, executor };
};

/**
 * Bridges the client's fetch calls to the in-process serverless handler, enforcing CORS the way
 * a browser does: a response without a matching allow-origin header becomes an opaque TypeError.
 */
const createBrowserLikeFetch = (
  handler: ReturnType<typeof createServerlessHandler>,
  pageOrigin = PAGE_ORIGIN,
) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set('origin', pageOrigin);
    const response = await handler(request);
    if (response.headers.get('access-control-allow-origin') !== pageOrigin) {
      throw new TypeError('Failed to fetch');
    }
    return response;
  }) as typeof fetch;

const createGateway = (overrides: Record<string, string> = {}) => {
  const logs: string[] = [];
  const sink: ConsoleLike = {
    log: (message) => logs.push(message),
    warn: (message) => logs.push(message),
    error: (message) => logs.push(message),
  };
  const telemetry = new NoopTelemetry();
  const { calls, executor } = createRecordingExecutor();
  const handler = createServerlessHandler({
    config: loadGatewayConfig({
      NODE_ENV: 'test',
      AI_GATEWAY_SIGNING_SECRET: 'integration-secret',
      AI_GATEWAY_ALLOWED_ORIGINS: PAGE_ORIGIN,
      ...overrides,
    }),
    logger: createLogger(sink),
    telemetry,
    providerExecutor: executor,
  });
  return { calls, handler, logs, telemetry };
};

const createClient = (
  handler: ReturnType<typeof createServerlessHandler>,
  events: AiGatewayDebugEvent[] = [],
  pageOrigin = PAGE_ORIGIN,
) =>
  createAiGatewayClient({
    baseUrl: 'https://gateway.test',
    appId: 'plot-your-path',
    fetch: createBrowserLikeFetch(handler, pageOrigin),
    storage: createMemoryStore(),
    onDebug: (event) => events.push(event),
  });

const collect = async (stream: AsyncIterable<string>): Promise<string> => {
  let text = '';
  for await (const delta of stream) {
    text += delta;
  }
  return text;
};

describe('integration: browser client against the gateway runtime', () => {
  it('runs hosted requests through /auth and the hosted default provider', async () => {
    const { calls, handler } = createGateway();
    const client = createClient(handler);

    const result = await client.generate({ intent: { mode: 'hosted' }, input: 'hello' });

    expect(result.provider).toBe('openrouter');
    expect(result.model).toBe('openai/gpt-4o-mini');
    expect(result.output).toBe('answer from openrouter/openai/gpt-4o-mini\nsecond line');
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 6, totalTokens: 8 });
    expect(calls[0].credentialsOverride).toBeUndefined();
  });

  it('runs BYOK requests with the exact provider, model, and request-scoped credential', async () => {
    const { calls, handler } = createGateway();
    const client = createClient(handler);

    const result = await client.generate({
      intent: {
        mode: 'byok',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        credential: BYOK_CREDENTIAL,
      },
      input: 'hello',
      maxOutputTokens: 50,
    });

    expect(result).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    expect(calls[0]).toMatchObject({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      maxOutputTokens: 50,
      credentialsOverride: { apiKey: BYOK_CREDENTIAL },
    });
  });

  it('streams text deltas, preserving newlines in model output', async () => {
    const { handler } = createGateway();
    const client = createClient(handler);

    const hosted = await client.stream({ intent: { mode: 'hosted' }, input: 'hello' });
    const byok = await client.stream({
      intent: {
        mode: 'byok',
        provider: 'openai',
        model: 'gpt-4o-mini',
        credential: BYOK_CREDENTIAL,
      },
      input: 'hello',
    });

    expect(await collect(hosted)).toBe('answer from openrouter\nsecond line');
    expect(await collect(byok)).toBe('answer from openai\nsecond line');
  });

  it('maps gateway rejections to typed errors with stable codes', async () => {
    const { handler } = createGateway();
    const client = createClient(handler);

    const unsupported = await client
      .generate({
        intent: {
          mode: 'byok',
          provider: 'not-a-provider',
          model: 'x',
          credential: BYOK_CREDENTIAL,
        },
        input: 'hello',
      })
      .catch((caught: unknown) => caught);

    expect(unsupported).toBeInstanceOf(AiGatewayError);
    expect(unsupported).toMatchObject({ code: 'request-invalid', status: 400 });
    expect(JSON.stringify(unsupported)).not.toContain(BYOK_CREDENTIAL);
  });

  it('surfaces rate limits with retry-after details', async () => {
    const { handler } = createGateway({ AI_GATEWAY_RATE_LIMITER: 'external' });
    const client = createClient(handler);
    const byok = {
      mode: 'byok',
      provider: 'openai',
      model: 'gpt-4o-mini',
      credential: BYOK_CREDENTIAL,
    } as const;

    let error: unknown;
    for (let attempt = 0; attempt < 40 && !error; attempt += 1) {
      error = await client.generate({ intent: byok, input: 'x' }).then(
        () => undefined,
        (caught: unknown) => caught,
      );
    }

    expect(error).toBeInstanceOf(AiGatewayError);
    expect(error).toMatchObject({ code: 'rate-limited', status: 429, retryable: true });
    expect((error as AiGatewayError).retryAfterSeconds).toBeGreaterThan(0);
  });

  it('recovers from a token the gateway no longer accepts', async () => {
    const first = createGateway();
    const rotated = createGateway({ AI_GATEWAY_SIGNING_SECRET: 'rotated-secret' });
    let target = first.handler;
    const events: AiGatewayDebugEvent[] = [];
    const client = createAiGatewayClient({
      baseUrl: 'https://gateway.test',
      appId: 'plot-your-path',
      fetch: (input, init) => createBrowserLikeFetch(target)(input, init),
      storage: createMemoryStore(),
      onDebug: (event) => events.push(event),
    });

    await client.generate({ intent: { mode: 'hosted' }, input: 'x' });
    target = rotated.handler;
    await expect(
      client.generate({ intent: { mode: 'hosted' }, input: 'x' }),
    ).resolves.toMatchObject({
      provider: 'openrouter',
    });
    expect(events.filter((event) => event.type === 'ai.retry')).toHaveLength(1);
  });

  it('reports a page origin missing from AI_GATEWAY_ALLOWED_ORIGINS as a network error', async () => {
    const { handler } = createGateway();
    const client = createClient(handler, [], 'https://plot.evergraytech.com');

    const error = await client
      .generate({ intent: { mode: 'hosted' }, input: 'x' })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiGatewayNetworkError);
    expect(error).toMatchObject({ reason: 'network' });
    expect((error as Error).message).toContain('AI_GATEWAY_ALLOWED_ORIGINS');
  });

  it('keeps credentials and tokens out of errors, debug events, logs, telemetry, and storage', async () => {
    const { handler, logs, telemetry } = createGateway();
    const events: AiGatewayDebugEvent[] = [];
    const storage = createMemoryStore();
    const tokens: string[] = [];
    const client = createAiGatewayClient({
      baseUrl: 'https://gateway.test',
      appId: 'plot-your-path',
      storage,
      onDebug: (event) => events.push(event),
      fetch: async (input, init) => {
        const response = await createBrowserLikeFetch(handler)(input, init);
        if (String(input).endsWith('/auth')) {
          tokens.push(((await response.clone().json()) as { token: string }).token);
        }
        return response;
      },
    });

    await client.generate({ intent: { mode: 'hosted' }, input: 'x' });
    await collect(
      await client.stream({
        intent: {
          mode: 'byok',
          provider: 'openai',
          model: 'gpt-4o-mini',
          credential: BYOK_CREDENTIAL,
        },
        input: 'x',
      }),
    );
    const failure = await client
      .generate({
        intent: { mode: 'byok', provider: 'openai', model: '', credential: BYOK_CREDENTIAL },
        input: 'x',
      })
      .catch((caught: unknown) => caught);
    const gatewayFailure = await client
      .generate({
        intent: { mode: 'byok', provider: 'nope', model: 'm', credential: BYOK_CREDENTIAL },
        input: 'x',
      })
      .catch((caught: unknown) => caught);

    const surfaces = JSON.stringify({
      failure: String(failure),
      gatewayFailure,
      gatewayFailureText: String(gatewayFailure),
      events,
      logs,
      telemetry: await telemetry.flush(),
      storage: [...storage.values.entries()],
      client,
    });

    expect(tokens).toHaveLength(1);
    expect(surfaces).not.toContain(BYOK_CREDENTIAL);
    expect(surfaces).not.toContain(tokens[0]);
  });

  it('runs ai-config connector requests in shapes the gateway accepts', async () => {
    const { calls, handler } = createGateway();
    const connector = createAiConfigHostedGateway({
      baseUrl: 'https://gateway.test',
      fetch: createBrowserLikeFetch(handler),
      storage: createMemoryStore(),
    });

    // ai-config authenticates first in both modes, then invokes with the token.
    const { token } = await connector.gateway.authenticate({
      appId: 'plot-your-path',
      clientId: connector.clientId,
    });
    const hosted = await connector.gateway.invoke({ token, input: 'hello' });
    const byok = await connector.gateway.invoke({
      token,
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      credential: BYOK_CREDENTIAL,
      input: 'hello',
    });

    expect(hosted.provider).toBe('openrouter');
    expect(byok).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    expect(calls[0].credentialsOverride).toBeUndefined();
    expect(calls[1].credentialsOverride).toEqual({ apiKey: BYOK_CREDENTIAL });

    const rejected = await connector.gateway
      .invoke({ token: 'not-a-real-token', input: 'hello' })
      .catch((caught: unknown) => caught);
    expect(connector.shouldRefreshToken(rejected)).toBe(true);
  });
});
