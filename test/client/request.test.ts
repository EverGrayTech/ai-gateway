import { describe, expect, it } from 'vitest';
import { assertValidIntent, buildAiRequest } from '../../src/client/request.js';
import type { AiExecutionIntent } from '../../src/client/types.js';

describe('ai request formation', () => {
  it('builds the hosted shape: bearer token only, no provider, model, or credential', () => {
    const built = buildAiRequest({
      intent: { mode: 'hosted' },
      input: 'hello',
      stream: false,
      token: 'tok',
    });

    expect(built.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer tok',
    });
    expect(built.body).toEqual({ input: 'hello', stream: false });
    expect(built.secrets).toEqual(['tok']);
  });

  it('builds the BYOK shape: provider, model, and credential header, no bearer token', () => {
    const built = buildAiRequest({
      intent: { mode: 'byok', provider: 'openai', model: 'gpt-4o-mini', credential: 'sk-user' },
      input: 'hello',
      stream: true,
      maxOutputTokens: 64,
    });

    expect(built.headers).toEqual({
      'content-type': 'application/json',
      'x-eg-ai-provider-credential': 'sk-user',
    });
    expect(built.body).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      input: 'hello',
      stream: true,
      maxOutputTokens: 64,
    });
    expect(JSON.stringify(built.body)).not.toContain('sk-user');
    expect(built.secrets).toEqual(['sk-user']);
  });

  it('passes maxOutputTokens through for hosted requests', () => {
    const built = buildAiRequest({
      intent: { mode: 'hosted' },
      input: 'x',
      stream: false,
      maxOutputTokens: 10,
      token: 't',
    });
    expect(built.body.maxOutputTokens).toBe(10);
  });

  it.each([
    [{ mode: 'hosted', provider: 'openai' }, /must not include provider/],
    [{ mode: 'hosted', model: 'm', credential: 'c' }, /must not include model, credential/],
    [{ mode: 'byok', provider: 'openai', model: 'm' }, /requires a non-empty credential/],
    [{ mode: 'byok', provider: ' ', model: '', credential: 'c' }, /provider, model/],
    [{ mode: 'default' }, /must be "hosted" or "byok"/],
    [null, /intent is required/],
  ])('rejects mixed, partial, or unknown intents: %j', (intent, message) => {
    expect(() => assertValidIntent(intent as unknown as AiExecutionIntent)).toThrow(message);
  });

  it('never puts the credential in validation messages', () => {
    expect(() =>
      assertValidIntent({
        mode: 'hosted',
        credential: 'sk-secret-value',
      } as unknown as AiExecutionIntent),
    ).toThrow(expect.objectContaining({ message: expect.not.stringContaining('sk-secret') }));
  });

  it('rejects non-string input and hosted requests without a token', () => {
    expect(() =>
      buildAiRequest({
        intent: { mode: 'hosted' },
        input: 5 as unknown as string,
        stream: false,
        token: 't',
      }),
    ).toThrow(/input must be a string/);
    expect(() => buildAiRequest({ intent: { mode: 'hosted' }, input: 'x', stream: false })).toThrow(
      /requires a bearer token/,
    );
  });
});
