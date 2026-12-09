export interface ServerSentEvent {
  event?: string;
  data: string;
}

const parseEventBlock = (block: string): ServerSentEvent | undefined => {
  let event: string | undefined;
  const dataLines: string[] = [];

  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) {
      continue;
    }

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      event = value || undefined;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  return dataLines.length > 0 ? { event, data: dataLines.join('\n') } : undefined;
};

/** Incremental `text/event-stream` parser following the WHATWG event-stream format. */
export class ServerSentEventParser {
  readonly #decoder = new TextDecoder();
  #buffer = '';

  public push(chunk: Uint8Array): ServerSentEvent[] {
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    return this.#drain(false);
  }

  /** Flushes buffered text at end of stream, dispatching a final unterminated event. */
  public flush(): ServerSentEvent[] {
    this.#buffer += this.#decoder.decode();
    return this.#drain(true);
  }

  #drain(final: boolean): ServerSentEvent[] {
    let text = this.#buffer;
    // A trailing CR may be the first half of a CRLF split across chunks.
    const heldCarriageReturn = !final && text.endsWith('\r') ? '\r' : '';
    if (heldCarriageReturn) {
      text = text.slice(0, -1);
    }
    text = text.replace(/\r\n?/g, '\n');

    const events: ServerSentEvent[] = [];
    let boundary = text.indexOf('\n\n');
    while (boundary !== -1) {
      const event = parseEventBlock(text.slice(0, boundary));
      if (event) {
        events.push(event);
      }
      text = text.slice(boundary + 2);
      boundary = text.indexOf('\n\n');
    }

    if (final) {
      const event = parseEventBlock(text);
      if (event) {
        events.push(event);
      }
      text = '';
    }

    this.#buffer = text + heldCarriageReturn;
    return events;
  }
}
