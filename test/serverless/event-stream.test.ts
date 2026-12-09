import { describe, expect, it } from 'vitest';
import { toFetchResponse } from '../../src/serverless/adapter.js';

describe('serverless event-stream framing', () => {
  it('writes one data line per line of a chunk so newlines survive SSE framing', async () => {
    const response = toFetchResponse(
      {
        kind: 'stream',
        response: {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          stream: (async function* () {
            yield { event: 'message', data: 'first\nsecond\r\nthird' };
            yield { data: 'plain' };
          })(),
        },
      },
      null,
      [],
    );

    expect(await response.text()).toBe(
      'event: message\ndata: first\ndata: second\ndata: third\n\ndata: plain\n\n',
    );
  });
});
