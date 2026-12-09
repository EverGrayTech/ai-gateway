import type { ClientIdStorage } from './types.js';

export const DEFAULT_CLIENT_ID_STORAGE_KEY = 'evergray:ai-gateway:client-id';

/** Same identifier format the gateway accepts for `clientId`. */
const CLIENT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-_.]{0,62}[a-z0-9])?$/;

export const createMemoryStorage = (): ClientIdStorage => {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
};

/** `localStorage` when it exists and accepts writes; in-memory storage otherwise. */
export const resolveDefaultStorage = (): ClientIdStorage => {
  try {
    if (typeof localStorage !== 'undefined') {
      const probeKey = `${DEFAULT_CLIENT_ID_STORAGE_KEY}:probe`;
      localStorage.setItem(probeKey, '1');
      localStorage.removeItem(probeKey);
      return localStorage;
    }
  } catch {
    // Storage can be disabled or throw (private mode, sandboxed iframes, quota).
  }

  return createMemoryStorage();
};

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export const generateClientId = (): string => {
  const cryptoApi = globalThis.crypto;

  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID().toLowerCase();
  }

  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }

  return toHex(bytes);
};

export const isValidClientId = (value: string): boolean => CLIENT_ID_PATTERN.test(value);

/** Resolves a stable anonymous `clientId`, persisting it on first use. */
export class ClientIdentity {
  readonly #storage: ClientIdStorage;
  readonly #storageKey: string;
  #clientId?: string;

  public constructor(storage: ClientIdStorage, storageKey: string) {
    this.#storage = storage;
    this.#storageKey = storageKey;
  }

  public get(): string {
    if (this.#clientId) {
      return this.#clientId;
    }

    let stored: string | null = null;
    try {
      stored = this.#storage.getItem(this.#storageKey);
    } catch {
      stored = null;
    }

    if (stored && isValidClientId(stored)) {
      this.#clientId = stored;
      return stored;
    }

    const clientId = generateClientId();
    try {
      this.#storage.setItem(this.#storageKey, clientId);
    } catch {
      // Keep the in-memory value; persistence is best-effort.
    }

    this.#clientId = clientId;
    return clientId;
  }
}
