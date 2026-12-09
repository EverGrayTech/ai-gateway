import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiGatewayError,
  AiGatewayNetworkError,
  createAiGatewayClient,
} from '../../src/client/index.js';
import type { AiGatewayClientOptions, AiGatewayDebugEvent } from '../../src/client/index.js';
import {
  type FakeHandler,
  type RecordedRequest,
  authResponse,
  createFakeFetch,
  createMemoryStore,
  gatewayErrorResponse,
  jsonResponse,
  sseResponse,
} from './helpers.js';

const BYOK = {
  mode: 'byok',
  provider: 'openai',
  model: 'gpt-4o-mini',
  credential: 'sk-user-credential',
} as const;

const okResult = {
  provider: 'openrouter',
  model: 'openai/gpt-4o-mini',
  output: 'hi there',
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
};

const setup = (aiHandler: FakeHandler, options: Partial<AiGatewayClientOptions> = {}) => {
  let issued = 0;
  const { fetchFn, requests } = createFakeFetch((request) => {
    if (request.url.endsWith('/auth')) {
      issued += 1;
      return authResponse(`token-${issued}`, Date.now());
    }
    return aiHandler(request);
  });
  const events: AiGatewayDebugEvent[] = [];
  const client = createAiGatewayClient({
    baseUrl: 'https://gateway.test',
    appId: 'plot-your-path',
    fetch: fetchFn,
    storage: createMemoryStore(),
    onDebug: (event) => events.push(event),
    ...options,
  });
  const aiRequests = () => requests.filter((request) => request.url.endsWith('/ai'));
  return { client, events, requests, aiRequests };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('gateway client: construction', () => {
  it('validates options', () => {
    expect(() => createAiGatewayClient({ baseUrl: '/relative', appId: 'app' })).toThrow(/baseUrl/);
    expect(() => createAiGatewayClient({ baseUrl: 'https://g.test', appId: ' ' })).toThrow(/appId/);
  });

  it('exposes a persistent clientId', () => {
    const storage = createMemoryStore();
    const first = createAiGatewayClient({ baseUrl: 'https://g.test', appId: 'app', storage });
    const second = createAiGatewayClient({ baseUrl: 'https://g.test', appId: 'app', storage });

    expect(first.getClientId()).toBe(second.getClientId());
    expect(first.appId).toBe('app');
  });

  it('uses the global fetch by default and explains when none exists', async () => {
    const fake = createFakeFetch(() => jsonResponse(200, okResult));
    vi.stubGlobal('fetch', fake.fetchFn);
    const client = createAiGatewayClient({
      baseUrl: 'https://g.test',
      appId: 'app',
      storage: createMemoryStore(),
    });
    await expect(client.generate({ intent: BYOK, input: 'x' })).resolves.toMatchObject({
      output: 'hi there',
    });

    vi.stubGlobal('fetch', undefined);
    await expect(client.generate({ intent: BYOK, input: 'x' })).rejects.toThrow(/No fetch/);
  });
});

describe('gateway client: generate', () => {
  it('runs hosted requests with a bearer token from /auth', async () => {
    const { client, requests, aiRequests } = setup(() => jsonResponse(200, okResult));

    await expect(client.generate({ intent: { mode: 'hosted' }, input: 'hello' })).resolves.toEqual(
      okResult,
    );
    await client.generate({ intent: { mode: 'hosted' }, input: 'again' });

    expect(requests.map((request) => request.url)).toEqual([
      'https://gateway.test/auth',
      'https://gateway.test/ai',
      'https://gateway.test/ai',
    ]);
    const [first] = aiRequests();
    expect(first.headers.authorization).toBe('Bearer token-1');
    expect(first.headers['x-eg-ai-provider-credential']).toBeUndefined();
    expect(first.body).toEqual({ input: 'hello', stream: false });
  });

  it('runs BYOK requests without calling /auth', async () => {
    const { client, requests } = setup(() => jsonResponse(200, { ...okResult, usage: undefined }));

    const result = await client.generate({ intent: BYOK, input: 'hello', maxOutputTokens: 32 });

    expect(result).toEqual({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      output: 'hi there',
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].headers.authorization).toBeUndefined();
    expect(requests[0].headers['x-eg-ai-provider-credential']).toBe('sk-user-credential');
    expect(requests[0].body).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      input: 'hello',
      stream: false,
      maxOutputTokens: 32,
    });
  });

  it('rejects mixed intents before any network call', async () => {
    const { client, requests } = setup(() => jsonResponse(200, okResult));

    await expect(
      client.generate({
        intent: { mode: 'hosted', provider: 'openai' } as never,
        input: 'x',
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(requests).toHaveLength(0);
  });

  it('refreshes the token once and retries on token-invalid', async () => {
    let calls = 0;
    const { client, aiRequests, events } = setup(() => {
      calls += 1;
      return calls === 1
        ? gatewayErrorResponse(401, 'token-invalid', 'authentication')
        : jsonResponse(200, okResult);
    });

    await expect(client.generate({ intent: { mode: 'hosted' }, input: 'x' })).resolves.toEqual(
      okResult,
    );
    expect(aiRequests().map((request) => request.headers.authorization)).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ]);
    expect(events.some((event) => event.type === 'ai.retry')).toBe(true);
  });

  it('does not retry token-invalid more than once', async () => {
    const { client, aiRequests } = setup(() =>
      gatewayErrorResponse(401, 'token-invalid', 'authentication'),
    );

    await expect(client.generate({ intent: { mode: 'hosted' }, input: 'x' })).rejects.toMatchObject(
      {
        code: 'token-invalid',
      },
    );
    expect(aiRequests()).toHaveLength(2);
  });

  it('invalidateToken forces a new /auth request', async () => {
    const { client, requests } = setup(() => jsonResponse(200, okResult));

    await client.generate({ intent: { mode: 'hosted' }, input: 'x' });
    client.invalidateToken();
    await client.generate({ intent: { mode: 'hosted' }, input: 'x' });

    expect(requests.filter((request) => request.url.endsWith('/auth'))).toHaveLength(2);
  });

  it('rejects malformed success payloads', async () => {
    const { client } = setup(() => jsonResponse(200, { output: 5 }));

    await expect(client.generate({ intent: BYOK, input: 'x' })).rejects.toMatchObject({
      reason: 'unexpected-response',
    });
  });

  it('aborts before sending and while waiting for a response', async () => {
    const controller = new AbortController();
    controller.abort();
    const { client, requests } = setup(() => jsonResponse(200, okResult));

    await expect(
      client.generate({ intent: BYOK, input: 'x', signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(requests).toHaveLength(0);

    const pending = new AbortController();
    const slow = setup(
      (request: RecordedRequest) =>
        new Promise<Response>((_, reject) => {
          request.signal?.addEventListener('abort', () => reject(new TypeError('aborted')));
        }),
    );
    const result = slow.client.generate({ intent: BYOK, input: 'x', signal: pending.signal });
    pending.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('gateway client: stream', () => {
  it('yields text deltas and exposes usage when the gateway sends it', async () => {
    const { client, aiRequests } = setup(() =>
      sseResponse([
        'event: message\ndata: Hel',
        'lo\n\nevent: message\ndata: line one\ndata: line two\n\n',
        ': comment\n\nevent: usage\ndata: {"inputTokens":1,"outputTokens":4}\n\n',
      ]),
    );

    const stream = await client.stream({ intent: { mode: 'hosted' }, input: 'x' });
    const deltas: string[] = [];
    for await (const delta of stream) {
      deltas.push(delta);
    }

    expect(deltas).toEqual(['Hello', 'line one\nline two']);
    expect(stream.usage).toEqual({ inputTokens: 1, outputTokens: 4 });
    expect(aiRequests()[0].body).toEqual({ input: 'x', stream: true });
  });

  it('leaves usage undefined when the gateway does not send it', async () => {
    const { client } = setup(() => sseResponse(['data: only\n\n']));

    const stream = await client.stream({ intent: BYOK, input: 'x' });
    const deltas: string[] = [];
    for await (const delta of stream) {
      deltas.push(delta);
    }

    expect(deltas).toEqual(['only']);
    expect(stream.usage).toBeUndefined();
    expect(() => stream[Symbol.asyncIterator]()).toThrow(/only be iterated once/);
  });

  it('rejects at start for gateway errors', async () => {
    const { client } = setup(() => gatewayErrorResponse(403, 'policy-rejected', 'policy'));

    await expect(client.stream({ intent: BYOK, input: 'x' })).rejects.toBeInstanceOf(
      AiGatewayError,
    );
  });

  it('rejects non-stream success responses', async () => {
    const { client } = setup(() => jsonResponse(200, okResult));

    await expect(client.stream({ intent: BYOK, input: 'x' })).rejects.toMatchObject({
      reason: 'unexpected-response',
    });
  });

  it('surfaces in-stream gateway error events as typed errors', async () => {
    const { client } = setup(() =>
      sseResponse([
        'data: partial\n\n',
        `event: error\ndata: ${JSON.stringify({
          ok: false,
          code: 'upstream-provider-failed',
          category: 'provider',
          message: 'upstream failed for sk-user-credential',
          status: 502,
          retryable: true,
          requestId: 'r',
        })}\n\n`,
      ]),
    );

    const stream = await client.stream({ intent: BYOK, input: 'x' });
    const deltas: string[] = [];
    const error = await (async () => {
      for await (const delta of stream) {
        deltas.push(delta);
      }
    })().catch((caught: unknown) => caught);

    expect(deltas).toEqual(['partial']);
    expect(error).toBeInstanceOf(AiGatewayError);
    expect((error as AiGatewayError).message).not.toContain('sk-user-credential');
  });

  it('treats unstructured error events as interruptions', async () => {
    const { client } = setup(() => sseResponse(['event: error\ndata: boom\n\n']));
    const stream = await client.stream({ intent: BYOK, input: 'x' });

    await expect(
      (async () => {
        for await (const _ of stream) {
          // drain
        }
      })(),
    ).rejects.toMatchObject({ reason: 'stream-interrupted' });
  });

  it('reports a broken connection as stream-interrupted', async () => {
    let sent = false;
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(new TextEncoder().encode('data: a\n\n'));
                return;
              }
              controller.error(new TypeError('network'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    const stream = await client.stream({ intent: BYOK, input: 'x' });
    const error = await (async () => {
      for await (const _ of stream) {
        // drain
      }
    })().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiGatewayNetworkError);
    expect(error).toMatchObject({ reason: 'stream-interrupted' });
  });

  it('cancels the stream when aborted mid-iteration', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(new TextEncoder().encode('data: first\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    const stream = await client.stream({ intent: BYOK, input: 'x', signal: controller.signal });
    const deltas: string[] = [];
    const error = await (async () => {
      for await (const delta of stream) {
        deltas.push(delta);
        controller.abort();
      }
    })().catch((caught: unknown) => caught);

    expect(deltas).toEqual(['first']);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
  });

  it('cancels the stream when a pending read is aborted', async () => {
    let cancelled = false;
    const controller = new AbortController();
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    const stream = await client.stream({ intent: BYOK, input: 'x', signal: controller.signal });
    const iteration = (async () => {
      for await (const _ of stream) {
        // wait
      }
    })();
    setTimeout(() => controller.abort(), 0);

    await expect(iteration).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
  });

  it('cancels the stream when the consumer stops early', async () => {
    let cancelled = false;
    const { client } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(streamController) {
              streamController.enqueue(new TextEncoder().encode('data: a\n\ndata: b\n\n'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );

    const stream = await client.stream({ intent: BYOK, input: 'x' });
    for await (const delta of stream) {
      expect(delta).toBe('a');
      break;
    }

    expect(cancelled).toBe(true);
  });
});
