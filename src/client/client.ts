import {
  AiGatewayError,
  AiGatewayNetworkError,
  createGatewayError,
  isGatewayErrorBody,
} from './errors.js';
import {
  ClientIdentity,
  DEFAULT_CLIENT_ID_STORAGE_KEY,
  resolveDefaultStorage,
} from './identity.js';
import { assertValidRequest, buildAiRequest } from './request.js';
import { type ServerSentEvent, ServerSentEventParser } from './sse.js';
import { DEFAULT_TOKEN_REFRESH_MARGIN_MS, TokenManager } from './token.js';
import {
  type FetchFn,
  abortReason,
  invalidPayload,
  joinUrl,
  readErrorResponse,
  readJsonBody,
  send,
} from './transport.js';
import type {
  AiGatewayClientOptions,
  AiGatewayDebugEvent,
  AiGenerateRequest,
  AiGenerateResult,
  AiUsage,
} from './types.js';

/** Text deltas from a streaming `/ai` call. It can be iterated once. */
export interface AiGatewayStream extends AsyncIterable<string> {
  /** Usage reported by the gateway, available once iteration completes, if the gateway sent it. */
  readonly usage: AiUsage | undefined;
}

export interface AiGatewayClient {
  readonly appId: string;
  /** The persistent anonymous client identifier sent to `/auth`. */
  getClientId(): string;
  /** Runs a non-streaming request and resolves with the complete output. */
  generate(request: AiGenerateRequest): Promise<AiGenerateResult>;
  /**
   * Starts a streaming request. Resolves once the gateway accepts it (gateway errors reject here),
   * then yields text deltas. Abort with `request.signal`, or stop iterating.
   */
  stream(request: AiGenerateRequest): Promise<AiGatewayStream>;
  /** Drops the cached hosted token so the next hosted call requests a new one. */
  invalidateToken(): void;
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'totalTokens'] as const;

const readUsage = (value: unknown): AiUsage | undefined => {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }

  const usage: AiUsage = {};
  for (const field of USAGE_FIELDS) {
    const count = (value as Record<string, unknown>)[field];
    if (typeof count === 'number' && Number.isFinite(count)) {
      usage[field] = count;
    }
  }
  return usage;
};

export const readGenerateResult = (value: unknown, status: number): AiGenerateResult => {
  const body = value as Record<string, unknown> | null;
  if (
    typeof body?.provider !== 'string' ||
    typeof body.model !== 'string' ||
    typeof body.output !== 'string'
  ) {
    throw invalidPayload(status);
  }

  const usage = readUsage(body.usage);
  return {
    provider: body.provider,
    model: body.model,
    output: body.output,
    ...(usage ? { usage } : {}),
  };
};

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

class GatewayEventStream implements AiGatewayStream {
  readonly #body: ReadableStream<Uint8Array>;
  readonly #signal?: AbortSignal;
  readonly #secrets: readonly string[];
  #usage?: AiUsage;
  #consumed = false;

  public constructor(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal | undefined,
    secrets: readonly string[],
  ) {
    this.#body = body;
    this.#signal = signal;
    this.#secrets = secrets;
  }

  public get usage(): AiUsage | undefined {
    return this.#usage;
  }

  public [Symbol.asyncIterator](): AsyncIterator<string> {
    if (this.#consumed) {
      throw new TypeError('An AI gateway stream can only be iterated once.');
    }
    this.#consumed = true;
    return this.#iterate();
  }

  /** Returns the text delta of an event, or undefined for control events. */
  #handleEvent(event: ServerSentEvent): string | undefined {
    if (event.event === undefined || event.event === 'message') {
      return event.data;
    }

    if (event.event === 'usage') {
      this.#usage = readUsage(parseJson(event.data)) ?? this.#usage;
      return undefined;
    }

    if (event.event === 'error') {
      const body = parseJson(event.data);
      if (isGatewayErrorBody(body)) {
        throw createGatewayError(body, body.status, this.#secrets);
      }
      throw new AiGatewayNetworkError(
        'stream-interrupted',
        'The AI gateway stream reported an error.',
      );
    }

    return undefined;
  }

  async *#iterate(): AsyncGenerator<string> {
    const signal = this.#signal;
    const reader = this.#body.getReader();
    const parser = new ServerSentEventParser();
    const cancel = () => {
      reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let finished = false;

    try {
      while (true) {
        if (signal?.aborted) {
          throw abortReason(signal);
        }

        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          if (signal?.aborted) {
            throw abortReason(signal);
          }
          throw new AiGatewayNetworkError(
            'stream-interrupted',
            'The AI gateway stream was interrupted before it completed.',
          );
        }

        if (chunk.done) {
          if (signal?.aborted) {
            throw abortReason(signal);
          }
          finished = true;
          break;
        }

        for (const event of parser.push(chunk.value)) {
          const delta = this.#handleEvent(event);
          if (delta) {
            yield delta;
          }
        }
      }

      for (const event of parser.flush()) {
        const delta = this.#handleEvent(event);
        if (delta) {
          yield delta;
        }
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (!finished) {
        cancel();
      }
    }
  }
}

