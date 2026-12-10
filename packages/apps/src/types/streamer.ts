import { AxiosError } from 'axios';

import {
  IMessageActivity,
  IMessageActivityInput,
  ITypingActivity,
  ITypingActivityInput,
  SentActivity,
  TextFormat
} from '@microsoft/teams.api';
import { IEventEmitter } from '@microsoft/teams.common';

/**
 * @deprecated Teams no longer supports stopping a stream.
 */
export class StreamCancelledError extends Error {
  constructor(message?: string) {
    super(message ?? 'stream canceled');
    this.name = 'StreamCancelledError';
  }
}

/**
 * Base class for terminal streaming errors that should not be retried.
 */
export class TerminalStreamError extends Error {
  /** @param options Standard error options, including the original error as cause. */
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? 'terminal stream error', options);
    this.name = 'TerminalStreamError';
  }
}

/**
 * Raised when the service reports that streaming exceeded ten minutes from the
 * first informative or content chunk.
 * A buffered Plan completion cannot use the ordinary PUT fallback. Resolve it
 * explicitly through Plan.complete() rather than retrying the same stream close.
 */
export class StreamTimedOutError extends TerminalStreamError {
  /** @param options Standard error options, including the original error as cause. */
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? 'stream timed out', options);
    this.name = 'StreamTimedOutError';
  }
}

/**
 * Raised when streaming is not allowed for this user or bot.
 */
export class StreamNotAllowedError extends TerminalStreamError {
  /** @param options Standard error options, including the original error as cause. */
  constructor(message?: string, options?: ErrorOptions) {
    super(message ?? 'stream not allowed', options);
    this.name = 'StreamNotAllowedError';
  }
}

/**
 * Raised for HTTP 409 PlanConflict streaming failures without retrying.
 * Preserves the original HTTP request, response, and cause.
 * This is a service lifecycle conflict, not a timeout; resolve the Plan state
 * explicitly instead of retrying the same stream close.
 *
 * @experimental This API is in preview and may change in the future.
 * Diagnostic: ExperimentalTeamsPlan
 */
export class PlanConflictStreamError extends AxiosError {
  /** @param error The original HTTP 409 PlanConflict failure. */
  constructor(error: AxiosError) {
    super(error.message, error.code, error.config, error.request, error.response);
    this.name = 'PlanConflictStreamError';
    this.cause = error;
  }
}

/**
 * the minimum events a streamer
 * should support
 */
export interface IStreamerEvents {
  /**
   * emitted for each chunk sent
   */
  readonly chunk: SentActivity;

  /**
   * emitted once on stream close
   */
  readonly close: SentActivity;
}

/**
 * component that can send streamed chunks of an activity
 */
export interface IStreamer {
  readonly events: Omit<IEventEmitter<IStreamerEvents>, 'emit'>;

  /**
   * @deprecated Teams no longer supports stopping a stream. HttpStream always returns false.
   */
  readonly canceled: boolean;

  /**
   * whether the current streamed message has been finalized.
   *
   * Calling close() again does nothing until the next emit() or update(). Emitting or
   * updating after close starts a new streamed message using the same
   * stream instance.
   */
  readonly closed: boolean;

  /**
   * emit an activity chunk
   * @param activity the activity to send
   */
  /**
   * @deprecated Use {@link IMessageActivityInput} or {@link ITypingActivityInput} instead.
   */
  emit(activity: IMessageActivity | ITypingActivity): void;
  emit(activity: IMessageActivityInput | ITypingActivityInput | string): void;

  /**
   * send status updates before emitting (ex. "Thinking...")
   * @param text the status text to send
   * @param textFormat format of `text` (ex. `'extendedmarkdown'`); omit or pass `null`
   * to use the Teams default (`'markdown'`)
   */
  update(text: string, textFormat?: TextFormat | null): void;

  /**
   * Discard accumulated streamed text and any pending text deltas, so the
   * final message sent by `close()` doesn't include them. Useful when a
   * mid-turn decision (e.g. a tool call producing a card) means the
   * buffered text should not appear in the final activity. Typing chunks
   * already shipped to Teams are not undone, but the final message updates
   * the same activity to reflect the cleared state.
   */
  clearText(): void;

  /**
   * Finalize the current streamed response.
   *
   * HTTP 400 or 403 rejections, or a 409 PlanConflict response, stop further start attempts.
   * Recognized streaming-timeout responses retain their existing recovery behavior.
   * For other failures, such as network errors or HTTP 404, 429, or 5xx responses, the next emit() or update() tries again with the buffered response.
   * If one of those other failures remains and the response still has no stream ID, close() makes one final start attempt using the configured retry policy.
   * Overlapping close calls share that final start attempt.
   * If that attempt fails, close() throws the latest error.
   * At the 30-second deadline, close() throws a recorded start failure or otherwise returns undefined, without cancelling the request.
   * If no failure is recorded by then, close() stops; a failure recorded later is retried by the next emit() or update() with the buffered response.
   * Reporting a failed start discards its buffered content; subsequent closes do not resend or rethrow that failure.
   * If the start request was still pending when close() reported its failure, a later success is not finalized; that message is left to the service's streaming timeout.
   * The next emit() or update() starts a fresh response.
   *
   * Calling close() again does nothing until the next emit() or update(). Emitting or
   * updating after close starts a new streamed message using the same
   * stream instance.
   */
  close(): SentActivity | undefined | Promise<SentActivity | undefined>;
}
