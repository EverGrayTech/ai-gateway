/**
 * Public types for the browser client entry point (`@evergraytech/ai-gateway/client`).
 *
 * This module, like everything under `src/client`, may only import gateway contract types and
 * browser-available APIs. It must never import server modules (runtime, providers, config, ...).
 */
import type { AiSuccessResponse } from '../contracts/api.js';

/** Token usage reported by the gateway for a completed execution. */
export type AiUsage = NonNullable<AiSuccessResponse['usage']>;

/** Successful non-streaming `/ai` result. */
export type AiGenerateResult = AiSuccessResponse;

/** Hosted execution: the gateway picks its configured default provider and model. */
export interface HostedExecutionIntent {
  mode: 'hosted';
}

/**
 * Bring-your-own-key execution: the gateway forwards the request to exactly this provider and
 * model, using the given raw provider credential for this request only.
 */
export interface ByokExecutionIntent {
  mode: 'byok';
  provider: string;
  model: string;
  /** Raw provider API key. Sent only in the `X-EG-AI-Provider-Credential` header. */
  credential: string;
}

/** The resolved execution choice for a single request. */
export type AiExecutionIntent = HostedExecutionIntent | ByokExecutionIntent;

export interface AiGenerateRequest {
  intent: AiExecutionIntent;
  input: string;
  maxOutputTokens?: number;
  /** Cancels the request (and, for streams, the read loop). */
  signal?: AbortSignal;
}

/**
 * Minimal key-value storage used to persist the anonymous `clientId`. `window.localStorage`
 * satisfies this interface.
 */
export interface ClientIdStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Debug events emitted through `onDebug`. They never carry tokens, credentials, or request input.
 */
export type AiGatewayDebugEvent =
  | { type: 'auth.request' }
  | { type: 'auth.success'; expiresAt: string }
  | { type: 'auth.reused' }
  | { type: 'auth.invalidated'; reason: 'token-invalid' | 'manual' }
  | {
      type: 'ai.request';
      mode: AiExecutionIntent['mode'];
      stream: boolean;
      provider?: string;
      model?: string;
    }
  | { type: 'ai.response'; status: number; stream: boolean }
  | { type: 'ai.retry'; reason: 'token-invalid' };

export interface AiGatewayClientOptions {
  /** Gateway origin (and optional path prefix), for example `https://ai.example.com`. */
  baseUrl: string;
  /** Identifier of the consuming application, sent to `/auth`. */
  appId: string;
  /**
   * Storage for the persistent `clientId`. Defaults to `localStorage` when it is available and
   * usable, otherwise to in-memory storage (a new `clientId` per page load).
   */
  storage?: ClientIdStorage;
  /** Storage key for the `clientId`. Defaults to `evergray:ai-gateway:client-id`. */
  storageKey?: string;
  /** `fetch` implementation. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Refresh hosted tokens this many milliseconds before they expire. Defaults to 30 000. */
  tokenRefreshMarginMs?: number;
  /** Receives redacted debug events. */
  onDebug?: (event: AiGatewayDebugEvent) => void;
  /** Clock override, mainly for tests. Returns milliseconds since the epoch. */
  now?: () => number;
}
