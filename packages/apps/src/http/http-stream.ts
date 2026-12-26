import { isAxiosError } from 'axios';

import {
  ActivityParams,
  ChannelData,
  Client,
  ConversationReference,
  getPlanInfo,
  IMessageActivity,
  IMessageActivityInput,
  ITypingActivity,
  ITypingActivityInput,
  MessageActivityInput,
  SentActivity,
  TextFormat,
  toActivityParams,
  TypingActivityInput,
} from '@microsoft/teams.api';
import { ConsoleLogger, EventEmitter, ILogger } from '@microsoft/teams.common';

import {
  IStreamer,
  IStreamerEvents,
  PlanConflictStreamError,
  StreamNotAllowedError,
  StreamOptions,
  StreamTimedOutError,
  TerminalStreamError,
} from '../types';
import { promises } from '../utils';

/** Ends the retry loop at once when a request's stream cycle is retired or finished; carries the last real failure. */
class CycleEndedError extends Error {
  constructor(readonly failure: unknown) {
    super('stream cycle ended');
  }
}

/**
 * HTTP-based streaming implementation for Microsoft Teams activities.
 *
 * Allows sending typing indicators and messages in chunks to Teams.
 * Queues incoming activities and flushes them periodically to avoid
 * rate limits.
 *
 * Flow:
 * 1. `emit()` adds activities to the queue and starts a flush if none scheduled.
 * 2. `flush()` starts by cancelling any pending flush, then drains the entire queue under a lock.
 * 3. Informative typing updates are sent immediately, but only while no message text has accumulated.
 * 4. Message text is combined and sent as a typing activity.
 * 5. `flush()` schedules another flush 500ms later if more items remain in queue.
 * 6. `close()` waits for the queue to empty and sends the final message activity.
 */
export class HttpStream implements IStreamer {
  readonly events = new EventEmitter<IStreamerEvents>();

  protected client: Client;
  protected ref: ConversationReference;
  protected replyChain?: StreamOptions['replyChain'];
  protected index = 0;
  protected id?: string;
  protected text: string = '';
  protected channelData: ChannelData = {};
  protected finalActivity?: IMessageActivityInput;
  protected queue: Array<IMessageActivityInput | ITypingActivityInput> = [];

  private _result?: SentActivity;
  private _timeout?: NodeJS.Timeout;
  private _logger: ILogger;
  private _flushing: boolean = false;
  private _timedOut: boolean = false;
  private _retired: boolean = false;
  private _retriedStart: boolean = false;
  private _cycle = 0;
  private _requestCycles = new WeakMap<object, number>();
  private _firstRequestFailure?: { error: unknown };
  private _pendingStart?: ITypingActivityInput;
  private readonly _totalTimeout = 30000; // 30 seconds

  /**
   * @deprecated Teams no longer supports stopping a stream; always returns false.
   */
  get canceled(): boolean {
    return false;
  }

  /**
   * Whether the stream has timed out.
   * Set when the service reports ten minutes have elapsed since the first
   * informative or content chunk.
   */
  get timedOut(): boolean {
    return this._timedOut;
  }

  /**
   * Whether the current streamed message has been finalized.
   *
   * Calling close() again does nothing until the next emit() or update().
   */
  get closed(): boolean {
    return this._result !== undefined;
  }

  constructor(
    client: Client,
    ref: ConversationReference,
    logger?: ILogger,
    options?: StreamOptions
  ) {
    this.client = client;
    this.ref = ref;
    this.replyChain = options?.replyChain;
    this._logger = logger?.child('stream') || new ConsoleLogger('@teams/http-stream');
  }

