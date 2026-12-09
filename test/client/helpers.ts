export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
}

export type FakeHandler = (request: RecordedRequest) => Response | Promise<Response>;

/** A `fetch` stand-in that records requests and answers through a handler. */
export const createFakeFetch = (handler: FakeHandler) => {
  const requests: RecordedRequest[] = [];

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init?.signal ?? undefined,
    };
    requests.push(request);
    return handler(request);
  }) as typeof fetch;

  return { fetchFn, requests };
};

export const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

export const authResponse = (token: string, issuedAtMs: number, lifetimeSeconds = 300) =>
  jsonResponse(200, {
    token,
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(issuedAtMs + lifetimeSeconds * 1000).toISOString(),
  });

export const gatewayErrorResponse = (
  status: number,
  code: string,
  category: string,
  message = 'failed',
  details?: Record<string, unknown>,
) =>
  jsonResponse(status, {
    ok: false,
    code,
    category,
    message,
    status,
    retryable: status === 429 || status === 502,
    requestId: 'req-1',
    details,
  });

/** An SSE response whose body is produced from the given raw text chunks. */
export const sseResponse = (chunks: readonly string[]) => {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
};

export const createMemoryStore = () => {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
};