const isAbsoluteUrl = (value: string): boolean => {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
};

class GatewayClient implements AiGatewayClient {
  readonly appId: string;
  readonly #baseUrl: string;
  readonly #identity: ClientIdentity;
  readonly #tokens: TokenManager;
  readonly #fetch?: FetchFn;
  readonly #debug: (event: AiGatewayDebugEvent) => void;

  public constructor(options: AiGatewayClientOptions) {
    if (typeof options?.baseUrl !== 'string' || !isAbsoluteUrl(options.baseUrl)) {
      throw new TypeError('baseUrl must be an absolute URL.');
    }
    if (typeof options.appId !== 'string' || options.appId.trim().length === 0) {
      throw new TypeError('appId is required.');
    }

    this.appId = options.appId.trim();
    this.#baseUrl = options.baseUrl;
    this.#fetch = options.fetch;
    const onDebug = options.onDebug;
    this.#debug = (event) => {
      try {
        onDebug?.(event);
      } catch {
        // A failing debug hook must not break requests.
      }
    };
    this.#identity = new ClientIdentity(
      options.storage ?? resolveDefaultStorage(),
      options.storageKey ?? DEFAULT_CLIENT_ID_STORAGE_KEY,
    );
    this.#tokens = new TokenManager({
      baseUrl: this.#baseUrl,
      appId: this.appId,
      identity: this.#identity,
      fetchFn: () => this.#resolveFetch(),
      refreshMarginMs: options.tokenRefreshMarginMs ?? DEFAULT_TOKEN_REFRESH_MARGIN_MS,
      now: options.now ?? Date.now,
      debug: this.#debug,
    });
  }

  public getClientId(): string {
    return this.#identity.get();
  }

  public invalidateToken(): void {
    this.#tokens.invalidate('manual');
  }

  public async generate(request: AiGenerateRequest): Promise<AiGenerateResult> {
    const { response } = await this.#execute(request, false);
    return readGenerateResult(await readJsonBody(response, request.signal), response.status);
  }

  public async stream(request: AiGenerateRequest): Promise<AiGatewayStream> {
    const { response, secrets } = await this.#execute(request, true);
    const contentType = response.headers.get('content-type') ?? '';

    if (!response.body || !contentType.includes('text/event-stream')) {
      response.body?.cancel().catch(() => undefined);
      throw invalidPayload(response.status);
    }

    return new GatewayEventStream(response.body, request.signal, secrets);
  }

  #resolveFetch(): FetchFn {
    if (this.#fetch) {
      return this.#fetch;
    }
    if (typeof globalThis.fetch !== 'function') {
      throw new TypeError('No fetch implementation is available; pass one in the options.');
    }
    // Bound so browsers do not reject the call with "Illegal invocation".
    return globalThis.fetch.bind(globalThis);
  }

  async #execute(
    request: AiGenerateRequest,
    stream: boolean,
  ): Promise<{ response: Response; secrets: string[] }> {
    const { intent, input, maxOutputTokens, signal } = request;
    // Validate before any network work, so a bad intent never triggers /auth.
    assertValidRequest(intent, input);

    for (let attempt = 0; ; attempt += 1) {
      const token = intent.mode === 'hosted' ? await this.#tokens.getToken(signal) : undefined;
      const built = buildAiRequest({ intent, input, stream, maxOutputTokens, token });

      this.#debug({
        type: 'ai.request',
        mode: intent.mode,
        stream,
        ...(intent.mode === 'byok' ? { provider: intent.provider, model: intent.model } : {}),
      });
      const response = await send(
        this.#resolveFetch(),
        joinUrl(this.#baseUrl, '/ai'),
        { method: 'POST', headers: built.headers, body: JSON.stringify(built.body) },
        signal,
      );
      this.#debug({ type: 'ai.response', status: response.status, stream });

      if (response.ok) {
        return { response, secrets: built.secrets };
      }

      const error = await readErrorResponse(response, built.secrets, signal);
      const canRetry =
        intent.mode === 'hosted' &&
        attempt === 0 &&
        error instanceof AiGatewayError &&
        error.gatewayCode === 'token-invalid';

      if (!canRetry) {
        throw error;
      }

      this.#tokens.invalidate('token-invalid');
      this.#debug({ type: 'ai.retry', reason: 'token-invalid' });
    }
  }
}

/** Creates a gateway client. One client per app and gateway is enough; it is safe to share. */
export const createAiGatewayClient = (options: AiGatewayClientOptions): AiGatewayClient =>
  new GatewayClient(options);