  /**
   * Emit a new activity or text to the stream.
   * An explicit replyToId on the final message is preserved; otherwise,
   * the conversation reference's activity ID is used.
   * @param activity Activity object or string message.
   */
  /**
   * @deprecated Use MessageActivityInput or TypingActivityInput instead.
   */
  emit(activity: IMessageActivity | ITypingActivity): void;
  emit(activity: IMessageActivityInput | ITypingActivityInput | string): void;
  emit(
    activity:
      | IMessageActivity
      | ITypingActivity
      | IMessageActivityInput
      | ITypingActivityInput
      | string
  ) {
    // Emitting after close or a retired cycle starts a fresh stream cycle.
    if (this.closed || this._retired) {
      this._logger.debug('starting a new streamed message');
      this.resetForNextStream();
    }

    if (typeof activity === 'string') {
      activity = {
        type: 'message',
        text: activity,
      };
    } else if (activity.type === 'message') {
      activity = MessageActivityInput.from(activity);
    } else {
      activity = TypingActivityInput.from(activity);
    }

    this.queue.push(activity);

    // Start flush if not already scheduled
    if (!this._timeout) {
      this.flush();
    }
  }

  /**
   * send informative updates before emitting (ex. "Thinking...")
   * @param text the status text to send
   * @param textFormat format of `text` (ex. `'extendedmarkdown'`); omit or pass `null`
   * to use the Teams default (`'markdown'`)
   */
  update(text: string, textFormat?: TextFormat | null) {
    this.emit({
      type: 'typing',
      text: text,
      channelData: { streamType: 'informative' },
      ...(textFormat ? { textFormat } : {}),
    });
  }

  /**
   * Discard accumulated streamed text and any pending text deltas. The
   * final message sent by `close()` will not include them. Intermediate
   * typing chunks already shipped to Teams are not undone, but the final
   * message updates the same activity id, so the user sees the cleared
   * state. Pending non-message activities (typing updates, structured
   * message emits that follow) are not affected.
   */
  clearText() {
    this.text = '';
    // Drop queued text deltas so the next flush doesn't repopulate `text`.
    this.queue = this.queue.filter((a) => a.type !== 'message');
  }

