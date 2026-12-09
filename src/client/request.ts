import { AI_PROVIDER_CREDENTIAL_HEADER, type AiRequestBody } from '../contracts/api.js';
import type { AiExecutionIntent } from './types.js';

export interface BuiltAiRequest {
  headers: Record<string, string>;
  body: AiRequestBody;
  /** Values that must never surface in errors or debug output for this request. */
  secrets: string[];
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/**
 * Rejects intents that would produce a mixed or partial request shape. Messages never include the
 * credential value.
 */
export const assertValidIntent = (intent: AiExecutionIntent): void => {
  if (intent === null || typeof intent !== 'object') {
    throw new TypeError('An execution intent is required.');
  }

  if (intent.mode === 'hosted') {
    const extra = ['provider', 'model', 'credential'].filter((field) => field in intent);
    if (extra.length > 0) {
      throw new TypeError(`A hosted intent must not include ${extra.join(', ')}.`);
    }
    return;
  }

  if (intent.mode === 'byok') {
    const missing = (['provider', 'model', 'credential'] as const).filter(
      (field) => !isNonEmptyString(intent[field]),
    );
    if (missing.length > 0) {
      throw new TypeError(`A BYOK intent requires a non-empty ${missing.join(', ')}.`);
    }
    return;
  }

  throw new TypeError('An execution intent mode must be "hosted" or "byok".');
};

export const assertValidRequest = (intent: AiExecutionIntent, input: unknown): void => {
  assertValidIntent(intent);

  if (typeof input !== 'string') {
    throw new TypeError('input must be a string.');
  }
};

/**
 * Builds exactly one of the two valid `/ai` request shapes:
 * - hosted: bearer token, and no provider, model, or credential header;
 * - BYOK: provider, model, and credential header, and no bearer token.
 */
export const buildAiRequest = (options: {
  intent: AiExecutionIntent;
  input: string;
  stream: boolean;
  maxOutputTokens?: number;
  token?: string;
}): BuiltAiRequest => {
  const { intent, input, stream, maxOutputTokens, token } = options;
  assertValidRequest(intent, input);

  const body: AiRequestBody = { input, stream };
  if (maxOutputTokens !== undefined) {
    body.maxOutputTokens = maxOutputTokens;
  }

  if (intent.mode === 'hosted') {
    if (!token) {
      throw new TypeError('A hosted request requires a bearer token.');
    }

    return {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body,
      secrets: [token],
    };
  }

  return {
    headers: {
      'content-type': 'application/json',
      [AI_PROVIDER_CREDENTIAL_HEADER]: intent.credential,
    },
    body: { provider: intent.provider, model: intent.model, ...body },
    secrets: [intent.credential],
  };
};
