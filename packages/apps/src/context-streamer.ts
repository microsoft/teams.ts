import type { CreateStreamOptions, IContextStreamer, StreamPlacement } from './types/context-streamer';
import type { IStreamer } from './types/streamer';

/**
 * Delegates default stream operations and creates independent caller-managed streams.
 * @internal
 */
export class ContextStreamer implements IContextStreamer {
  readonly #stream: IStreamer;
  readonly #createStream: (placement: StreamPlacement) => IStreamer;

  constructor(stream: IStreamer, createStream: (placement: StreamPlacement) => IStreamer) {
    this.#stream = stream;
    this.#createStream = createStream;
  }

  readonly emit: IStreamer['emit'] = (activity) => this.#stream.emit(activity);
  readonly update: IStreamer['update'] = (text, textFormat) => this.#stream.update(text, textFormat);
  readonly clearText: IStreamer['clearText'] = () => this.#stream.clearText();
  readonly close: IStreamer['close'] = () => this.#stream.close();

  get events(): IStreamer['events'] {
    return this.#stream.events;
  }

  get canceled(): boolean {
    return this.#stream.canceled;
  }

  get closed(): boolean {
    return this.#stream.closed;
  }

  get timedOut(): boolean {
    return (this.#stream as { timedOut?: unknown }).timedOut === true;
  }

  create(options?: CreateStreamOptions): IStreamer {
    if (options != null && typeof options !== 'object') {
      throw new TypeError('Stream options must be an object.');
    }
    const { placement = 'thread' } = options ?? {};
    if (placement !== 'thread' && placement !== 'matchLevel') {
      throw new TypeError(`Unsupported stream placement: ${String(placement)}`);
    }
    return this.#createStream(placement);
  }
}