  /**
   * Finalize the current streamed response.
   * Waits for all queued activities to flush.
   * HTTP 400 or 403 rejections, or a 409 PlanConflict response, stop further start attempts.
   * Recognized streaming-timeout responses retain their existing recovery behavior.
   * For other failures, such as network errors or HTTP 404, 429, or 5xx responses, the next emit() or update() tries again with the buffered response.
   * If one of those other failures remains and the response still has no stream ID, close() makes one final start attempt using the retry policy.
   * Overlapping close calls share that final start attempt.
   * If that attempt fails, close() throws the latest error.
   * At the 30-second deadline, close() throws a recorded start failure or otherwise returns undefined, without cancelling the request.
   * If no failure is recorded by then, close() stops; a failure recorded later is retried by the next emit() or update() with the buffered response.
   * Reporting a failed start discards its buffered content; subsequent closes do not resend or rethrow that failure.
   * If the start request was still pending when close() reported its failure, a later success is not finalized; that message is left to the service's streaming timeout.
   * The next emit() or update() starts a fresh response.
   * A Plan timeout or final Plan conflict discards the failed cycle and raises once.
   * Further closes return undefined until the next emit or update starts a fresh cycle.
   */
  async close() {
    // Repeated close() calls do nothing until the next emit or update reopens the stream.
    if (this.closed) {
      this._logger.debug('already closed');
      return this._result;
    }

    if (this._retired) {
      this._logger.debug('failed stream cycle already retired, nothing to close');
      return;
    }

    if (!this._firstRequestFailure && !this.index && !this.queue.length && !this._flushing) {
      this._logger.debug('closed with no content');
      return;
    }

    // Wait until all queued activities are flushed
    const start = Date.now();
    const cycle = this._cycle;

    while (this.queue.length || !this.id || this._flushing) {
      if (this._retired || cycle !== this._cycle) return;

      if (this._firstRequestFailure && !this._flushing) {
        if (!this.hasTerminalStartFailure() && !this._retriedStart) {
          this._retriedStart = true;
          // Keep the start attempt inside the polling loop's wait deadline.
          void this.flush(true);
          continue;
        }
        const { error } = this._firstRequestFailure;
        this.resetCurrentStream();
        this._retired = true;
        throw error;
      }

      if (Date.now() - start > this._totalTimeout) {
        this._logger.warn('Timeout while waiting for id and queue to flush');
        const failure = this._firstRequestFailure;
        if (failure) {
          this.resetCurrentStream();
          this._retired = true;
          throw failure.error;
        }
        return;
      }
      this._logger.debug('waiting for id to be set or queue to be empty');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    if (cycle !== this._cycle) return;
    if (!this.id) {
      this._logger.warn('no stream id set, cannot close stream');
      return;
    }

    const finalAttachments = this.finalActivity?.attachments ?? [];
    const finalEntities = this.finalActivity?.entities ?? [];
    const finalSuggestedActions = this.finalActivity?.suggestedActions;
    const finalTextFormat = this.finalActivity?.textFormat;

    if (this.text === '' && !finalAttachments.length && !finalSuggestedActions) {
      this._logger.warn('no text, attachments, or suggested actions to send, cannot close stream');
      return;
    }

    let res: SentActivity;

    if (this._timedOut) {
      // Streaming already tripped the 10-minute limit; update the original message in place.
      res = await this.sendFinal();
    } else {
      // Build final message activity from the last-emitted message input (last wins),
      // overlaying accumulated text, id, channelData, and the stream-final entity.
      const activity = new MessageActivityInput(this.text, { replyToId: this.finalActivity?.replyToId })
        .withId(this.id)
        .addAttachments(...finalAttachments)
        .addEntities(...finalEntities)
        .withChannelData(this.channelData)
        .addStreamFinal();

      if (finalTextFormat) {
        activity.withTextFormat(finalTextFormat);
      }

      if (finalSuggestedActions) {
        activity.withSuggestedActions(finalSuggestedActions);
      }

      try {
        res = await this.sendWithRetry(activity);
      } catch (err) {
        // A failure for a cycle that already finished never resets or retires the current cycle.
        if (err instanceof StreamTimedOutError && cycle === this._cycle) {
          // The final streamed send tripped the 10-minute limit. Update the original
          // message in place with the buffered content: reuse the id and drop the
          // streamInfo entity + stream channel data so this routes to update, not create.
          res = await this.sendFinal();
        } else {
          if (err instanceof PlanConflictStreamError && getPlanInfo(activity) && cycle === this._cycle) {
            this.resetCurrentStream();
            this._retired = true;
          }
          throw err;
        }
      }
    }

    // Reset buffered message state; keep terminal status and the close result so
    // repeated close() calls do nothing until the next emit or update.
    if (cycle !== this._cycle) return res;
    this.startNextCycle();
    this.index = 0;
    this.id = undefined;
    this.text = '';
    this.channelData = {};
    this.finalActivity = undefined;
    this._result = res;
    this.events.emit('close', res);
    this._logger.debug(res);
    return res;
  }

  /**
   * Send through retry, excluding terminal stream errors and HTTP 409 Plan conflicts.
   * @param activity ActivityParams to send.
   */
  protected async sendWithRetry(activity: ActivityParams) {
  const cycle = this._requestCycles.get(activity) ?? this._cycle;
  this._requestCycles.set(activity, cycle);
  let failure: { error: unknown } | undefined;
  try {
    return await promises.retry(async () => {
      if (failure && cycle !== this._cycle) throw new CycleEndedError(failure.error);
      try {
        return await this.send(activity);
      } catch (error) {
        failure = { error };
        throw cycle === this._cycle ? error : new CycleEndedError(error);
      }
    }, {
      logger: this._logger,
      nonRetryable: [TerminalStreamError, PlanConflictStreamError, CycleEndedError],
      shouldRetry: (err) => {
  // 400 on a request that already has an id is not retried
  const status = (err as { response?: { status?: number } } | null | undefined)?.response?.status;
  return status !== 400;
},
      getDelay: (err) => {
        if (!isAxiosError(err) || err.response?.status !== 429) return null;
        const headers = err.response.headers;
const header = typeof headers?.get === 'function'
  ? headers.get('retry-after')
  : Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'retry-after')?.[1];
        if (header === undefined || header === null) return null;
        const raw = String(header).trim();
        if (raw === '') return null;
        // non-negative integer seconds
        if (/^\d+$/.test(raw)) {
          const seconds = Number(raw);
          return seconds * 1000;
        }
        // HTTP-date
        // HTTP-date is UTC, even in the legacy asctime form without a zone.
const imfFixdate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const rfc850Date = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/;
const asctimeDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/;
const isAsctime = asctimeDate.test(raw);
if (!isAsctime && !imfFixdate.test(raw) && !rfc850Date.test(raw)) return null;
const date = Date.parse(isAsctime ? `${raw} GMT` : raw);
if (Number.isFinite(date)) return Math.max(0, date - Date.now());
return null;
      },
    });
  } catch (err) {
    throw err instanceof CycleEndedError ? err.failure : err;
  }
}

