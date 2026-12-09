import { describe, expect, it } from 'vitest';
import { ServerSentEventParser } from '../../src/client/sse.js';

const encode = (text: string) => new TextEncoder().encode(text);

describe('server-sent event parser', () => {
  it('parses events split across arbitrary chunk boundaries', () => {
    const parser = new ServerSentEventParser();
    const raw = 'event: message\ndata: hello\n\nevent: message\ndata:  world\n\n';
    const events = [];
    for (const character of raw) {
      events.push(...parser.push(encode(character)));
    }

    expect(events).toEqual([
      { event: 'message', data: 'hello' },
      { event: 'message', data: ' world' },
    ]);
  });

  it('joins multi-line data and handles CRLF split across chunks', () => {
    const parser = new ServerSentEventParser();

    expect(parser.push(encode('data: line one\r'))).toEqual([]);
    expect(parser.push(encode('\ndata: line two\r\n\r'))).toEqual([]);
    expect(parser.push(encode('\n'))).toEqual([{ event: undefined, data: 'line one\nline two' }]);
  });

  it('ignores comments, unknown fields, and events without data', () => {
    const parser = new ServerSentEventParser();

    expect(
      parser.push(encode(': keep-alive\n\nid: 1\nretry: 10\n\nevent: ping\n\ndata\n\n')),
    ).toEqual([{ event: undefined, data: '' }]);
  });

  it('decodes multi-byte characters split across chunks', () => {
    const parser = new ServerSentEventParser();
    const bytes = encode('data: héllo ✓\n\n');

    const events = [...parser.push(bytes.slice(0, 8)), ...parser.push(bytes.slice(8))];
    expect(events).toEqual([{ event: undefined, data: 'héllo ✓' }]);
  });

  it('dispatches a final unterminated event on flush', () => {
    const parser = new ServerSentEventParser();

    expect(parser.push(encode('data: tail'))).toEqual([]);
    expect(parser.flush()).toEqual([{ event: undefined, data: 'tail' }]);
    expect(parser.flush()).toEqual([]);
  });
});
