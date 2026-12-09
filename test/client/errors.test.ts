import { describe, expect, it } from 'vitest';
import {
  AiGatewayError,
  AiGatewayNetworkError,
  createGatewayError,
  isGatewayErrorBody,
  toStableErrorCode,
} from '../../src/client/errors.js';
import { REDACTED, redactText, redactValue } from '../../src/client/redaction.js';
import { readErrorResponse, send } from '../../src/client/transport.js';
import { gatewayErrorResponse, jsonResponse } from './helpers.js';

describe('client error mapping', () => {
  it.each([
    ['request-invalid', 'validation', 'request-invalid'],
    ['policy-rejected', 'policy', 'policy-rejected'],
    ['token-invalid', 'authentication', 'token-invalid'],
    ['rate-limited', 'rate-limit', 'rate-limited'],
    ['upstream-provider-failed', 'provider', 'upstream-provider-failed'],
    ['internal-error', 'internal', 'internal-error'],
    ['request-invalid-shape', 'validation', 'request-invalid'],
    ['auth-invalid-app-id', 'validation', 'request-invalid'],
    ['token-missing', 'authentication', 'token-invalid'],
    ['something-new', 'unknown-category', 'internal-error'],
  ])('maps gateway code %s (%s) to %s', (gatewayCode, category, expected) => {
    expect(toStableErrorCode(gatewayCode, category)).toBe(expected);
  });

  it('maps structured gateway error responses to AiGatewayError', async () => {
    const error = await readErrorResponse(
      gatewayErrorResponse(400, 'request-invalid-shape', 'validation', 'bad shape', {
        reason: 'provider_model_require_credential',
      }),
      [],
    );

    expect(error).toBeInstanceOf(AiGatewayError);
    expect((error as AiGatewayError).toJSON()).toEqual({
      name: 'AiGatewayError',
      code: 'request-invalid',
      gatewayCode: 'request-invalid-shape',
      category: 'validation',
      status: 400,
      message: 'bad shape',
      retryable: false,
      requestId: 'req-1',
      retryAfterSeconds: undefined,
      details: { reason: 'provider_model_require_credential' },
    });
  });

  it('reads retry-after from details, then from the Retry-After header', async () => {
    const fromDetails = await readErrorResponse(
      gatewayErrorResponse(429, 'rate-limited', 'rate-limit', 'slow down', {
        retryAfterSeconds: 7,
      }),
      [],
    );
    const fromHeader = await readErrorResponse(
      jsonResponse(
        429,
        { ok: false, code: 'rate-limited', category: 'rate-limit', message: 'slow down' },
        { 'retry-after': '9' },
      ),
      [],
    );
    const absent = await readErrorResponse(
      gatewayErrorResponse(429, 'rate-limited', 'rate-limit'),
      [],
    );

    expect(fromDetails).toMatchObject({
      code: 'rate-limited',
      retryable: true,
      retryAfterSeconds: 7,
    });
    expect(fromHeader).toMatchObject({ status: 429, retryAfterSeconds: 9, requestId: undefined });
    expect(absent).toMatchObject({ retryAfterSeconds: undefined });
  });

  it('falls back to safe values for partial error bodies', () => {
    const error = createGatewayError(
      { ok: false, code: 'x', message: 'm', category: 'weird' } as never,
      418,
      [],
    );
    expect(error).toMatchObject({ code: 'internal-error', category: 'internal', status: 418 });
  });

  it('treats non-gateway responses as unexpected-response network errors', async () => {
    const html = await readErrorResponse(
      new Response('<html>Bad gateway</html>', { status: 502 }),
      [],
    );
    const otherJson = await readErrorResponse(jsonResponse(404, { error: 'NOT_FOUND' }), []);

    for (const error of [html, otherJson]) {
      expect(error).toBeInstanceOf(AiGatewayNetworkError);
      expect(error).toMatchObject({ reason: 'unexpected-response' });
    }
    expect(html).toMatchObject({ status: 502 });
    expect(isGatewayErrorBody(null)).toBe(false);
  });

  it('distinguishes network and CORS failures from gateway errors', async () => {
    const failing = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    const error = await send(failing, 'https://gateway.test/ai', { method: 'POST' }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AiGatewayNetworkError);
    expect(error).not.toBeInstanceOf(AiGatewayError);
    expect(error).toMatchObject({ reason: 'network', status: undefined });
    expect((error as Error).message).toContain('https://gateway.test');
    expect((error as Error).message).toContain('AI_GATEWAY_ALLOWED_ORIGINS');
    expect((error as AiGatewayNetworkError).toJSON()).toMatchObject({ reason: 'network' });
  });

  it('reports unreadable bodies as unexpected responses', async () => {
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('reset'));
        },
      }),
      { status: 500 },
    );

    await expect(readErrorResponse(response, [])).resolves.toMatchObject({
      reason: 'unexpected-response',
      status: 500,
    });
  });
});

describe('client redaction', () => {
  it('scrubs secrets from text and nested values', () => {
    expect(redactText('key sk-abc123 and sk-abc123', ['sk-abc123'])).toBe(
      `key ${REDACTED} and ${REDACTED}`,
    );
    expect(
      redactValue({ a: ['Bearer tok-xyz'], b: { c: 'tok-xyz' }, d: 3, e: null }, ['tok-xyz']),
    ).toEqual({ a: [`Bearer ${REDACTED}`], b: { c: REDACTED }, d: 3, e: null });
  });

  it('ignores missing or very short secrets', () => {
    expect(redactText('a b c', [undefined, 'a', ''])).toBe('a b c');
  });

  it('scrubs secrets echoed back in gateway error messages and details', async () => {
    const error = await readErrorResponse(
      gatewayErrorResponse(502, 'upstream-provider-failed', 'provider', 'bad key sk-live-secret', {
        echoed: 'sk-live-secret',
      }),
      ['sk-live-secret'],
    );

    expect(JSON.stringify(error)).not.toContain('sk-live-secret');
    expect((error as Error).message).toBe(`bad key ${REDACTED}`);
  });
});