  /**
   * Send the buffered content as a plain final message.
   *
   * Drops the `streaminfo` entity (added by `addStreamFinal()` on the normal
   * close path) and the stream channel data so `id` is kept and the send routes
   * through the update path instead of creating a duplicate message.
   * Plan completion requires a POST: callers must resolve it through Plan.complete()
   * after a timeout instead of retrying this ordinary-message fallback.
   */
  protected async sendFinal() {
    if (getPlanInfo(this.finalActivity ?? {})) {
      this.resetCurrentStream();
      this._retired = true;
      throw new StreamTimedOutError('Plan completion requires a POST; it cannot use the stream update fallback.');
    }
    const finalAttachments = this.finalActivity?.attachments ?? [];
    const finalEntities = (this.finalActivity?.entities ?? []).filter((e) => e.type !== 'streaminfo');
    const finalSuggestedActions = this.finalActivity?.suggestedActions;
    const finalTextFormat = this.finalActivity?.textFormat;

    const activity: IMessageActivityInput = {
      type: 'message',
      text: this.text,
      replyToId: this.finalActivity?.replyToId,
      attachments: finalAttachments,
      entities: finalEntities,
    };

    if (this.id) {
      activity.id = this.id;
    }

    if (finalSuggestedActions) {
      activity.suggestedActions = finalSuggestedActions;
    }

    if (finalTextFormat) {
      activity.textFormat = finalTextFormat;
    }

    return this.sendWithRetry(activity);
  }

  /**
   * Prepare the stream instance to start a new stream cycle after close().
   */
  protected resetForNextStream() {
    this.resetCurrentStream();
    this._result = undefined;
    this._timedOut = false;
  }

  /**
   * Flush queued activities.
   * Drains the entire queue in a single pass.
   * @param retryStart Retry a failed response start even if its queued activities have already been drained.
   */
  protected async flush(retryStart = false) {
    // if locked or no queue, return early
    if (this._flushing || this.hasTerminalStartFailure()) return;
    if (!this.queue.length && !retryStart) return;

    this._flushing = true;
    const cycle = this._cycle;
    const informativeUpdates: ITypingActivityInput[] = [];

    try {
      if (this._timeout) {
        clearTimeout(this._timeout);
        this._timeout = undefined;
      }

      const startLength = this.queue.length;

      while (this.queue.length) {
        const activity = this.queue.shift();

        if (!activity) continue;

        if (activity.type === 'message') {
          if (activity.text) {
            this.text += activity.text;
          }
          // Last emitted message wins for attachments / entities / suggestedActions.
          // Matches the Python streamer's `_final_activity` behavior.
          this.finalActivity = activity;
        }

        if (activity.type === 'typing') {
          if (activity.channelData?.streamType === 'informative' && this.text === '') {
            informativeUpdates.push(activity);
          }
        }

        if (activity.channelData) {
          this.channelData = {
            ...this.channelData,
            ...activity.channelData,
          };
        }
      }

      if (startLength === 0 && !retryStart) return;

      // Once the stream has timed out, stop sending chunks for this cycle.
      if (this._timedOut) return;

      if (retryStart && !this.id && !informativeUpdates.length && this._pendingStart?.channelData?.streamType === 'informative') {
        informativeUpdates.push(structuredClone(this._pendingStart));
      }

      // Streamed text chunks use last-emitted-message-wins for textFormat (same as
      // attachments/entities/etc.), so they render like the final message.
      const textFormat = this.finalActivity?.textFormat;

      // Send informative updates immediately. Each carries its own textFormat
      // (finalActivity isn't set yet at this point), so read it off the update.
      for (const informativeUpdate of informativeUpdates) {
        const activity = new TypingActivityInput()
          .withText(informativeUpdate.text || '')
          .withChannelData({ streamType: 'informative' });
        if (informativeUpdate.textFormat) {
          activity.withTextFormat(informativeUpdate.textFormat);
        }
        await this.pushStreamChunk(activity);
        if (cycle !== this._cycle) return;
      }

      if (this.text) {
        const activity = new TypingActivityInput().withText(this.text);
        if (textFormat) {
          activity.withTextFormat(textFormat);
        }
        await this.pushStreamChunk(activity);
        if (cycle !== this._cycle) return;
      }

      // Schedule another flush if queue is not empty
      if (this.queue.length) {
        this._timeout = setTimeout(this.flush.bind(this), 500);
      }
    } catch (err) {
      if (cycle === this._cycle && !this.id) {
        this._firstRequestFailure = { error: err };
        const latest = informativeUpdates.at(-1);
        // Keep only what the close-time replay reads; the update can carry values that cannot be cloned.
        if (latest) this._pendingStart = { type: 'typing', text: latest.text, textFormat: latest.textFormat, channelData: { streamType: latest.channelData?.streamType } };
      }
      this._logger.error(err, 'flush failed');
    } finally {
      if (cycle === this._cycle) this._flushing = false;
    }
  }

