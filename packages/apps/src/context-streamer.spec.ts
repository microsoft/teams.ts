import { IMessageActivityInput, ITypingActivityInput, MessageActivity, SentActivity } from '@microsoft/teams.api';
import { EventEmitter } from '@microsoft/teams.common';

import { ContextStreamer } from './context-streamer';
import { IStreamer, IStreamerEvents } from './types/streamer';

describe('ContextStreamer', () => {
  function setup() {
    const events = new EventEmitter<IStreamerEvents>();
    const result: SentActivity = { type: 'message', id: 'answer', text: 'Final answer' };
    let closed = false;
    let canceled = false;
    const emit = jest.fn(function (
      this: IStreamer,
      _activity: IMessageActivityInput | ITypingActivityInput | MessageActivity | string
    ) {
      expect(this).toBe(transport);
      closed = false;
      canceled = false;
    });
    const update = jest.fn(function (this: IStreamer) {
      expect(this).toBe(transport);
      closed = false;
    });
    const clearText = jest.fn(function (this: IStreamer) {
      expect(this).toBe(transport);
    });
    const close = jest.fn<ReturnType<IStreamer['close']>, []>(function (this: IStreamer) {
      expect(this).toBe(transport);
      closed = true;
      canceled = true;
      events.emit('close', result);
      return result;
    });
    const transport: IStreamer = {
      events, get canceled() { return canceled; }, get closed() { return closed; },
      emit, update, clearText, close,
    };
    return { stream: new ContextStreamer(transport), transport, events, emit, update, clearText, close, result };
  }

  it('delegates operations and live state across finalization and reopening', () => {
    const { stream, emit, update, clearText, result } = setup();
    const message: IMessageActivityInput = {
      type: 'message', text: 'Content',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.5', body: [] } }],
      entities: [{ type: 'https://schema.org/Message', '@type': 'Message', '@context': 'https://schema.org', '@id': '', additionalType: ['AIGeneratedContent'] }],
    };
    const typing: ITypingActivityInput = {
      type: 'typing', text: 'Thinking', channelData: { streamType: 'informative' },
    };
    const legacy = new MessageActivity('Legacy content');
    stream.emit('First');
    stream.emit(message);
    stream.emit(legacy);
    stream.emit(typing);
    expect(emit.mock.calls).toEqual([['First'], [message], [legacy], [typing]]);
    expect(emit.mock.calls[1][0]).toBe(message);
    expect(emit.mock.calls[3][0]).toBe(typing);
    stream.update('Thinking', 'extendedmarkdown');
    stream.update('More thinking', null);
    expect(update.mock.calls).toEqual([['Thinking', 'extendedmarkdown'], ['More thinking', null]]);
    stream.clearText();
    expect(clearText).toHaveBeenCalledTimes(1);
    expect(stream.closed).toBe(false);
    expect(stream.close()).toBe(result);
    expect(stream.closed).toBe(true);
    expect(stream.canceled).toBe(true);
    stream.update('Reopened');
    expect(stream.closed).toBe(false);
    stream.close();
    stream.emit('Next message');
    expect(stream.closed).toBe(false);
    expect(stream.canceled).toBe(false);
  });

  it('keeps subscriptions on the same underlying event feed without rebroadcasting', () => {
    const { stream, transport, events, result } = setup();
    const onChunk = jest.fn();
    const onClose = jest.fn();
    const subscription = stream.events.on('chunk', onChunk);
    stream.events.once('close', onClose);
    expect(stream.events).toBe(transport.events);
    events.emit('chunk', result);
    stream.close();
    events.emit('close', result);
    expect(onChunk.mock.calls).toEqual([[result]]);
    expect(onClose.mock.calls).toEqual([[result]]);
    stream.events.off(subscription);
    events.emit('chunk', result);
    expect(onChunk).toHaveBeenCalledTimes(1);
  });

  it('preserves the original close promise', async () => {
    const { stream, close, result } = setup();
    const completion = Promise.resolve(result);
    close.mockReturnValueOnce(completion);
    expect(stream.close()).toBe(completion);
    await expect(completion).resolves.toBe(result);
  });

  it('propagates the original close rejection', async () => {
    const { stream, close } = setup();
    const failure = new Error('Rejected start');
    close.mockReturnValueOnce(Promise.reject(failure));
    await expect(stream.close()).rejects.toBe(failure);
  });

  it('propagates the original synchronous close throw immediately', () => {
    const { stream, close } = setup();
    const failure = new Error('Synchronous close failure');
    close.mockImplementationOnce(() => { throw failure; });
    let caught: unknown;
    try {
      stream.close();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(failure);
  });
});
