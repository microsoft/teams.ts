import type { IStreamer } from './streamer';

/**
 * Where a context-created stream is placed.
 * `thread` starts a thread under an eligible top-level chat message or stays in the existing thread.
 * `matchLevel` stays at the inbound chat message's level.
 * Both values stay in the inbound message's thread in a channel.
 *
 * @experimental This API is in preview and may change in the future. Diagnostic: ExperimentalTeamsThreading
 */
export type StreamPlacement = 'matchLevel' | 'thread';

/**
 * Options for creating an independent stream from the activity context.
 *
 * @experimental This API is in preview and may change in the future. Diagnostic: ExperimentalTeamsThreading
 */
export type CreateStreamOptions = {
  /** The stream's placement, defaulting to `thread` when omitted. */
  readonly placement?: StreamPlacement;
};

/**
 * The context's default stream and factory for independent streams.
 * Inherited operations, getters, and events describe only the default stream.
 *
 * @experimental This API is in preview and may change in the future. Diagnostic: ExperimentalTeamsThreading
 */
export interface IContextStreamer extends IStreamer {
  /**
   * Whether the default stream has timed out: the service reported that ten minutes have elapsed since its first informative or content chunk.
   * False when the default stream does not report a timeout.
   * Resets when the next emit or update starts a new stream.
   */
  readonly timedOut: boolean;

  /**
   * Create a separate stream without changing the default stream.
   * Placement defaults to `thread` and does not read the app's replyMode.
   * Created streams are caller-managed and are not automatically closed when the handler returns.
   * Await the created stream's close() to finalize its response and surface close failures.
   * A started response that is not closed is left to the Teams service's streaming timeout.
   * Each stream retains its own public events; successful sends also notify the app's outgoing activity listeners.
   *
   * @throws TypeError if options is not an object (except null or undefined), or the supplied placement is unsupported.
   * @experimental This API is in preview and may change in the future. Diagnostic: ExperimentalTeamsThreading
   */
  create(options?: CreateStreamOptions): IStreamer;
}
