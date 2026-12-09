import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClientIdentity,
  DEFAULT_CLIENT_ID_STORAGE_KEY,
  createMemoryStorage,
  generateClientId,
  isValidClientId,
  resolveDefaultStorage,
} from '../../src/client/identity.js';
import { createMemoryStore } from './helpers.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('client identity', () => {
  it('generates a clientId the gateway accepts and persists it', () => {
    const store = createMemoryStore();
    const identity = new ClientIdentity(store, 'key');

    const clientId = identity.get();

    expect(isValidClientId(clientId)).toBe(true);
    expect(store.values.get('key')).toBe(clientId);
    expect(identity.get()).toBe(clientId);
  });

  it('reuses a persisted clientId across instances', () => {
    const store = createMemoryStore();
    const first = new ClientIdentity(store, 'key').get();

    expect(new ClientIdentity(store, 'key').get()).toBe(first);
  });

  it('replaces a stored value the gateway would reject', () => {
    const store = createMemoryStore();
    store.values.set('key', 'Not A Valid Id!');

    const clientId = new ClientIdentity(store, 'key').get();

    expect(clientId).not.toBe('Not A Valid Id!');
    expect(isValidClientId(clientId)).toBe(true);
  });

  it('keeps working when storage throws', () => {
    const identity = new ClientIdentity(
      {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
      'key',
    );

    const clientId = identity.get();
    expect(isValidClientId(clientId)).toBe(true);
    expect(identity.get()).toBe(clientId);
  });

  it('falls back to getRandomValues and then Math.random', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(171) });
    expect(generateClientId()).toBe('ab'.repeat(16));

    vi.stubGlobal('crypto', undefined);
    expect(isValidClientId(generateClientId())).toBe(true);
  });

  it('uses localStorage when it is usable and memory otherwise', () => {
    const store = createMemoryStore();
    vi.stubGlobal('localStorage', {
      ...store,
      removeItem: (key: string) => store.values.delete(key),
    });
    const storage = resolveDefaultStorage();
    new ClientIdentity(storage, DEFAULT_CLIENT_ID_STORAGE_KEY).get();
    expect([...store.values.keys()]).toEqual([DEFAULT_CLIENT_ID_STORAGE_KEY]);

    vi.stubGlobal('localStorage', {
      setItem: () => {
        throw new Error('quota');
      },
    });
    const fallback = resolveDefaultStorage();
    fallback.setItem('a', 'b');
    expect(fallback.getItem('a')).toBe('b');

    vi.stubGlobal('localStorage', undefined);
    expect(resolveDefaultStorage().getItem('missing')).toBeNull();
  });

  it('provides a memory storage adapter', () => {
    const storage = createMemoryStorage();
    storage.setItem('k', 'v');
    expect(storage.getItem('k')).toBe('v');
  });
});
