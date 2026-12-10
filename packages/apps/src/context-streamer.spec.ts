import { IMessageActivityInput, ITypingActivityInput, MessageActivity, SentActivity } from '@microsoft/teams.api';
import { EventEmitter } from '@microsoft/teams.common';

import { ContextStreamer } from './context-streamer';
import { StreamPlacement } from './types/context-streamer';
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
      if (closed) return result;
      closed = true;
      canceled = true;
      events.emit('close', result);
      return result;
    });
    const transport: IStreamer = {
      events, get canceled() { return canceled; }, get closed() { return closed; },
      emit, update, clearText, close,
    };
    const createStream = jest.fn<IStreamer, [StreamPlacement]>();
    return { stream: new ContextStreamer(transport, createStream), createStream, transport, events, emit, update, clearText, close, result };
  }

  it.each([
    ['forwards a timed-out default stream', { timedOut: true }, true],
    ['forwards a default stream that has not timed out', { timedOut: false }, false],
    ['reports false when the default stream has no timeout state', {}, false],
  ])('timedOut %s', (_, state, expected) => {
    const { transport, createStream } = setup();
    const inner = Object.create(transport);
    const stream = new ContextStreamer(inner, createStream);
    Object.assign(inner, state);
    expect(stream.timedOut).toBe(expected);
  });

  it('delegates operations and live state across finalization and reopening', () => {
    const { stream, emit, update, clearText, result } = setup();
    const { emit: write, update: status, clearText: clear, close: finalize } = stream;
    const message: IMessageActivityInput = {
      type: 'message', text: 'Content',
      attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.5', body: [] } }],
      entities: [{ type: 'https://schema.org/Message', '@type': 'Message', '@context': 'https://schema.org', '@id': '', additionalType: ['AIGeneratedContent'] }],
    };
    const typing: ITypingActivityInput = {
      type: 'typing', text: 'Thinking', channelData: { streamType: 'informative' },
    };
    const legacy = new MessageActivity('Legacy content');
    write('First');
    stream.emit(message);
    stream.emit(legacy);
    stream.emit(typing);
    expect(emit.mock.calls).toEqual([['First'], [message], [legacy], [typing]]);
    expect(emit.mock.calls[1][0]).toBe(message);
    expect(emit.mock.calls[3][0]).toBe(typing);
    status('Thinking', 'extendedmarkdown');
    status('More thinking', null);
    expect(update.mock.calls).toEqual([['Thinking', 'extendedmarkdown'], ['More thinking', null]]);
    clear();
    expect(clearText).toHaveBeenCalledTimes(1);
    expect(stream.closed).toBe(false);
    expect(finalize()).toBe(result);
    expect(stream.closed).toBe(true);
    expect(stream.canceled).toBe(true);
    stream.update('Reopened');
    expect(stream.closed).toBe(false);
    expect(stream.canceled).toBe(true);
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

  it('creates independent children and keeps public events and explicit close local', () => {
    const parent = setup();
    const first = setup();
    const second = setup();
    parent.createStream.mockReturnValueOnce(first.transport).mockReturnValueOnce(second.transport);
    const defaultEvents = jest.fn();
    const childEvents = jest.fn();
    parent.stream.events.on('close', defaultEvents);
    parent.stream.events.on('chunk', () => { throw new Error('Default-only listener'); });
    const a = parent.stream.create();
    const b = parent.stream.create({ placement: 'matchLevel' });
    a.events.on('chunk', childEvents);
    expect(() => first.events.emit('chunk', first.result)).not.toThrow();
    a.close();

    expect(a).toBe(first.transport);
    expect(b).toBe(second.transport);
    expect(a).not.toBe(b);
    expect(parent.createStream.mock.calls).toEqual([['thread'], ['matchLevel']]);
    expect(childEvents.mock.calls).toEqual([[first.result]]);
    expect(defaultEvents).not.toHaveBeenCalled();
    expect(parent.close).not.toHaveBeenCalled();
    expect(second.close).not.toHaveBeenCalled();
    expect(parent.stream.closed).toBe(false);
    expect(a.closed).toBe(true);
    expect(parent.stream.close()).toBe(parent.result);
    expect(second.close).not.toHaveBeenCalled();
    expect(b.closed).toBe(false);
    expect(parent.close).toHaveBeenCalledTimes(1);
    b.close();
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, {}, { placement: 'thread' as const }])('uses the factory thread default for %p', (options) => {
    const parent = setup();
    parent.createStream.mockReturnValue(setup().transport);
    parent.stream.create(options);
    expect(parent.createStream).toHaveBeenCalledWith('thread');
  });

  it('allows creating a child after explicitly closing only the default stream', () => {
    const parent = setup();
    const child = setup();
    parent.stream.close();
    parent.createStream.mockReturnValueOnce(child.transport);
    expect(parent.stream.create()).toBe(child.transport);
    expect(parent.stream.closed).toBe(true);
    expect(child.close).not.toHaveBeenCalled();
  });

  it.each(['typo', '', null, 0])('rejects invalid placement %p before creating a stream', (placement) => {
    const parent = setup();
    expect(() => Reflect.apply(parent.stream.create, parent.stream, [{ placement }])).toThrow(TypeError);
    expect(parent.createStream).not.toHaveBeenCalled();
    expect(parent.close).not.toHaveBeenCalled();
  });

  it.each(['matchLevel', '', 0, false, () => {}, Symbol('options')])('rejects non-object options %p before creating a stream', (options) => {
    const parent = setup();
    expect(() => Reflect.apply(parent.stream.create, parent.stream, [options])).toThrow(TypeError);
    expect(parent.createStream).not.toHaveBeenCalled();
    expect(parent.close).not.toHaveBeenCalled();
  });

  it('preserves the thread default for null options from JavaScript', () => {
    const parent = setup();
    parent.createStream.mockReturnValue(setup().transport);
    Reflect.apply(parent.stream.create, parent.stream, [null]);
    expect(parent.createStream).toHaveBeenCalledWith('thread');
  });

  it('does not access transport operations during construction', () => {
    const { transport, createStream } = setup();
    const failure = new Error('Read only when used');
    const lazy: IStreamer = {
      ...transport,
      get emit(): IStreamer['emit'] { throw failure; },
    };
    let stream: ContextStreamer | undefined;
    expect(() => { stream = new ContextStreamer(lazy, createStream); }).not.toThrow();
    expect(() => stream?.emit('Content')).toThrow(failure);
  });
});
