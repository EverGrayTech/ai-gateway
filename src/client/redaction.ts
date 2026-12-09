/**
 * Client-side redaction. Every string that leaves the client through an error or debug event is
 * passed through these helpers with the secrets of the request (bearer token, BYOK credential),
 * so a secret echoed by a server or proxy is never surfaced to callers.
 */
export const REDACTED = '[redacted]';

/** Secrets shorter than this are not scrubbed, to avoid mangling unrelated text. */
const MIN_SECRET_LENGTH = 4;

const usableSecrets = (secrets: readonly (string | undefined)[]): string[] =>
  secrets.filter(
    (secret): secret is string => typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH,
  );

export const redactText = (text: string, secrets: readonly (string | undefined)[]): string =>
  usableSecrets(secrets).reduce((result, secret) => result.split(secret).join(REDACTED), text);

export const redactValue = (value: unknown, secrets: readonly (string | undefined)[]): unknown => {
  if (typeof value === 'string') {
    return redactText(value, secrets);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, secrets));
  }

  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactValue(item, secrets)]),
    );
  }

  return value;
};