  /**
   * Push a new chunk to the stream.
   * @param activity Typing activity input to send.
   */
  protected async pushStreamChunk(activity: ITypingActivityInput) {
    const cycle = this._cycle;
    if (!this.id) {
      this._pendingStart = structuredClone(activity);
    }
    if (this.id) {
      activity.id = this.id;
    }

    if (!activity.channelData) {
      activity.channelData = {};
    }

    if (!activity.channelData.streamId) {
      activity.channelData.streamId = activity.id;
    }

    if (!activity.channelData.streamType) {
      activity.channelData.streamType = 'streaming';
    }

    activity.channelData.streamSequence = this.index + 1;

    if (!activity.entities) {
      activity.entities = [];
    }

    activity.entities.push({
      type: 'streaminfo',
      streamId: activity.id,
      streamType: activity.channelData.streamType,
      streamSequence: activity.channelData.streamSequence,
    });

    let res: SentActivity;
    try {
      res = await this.sendWithRetry(activity);
    } catch (err) {
      // A timed-out chunk is swallowed here; close() sends the buffered content as a
      // plain message once the stream has been marked timed out.
      if (err instanceof StreamTimedOutError) {
        if (cycle !== this._cycle) return;
        this._firstRequestFailure = undefined;
        this._pendingStart = undefined;
        return;
      }
      throw err;
    }
    // A response for a retired or finished cycle never changes the current cycle.
    if (cycle !== this._cycle) return;
    this.index++;
    if (!this.id) {
      this.id = res.id;
    }
    if (this.id) {
      this._firstRequestFailure = undefined;
      this._pendingStart = undefined;
    }
    this.events.emit('chunk', res);
  }

  /**
   * Sends every stream request to the reply chain (thread) when the conversation type is present and not `channel`; in a channel, or when the conversation type is missing, sends only the first request.
   * In a channel, when the service answers HTTP 404 and the reply chain id is a plain non-zero number, creates the message in the inbound conversation instead.
   * Any other error is thrown, including a 404 outside a channel.
   */
  protected async createInReplyChain(
    replyChain: NonNullable<StreamOptions['replyChain']>,
    payload: ActivityParams & { from: ConversationReference['bot']; conversation: ConversationReference['conversation'] }
  ) {
    try {
      const res = await this.client.conversations.createReplyChainActivity(replyChain.chatOrChannelId, replyChain.replyChainId, payload);
      return { ...payload, ...res };
    } catch (err: any) {
      const id = replyChain.replyChainId;
      const inChannel = this.ref.conversation?.conversationType === 'channel';
      if (!inChannel || err?.response?.status !== 404 || !/^\d+$/.test(id) || /^0+$/.test(id)) {
        throw err;
      }
    }

    const res = await this.client.conversations.createActivity(this.ref.conversation.id, payload);
    return { ...payload, ...res };
  }

