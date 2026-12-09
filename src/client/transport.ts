import {
  type AiGatewayError,
  AiGatewayNetworkError,
  createGatewayError,
  isGatewayErrorBody,
} from './errors.js';

export type FetchFn = typeof fetch;

export const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');

/** Lets one caller stop waiting on a shared promise without cancelling it for others. */
export const abortable = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) {
    return promise;
  }

  if (signal.aborted) {
    return Promise.reject(abortReason(signal));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

const describePageOrigin = (): string => {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return origin && origin !== 'null' ? ` (${origin})` : '';
};

export const networkFailureMessage = (url: string): string =>
  [
    `Could not reach the AI gateway at ${new URL(url).origin}.`,
    `The network may be down, or this page's origin${describePageOrigin()} may be missing`,
    "from the gateway's AI_GATEWAY_ALLOWED_ORIGINS (browsers report CORS rejections as",
    'network errors).',
  ].join(' ');

/** Calls `fetch`, turning transport failures into `AiGatewayNetworkError` and keeping aborts. */
export const send = async (
  fetchFn: FetchFn,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> => {
  if (signal?.aborted) {
    throw abortReason(signal);
  }

  try {
    return await fetchFn(url, signal ? { ...init, signal } : init);
  } catch {
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    // The original error is dropped on purpose: some runtimes echo request details in it.
    throw new AiGatewayNetworkError('network', networkFailureMessage(url));
  }
};

const unexpectedResponse = (status: number, what: string): AiGatewayNetworkError =>
  new AiGatewayNetworkError(
    'unexpected-response',
    `The AI gateway returned ${what} (HTTP ${status}).`,
    status,
  );

const readBodyText = async (response: Response, signal?: AbortSignal): Promise<string> => {
  try {
    return await response.text();
  } catch {
    if (signal?.aborted) {
      throw abortReason(signal);
    }

    throw unexpectedResponse(response.status, 'a response body that could not be read');
  }
};

/** Reads a non-OK response as a typed gateway error, or a network error when it isn't one. */
export const readErrorResponse = async (
  response: Response,
  secrets: readonly (string | undefined)[],
  signal?: AbortSignal,
): Promise<AiGatewayError | AiGatewayNetworkError> => {
  let text: string;
  try {
    text = await readBodyText(response, signal);
  } catch (error) {
    if (error instanceof AiGatewayNetworkError) {
      return error;
    }
    throw error;
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return unexpectedResponse(response.status, 'a non-gateway error response');
  }

  if (!isGatewayErrorBody(body)) {
    return unexpectedResponse(response.status, 'a non-gateway error response');
  }

  return createGatewayError(body, response.status, secrets, response.headers.get('retry-after'));
};

/** Reads an OK response body as JSON. */
export const readJsonBody = async (response: Response, signal?: AbortSignal): Promise<unknown> => {
  const text = await readBodyText(response, signal);

  try {
    return JSON.parse(text);
  } catch {
    throw unexpectedResponse(response.status, 'a response that is not valid JSON');
  }
};

export const invalidPayload = (status: number): AiGatewayNetworkError =>
  unexpectedResponse(status, 'a response in an unexpected format');

export const joinUrl = (baseUrl: string, path: string): string =>
  `${baseUrl.replace(/\/+$/, '')}${path}`;
