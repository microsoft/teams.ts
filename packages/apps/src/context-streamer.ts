import type { IStreamer } from './types/streamer';

/**
 * Delegates the context's default stream operations to its underlying transport.
 * @internal
 */
export class ContextStreamer implements IStreamer {
  readonly emit: IStreamer['emit'];
  readonly update: IStreamer['update'];
  readonly clearText: IStreamer['clearText'];
  readonly close: IStreamer['close'];

  constructor(private readonly stream: IStreamer) {
    this.emit = stream.emit.bind(stream);
    this.update = stream.update.bind(stream);
    this.clearText = stream.clearText.bind(stream);
    this.close = stream.close.bind(stream);
  }

  get events(): IStreamer['events'] {
    return this.stream.events;
  }

  get canceled(): boolean {
    return this.stream.canceled;
  }

  get closed(): boolean {
    return this.stream.closed;
  }
}
