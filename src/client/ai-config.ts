import { readGenerateResult } from './client.js';
/**
 * A ready-made hosted gateway connector for `@evergraytech/ai-config`.
 *
 * ai-config's manager drives the request flow itself: it calls `authenticate` for a token, then
 * `invoke`, and calls `authenticate` again when `shouldRefreshToken` says the token was rejected.
 * This connector supplies those calls from the client's own request, error, and identity code, so
 * apps do not write gateway request code. It does not cache tokens; ai-config owns that.
 *
 * The shapes below mirror ai-config's hosted gateway types structurally, so this package does not
 * depend on ai-config.
 */
import { AiGatewayError } from './errors.js';
import {
  ClientIdentity,
  DEFAULT_CLIENT_ID_STORAGE_KEY,
  resolveDefaultStorage,
} from './identity.js';
import { buildAiRequest } from './request.js';
import {
  type FetchFn,
  invalidPayload,
  joinUrl,
  readErrorResponse,
  readJsonBody,
  send,
} from './transport.js';
import type { AiExecutionIntent, AiUsage, ClientIdStorage } from './types.js';

/** What ai-config passes to `authenticate`. */
export interface AiConfigAuthRequest {
  appId: string;
  clientId: string;
}

/** What `authenticate` returns to ai-config. */
export interface AiConfigAuthResult {
  token: string;
  issuedAt?: string;
  expiresAt?: string;
}

/** What ai-config passes to `invoke`. */
export interface AiConfigInvokeRequest {
  token: string;
  provider?: string;
  model?: string;
  credential?: string;
  input: string;
  stream?: boolean;
}

/** What `invoke` returns to ai-config. */
export interface AiConfigInvokeResult {
  provider: string;
  model: string;
  output: string;
  usage?: AiUsage;
}

/** Matches ai-config's `hostedGateway` manager option. */
export interface AiConfigHostedGateway {
  /** This browser's persistent anonymous client id. */
  readonly clientId: string;
  gateway: {
    authenticate(request: AiConfigAuthRequest): Promise<AiConfigAuthResult>;
    invoke(request: AiConfigInvokeRequest): Promise<AiConfigInvokeResult>;
  };
  /** True only when the gateway rejected the bearer token, so ai-config should re-authenticate. */
  shouldRefreshToken(error: unknown): boolean;
}

export interface AiConfigHostedGatewayOptions {
  /** Gateway origin (and optional path prefix), for example `https://ai.example.com`. */
  baseUrl: string;
  /** Storage for the persistent `clientId`. Defaults to `localStorage`, else memory. */
  storage?: ClientIdStorage;
  /** Storage key for the `clientId`. Defaults to `evergray:ai-gateway:client-id`. */
  storageKey?: string;
  /** `fetch` implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

const hasText = (value: string | undefined): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isAbsoluteUrl = (value: string): boolean => {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
};

/**
 * Turns ai-config's invoke request into exactly one valid gateway request shape. A credential
 * means BYOK; no credential means hosted, where the gateway picks the model.
 */
export const toExecutionIntent = (request: AiConfigInvokeRequest): AiExecutionIntent => {
  if (hasText(request.credential)) {
    return {
      mode: 'byok',
      provider: request.provider ?? '',
      model: request.model ?? '',
      credential: request.credential,
    };
  }

  if (hasText(request.provider) || hasText(request.model)) {
    throw new TypeError(
      'Choosing a provider or model requires your own API key. Hosted requests use the gateway default model.',
    );
  }

  return { mode: 'hosted' };
};

/**
 * Creates the `hostedGateway` option for ai-config's manager. Create it in the browser: the
 * `clientId` is read from (or written to) storage on first access.
 */
export const createAiConfigHostedGateway = (
  options: AiConfigHostedGatewayOptions,
): AiConfigHostedGateway => {
  if (typeof options?.baseUrl !== 'string' || !isAbsoluteUrl(options.baseUrl)) {
    throw new TypeError('baseUrl must be an absolute URL.');
  }

  const { baseUrl } = options;
  const identity = new ClientIdentity(
    options.storage ?? resolveDefaultStorage(),
    options.storageKey ?? DEFAULT_CLIENT_ID_STORAGE_KEY,
  );
  const resolveFetch = (): FetchFn => {
    if (options.fetch) {
      return options.fetch;
    }
    if (typeof globalThis.fetch !== 'function') {
      throw new TypeError('No fetch implementation is available; pass one in the options.');
    }
    // Bound so browsers do not reject the call with "Illegal invocation".
    return globalThis.fetch.bind(globalThis);
  };

  return {
    get clientId() {
      return identity.get();
    },
    gateway: {
      async authenticate({ appId, clientId }) {
        const response = await send(resolveFetch(), joinUrl(baseUrl, '/auth'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ appId, clientId }),
        });

        if (!response.ok) {
          throw await readErrorResponse(response, []);
        }

        const body = (await readJsonBody(response)) as Record<string, unknown> | null;
        if (typeof body?.token !== 'string' || body.token.length === 0) {
          throw invalidPayload(response.status);
        }

        return {
          token: body.token,
          ...(typeof body.issuedAt === 'string' ? { issuedAt: body.issuedAt } : {}),
          ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
        };
      },

      async invoke(request) {
        const intent = toExecutionIntent(request);
        // ai-config expects the complete output, so requests are never streamed here.
        const built = buildAiRequest({
          intent,
          input: request.input,
          stream: false,
          token: intent.mode === 'hosted' ? request.token : undefined,
        });

        const response = await send(resolveFetch(), joinUrl(baseUrl, '/ai'), {
          method: 'POST',
          headers: built.headers,
          body: JSON.stringify(built.body),
        });

        if (!response.ok) {
          throw await readErrorResponse(response, built.secrets);
        }

        return readGenerateResult(await readJsonBody(response), response.status);
      },
    },
    shouldRefreshToken: (error) =>
      error instanceof AiGatewayError && error.gatewayCode === 'token-invalid',
  };
};