  /**
   * Send or update a streaming activity
   * @param activity ActivityParams to send.
   */
  protected async send(activity: ActivityParams) {
    const cycle = this._requestCycles.get(activity) ?? this._cycle;
    const params = toActivityParams(activity);
    const payload = {
      ...params,
      from: this.ref.bot,
      conversation: this.ref.conversation,
      replyToId: params.replyToId ?? this.ref.activityId,
    };

    try {
      if (payload.id && !(payload.entities?.some((e) => e.type === 'streaminfo') || false)) {
        const res = await this.client.conversations.updateActivity(
          this.ref.conversation.id,
          payload.id,
          payload
        );

        return { ...payload, ...res };
      }

      // Later requests stay in the reply chain in a chat; a channel or a missing conversation type sends only the first request there.
      const conversationType = this.ref.conversation?.conversationType;
      if (this.replyChain && (!payload.id || (!!conversationType && conversationType !== 'channel'))) {
        return await this.createInReplyChain(this.replyChain, payload);
      }

      const res = await this.client.conversations.createActivity(
        this.ref.conversation.id,
        payload
      );

      return { ...payload, ...res };
    } catch (err: any) {
      if (isAxiosError(err) && err.response?.status === 409 && err.response.data?.error?.code === 'PlanConflict') {
        throw new PlanConflictStreamError(err);
      }

      // HTTP 400 is terminal only for the request that starts the stream; later requests keep the default retries.
      if (err?.response?.status === 400 && !payload.id) {
        const bodyMessage = err.response.data?.error?.message;
        const message: string = typeof bodyMessage === 'string' ? bodyMessage : err.message;
        this._logger.warn(`Teams returned a streaming error: ${message}`);
        throw new TerminalStreamError(message, { cause: err });
      }

      // Various error codes are used for streaming.
      // https://learn.microsoft.com/en-us/microsoftteams/platform/bots/streaming-ux?tabs=csharp#error-codes
      if (err?.response?.status === 403) {
        const bodyMessage = err.response?.data?.error?.message;
        const message: string = typeof bodyMessage === 'string' ? bodyMessage : '';
        const normalized = message.toLowerCase();

        if (normalized.includes('exceeded streaming time')) {
          if (cycle === this._cycle) this._timedOut = true;
          this._logger.warn(
            'The bot failed to complete the streaming process within the time limit of ten minutes from the first informative or content chunk.'
          );
          throw new StreamTimedOutError(message, { cause: err });
        } else if (normalized.includes('not allowed') && !normalized.includes('completed streamed message')) {
          this._logger.warn('The streaming API isn\'t allowed for the user or bot.');
          throw new StreamNotAllowedError(message, { cause: err });
        }

        this._logger.warn(`Teams returned a streaming error: ${message}`);
        throw new TerminalStreamError(message, { cause: err });
      }
      throw err;
    }
  }

  private hasTerminalStartFailure(): boolean {
    const error = this._firstRequestFailure?.error;
    return error instanceof TerminalStreamError || error instanceof PlanConflictStreamError;
  }

  /**
   * Ends the current cycle: responses still in flight for it become stale, and its flush lock, pending flush timer and queue are released.
   */
  private startNextCycle() {
    this._cycle++;
    this._flushing = false;
    if (this._timeout) clearTimeout(this._timeout);
    this._timeout = undefined;
    this.queue = [];
  }

  private resetCurrentStream() {
    this.startNextCycle();
    this._firstRequestFailure = undefined;
    this._retriedStart = false;
    this._pendingStart = undefined;
    this._retired = false;
    this.index = 0;
    this.id = undefined;
    this.text = '';
    this.channelData = {};
    this.finalActivity = undefined;
  }
}
