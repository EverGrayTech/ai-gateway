import type { AuthRequestBody } from '../contracts/api.js';
import type { ClientIdentity } from './identity.js';
import {
  type FetchFn,
  abortable,
  invalidPayload,
  joinUrl,
  readErrorResponse,
  readJsonBody,
  send,
} from './transport.js';
import type { AiGatewayDebugEvent } from './types.js';

export const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 30_000;

export interface TokenManagerOptions {
  baseUrl: string;
  appId: string;
  identity: ClientIdentity;
  fetchFn: () => FetchFn;
  refreshMarginMs: number;
  now: () => number;
  debug: (event: AiGatewayDebugEvent) => void;
}

interface CachedToken {
  token: string;
  /** Local clock time after which the token is refreshed before use. */
  refreshAtMs: number;
}

/**
 * Issues and caches hosted bearer tokens. The token lives only in this private field: it is never
 * persisted, logged, or included in errors or debug events.
 */
export class TokenManager {
  readonly #options: TokenManagerOptions;
  #cached?: CachedToken;
  #inflight?: Promise<CachedToken>;

  public constructor(options: TokenManagerOptions) {
    this.#options = options;
  }

  /** Returns a usable token, sharing one `/auth` request among concurrent callers. */
  public async getToken(signal?: AbortSignal): Promise<string> {
    const cached = this.#cached;
    if (cached && this.#options.now() < cached.refreshAtMs) {
      this.#options.debug({ type: 'auth.reused' });
      return cached.token;
    }

    if (!this.#inflight) {
      this.#inflight = this.#issue().finally(() => {
        this.#inflight = undefined;
      });
    }

    return (await abortable(this.#inflight, signal)).token;
  }

  /** Drops the cached token so the next call requests a new one. */
  public invalidate(reason: 'token-invalid' | 'manual'): void {
    this.#cached = undefined;
    this.#options.debug({ type: 'auth.invalidated', reason });
  }

  async #issue(): Promise<CachedToken> {
    const { appId, baseUrl, debug, identity, now, refreshMarginMs } = this.#options;
    const requestBody: AuthRequestBody = { appId, clientId: identity.get() };
    const startedAtMs = now();

    debug({ type: 'auth.request' });
    const response = await send(this.#options.fetchFn(), joinUrl(baseUrl, '/auth'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      throw await readErrorResponse(response, []);
    }

    const body = (await readJsonBody(response)) as Record<string, unknown> | null;
    const token = body?.token;
    const expiresAtMs =
      typeof body?.expiresAt === 'string' ? Date.parse(body.expiresAt) : Number.NaN;
    const issuedAtMs = typeof body?.issuedAt === 'string' ? Date.parse(body.issuedAt) : Number.NaN;

    if (typeof token !== 'string' || token.length === 0 || Number.isNaN(expiresAtMs)) {
      throw invalidPayload(response.status);
    }

    // Measure the lifetime on the server's clock and apply it to the local clock, so clock skew
    // between browser and gateway cannot make a token look valid when it is not.
    const lifetimeMs = Number.isNaN(issuedAtMs)
      ? expiresAtMs - Date.now()
      : expiresAtMs - issuedAtMs;
    const marginMs = Math.min(refreshMarginMs, Math.max(lifetimeMs, 0) / 2);
    const cached: CachedToken = { token, refreshAtMs: startedAtMs + lifetimeMs - marginMs };

    this.#cached = cached;
    debug({ type: 'auth.success', expiresAt: new Date(expiresAtMs).toISOString() });
    return cached;
  }
}
