import axios, { AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from 'axios';

import { Client } from '@microsoft/teams.api';
import type { IMessageActivityInput, ITypingActivityInput } from '@microsoft/teams.api';

import type { IStreamer } from '../index';
import {
  StreamNotAllowedError,
  StreamTimedOutError,
  TerminalStreamError,
} from '../types';

import { HttpStream } from './http-stream';

describe('HttpStream', () => {
  let client: any;
  let ref: any;
  let logger: any;

  beforeEach(() => {
    client = {
      conversations: {
        createActivity: jest.fn(),
        updateActivity: jest.fn(),
      },
    };

    ref = {
      bot: { id: 'bot', name: 'Bot' },
      conversation: { id: 'conversation-id' },
    };

    logger = {
      debug: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: () => logger,
    };
  });

  jest.useFakeTimers();

  function mockCreate(successAfter = 0) {
    let calls = 0;
    client.conversations.createActivity.mockImplementation(
      async (_conversationId: any, activity: any) => {
        calls++;
        if (calls <= successAfter) {
          throw new Error('timeout');
        }

        return { ...activity, id: `activity-${calls}` };
      }
    );
    return () => calls;
  }

  test('preserves the deprecated readonly boolean canceled getter', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);
    const publicStream: IStreamer = stream;
    const canceled: boolean = publicStream.canceled;

    expect(canceled).toBe(false);
    expect(stream.canceled).toBe(false);
    expect(() => {
      // @ts-expect-error The public interface must remain readonly.
      publicStream.canceled = true;
    }).toThrow(TypeError);
    expect(() => {
      // @ts-expect-error The concrete class must remain getter-only.
      stream.canceled = true;
    }).toThrow(TypeError);

    stream.emit('Answer');
    await jest.runAllTimersAsync();
    expect(stream.canceled).toBe(false);
    await stream.close();
    expect(stream.canceled).toBe(false);
  });

  describe('in a reply chain', () => {
    const replyChain = { chatOrChannelId: 'chat-id', replyChainId: 'root-1' };

    afterEach(() => {
      jest.clearAllTimers();
    });

    test.each(['personal', 'groupChat', 'meeting'])('keeps every %s stream request in the reply chain', async (conversationType) => {
      client.conversations.createReplyChainActivity = jest.fn(async (_c: any, _r: any, activity: any) => ({ ...activity, id: 'stream-1' }));
      mockCreate();
      const stream = new HttpStream(client, {
        ...ref, activityId: 'inbound-1', conversation: { ...ref.conversation, conversationType },
      }, logger, { replyChain });

      stream.emit('one');
      await jest.advanceTimersByTimeAsync(0);
      stream.emit('two');
      await jest.advanceTimersByTimeAsync(600);
      await stream.close();

      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(3);
      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledWith(
        'chat-id',
        'root-1',
        expect.objectContaining({ type: 'typing', replyToId: 'inbound-1' })
      );
      expect(client.conversations.createReplyChainActivity).toHaveBeenLastCalledWith(
        'chat-id', 'root-1', expect.objectContaining({ type: 'message', id: 'stream-1', text: 'onetwo' })
      );
      expect(client.conversations.createActivity).not.toHaveBeenCalled();
    });

    test.each([
      ['personal', 'emit'], ['personal', 'update'],
      ['groupChat', 'emit'], ['groupChat', 'update'],
      ['channel', 'update'], ['unplaced', 'update'],
    ] as const)('uses the expected wire route for %s starting with %s', async (scope, start) => {
      const requests: { method?: string; path: string; payload: IMessageActivityInput | ITypingActivityInput }[] = [];
      const card = { contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.5', body: [] } };
      const plan = { type: 'planInfo' as const, planType: 'complete' as const };
      jest.replaceProperty(axios.defaults, 'adapter', async (config: InternalAxiosRequestConfig) => {
        requests.push({ method: config.method, path: new URL(config.url ?? '').pathname, payload: JSON.parse(config.data) });
        return {
          config, headers: {}, statusText: '',
          status: requests.length === 1 ? 201 : 202,
          data: requests.length === 1 ? { id: 'stream-1' } : '',
        };
      });
      try {
        const api = new Client('https://example.test');
        const stream = new HttpStream(api, {
          ...ref, conversation: { ...ref.conversation, conversationType: scope === 'unplaced' ? 'personal' : scope },
        }, logger, scope === 'unplaced' ? undefined : { replyChain });
        stream[start]('one');
        await jest.runAllTimersAsync();
        stream.emit({ type: 'message', text: 'two', attachments: [card], entities: [plan] });
        await jest.runAllTimersAsync();
        const result = await stream.close();

        const chainPath = '/v3/conversations/chat-id/replyChains/root-1';
        const activitiesPath = '/v3/conversations/conversation-id/activities';
        const expected = scope === 'unplaced'
          ? [activitiesPath, activitiesPath, activitiesPath]
          : scope === 'channel' ? [chainPath, activitiesPath, activitiesPath] : [chainPath, chainPath, chainPath];
        expect(requests.map(({ path }) => path)).toEqual(expected);
        expect(requests.map(({ method }) => method)).toEqual(['post', 'post', 'post']);
        expect(requests.slice(1).map(({ payload }) => payload.id)).toEqual(['stream-1', 'stream-1']);
        expect(requests[2].payload).toMatchObject({
          type: 'message', id: 'stream-1', attachments: [card], entities: expect.arrayContaining([plan]),
          channelData: { streamType: 'final', streamId: 'stream-1' },
        });
        expect(result).toMatchObject({ id: 'stream-1', text: start === 'emit' ? 'onetwo' : 'two' });
      } finally {
        jest.restoreAllMocks();
      }
    });

    test.each([
      ['a missing', undefined],
      ['a channel', 'channel'],
    ])('sends only the first request to the reply chain for %s conversation type', async (_, conversationType) => {
      client.conversations.createReplyChainActivity = jest.fn(async (_c: any, _r: any, activity: any) => ({ ...activity, id: 'stream-1' }));
      mockCreate();
      const stream = new HttpStream(client, { ...ref, conversation: { ...ref.conversation, conversationType } }, logger, { replyChain });

      stream.emit('one');
      await jest.advanceTimersByTimeAsync(0);
      stream.emit('two');
      await jest.advanceTimersByTimeAsync(600);
      await stream.close();

      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(1);
      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledWith('chat-id', 'root-1', expect.objectContaining({ type: 'typing', text: 'one' }));
      expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
      expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
        'conversation-id', expect.objectContaining({ type: 'message', id: 'stream-1', text: 'onetwo' })
      );
    });

    test('keeps a placed stream timeout recovery on the plain message update route', async () => {
      const timeout = Object.assign(new Error('Forbidden'), {
        response: { status: 403, data: { error: { message: 'exceeded streaming time' } } },
      });
      client.conversations.createReplyChainActivity = jest.fn()
        .mockResolvedValueOnce({ id: 'stream-1' }).mockRejectedValueOnce(timeout);
      client.conversations.updateActivity.mockResolvedValue({ id: 'stream-1' });
      mockCreate();
      const stream = new HttpStream(client, { ...ref, conversation: { ...ref.conversation, conversationType: 'groupChat' } }, logger, { replyChain });
      stream.emit('Answer');
      await jest.runAllTimersAsync();
      const closing = stream.close();
      await jest.runAllTimersAsync();
      await expect(closing).resolves.toMatchObject({ id: 'stream-1', text: 'Answer' });

      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(2);
      expect(client.conversations.updateActivity).toHaveBeenCalledTimes(1);
      expect(client.conversations.updateActivity).toHaveBeenCalledWith(
        'conversation-id', 'stream-1', expect.objectContaining({ type: 'message', id: 'stream-1', text: 'Answer' })
      );
      const payload = client.conversations.updateActivity.mock.calls[0][2];
      expect(payload.entities).not.toContainEqual(expect.objectContaining({ type: 'streaminfo' }));
      expect(payload.channelData).toBeUndefined();
      expect(client.conversations.createActivity).not.toHaveBeenCalled();
    });

    test.each([404, 400])('does not fall back to the conversation in a chat when the reply chain route answers %s', async (status) => {
      client.conversations.createReplyChainActivity = jest.fn().mockRejectedValue(
        Object.assign(new Error('Rejected'), { response: { status } })
      );
      mockCreate();
      const stream = new HttpStream(client, ref, logger, { replyChain: { ...replyChain, replyChainId: '1680000000000' } });

      stream.emit('one');
      await jest.advanceTimersByTimeAsync(0);

      expect(client.conversations.createReplyChainActivity).toHaveBeenCalled();
      expect(client.conversations.createActivity).not.toHaveBeenCalled();
    });

    test('a 400 on the first chat-thread request is terminal', async () => {
      const original = new AxiosError('Rejected', 'REJECTED', undefined, undefined, {
        status: 400, statusText: 'Bad Request', headers: {}, config: { headers: new AxiosHeaders() }, data: { error: { message: 'Bad request' } },
      });
      client.conversations.createReplyChainActivity = jest.fn().mockRejectedValue(original);
      const stream = new HttpStream(client, ref, logger, { replyChain });
      stream.emit('Answer');
      await jest.runAllTimersAsync();
      await expect(stream.close()).rejects.toMatchObject({ name: 'TerminalStreamError', message: 'Bad request', cause: original });
      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(1);
      expect(client.conversations.createActivity).not.toHaveBeenCalled();
    });

    test('a 400 whose error message is not a string reports the HTTP error message', async () => {
      const original = new AxiosError('Rejected', 'REJECTED', undefined, undefined, {
        status: 400, statusText: 'Bad Request', headers: {}, config: { headers: new AxiosHeaders() }, data: { error: { message: { detail: 'Bad request' } } },
      });
      client.conversations.createReplyChainActivity = jest.fn().mockRejectedValue(original);
      const stream = new HttpStream(client, ref, logger, { replyChain });
      stream.emit('Answer');
      await jest.runAllTimersAsync();
      await expect(stream.close()).rejects.toMatchObject({ name: 'TerminalStreamError', message: 'Rejected', cause: original });
    });

    test.each([400, 404, 403])('surfaces a rejected chat-thread final without fallback (status: %s)', async (status) => {
      const message = 'Final request rejected';
      const rejection = new AxiosError(message, 'REJECTED', undefined, undefined, {
        status, statusText: 'Rejected', headers: {}, config: { headers: new AxiosHeaders() },
        data: { error: { message } },
      });
      const chain = { ...replyChain, replyChainId: '1680000000000' };
      client.conversations.createReplyChainActivity = jest.fn()
        .mockRejectedValue(rejection).mockResolvedValueOnce({ id: 'stream-1' });
      mockCreate();
      const stream = new HttpStream(client, { ...ref, conversation: { ...ref.conversation, conversationType: 'groupChat' } }, logger, { replyChain: chain });
      const onClose = jest.fn();
      stream.events.on('close', onClose);
      stream.emit('Answer');
      await jest.runAllTimersAsync();
      const closing = stream.close();
      const assertion = status === 403
        ? expect(closing).rejects.toMatchObject({ name: 'TerminalStreamError', message })
        : expect(closing).rejects.toBe(rejection);
      await jest.runAllTimersAsync();
      await assertion;
      if (status === 403) {
        await closing.catch((error: TerminalStreamError) => {
          expect(error.cause).toBe(rejection);
        });
      }

      expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(status === 400 || status === 403 ? 2 : 6);
      expect(client.conversations.createReplyChainActivity).toHaveBeenLastCalledWith(
        'chat-id', chain.replyChainId, expect.objectContaining({ type: 'message', id: 'stream-1', text: 'Answer' })
      );
      expect(client.conversations.createActivity).not.toHaveBeenCalled();
      expect(client.conversations.updateActivity).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    describe('in a channel', () => {
      const channelChain = { chatOrChannelId: 'channel-id', replyChainId: '1680000000000' };
      const channelRef = () => ({ ...ref, conversation: { ...ref.conversation, conversationType: 'channel' } });
      const notFound = () => Object.assign(new Error('Not Found'), { response: { status: 404 } });

      test('creates the first chunk in the inbound conversation when the reply chain route is not found, once', async () => {
        client.conversations.createReplyChainActivity = jest.fn().mockRejectedValue(notFound());
        mockCreate();
        const stream = new HttpStream(client, { ...channelRef(), activityId: 'inbound-1' }, logger, { replyChain: channelChain });

        stream.emit('one');
        await jest.advanceTimersByTimeAsync(0);

        expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(1);
        expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
        const [conversationId, payload] = client.conversations.createActivity.mock.calls[0];
        expect(conversationId).toBe('conversation-id');
        expect(payload.type).toBe('typing');
        expect(payload.replyToId).toBe('inbound-1');
      });

      test('keeps sending the following chunks to the message created by the fallback', async () => {
        client.conversations.createReplyChainActivity = jest.fn().mockRejectedValue(notFound());
        mockCreate();
        const stream = new HttpStream(client, channelRef(), logger, { replyChain: channelChain });

        stream.emit('one');
        await jest.advanceTimersByTimeAsync(0);
        stream.emit('two');
        await jest.advanceTimersByTimeAsync(600);

        expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(1);
        expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
        const first = client.conversations.createActivity.mock.calls[0][1];
        const second = client.conversations.createActivity.mock.calls[1][1];
        expect(first.channelData.streamId).toBeUndefined();
        expect(second.id).toBe('activity-1');
        expect(second.channelData.streamId).toBe('activity-1');
        expect(second.channelData.streamSequence).toBe(2);
        await stream.close();
        expect(client.conversations.createReplyChainActivity).toHaveBeenCalledTimes(1);
        expect(client.conversations.createActivity).toHaveBeenCalledTimes(3);
        expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
          'conversation-id', expect.objectContaining({ type: 'message', id: 'activity-1' })
        );
      });

      test.each([
        ['a message id that is not numeric', 'a:encrypted-root', 404],
        ['a message id of 0', '0', 404],
        ['an all-zero message id', '000', 404],
        ['a bad request', '1680000000000', 400],
        ['a server error', '1680000000000', 500],
      ])('does not fall back for %s', async (_name, replyChainId, status) => {
        client.conversations.createReplyChainActivity = jest
          .fn()
          .mockRejectedValue(Object.assign(new Error('failed'), { response: { status } }));
        mockCreate();
        const stream = new HttpStream(client, channelRef(), logger, { replyChain: { ...channelChain, replyChainId } });

        stream.emit('one');
        await jest.advanceTimersByTimeAsync(0);

        expect(client.conversations.createReplyChainActivity).toHaveBeenCalled();
        expect(client.conversations.createActivity).not.toHaveBeenCalled();
      });
    });
  });

  test('keeps the successful stream id and sequence after a chunk listener throws', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);
    const error = new Error('Chunk listener failed');
    stream.events.once('chunk', () => { throw error; });
    stream.emit('First');
    await jest.runAllTimersAsync();
    expect(logger.error).toHaveBeenCalledWith(error, 'flush failed');

    stream.emit(' second');
    await jest.runAllTimersAsync();
    await expect(stream.close()).resolves.toMatchObject({ text: 'First second' });

    expect(client.conversations.createActivity).toHaveBeenCalledTimes(3);
    expect(client.conversations.createActivity).toHaveBeenNthCalledWith(
      2, 'conversation-id', expect.objectContaining({
        type: 'typing', id: 'activity-1', text: 'First second',
        channelData: expect.objectContaining({ streamSequence: 2, streamId: 'activity-1' }),
      })
    );
    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      'conversation-id', expect.objectContaining({ type: 'message', id: 'activity-1' })
    );
  });

  test('keeps the successful final result when a close listener throws without resending', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);
    const error = new Error('Close listener failed');
    const onClose = jest.fn();
    let closedDuringNotification: boolean | undefined;
    stream.events.on('close', onClose);
    stream.events.once('close', () => {
      closedDuringNotification = stream.closed;
      throw error;
    });
    stream.emit('Answer');
    await jest.runAllTimersAsync();

    await expect(stream.close()).rejects.toBe(error);
    expect(closedDuringNotification).toBe(true);
    expect(stream.closed).toBe(true);
    await expect(stream.close()).resolves.toMatchObject({
      type: 'message', id: 'activity-2', text: 'Answer',
    });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('preserves a fresh message started by a successful close listener', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);
    stream.events.once('close', () => { stream.emit('Second'); });
    stream.emit('First');
    await jest.runAllTimersAsync();

    const first = await stream.close();
    await jest.runAllTimersAsync();
    expect(stream.closed).toBe(false);
    const second = await stream.close();

    expect(first).toMatchObject({ text: 'First' });
    expect(second).toMatchObject({ text: 'Second' });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(4);
    const nextStart: ITypingActivityInput = client.conversations.createActivity.mock.calls[2][1];
    expect(nextStart).toMatchObject({ type: 'typing', text: 'Second' });
    expect(nextStart.id).toBeUndefined();
    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      'conversation-id', expect.objectContaining({ type: 'message', id: 'activity-3', text: 'Second' })
    );
  });

  test('stream multiple emits with timer', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    for (let i = 0; i < 12; i++) {
      stream.emit(`Message ${i + 1}`);
    }

    // Initial emit triggers immediate flush
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(200);
    // next flush will be after 500ms, so no new calls yet
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    stream.emit('Message 13');

    await jest.advanceTimersByTimeAsync(300);
    // 500ms passed since first emit, second flush drains entire queue
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
    stream.emit('Message 14');

    await jest.advanceTimersByTimeAsync(500);
    // another 500ms passed, third flush picks up Message 14
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(3);

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].text).toBe('Message 1');
    expect(calls[1][1].text).toBe('Message 1Message 2Message 3Message 4Message 5Message 6Message 7Message 8Message 9Message 10Message 11Message 12Message 13');
    expect(calls[2][1].text).toBe('Message 1Message 2Message 3Message 4Message 5Message 6Message 7Message 8Message 9Message 10Message 11Message 12Message 13Message 14');
  });


  test('stream error handled gracefully', async () => {
    mockCreate(1);
    const stream = new HttpStream(client, ref, logger);

    stream.emit('Test message');
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);

    // retry after 500ms
    await jest.advanceTimersByTimeAsync(500);

    expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].text).toBe('Test message');
    expect(calls[1][1].text).toBe('Test message');
    const res = await stream.close();
    expect(res).toBeDefined();
  });

  test('does not retry HTTP 409 PlanConflict from a chunk and retains HTTP error details', async () => {
    const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() };
    const request = { id: 'request' };
    const response = {
      status: 409,
      data: { error: { code: 'PlanConflict', message: 'The user stopped this plan.' } },
      headers: {},
      statusText: 'Conflict',
      config,
    };
    const original = new AxiosError('Conflict', AxiosError.ERR_BAD_REQUEST, config, request, response);
    client.conversations.createActivity.mockRejectedValue(original);
    const stream = new HttpStream(client, ref, logger);
    const onChunk = jest.fn();
    stream.events.on('chunk', onChunk);
    const started = Date.now();

    stream.emit('Answer');
    await jest.runAllTimersAsync();

    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(client.conversations.updateActivity).not.toHaveBeenCalled();
    expect(Date.now()).toBe(started);
    expect(onChunk).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const error: unknown = logger.error.mock.calls[0][0];
    expect(error).toBeInstanceOf(AxiosError);
    if (!(error instanceof AxiosError)) throw new Error('Expected an AxiosError.');
    expect(error.name).toBe('PlanConflictStreamError');
    expect(error.message).toBe(original.message);
    expect(error.code).toBe(original.code);
    expect(error.config).toBe(config);
    expect(error.request).toBe(request);
    expect(error.response).toBe(response);
    expect(error.cause).toBe(original);
    expect(stream.timedOut).toBe(false);
    await expect(stream.close()).rejects.toBe(error);
  });

  test('update sends typing activity', async () => {

    const stream = new HttpStream(client, ref, logger);

    stream.update('Thinking...');

    // resolve promise microtask queue
    await jest.runAllTicks();

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].type).toBe('typing');
    expect(calls[0][1].text).toBe('Thinking...');
    expect(calls[0][1].channelData?.streamType).toBe('informative');
    expect(stream['index']).toBe(0);
  });

  test.each([400, 404, 429, 500, undefined])('surfaces failure to start a response after retries without an additional close wait (status: %s)', async (status) => {
    const message = 'Start failed';
    const original = status === undefined ? new Error(message) : new AxiosError(message, 'REJECTED', undefined, undefined, {
      status, statusText: 'Rejected', headers: {}, config: { headers: new AxiosHeaders() },
      data: { error: { message } },
    });
    client.conversations.createActivity.mockRejectedValue(original);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Rejected content');
    await jest.runAllTimersAsync();
    const attempts = status === 400 ? 1 : 5;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(attempts);
    const failed = logger.error.mock.calls[0][0];
    if (status === 400) {
      expect(failed).toBeInstanceOf(TerminalStreamError);
      expect(failed.message).toBe(message);
      expect(failed.cause).toBe(original);
    } else {
      expect(failed).toBe(original);
    }
    const afterRetries = Date.now();
    const closing = stream.close();
    const rejection = expect(closing).rejects.toBe(failed);
    await jest.runAllTimersAsync();
    await rejection;
    expect(Date.now() - afterRetries).toBeLessThan(status === 400 ? 1000 : 10000);
    await expect(stream.close()).resolves.toBeUndefined();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(status === 400 ? 1 : 10);
    expect(logger.warn).not.toHaveBeenCalledWith('Timeout while waiting for id and queue to flush');
  });

  test('starts a response after a transient failure within the existing retries', async () => {
    const getCallCount = mockCreate(2);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Recovered answer');
    await jest.runAllTimersAsync();
    expect(getCallCount()).toBe(3);
    await expect(stream.close()).resolves.toMatchObject({ text: 'Recovered answer' });
    expect(getCallCount()).toBe(4);
    expect(logger.error).not.toHaveBeenCalled();
  });

  test.each([
    ['emit', 'Before outage recovered'],
    ['update', 'Before outage'],
  ] as const)('recovers buffered content on the next %s after start retries fail', async (next, text) => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Before outage');
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(5);
    stream[next](' recovered');
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
    await expect(stream.close()).resolves.toMatchObject({ text });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(7);
    expect(client.conversations.createActivity.mock.calls[5][1].text).toBe(text);
  });

  test('close starts buffered content when the service recovers after the first retry budget', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Recovered at close');
    await jest.runAllTimersAsync();
    const closing = stream.close();
    const assertion = expect(closing).resolves.toMatchObject({ text: 'Recovered at close' });
    await jest.runAllTimersAsync();
    await assertion;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(7);
    expect(client.conversations.createActivity.mock.calls[5][1].type).toBe('typing');
    expect(client.conversations.createActivity.mock.calls[6][1].type).toBe('message');
  });

  test.each(['emit', 'update'] as const)('close throws the latest error after one final retry budget (start: %s)', async (start) => {
    const initial = new Error('Initial outage');
    const latest = new Error('Still unavailable');
    let calls = 0;
    client.conversations.createActivity.mockImplementation(async () => {
      calls++;
      if (calls > 10) return { id: 'late-recovery' };
      throw calls <= 5 ? initial : latest;
    });
    const stream = new HttpStream(client, ref, logger);
    stream[start]('Pending response');
    await jest.runAllTimersAsync();
    expect(calls).toBe(5);
    const afterInitial = Date.now();
    const closing = stream.close();
    const assertion = expect(closing).rejects.toBe(latest);
    await jest.runAllTimersAsync();
    await assertion;
    expect(calls).toBe(10);
    expect(Date.now() - afterInitial).toBeLessThan(10000);
    await expect(stream.close()).resolves.toBeUndefined();
    expect(calls).toBe(10);
    expect(logger.warn).not.toHaveBeenCalledWith('Timeout while waiting for id and queue to flush');
  });

  test.each(['emit', 'update'] as const)('overlapping closes share one failed-start recovery budget (start: %s)', async (start) => {
    const initial = new Error('Initial outage');
    const latest = new Error('Recovery failed');
    let calls = 0;
    client.conversations.createActivity.mockImplementation(async () => {
      calls++;
      if (calls === 10) await new Promise((resolve) => setTimeout(resolve, 10));
      throw calls <= 5 ? initial : latest;
    });
    const stream = new HttpStream(client, ref, logger);
    stream[start]('Pending response');
    await jest.runAllTimersAsync();
    expect(calls).toBe(5);
    const afterInitial = Date.now();
    const first = stream.close();
    await jest.advanceTimersByTimeAsync(50);
    const second = stream.close();
    const settled = Promise.allSettled([first, second]);
    await jest.runAllTimersAsync();
    const results = await settled;
    let failures = 0;
    for (const result of results) {
      if (result.status === 'rejected') {
        expect(result.reason).toBe(latest);
        failures++;
      } else {
        expect(result.value).toBeUndefined();
      }
    }
    expect(failures).toBe(1);
    expect(calls).toBe(10);
    expect(Date.now() - afterInitial).toBeLessThan(10000);
    await expect(stream.close()).resolves.toBeUndefined();
    expect(calls).toBe(10);
    expect(logger.warn).not.toHaveBeenCalledWith('Timeout while waiting for id and queue to flush');
  });

  test('a new failed response cycle has its own close-time recovery budget', async () => {
    const stream = new HttpStream(client, ref, logger);
    for (const latest of [new Error('First recovery failed'), new Error('Second recovery failed')]) {
      const initial = new Error('Initial outage');
      let calls = 0;
      client.conversations.createActivity.mockImplementation(async () => {
        calls++;
        throw calls <= 5 ? initial : latest;
      });
      stream.emit('New response');
      await jest.runAllTimersAsync();
      expect(calls).toBe(5);
      const closing = stream.close();
      const assertion = expect(closing).rejects.toBe(latest);
      await jest.runAllTimersAsync();
      await assertion;
      expect(calls).toBe(10);
      await expect(stream.close()).resolves.toBeUndefined();
    }
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(20);
  });

  test('a late startup success after a reported failure is not finalized and does not change a fresh cycle', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    const closed = jest.fn();
    stream.events.on('close', closed);
    stream.emit('Old response');
    await jest.runAllTimersAsync();
    const recorded = logger.error.mock.calls[0][0];
    let finishOld!: (value: { id: string }) => void;
    let finishNew!: (value: { id: string }) => void;
    client.conversations.createActivity
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishNew = resolve; }));
    const closing = stream.close();
    const assertion = expect(closing).rejects.toBe(recorded);
    await jest.advanceTimersByTimeAsync(0);
    stream.emit(' with queued text');
    await jest.advanceTimersByTimeAsync(30100);
    await assertion;

    stream.emit('New response');
    const next = stream.close();
    finishOld({ id: 'old-stream' });
    await jest.advanceTimersByTimeAsync(0);
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(7);
    expect(client.conversations.createActivity.mock.calls.filter(([, activity]: any[]) => activity.type === 'message')).toHaveLength(0);
    expect(stream.closed).toBe(false);

    finishNew({ id: 'new-stream' });
    await jest.runAllTimersAsync();
    const result = await next;
    expect(result).toMatchObject({ text: 'New response' });
    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      'conversation-id', expect.objectContaining({ type: 'message', id: 'new-stream', text: 'New response' })
    );
    expect(await stream.close()).toBe(result);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  test('a late old start success neither finalizes nor changes a newer already-started cycle', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Old response');
    await jest.runAllTimersAsync();
    const recorded = logger.error.mock.calls[0][0];
    let finishOld!: (value: { id: string }) => void;
    client.conversations.createActivity
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockResolvedValueOnce({ id: 'new-stream' });
    const closing = stream.close();
    const assertion = expect(closing).rejects.toBe(recorded);
    await jest.advanceTimersByTimeAsync(30100);
    await assertion;
    stream.emit('New response');
    await jest.advanceTimersByTimeAsync(0);

    finishOld({ id: 'old-stream' });
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(7);
    expect(client.conversations.createActivity.mock.calls.filter(([, activity]: any[]) => activity.type === 'message')).toHaveLength(0);
    expect(stream.closed).toBe(false);
    const next = stream.close();
    await jest.runAllTimersAsync();
    await expect(next).resolves.toMatchObject({ text: 'New response' });
  });

  test.each([
    ['a PlanConflict', 409, { error: { code: 'PlanConflict', message: 'Plan already completed' } }, 'PlanConflictStreamError'],
    ['a streaming timeout', 403, { error: { message: 'Content stream was not allowed: exceeded streaming time' } }, 'StreamTimedOutError'],
  ])('a stale duplicate Plan final rejected with %s does not reset a newer cycle', async (_, status, data, name) => {
    const stream = new HttpStream(client, ref, logger);
    let finishStart!: (value: { id: string }) => void;
    let finishFirst!: (value: { id: string }) => void;
    let rejectSecond!: (error: unknown) => void;
    const conflict = new AxiosError('Plan rejected', 'REJECTED', undefined, undefined, {
      status, statusText: 'Rejected', headers: {}, config: { headers: new AxiosHeaders() }, data,
    });
    client.conversations.createActivity
      .mockImplementation(async (_id: string, activity: any) => ({ ...activity, id: 'stream-2' }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishStart = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectSecond = reject; }));
    stream.emit({ type: 'message', text: 'Plan answer', entities: [{ type: 'planInfo', planType: 'complete' }] as any });
    const first = stream.close();
    await jest.advanceTimersByTimeAsync(50);
    const second = stream.close();
    finishStart({ id: 'stream-1' });
    await jest.advanceTimersByTimeAsync(100);
    finishFirst({ id: 'stream-1' });
    await first;

    stream.emit('Next answer');
    await jest.advanceTimersByTimeAsync(0);
    const secondAssertion = expect(second).rejects.toMatchObject({ name });
    rejectSecond(conflict);
    await secondAssertion;
    await expect(stream.close()).resolves.toMatchObject({ id: 'stream-2', text: 'Next answer' });
  });

  test('cleared failed-start content sends no recovery request and reports the recorded failure', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Discarded response');
    await jest.runAllTimersAsync();
    const recorded = logger.error.mock.calls[0][0];
    stream.clearText();
    const closing = stream.close();
    const assertion = expect(closing).rejects.toBe(recorded);
    await jest.runAllTimersAsync();
    await assertion;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(5);
    expect(client.conversations.updateActivity).not.toHaveBeenCalled();
  });

  test('a start attempt still in flight when close reports at its deadline is not retried after it fails', async () => {
    const outage = new Error('down');
    let failInFlight!: (error: Error) => void;
    client.conversations.createActivity
      .mockRejectedValue(outage)
      .mockRejectedValueOnce(outage).mockRejectedValueOnce(outage).mockRejectedValueOnce(outage)
      .mockRejectedValueOnce(outage).mockRejectedValueOnce(outage)
      .mockImplementationOnce(() => new Promise((_, reject) => { failInFlight = reject; }));
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Answer');
    await jest.runAllTimersAsync();
    const closing = stream.close();
    const assertion = expect(closing).rejects.toBe(outage);
    await jest.advanceTimersByTimeAsync(30100);
    await assertion;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
    const flushFailures = () => logger.error.mock.calls.filter(([, message]: unknown[]) => message === 'flush failed').length;
    const reported = flushFailures();

    failInFlight(outage);
    await jest.advanceTimersByTimeAsync(0);
    expect(flushFailures()).toBe(reported + 1);
    expect(logger.error.mock.calls.at(-1)?.[0]).toBe(outage);
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
  });

  test('a failed start with a non-cloneable value in an informative update still recovers without an unhandled rejection', async () => {
    mockCreate(5);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const stream = new HttpStream(client, ref, logger);
      stream.emit({ type: 'typing', text: 'Thinking', channelData: { streamType: 'informative', onRender: () => {} } as any });
      await jest.runAllTimersAsync();
      const closing = stream.close();
      await jest.runAllTimersAsync();
      await expect(closing).resolves.toBeUndefined();
      expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
      expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
        'conversation-id', expect.objectContaining({ type: 'typing', text: 'Thinking' })
      );
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  test('close replays the latest drained informative update after failed starts', async () => {
    mockCreate(10);
    const stream = new HttpStream(client, ref, logger);
    stream.update('First');
    stream.update('Second');
    stream.update('Third');
    await jest.runAllTimersAsync();
    stream.update('Latest', 'extendedmarkdown');
    await jest.runAllTimersAsync();
    const closing = stream.close();
    await jest.runAllTimersAsync();
    await expect(closing).resolves.toBeUndefined();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(11);
    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      'conversation-id', expect.objectContaining({ text: 'Latest', textFormat: 'extendedmarkdown' })
    );
  });

  test('an emit during the final send does not send a second final', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);
    const closed = jest.fn();
    stream.events.on('close', closed);
    stream.emit('A');
    await jest.runAllTimersAsync();
    let finishFinal!: (value: { id: string }) => void;
    let finishChunk!: (value: { id: string }) => void;
    client.conversations.createActivity
      .mockImplementationOnce(() => new Promise((resolve) => { finishFinal = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishChunk = resolve; }));
    const closing = stream.close();
    await jest.advanceTimersByTimeAsync(0);
    stream.emit(' B');
    await jest.advanceTimersByTimeAsync(0);
    finishFinal({ id: 'activity-1' });
    await closing;
    finishChunk({ id: 'activity-1' });
    await jest.runAllTimersAsync();
    const finals = client.conversations.createActivity.mock.calls.filter(([, activity]: any[]) => activity.type === 'message');
    expect(finals).toHaveLength(1);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  test.each([
    { error: null }, { error: { message: 123 } }, [], { error: { message: null } },
  ])('a malformed 403 streaming error body is still a terminal stream error (%p)', async (data) => {
    const original = new AxiosError('Rejected', 'REJECTED', undefined, undefined, {
      status: 403, statusText: 'Rejected', headers: {}, config: { headers: new AxiosHeaders() }, data,
    });
    client.conversations.createActivity.mockRejectedValue(original);
    const stream = new HttpStream(client, ref, logger);
    const sending = stream['sendWithRetry']({ type: 'typing', text: 'Content' });
    const assertion = expect(sending).rejects.toMatchObject({ name: 'TerminalStreamError', message: '', cause: original });
    await jest.runAllTimersAsync();
    await assertion;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
  });

  test('close retries an informative-only start with its format and does not invent a final message', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    const chunks = jest.fn();
    const finals = jest.fn();
    stream.events.on('chunk', chunks);
    stream.events.on('close', finals);
    stream.update('Thinking...', 'extendedmarkdown');
    await jest.runAllTimersAsync();
    const closing = stream.close();
    await jest.runAllTimersAsync();
    await expect(closing).resolves.toBeUndefined();
    const calls: [string, ITypingActivityInput][] = client.conversations.createActivity.mock.calls;
    expect(calls).toHaveLength(6);
    expect(calls[5][1]).toMatchObject({
      type: 'typing', text: 'Thinking...', textFormat: 'extendedmarkdown',
      channelData: { streamType: 'informative' },
    });
    expect(calls[5][1].entities?.filter(({ type }) => type === 'streaminfo')).toHaveLength(1);
    expect(chunks).toHaveBeenCalledTimes(1);
    expect(finals).not.toHaveBeenCalled();
  });

  test('close preserves queued content and final metadata after an informative start fails', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    const card = { contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.5', body: [] } };
    const chunks = jest.fn();
    const finals = jest.fn();
    stream.events.on('chunk', chunks);
    stream.events.on('close', finals);
    stream.update('Thinking...', 'markdown');
    stream.emit({ type: 'message', text: 'Answer', textFormat: 'extendedmarkdown', attachments: [card] });
    stream.emit({ type: 'message', text: ' continued', textFormat: 'extendedmarkdown', attachments: [card] });
    await jest.runAllTimersAsync();
    const closing = stream.close();
    await jest.runAllTimersAsync();
    await expect(closing).resolves.toMatchObject({ text: 'Answer continued' });
    const calls: [string, IMessageActivityInput | ITypingActivityInput][] = client.conversations.createActivity.mock.calls;
    expect(calls).toHaveLength(8);
    expect(calls[5][1]).toMatchObject({ type: 'typing', text: 'Thinking...', textFormat: 'markdown' });
    expect(calls[6][1]).toMatchObject({ type: 'typing', text: 'Answer continued' });
    expect(calls[7][1]).toMatchObject({
      type: 'message', text: 'Answer continued', textFormat: 'extendedmarkdown', attachments: [card],
      id: 'activity-6',
    });
    expect(chunks).toHaveBeenCalledTimes(2);
    expect(finals).toHaveBeenCalledTimes(1);
  });

  test('close waits for a recovering start in flight rather than throwing its stale failure', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Before outage');
    await jest.runAllTimersAsync();
    let finish!: (value: { id: string }) => void;
    client.conversations.createActivity.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    stream.emit(' recovered');
    let settled = false;
    const closing = stream.close().finally(() => { settled = true; });
    const assertion = expect(closing).resolves.toMatchObject({ text: 'Before outage recovered' });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
    finish({ id: 'recovered' });
    await jest.runAllTimersAsync();
    await assertion;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(7);
  });

  test('a recognized timeout during recovery clears the old failure without another start attempt', async () => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Before outage');
    await jest.runAllTimersAsync();
    client.conversations.createActivity.mockRejectedValueOnce(Object.assign(new Error('Timed out'), {
      response: { status: 403, data: { error: { message: 'exceeded streaming time' } } },
    }));
    stream.emit(' continued');
    await jest.runAllTimersAsync();
    await expect(stream.close()).resolves.toBeUndefined();
    expect(stream.timedOut).toBe(true);
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
  });

  test('sequence of update and emit', async () => {

    const stream = new HttpStream(client, ref, logger);

    stream.update('Preparing...');
    stream.emit('Final message');

    await jest.advanceTimersByTimeAsync(500);

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0][1].type).toBe('typing');
    expect(calls[1][1].text).toContain('Final message');

  });

  // close() polls every 100 ms and reports the deadline on the first poll where more than 30 s have passed, so it settles at 30.1 s.
  test.each(['emit', 'update'] as const)('close preserves its wait deadline while its recovery start is still pending (start: %s)', async (start) => {
    mockCreate(5);
    const stream = new HttpStream(client, ref, logger);
    stream[start]('Response awaiting recovery');
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(5);
    const recorded = logger.error.mock.calls[0][0];
    client.conversations.createActivity.mockReturnValueOnce(new Promise(() => {}));

    let settled = false;
    const closing = stream.close().finally(() => { settled = true; });
    const assertion = expect(closing).rejects.toBe(recorded);
    await jest.advanceTimersByTimeAsync(30000);
    expect(settled).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    await assertion;
    expect(logger.warn).toHaveBeenCalledWith(
      'Timeout while waiting for id and queue to flush'
    );
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(6);
    expect(client.conversations.updateActivity).not.toHaveBeenCalled();

    const later = stream.close();
    await jest.advanceTimersByTimeAsync(100);
    await expect(later).resolves.toBeUndefined();
  });

  test('close preserves its wait deadline while the request to start the response is still pending', async () => {
    const stream = new HttpStream(client, ref, logger);
    let finish!: (value: { id: string }) => void;
    client.conversations.createActivity.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));

    stream.emit('Message that will not flush');
    let settled = false;
    const closing = stream.close().finally(() => { settled = true; });

    await jest.advanceTimersByTimeAsync(30000);
    expect(settled).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(100);
    await expect(closing).resolves.toBeUndefined();
    expect(settled).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'Timeout while waiting for id and queue to flush'
    );
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(client.conversations.updateActivity).not.toHaveBeenCalled();

    // The expired close has stopped, so a late start is finalized only by a later close.
    client.conversations.createActivity.mockImplementation(async (_id: string, activity: any) => activity);
    finish({ id: 'late-stream' });
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(stream.closed).toBe(false);
    await expect(stream.close()).resolves.toMatchObject({ id: 'late-stream', text: 'Message that will not flush' });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
  });

  test('a start that succeeds before the poll that checks the deadline is still finalized', async () => {
    const stream = new HttpStream(client, ref, logger);
    let finish!: (value: { id: string }) => void;
    client.conversations.createActivity
      .mockImplementation(async (_id: string, activity: any) => activity)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    stream.emit('Late start');
    const closing = stream.close();
    await jest.advanceTimersByTimeAsync(30050);
    finish({ id: 'late-stream' });
    await jest.advanceTimersByTimeAsync(50);
    await expect(closing).resolves.toMatchObject({ type: 'message', id: 'late-stream', text: 'Late start' });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(2);
  });

  test('a start failure recorded after close stopped waiting stays for the next emit to retry', async () => {
    const failure = new Error('network');
    let failStart!: (error: Error) => void;
    client.conversations.createActivity
      .mockRejectedValue(failure)
      .mockImplementationOnce(() => new Promise((_, reject) => { failStart = reject; }));
    const stream = new HttpStream(client, ref, logger);
    stream.emit('Buffered');
    const closing = stream.close();
    await jest.advanceTimersByTimeAsync(30100);
    await expect(closing).resolves.toBeUndefined();

    failStart(failure);
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(5);

    mockCreate();
    stream.emit(' text');
    await jest.runAllTimersAsync();
    expect(client.conversations.createActivity.mock.calls[5][1]).toMatchObject({ type: 'typing', text: 'Buffered text' });
    await expect(stream.close()).resolves.toMatchObject({ type: 'message', text: 'Buffered text' });
  });

  test('close sends final message with streamType final after update', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    stream.update('Thinking...');
    stream.emit('first message');
    stream.emit('last message');
    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    await closePromise;

    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: 'message',
        text: 'first messagelast message',
        channelData: expect.objectContaining({
          streamType: 'final',
        }),
      })
    );
  });

  test('retains the last emitted textFormat on intermediate typing chunks and the final message', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    // First message carries no textFormat.
    stream.emit({ type: 'message', text: 'hello ' });
    await jest.runAllTimersAsync();

    // A later message sets textFormat; last-message-wins semantics apply (matches
    // finalActivity's attachments / entities / suggestedActions behavior).
    stream.emit({ type: 'message', text: 'world', textFormat: 'extendedmarkdown' });
    await jest.runAllTimersAsync();

    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    await closePromise;

    const calls = client.conversations.createActivity.mock.calls;

    // First intermediate chunk (sent before textFormat was ever emitted) has none.
    expect(calls[0][1].type).toBe('typing');
    expect(calls[0][1].textFormat).toBeUndefined();

    // Second intermediate chunk, sent after the textFormat-carrying message, retains it.
    expect(calls[1][1].type).toBe('typing');
    expect(calls[1][1].textFormat).toBe('extendedmarkdown');

    // Final message also carries the last emitted textFormat.
    const finalCall = calls[calls.length - 1];
    expect(finalCall[1].type).toBe('message');
    expect(finalCall[1].textFormat).toBe('extendedmarkdown');
  });

  test('keeps a sensitivity label from the last emitted message on the final message', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    const label = { '@type': 'CreativeWork', '@id': 'label-id' };
    stream.emit('hello ');
    stream.emit({
      type: 'message',
      text: 'world',
      entities: [
        {
          type: 'https://schema.org/Message',
          '@type': 'Message',
          '@context': 'https://schema.org',
          usageInfo: label,
        } as any,
      ],
    });

    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    await closePromise;

    const calls = client.conversations.createActivity.mock.calls;
    const final = calls[calls.length - 1][1];
    const roots = final.entities.filter((e: any) => e.type === 'https://schema.org/Message');
    expect(final.type).toBe('message');
    expect(roots).toHaveLength(1);
    expect(roots[0].usageInfo).toStrictEqual(label);
  });

  test('informative update carries its own textFormat, independent of finalActivity', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    // An informative update with its own textFormat, sent before any message is emitted
    // (so finalActivity is still undefined). Its format must come from the update itself.
    stream.emit({
      type: 'typing',
      text: 'Checking the release status...',
      channelData: { streamType: 'informative' },
      textFormat: 'extendedmarkdown',
    });
    await jest.runAllTimersAsync();

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].type).toBe('typing');
    expect(calls[0][1].channelData?.streamType).toBe('informative');
    expect(calls[0][1].textFormat).toBe('extendedmarkdown');
  });

  test('update(text, textFormat) sends an informative chunk with that format', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    stream.update('Thinking...', 'extendedmarkdown');
    await jest.runAllTimersAsync();

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].type).toBe('typing');
    expect(calls[0][1].channelData?.streamType).toBe('informative');
    expect(calls[0][1].textFormat).toBe('extendedmarkdown');
  });

  test('update(text) and update(text, null) omit textFormat (Teams default)', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    stream.update('no format');
    await jest.runAllTimersAsync();
    stream.update('explicit null', null);
    await jest.runAllTimersAsync();

    const calls = client.conversations.createActivity.mock.calls;
    expect(calls[0][1].type).toBe('typing');
    expect(calls[0][1].textFormat).toBeUndefined();
    expect(calls[1][1].textFormat).toBeUndefined();
  });

  test('sendFinal (timeout fallback) retains the last emitted textFormat and replyToId', async () => {
    const stream = new HttpStream(client, ref, logger);
    let createCalls = 0;
    const updates: any[] = [];

    const timeoutError = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: { error: { message: 'Content stream finished due to exceeded streaming time.' } },
      headers: {},
      statusText: 'Forbidden',
      config: {} as any,
    });

    client.conversations.createActivity.mockImplementation(
      async (_conversationId: any, activity: any) => {
        createCalls++;
        if (createCalls === 2) {
          throw timeoutError;
        }
        return { ...activity, id: 'stream-1' };
      }
    );
    client.conversations.updateActivity.mockImplementation(
      async (_conversationId: any, id: any, activity: any) => {
        updates.push({ id, text: activity.text, textFormat: activity.textFormat, replyToId: activity.replyToId });
        return { ...activity, id };
      }
    );

    stream.emit({ type: 'message', text: 'Final answer', textFormat: 'extendedmarkdown', replyToId: 'other-prompt' });
    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    await closePromise;

    expect(stream.timedOut).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0].text).toBe('Final answer');
    expect(updates[0].textFormat).toBe('extendedmarkdown');
    expect(updates[0].replyToId).toBe('other-prompt');
  });

  test('close waits for flush to complete before sending final message', async () => {
    mockCreate();

    const stream = new HttpStream(client, ref, logger);

    (stream as any)._flushing = true;
    (stream as any).id = 'activity-1';
    (stream as any).text = 'Response text';
    (stream as any).index = 1;

    const closePromise = stream.close();

    await jest.advanceTimersByTimeAsync(100);

    // Verify close() is still waiting
    const callsBeforeFlush = client.conversations.createActivity.mock.calls.length;
    expect(callsBeforeFlush).toBe(0);

    // Simulate flush completing
    (stream as any)._flushing = false;
    await jest.runAllTimersAsync();

    await closePromise;

    // Now create() should have been called
    const createCalls = client.conversations.createActivity.mock.calls.length;
    expect(createCalls).toBe(1);
  });

  test('clearText clears accumulated text and pending text deltas', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);

    // First emit's flush synchronously drains the queue (text='hello') before
    // awaiting send. Subsequent sync emits queue while flush is awaiting.
    stream.emit('hello');
    stream.emit(' world');
    stream.emit('!');

    expect((stream as any).text).toBe('hello');
    expect((stream as any).queue.length).toBe(2);

    stream.clearText();

    expect((stream as any).text).toBe('');
    expect((stream as any).queue.length).toBe(0);

    await jest.runAllTimersAsync();
  });

  test('clearText preserves queued non-message activities', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);

    stream.emit('hello');                // immediate flush starts; text='hello'
    stream.update('Still thinking...');  // typing activity, queued while flushing
    stream.emit(' world');               // message activity, queued while flushing

    expect((stream as any).text).toBe('hello');
    expect((stream as any).queue.length).toBe(2);

    stream.clearText();

    expect((stream as any).text).toBe('');
    const remaining = (stream as any).queue as Array<{ type: string }>;
    expect(remaining.length).toBe(1);
    expect(remaining[0].type).toBe('typing');

    await jest.runAllTimersAsync();
  });

  test('clearText then emit card sends card-only final activity', async () => {
    mockCreate();
    const stream = new HttpStream(client, ref, logger);

    // Stream some text so id gets assigned by the typing chunk.
    stream.emit('text we want to discard');
    await jest.advanceTimersByTimeAsync(0);

    stream.clearText();

    const cardAttachment = {
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: { type: 'AdaptiveCard' },
    };
    stream.emit({ type: 'message', attachments: [cardAttachment] } as any);

    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    await closePromise;

    const createCalls = client.conversations.createActivity.mock.calls;
    const finalCall = createCalls[createCalls.length - 1];
    expect(finalCall[1].type).toBe('message');
    expect(finalCall[1].text).toBe('');
    expect(finalCall[1].attachments).toEqual([cardAttachment]);
    expect(finalCall[1].channelData?.streamType).toBe('final');
  });

  const errorCases: Array<[string, new (...args: any[]) => Error]> = [
    ['Content stream finished due to exceeded streaming time.', StreamTimedOutError],
    ['Content stream is not allowed', StreamNotAllowedError],
    ['Content stream is not allowed on an already completed streamed message', TerminalStreamError],
    ['Message size too large', TerminalStreamError],
    ['Request streamed content should contain the previously streamed content', TerminalStreamError],
    ['Unexpected service failure', TerminalStreamError],
    ['Content stream was canceled by user.', TerminalStreamError],
  ];

  test.each((['emit', 'update'] as const).flatMap((reopen) => [
    [reopen, new TerminalStreamError('Reply chain not supported in this conversation')] as const,
    [reopen, new Error('Retry exhaustion')] as const,
  ]))('reports a failed response start once and starts fresh with %s (%p)', async (reopen, error) => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();
    client.conversations.createActivity.mockRejectedValue(error);
    const onClose = jest.fn();
    stream.events.on('close', onClose);

    const rejectedCard = {
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: { type: 'AdaptiveCard', version: '1.5', body: [] },
    };
    stream.emit({
      type: 'message', text: 'Rejected text', attachments: [rejectedCard],
      channelData: { feedbackLoop: { type: 'default' } },
    });
    await jest.runAllTimersAsync();
    let attempts = error instanceof TerminalStreamError ? 1 : 5;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(attempts);
    stream.emit('Queued after rejection');
    await jest.runAllTimersAsync();
    if (!(error instanceof TerminalStreamError)) attempts += 5;
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(attempts);

    const closing = stream.close();
    const rejection = expect(closing).rejects.toBe(error);
    await jest.runAllTimersAsync();
    await rejection;
    if (!(error instanceof TerminalStreamError)) attempts += 5;
    expect(onClose).not.toHaveBeenCalled();
    await expect(stream.close()).resolves.toBeUndefined();
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(attempts);

    mockCreate();
    stream[reopen]('Fresh');
    await jest.runAllTimersAsync();
    if (reopen === 'update') {
      await expect(stream.close()).resolves.toBeUndefined();
      expect(client.conversations.createActivity).toHaveBeenCalledTimes(attempts + 1);
      expect(onClose).not.toHaveBeenCalled();
      stream.emit('Fresh answer');
      await jest.runAllTimersAsync();
    }
    await expect(stream.close()).resolves.toBeDefined();

    const calls: [string, IMessageActivityInput | ITypingActivityInput][] =
      client.conversations.createActivity.mock.calls.slice(attempts);
    expect(calls).not.toHaveLength(0);
    for (const [, payload] of calls) {
      expect(payload.text ?? '').not.toContain('Rejected text');
      expect(payload.text ?? '').not.toContain('Queued after rejection');
      if (payload.type === 'message') {
        expect(payload.attachments ?? []).not.toContainEqual(rejectedCard);
      }
      expect(payload.channelData?.feedbackLoop).toBeUndefined();
    }
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test.each(['emit', 'update'] as const)('reports a rejected response start promptly when close is waiting with queued text (start: %s)', async (start) => {
    const stream = new HttpStream(client, ref, logger);
    const error = new TerminalStreamError('Reply chain not supported in this conversation');
    let rejectRequest!: (error: Error) => void;
    client.conversations.createActivity.mockReturnValue(new Promise((_resolve, reject) => {
      rejectRequest = reject;
    }));
    stream[start]('Rejected text');
    stream.emit('Queued while sending');
    const closing = stream.close();
    const rejection = expect(closing).rejects.toBe(error);
    const started = Date.now();

    rejectRequest(error);
    await jest.runAllTimersAsync();
    await rejection;

    expect(Date.now() - started).toBeLessThanOrEqual(100);
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(client.conversations.updateActivity).not.toHaveBeenCalled();
    await expect(stream.close()).resolves.toBeUndefined();
  });

  test('releases another waiting close promptly after reporting a rejected response start', async () => {
    const stream = new HttpStream(client, ref, logger);
    const error = new TerminalStreamError('Reply chain not supported in this conversation');
    client.conversations.createActivity.mockRejectedValue(error);
    const onClose = jest.fn();
    stream.events.on('close', onClose);
    stream.emit('Rejected text');
    const started = Date.now();
    const closing = Promise.allSettled([stream.close(), stream.close()]);

    await jest.runAllTimersAsync();

    expect(await closing).toEqual(expect.arrayContaining([
      { status: 'rejected', reason: error },
      { status: 'fulfilled', value: undefined },
    ]));
    expect(Date.now() - started).toBeLessThanOrEqual(100);
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('keeps existing finalization after a later background request fails', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();
    stream.emit('First');
    await jest.runAllTimersAsync();
    client.conversations.createActivity.mockRejectedValueOnce(new TerminalStreamError('Later rejection'));
    stream.emit(' second');
    await jest.runAllTimersAsync();
    stream.emit(' third');
    await jest.runAllTimersAsync();

    await expect(stream.close()).resolves.toMatchObject({ text: 'First second third' });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(4);
    expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
      'conversation-id', expect.objectContaining({ type: 'message', text: 'First second third' })
    );
  });

  test.each(errorCases)('send maps 403 message "%s" without retrying', async (message, expected) => {
    const stream = new HttpStream(client, ref, logger);
    const axiosError = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: { error: { message } },
      headers: {},
      statusText: 'Forbidden',
      config: {} as any,
    });
    client.conversations.createActivity.mockRejectedValue(axiosError);

    const sending = stream['sendWithRetry']({ type: 'typing', text: 'hi' });
    await expect(sending).rejects.toHaveProperty(
      'name',
      expected.name
    );
    await sending.catch((error: TerminalStreamError) => {
      expect(error.cause).toBe(axiosError);
    });
    expect(client.conversations.createActivity).toHaveBeenCalledTimes(1);
    expect(stream.timedOut).toBe(expected === StreamTimedOutError);
    expect(stream.canceled).toBe(false);
  });

  test('send 403 with empty body raises a terminal stream error', async () => {
    const stream = new HttpStream(client, ref, logger);
    const axiosError = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: {},
      headers: {},
      statusText: 'Forbidden',
      config: {} as any,
    });
    client.conversations.createActivity.mockRejectedValue(axiosError);

    const sending = stream['send']({ type: 'typing', text: 'hi' });
    await expect(sending).rejects.toBeInstanceOf(
      TerminalStreamError
    );
    await sending.catch((error: TerminalStreamError) => {
      expect(error.cause).toBe(axiosError);
    });
  });

  test('final send timeout updates the original message in place', async () => {
    const stream = new HttpStream(client, ref, logger);
    let createCalls = 0;
    const updates: any[] = [];

    const timeoutError = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: { error: { message: 'Content stream finished due to exceeded streaming time.' } },
      headers: {},
      statusText: 'Forbidden',
      config: {} as any,
    });

    client.conversations.createActivity.mockImplementation(
      async (_conversationId: any, activity: any) => {
        createCalls++;
        // The final streamed send (create #2, carries streamInfo) is the first to time out.
        if (createCalls === 2) {
          throw timeoutError;
        }
        return { ...activity, id: 'stream-1' };
      }
    );
    client.conversations.updateActivity.mockImplementation(
      async (_conversationId: any, id: any, activity: any) => {
        updates.push({
          id,
          text: activity.text,
          hasStreamInfo: (activity.entities ?? []).some((e: any) => e.type === 'streaminfo'),
          streamType: activity.channelData?.streamType,
        });
        return { ...activity, id };
      }
    );

    stream.emit('Final answer');
    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    const result = await closePromise;

    // After the timeout, close() updates the original message in place rather than
    // posting a duplicate: exactly one update, reusing the id, with no stream markers.
    expect(stream.timedOut).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'The bot failed to complete the streaming process within the time limit of ten minutes from the first informative or content chunk.'
    );
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe('stream-1');
    expect(updates[0].text).toBe('Final answer');
    expect(updates[0].hasStreamInfo).toBe(false);
    expect(updates[0].streamType).toBeUndefined();
    expect(result).toBeDefined();
  });

  test('stream timeout during streaming updates the original message in place', async () => {
    const stream = new HttpStream(client, ref, logger);
    let createCalls = 0;
    const updates: any[] = [];

    const timeoutError = new AxiosError('Forbidden', '403', undefined, undefined, {
      status: 403,
      data: { error: { message: 'Content stream finished due to exceeded streaming time.' } },
      headers: {},
      statusText: 'Forbidden',
      config: {} as any,
    });

    client.conversations.createActivity.mockImplementation(
      async (_conversationId: any, activity: any) => {
        createCalls++;
        // First chunk streams fine; the second chunk send trips the 10-minute limit.
        if (createCalls === 2) {
          throw timeoutError;
        }
        return { ...activity, id: 'stream-1' };
      }
    );
    client.conversations.updateActivity.mockImplementation(
      async (_conversationId: any, id: any, activity: any) => {
        updates.push({
          id,
          text: activity.text,
          hasStreamInfo: (activity.entities ?? []).some((e: any) => e.type === 'streaminfo'),
        });
        return { ...activity, id };
      }
    );

    stream.emit('chunk 1 ');
    await jest.runAllTimersAsync();

    // The second chunk send times out; the error is swallowed and the stream is marked timed out.
    stream.emit('chunk 2');
    await jest.runAllTimersAsync();

    expect(stream.timedOut).toBe(true);

    const closePromise = stream.close();
    await jest.runAllTimersAsync();
    const result = await closePromise;

    // close() takes the timed-out branch and updates the original message in place.
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe('stream-1');
    expect(updates[0].text).toBe('chunk 1 chunk 2');
    expect(updates[0].hasStreamInfo).toBe(false);
    expect(result).toBeDefined();
  });

  test('emit after close reopens the stream for the next message', async () => {
    const stream = new HttpStream(client, ref, logger);
    mockCreate();

    const closeResults: any[] = [];
    stream.events.on('close', (activity) => {
      closeResults.push(activity);
    });

    // First streamed message.
    stream.emit('First streamed message');
    let closePromise = stream.close();
    await jest.runAllTimersAsync();
    const firstResult = await closePromise;

    expect(firstResult).toBeDefined();
    expect(stream.closed).toBe(true);

    // Repeated close() calls do nothing until the next emit or update.
    const repeatedResult = await stream.close();
    expect(repeatedResult).toBe(firstResult);
    expect(stream.closed).toBe(true);

    // Emitting again reopens the stream on the same instance.
    stream.emit('Second streamed message');
    expect(stream.closed).toBe(false);
    closePromise = stream.close();
    await jest.runAllTimersAsync();
    const secondResult = await closePromise;

    expect(secondResult).toBeDefined();
    expect(stream.closed).toBe(true);

    expect(firstResult!.id).not.toBe(secondResult!.id);
    expect(closeResults.map((r) => r.id)).toEqual([firstResult!.id, secondResult!.id]);
  });

  describe('replyToId threading', () => {
    test('threads every streamed activity under the inbound message when ref.activityId is set', async () => {
      const threadedRef = { ...ref, activityId: 'inbound-activity-id' };
      const stream = new HttpStream(client, threadedRef, logger);
      mockCreate();

      stream.update('Thinking...'); // informative update
      stream.emit('hello '); // streaming chunk
      stream.emit('world');
      const closePromise = stream.close(); // final message
      await jest.runAllTimersAsync();
      await closePromise;

      const calls = client.conversations.createActivity.mock.calls;
      expect(calls.length).toBeGreaterThan(0);

      // informative, streaming, and final sends are all threaded to the inbound message
      for (const call of calls) {
        expect(call[1].replyToId).toBe('inbound-activity-id');
      }

      // and specifically the final message
      expect(client.conversations.createActivity).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          type: 'message',
          channelData: expect.objectContaining({ streamType: 'final' }),
          replyToId: 'inbound-activity-id',
        })
      );
    });
  });
});
