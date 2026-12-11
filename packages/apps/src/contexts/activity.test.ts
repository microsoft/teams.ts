import { Readable } from 'stream';

import { AxiosError } from 'axios';
import { type MockedObject } from 'jest-mock';

import {
  Activity,
  ConversationReference,
  Entity,
  FILE_DOWNLOAD_INFO_CONTENT_TYPE,
  IMessageActivity,
  MessageActivity,
  MessageActivityInput,
  TokenExchangeResource,
  TokenPostResource,
} from '@microsoft/teams.api';
import { Client as HttpClient, EventEmitter, ILogger, IStorage } from '@microsoft/teams.common';

import { ApiClient, GraphClient } from '../api';
import { IStreamer, IStreamerEvents, ReplyMode, ReplyOptions } from '../types';

import {
  ActivityContext,
  IActivityContextConstructorArgs,
} from './activity';

const missingTokenError = () =>
  new AxiosError('No token', '404', undefined, undefined, {
    status: 404,
    statusText: 'Not Found',
    headers: {},
    config: {} as never,
    data: {},
  });

describe('ActivityContext', () => {
  let mockSender: { send: jest.Mock; createStream: jest.Mock };
  let mockApiClient: MockedObject<ApiClient>;
  let mockLogger: ILogger;
  let mockStorage: MockedObject<IStorage>;
  let mockRef: ConversationReference;
  let context: ActivityContext;

  beforeEach(() => {
    const createStream = (): IStreamer => ({
      events: new EventEmitter<IStreamerEvents>(),
      canceled: false,
      closed: false,
      emit: jest.fn(),
      update: jest.fn(),
      clearText: jest.fn(),
      close: jest.fn(),
    });
    mockSender = {
      createStream: jest.fn(createStream),
      send: jest.fn().mockResolvedValue({ id: 'sent-1' }),
    };

    mockApiClient = {
      users: {
        getToken: jest.fn(),
        signOut: jest.fn(),
      },
      conversations: {
        create: jest.fn(),
      },
      bots: {
        signIn: {
          getResource: jest.fn(),
        },
      },
    } as unknown as MockedObject<ApiClient>;

    mockStorage = {} as MockedObject<IStorage>;
    const partialLogger = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      trace: jest.fn(),
      log: jest.fn(),
    };
    mockLogger = {
      ...partialLogger,
      child: jest.fn().mockReturnValue(partialLogger),
    };

    mockRef = {
      activityId: 'test-activity-id',
      channelId: 'test-channel',
      conversation: {
        id: 'test-conversation',
        conversationType: 'channel',
        isGroup: false,
      },
      serviceUrl: 'https://test.com',
      user: { id: 'test-user', name: 'Test User', role: 'user' },
      bot: { id: 'bot-id', name: 'Bot', role: 'bot' },
    };
  });

  const buildIncomingMessageActivity = (
    text: string,
    id?: string
  ): IMessageActivity => {
    return new MessageActivity(text)
      .withFrom({
        id: 'test-user',
        name: 'Test User',
        role: 'user',
      })
      .withRecipient({
        id: 'bot-id',
        name: 'Bot',
        role: 'bot',
      })
      .withChannelId('test-channel')
      .withConversation({
        id: 'test-conversation',
        conversationType: 'channel',
        isGroup: false,
      })
      .withId(id ?? 'test-activity-id');
  };

  const buildActivityContext = (
    activity: Activity,
    constructorArgs: Partial<IActivityContextConstructorArgs> & { ref?: ConversationReference } = {}
  ): ActivityContext => {
    return new ActivityContext({
      appId: 'test-app',
      activity,
      ref: mockRef,
      log: mockLogger,
      api: mockApiClient,
      appGraph: {} as GraphClient,
      userGraph: {} as GraphClient,
      storage: mockStorage,
      connectionName: 'test-connection',
      next: jest.fn(),
      activitySender: mockSender,
      ...constructorArgs,
    });
  };

  describe('independent context streams', () => {
    it.each([
      ['personal', '100'], ['personal', '105'],
      ['groupChat', '100'], ['groupChat', '105'],
      ['channel', '100'], ['channel', '105'],
    ])('resolves default and factory placements for %s message %s', (conversationType, id) => {
      const channelData = conversationType === 'channel'
        ? { channel: { id: 'channel-id' }, replyChain: { id: '100' } }
        : { chat: { id: 'chat-id' }, replyChain: { id: '100' } };
      context = buildActivityContext(new MessageActivity('hello').withId(id)
        .withConversation({ id: 'opaque', conversationType }).withChannelData(channelData));
      const original = context.stream;
      const threaded = context.toInterface().stream.create();
      const empty = context.stream.create({});
      const explicit = context.stream.create({ placement: 'thread' });
      const matching = context.stream.create({ placement: 'matchLevel' });
      const placed = { replyChain: { chatOrChannelId: conversationType === 'channel' ? 'channel-id' : 'chat-id', replyChainId: '100' } };
      const match = conversationType === 'channel' || id !== '100' ? placed : undefined;

      expect(mockSender.createStream.mock.calls.map((call) => call[1])).toEqual([placed, placed, placed, placed, match]);
      expect(context.stream).toBe(original);
      expect(context.toInterface().stream).toBe(original);
      expect(threaded).not.toBe(matching);
      expect(new Set([threaded, empty, explicit, matching]).size).toBe(4);
    });

    it.each([
      ['chat', undefined], ['chat', ' '], ['replyChain', undefined], ['replyChain', ' '],
    ])('does not infer a destination for missing or blank %s id %p', (field, id) => {
      const channelData = {
        chat: { id: 'chat-id' }, replyChain: { id: '100' },
        [field]: id === undefined ? undefined : { id },
      };
      context = buildActivityContext(new MessageActivity('hello').withId('100')
        .withConversation({ id: 'opaque', conversationType: 'personal' }).withChannelData(channelData));
      context.stream.create();
      expect(mockSender.createStream.mock.calls.map((call) => call[1])).toEqual([undefined, undefined]);
    });

    it.each([['opaque-origin', false], ['100', true]] as const)('preserves origin exclusion for id %s (targeted: %s)', (id, targeted) => {
      context = buildActivityContext(new MessageActivity('hello').withId(id)
        .withRecipient({ id: 'bot', role: 'bot' }, targeted)
        .withConversation({ id: 'opaque', conversationType: 'personal' })
        .withChannelData({ chat: { id: 'chat-id' }, replyChain: { id } }));
      context.stream.create();
      expect(mockSender.createStream.mock.calls.map((call) => call[1])).toEqual([undefined, undefined]);
    });

    it.each(['reaction', 'card-invoke', 'source-message', 'contextless-invoke'])('reuses existing origin classification for %s', (kind) => {
      const base = new MessageActivity('hello').withId('f:generated')
        .withConversation({ id: 'opaque', conversationType: 'personal' })
        .withChannelData({ chat: { id: 'chat-id' }, replyChain: { id: '100' } }).toInterface();
      let activity: Activity;
      if (kind === 'reaction') {
        activity = { ...base, type: 'messageReaction', replyToId: '100', reactionsAdded: [{ type: 'like' }] };
      } else if (kind === 'card-invoke') {
        activity = { ...base, type: 'invoke', name: 'adaptiveCard/action', replyToId: '100', value: { action: { type: 'Action.Execute', id: 'test', verb: 'run', data: {} }, trigger: 'manual' } };
      } else if (kind === 'contextless-invoke') {
        activity = { ...base, type: 'invoke', name: 'task/fetch', value: { data: {} } };
      } else {
        activity = { ...base, replyToId: '100', channelData: { ...base.channelData, source: { name: 'message' } } };
      }
      context = buildActivityContext(activity);
      context.stream.create();
      const placed = { replyChain: { chatOrChannelId: 'chat-id', replyChainId: '100' } };
      expect(mockSender.createStream.mock.calls.map((call) => call[1]))
        .toEqual([placed, placed]);
    });
  });

  describe('activity channelData accessors', () => {
    // Inbound activities arrive as plain JSON objects off the wire, so the
    // computed `channelData` getters (channel/team/meeting/notification/tenant)
    // are not present on them. The ActivityContext must rehydrate the payload
    // into an activity instance so those accessors resolve. A regression where
    // the payload was flattened via `toInterface()` silently dropped these
    // prototype getters, making them return `undefined`.
    const buildInboundPayload = (): Activity => {
      return {
        type: 'message',
        id: 'test-activity-id',
        channelId: 'test-channel',
        from: { id: 'test-user', name: 'Test User', role: 'user' },
        recipient: { id: 'bot-id', name: 'Bot', role: 'bot' },
        conversation: {
          id: 'test-conversation',
          conversationType: 'channel',
          isGroup: false,
        },
        text: 'Hello world',
        channelData: {
          tenant: { id: 'tenant-id' },
          channel: { id: 'channel-id' },
          team: { id: 'team-id' },
          meeting: { id: 'meeting-id' },
          notification: { alert: true },
        },
      } as unknown as Activity;
    };

    it('resolves computed channelData accessors on a flattened inbound payload', () => {
      const ctx = buildActivityContext(buildInboundPayload());

      expect(ctx.activity.channel?.id).toEqual('channel-id');
      expect(ctx.activity.team?.id).toEqual('team-id');
      expect(ctx.activity.meeting?.id).toEqual('meeting-id');
      expect(ctx.activity.notification?.alert).toEqual(true);
      // `tenant` is a class-only getter (not declared on the public interface),
      // so read it through the concrete instance shape.
      expect((ctx.activity as { tenant?: { id: string } }).tenant?.id).toEqual('tenant-id');
    });
  });

  describe('reply', () => {
    it('stamps quotedReply entity with activity id', async () => {
      const activity = buildIncomingMessageActivity('Hello world', '1793257586722');
      context = buildActivityContext(activity);

      await context.reply('What is up?');

      expect(mockSender.send).toHaveBeenCalledTimes(1);
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.entities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'quotedReply',
            quotedReply: { messageId: '1793257586722' },
          }),
        ])
      );
    });

    it('prepends placeholder to text', async () => {
      const activity = buildIncomingMessageActivity('Hello world', '1793257586722');
      context = buildActivityContext(activity);

      await context.reply('What is up?');

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/> What is up?');
    });

    it('sets placeholder as text when reply text is empty', async () => {
      const activity = buildIncomingMessageActivity('Hello world', '1793257586722');
      context = buildActivityContext(activity);

      await context.reply('');

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/>');
    });

    it('sets placeholder as text when reply has no text', async () => {
      const activity = buildIncomingMessageActivity('Hello world', '1793257586722');
      context = buildActivityContext(activity);

      await context.reply({ type: 'message' });

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/>');
    });

    it('does not stamp entity when activity has no id', async () => {
      const activity = buildIncomingMessageActivity('Hello world', '');
      context = buildActivityContext(activity);

      await context.reply('What is up?');

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.entities).toBeUndefined();
    });

    it.each(['reply', 'quote'] as const)('does not add the quote to the entities of the message passed to %s', async (method) => {
      context = buildActivityContext(buildIncomingMessageActivity('Hello world', '1793257586722'));
      const message = new MessageActivityInput('What is up?').addEntity({ type: 'clientInfo' } as Entity);

      if (method === 'reply') {
        await context.reply(message);
      } else {
        await context.quote('1793257586722', message);
      }

      expect(message.entities).toEqual([{ type: 'clientInfo' }]);
      expect(message.text).toBe('What is up?');
      expect(mockSender.send.mock.calls[0][0].entities).toEqual([
        { type: 'clientInfo' },
        { type: 'quotedReply', quotedReply: { messageId: '1793257586722' } },
      ]);
    });

    describe('quotability of the inbound activity', () => {
      it('sends without a quote when the id is a service-generated f: id (card button message)', async () => {
        const activity = buildIncomingMessageActivity('click', 'f:7be43fc9-1111-2222-3333-444455556666');
        context = buildActivityContext(activity);

        await context.reply('What is up?');

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).toBeUndefined();
        expect(sentActivity.text).toEqual('What is up?');
      });

      it.each(['0', '00', '000', '123abc', '12:34', '-5', '12.5', 'abc'])(
        'sends without a quote when the id is the non-message value %j',
        async (id) => {
          const activity = buildIncomingMessageActivity('click', id);
          context = buildActivityContext(activity);

          await context.reply('What is up?');

          const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
          expect(sentActivity.entities).toBeUndefined();
          expect(sentActivity.text).toEqual('What is up?');
        }
      );

      it('quotes an invoke that carries a plain numeric id', async () => {
        const activity = {
          ...buildIncomingMessageActivity('ignored', '1793257586722'),
          type: 'invoke',
          name: 'adaptiveCard/action',
        } as unknown as Activity;
        context = buildActivityContext(activity);

        await context.reply('What is up?');

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/> What is up?');
      });

      it('sends without a quote for an invoke that carries an f: id', async () => {
        const activity = {
          ...buildIncomingMessageActivity('ignored', 'f:7be43fc9-1111-2222-3333-444455556666'),
          type: 'invoke',
          name: 'adaptiveCard/action',
        } as unknown as Activity;
        context = buildActivityContext(activity);

        await context.reply('What is up?');

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).toBeUndefined();
        expect(sentActivity.text).toEqual('What is up?');
      });

      it('sends to the same conversation reference as send', async () => {
        const activity = buildIncomingMessageActivity('click', 'f:7be43fc9-1111-2222-3333-444455556666');
        context = buildActivityContext(activity);

        await context.reply('What is up?');
        await context.send('What is up?');

        const [replyCall, sendCall] = (mockSender.send as jest.Mock).mock.calls;
        expect(replyCall[1]).toBe(sendCall[1]);
        expect(replyCall[0]).toEqual(sendCall[0]);
      });

      it('still quotes a message with a decimal id', async () => {
        const activity = buildIncomingMessageActivity('typed', '1793257586722');
        context = buildActivityContext(activity);

        await context.reply('What is up?');

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/> What is up?');
      });

      it.each(['messageUpdate', 'messageDelete', 'messageReaction'] as const)(
        'still quotes a %s activity with a decimal id',
        async (type) => {
          const activity = {
            ...buildIncomingMessageActivity('edited', '1793257586722'),
            type,
            channelData: { eventType: type === 'messageUpdate' ? 'editMessage' : 'softDeleteMessage' },
          } as unknown as Activity;
          context = buildActivityContext(activity);

          await context.reply('What is up?');

          const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
          expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/> What is up?');
        }
      );

      it('still lets quote stamp an explicit message id on an invoke', async () => {
        const activity = {
          ...buildIncomingMessageActivity('ignored', 'f:7be43fc9-1111-2222-3333-444455556666'),
          type: 'invoke',
        } as unknown as Activity;
        context = buildActivityContext(activity);

        await context.quote('1793257586722', 'What is up?');

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.text).toEqual('<quoted messageId="1793257586722"/> What is up?');
      });
    });
  });

  describe('quote', () => {
    it('stamps quotedReply entity with given messageId', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      context = buildActivityContext(activity);

      await context.quote('arbitrary-msg-id', 'some text');

      expect(mockSender.send).toHaveBeenCalledTimes(1);
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.entities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'quotedReply',
            quotedReply: { messageId: 'arbitrary-msg-id' },
          }),
        ])
      );
    });

    it('prepends placeholder to text', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      context = buildActivityContext(activity);

      await context.quote('msg-42', 'reply text');

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.text).toEqual('<quoted messageId="msg-42"/> reply text');
    });

    it('sets placeholder as text when no text provided', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      context = buildActivityContext(activity);

      await context.quote('msg-42', { type: 'message' });

      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.text).toEqual('<quoted messageId="msg-42"/>');
    });
    
    it('reply to targeted message strips blockquote via addTargetedMessageInfo', async () => {
      const activity = new MessageActivity('Hello world')
        .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
        .withChannelId('test-channel')
        .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
        .withId('1793257586722');

      context = buildActivityContext(activity);

      await context.reply('Here is your agenda');

      expect(mockSender.send).toHaveBeenCalledTimes(1);
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      // reply quotes the numeric inbound id, then send() strips the quotedReply entity
      // and the <quoted .../> placeholder for targeted messages.
      expect(sentActivity.entities).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })])
      );
      expect(sentActivity.text).toEqual('Here is your agenda');
      expect(sentActivity.text).not.toContain('<quoted');
      expect(sentActivity.recipient).toEqual(
        expect.objectContaining({
          id: 'test-user',
          name: 'Test User',
          role: 'user',
          isTargeted: true,
        })
      );
      expect(sentActivity.entities).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'targetedMessageInfo',
            messageId: '1793257586722',
          }),
        ])
      );
    });

  });

  describe('send', () => {
    it('sends the activity to the sender plugin', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      context = buildActivityContext(activity);
      await context.send('What is up?');

      expect(mockSender.send).toHaveBeenCalledTimes(1);
      expect(mockSender.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: 'What is up?',
          type: 'message',
        }),
        mockRef
      );
    });

    it('accepts an omitted or undefined conversation reference', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      context = buildActivityContext(activity);
      const maybeRef = undefined as ConversationReference | undefined;

      await context.send('forwarded', maybeRef);
      await context.send('explicit', undefined);

      expect(mockSender.send).toHaveBeenCalledTimes(2);
      expect(mockSender.send).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: 'forwarded' }), mockRef);
      expect(mockSender.send).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: 'explicit' }), mockRef);
    });

    describe('reply chain placement', () => {
      const chatId = '19:user_bot@unq.gbl.spaces';
      const channelId = '19:channel@thread.tacv2';

      const buildInbound = (options: {
        conversationType: 'personal' | 'channel' | 'groupChat';
        conversationId: string;
        id: string;
        channelData?: Record<string, unknown>;
        type?: 'message' | 'typing';
      }) => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' })
          .withChannelId('test-channel')
          .withConversation({ id: options.conversationId, conversationType: options.conversationType, isGroup: false })
          .withId(options.id)
          .withChannelData(options.channelData ?? {});
        return activity;
      };

      const refFor = (conversationId: string, conversationType: 'personal' | 'channel' | 'groupChat'): ConversationReference => ({
        ...mockRef,
        conversation: { id: conversationId, conversationType, isGroup: false },
      });

      const lastCall = () => {
        expect(mockSender.send).toHaveBeenCalledTimes(1);
        return mockSender.send.mock.calls[0];
      };

      it('replies in the reply chain when the inbound is inside one, in a chat', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        await context.send('hi');

        const [params, sentRef, options] = lastCall();
        expect(params).toEqual(expect.objectContaining({ text: 'hi', type: 'message' }));
        expect(sentRef.conversation.id).toBe(chatId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('does not fall back to the inbound conversation in a chat when the reply chain route is not found', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );
        mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }));

        await expect(context.send('hi')).rejects.toThrow('Not Found');
        expect(mockSender.send).toHaveBeenCalledTimes(1);
      });

      it('replies in the reply chain in a group chat by the shape of the payload', async () => {
        const ref = refFor('19:group@thread.v2', 'groupChat');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: '19:group@thread.v2',
            id: 'reply-2',
            channelData: { chat: { id: '19:group@thread.v2' }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        await context.send('hi');

        const [, sentRef, options] = lastCall();
        expect(sentRef.conversation.id).toBe('19:group@thread.v2');
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('sends to the inbound conversation in a group chat when the payload carries no reply chain id', async () => {
        const ref = refFor('19:group@thread.v2', 'groupChat');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: '19:group@thread.v2',
            id: 'reply-2',
            channelData: { chat: { id: '19:group@thread.v2' } },
          }),
          { ref }
        );

        await context.send('hi');

        expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
      });

      it.each([
        ['a 404', 404],
        ['a 400', 400],
      ])('does not fall back in a group chat after %s from the reply chain route', async (_name, status) => {
        const ref = refFor('19:group@thread.v2', 'groupChat');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: '19:group@thread.v2',
            id: 'reply-2',
            channelData: { chat: { id: '19:group@thread.v2' }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );
        mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { response: { status } }));

        await expect(context.send('hi')).rejects.toThrow('Rejected');
        expect(mockSender.send).toHaveBeenCalledTimes(1);
      });

      it('does not fall back in a chat after a 400 from the reply chain route', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );
        mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { response: { status: 400 } }));

        await expect(context.send('hi')).rejects.toThrow('Bad Request');
        expect(mockSender.send).toHaveBeenCalledTimes(1);
      });

      it('replies in the reply chain in a meeting chat by the shape of the payload', async () => {
        const ref = refFor('19:meeting_abc@thread.v2', 'groupChat');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: '19:meeting_abc@thread.v2',
            id: 'reply-2',
            channelData: {
              chat: { id: '19:meeting_abc@thread.v2' },
              replyChain: { id: 'root-1' },
              meeting: { id: 'meeting-1' },
            },
          }),
          { ref }
        );

        await context.send('hi');

        const [, sentRef, options] = lastCall();
        expect(sentRef.conversation.id).toBe('19:meeting_abc@thread.v2');
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('creates the stream in the reply chain when the inbound is inside one, in a chat', () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        mockSender.createStream.mockClear();
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
          replyChain: { chatOrChannelId: chatId, replyChainId: 'root-1' },
        });
      });

      it('creates the stream in a thread under an eligible top-level message in a chat and in a group chat', () => {
        for (const conversationType of ['personal', 'groupChat'] as const) {
          const ref = refFor('a:conversation', conversationType);
          mockSender.createStream.mockClear();
          context = buildActivityContext(
            buildInbound({
              conversationType,
              conversationId: 'a:conversation',
              id: '100',
              channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
            }),
            { ref }
          );

          expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
            replyChain: { chatOrChannelId: chatId, replyChainId: '100' },
          });
        }
      });

      it('creates the stream in the reply chain for a group chat by the shape of the payload', () => {
        const ref = refFor('a:conversation', 'groupChat');
        mockSender.createStream.mockClear();
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: 'a:conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
          replyChain: { chatOrChannelId: chatId, replyChainId: 'root-1' },
        });
      });

      it('places nothing for an inbound activity that is not a message', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        mockSender.createStream.mockClear();
        const inbound = {
          ...buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          type: 'event',
        } as unknown as Activity;
        context = buildActivityContext(inbound, { ref });

        expect(mockSender.createStream).toHaveBeenCalledWith(ref, undefined);

        await context.send('hi');

        const [, sentRef, options] = lastCall();
        expect(sentRef.conversation.id).toBe('a:encrypted-conversation');
        expect(options).toBeUndefined();
      });

      it('creates the stream in the reply chain in a meeting chat by the shape of the payload', () => {
        const ref = refFor('19:meeting_abc@thread.v2', 'groupChat');
        mockSender.createStream.mockClear();
        context = buildActivityContext(
          buildInbound({
            conversationType: 'groupChat',
            conversationId: '19:meeting_abc@thread.v2',
            id: 'reply-2',
            channelData: {
              chat: { id: chatId },
              replyChain: { id: 'root-1' },
              meeting: { id: 'meeting-1' },
            },
          }),
          { ref }
        );

        expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
          replyChain: { chatOrChannelId: chatId, replyChainId: 'root-1' },
        });
      });

      it('sends to the inbound conversation when the inbound is a top-level message in a chat', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'root-1',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        await context.send('hi');

        expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
      });

      it('sends to the inbound conversation when the payload carries no reply chain id', async () => {
        const ref = refFor(chatId, 'personal');
        context = buildActivityContext(
          buildInbound({ conversationType: 'personal', conversationId: chatId, id: 'm-1', channelData: { chat: { id: chatId } } }),
          { ref }
        );

        await context.send('hi');

        expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
      });

      it('sends to the inbound conversation when the chat id is missing', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        await context.send('hi');

        expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
      });

      describe('in a channel', () => {
        const suffixed = `${channelId};messageid=root-1`;

        it('keeps sending to the inbound conversation when the payload has no reply chain id', async () => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { channel: { id: channelId } },
            }),
            { ref }
          );

          await context.send('hi');

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
          expect(mockSender.send.mock.calls[0]).toHaveLength(2);
          expect(mockSender.send.mock.calls[0][1].conversation.id).toBe(suffixed);
        });

        it.each([
          ['a thread reply', 'reply-2'],
          ['a root post', 'root-1'],
        ])('creates the stream in the reply chain of the thread for %s', (_name, id) => {
          const ref = refFor(suffixed, 'channel');
          mockSender.createStream.mockClear();
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id,
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );

          expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
            replyChain: { chatOrChannelId: channelId, replyChainId: 'root-1' },
          });
        });

        it.each([
          ['a blank channel id', { channel: { id: '  ' }, replyChain: { id: 'root-1' } }],
          ['a blank reply chain id', { channel: { id: channelId }, replyChain: { id: ' ' } }],
        ])('sends to the inbound conversation and creates the stream there for %s', async (_name, channelData) => {
          const ref = refFor(suffixed, 'channel');
          mockSender.createStream.mockClear();
          context = buildActivityContext(
            buildInbound({ conversationType: 'channel', conversationId: suffixed, id: 'reply-2', channelData }),
            { ref }
          );

          await context.send('hi');

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
          expect(mockSender.send.mock.calls[0]).toHaveLength(2);
          expect(mockSender.createStream).toHaveBeenCalledWith(ref, undefined);
        });

        it('replies in the reply chain of a root post', async () => {
          const ref = refFor(`${channelId};messageid=root-1`, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: `${channelId};messageid=root-1`,
              id: 'root-1',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );

          await context.send('hi');

          const [, sentRef, options] = mockSender.send.mock.calls[0];
          expect(sentRef.conversation.id).toBe(channelId);
          expect(options).toEqual({ replyChainId: 'root-1' });
        });

        it('replies in the reply chain of the thread when the payload carries a reply chain id', async () => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );

          await context.send('hi');

          const [, sentRef, options] = mockSender.send.mock.calls[0];
          expect(sentRef.conversation.id).toBe(channelId);
          expect(options).toEqual({ replyChainId: 'root-1' });
        });

        it('sends to the inbound conversation when the reply chain route is not found', async () => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }));

          await context.send('hi');

          expect(mockSender.send).toHaveBeenCalledTimes(2);
          expect(mockSender.send.mock.calls[1]).toEqual([expect.objectContaining({ text: 'hi' }), ref]);
        });

        it('does not fall back for an error other than a missing route', async () => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Bad Request'), { response: { status: 400 } }));

          await expect(context.send('hi')).rejects.toThrow('Bad Request');
          expect(mockSender.send).toHaveBeenCalledTimes(1);
        });

        it.each(['send', 'reply'] as const)('throws the error of the retry when ctx.%s retries after a 404 and the retry fails', async (method) => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            { ref }
          );
          mockSender.send
            .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
            .mockRejectedValueOnce(Object.assign(new Error('Retry failed'), { response: { status: 500 } }));

          await expect(context[method]('hi')).rejects.toThrow('Retry failed');
          expect(mockSender.send).toHaveBeenCalledTimes(2);
          expect(mockSender.send.mock.calls[1]).toEqual([expect.anything(), ref]);
        });

        it('keeps sending to the inbound conversation for a channel reply with no channel id', async () => {
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: 'reply-2',
              channelData: { replyChain: { id: 'root-1' } },
            }),
            { ref }
          );

          await context.send('hi');

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
        });
      });

      it.each([
        ['a blank chat id', { chat: { id: '   ' }, replyChain: { id: 'root-1' } }],
        ['a blank reply chain id', { chat: { id: chatId }, replyChain: { id: '  ' } }],
      ])('sends to the inbound conversation and creates the stream there in a chat for %s', async (_name, channelData) => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        mockSender.createStream.mockClear();
        context = buildActivityContext(
          buildInbound({ conversationType: 'personal', conversationId: 'a:encrypted-conversation', id: 'reply-2', channelData }),
          { ref }
        );

        await context.send('hi');

        expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), ref);
        expect(mockSender.send.mock.calls[0]).toHaveLength(2);
        expect(mockSender.createStream).toHaveBeenCalledWith(ref, undefined);
      });

      describe('for inbound cards, invokes and message events', () => {
        const buildShape = (options: {
          type: string;
          id?: string;
          replyToId?: string;
          value?: unknown;
          channelData?: Record<string, unknown>;
          conversationType?: 'personal' | 'channel' | 'groupChat';
        }) => {
          const conversationType = options.conversationType ?? 'personal';
          const conversationId = conversationType === 'channel' ? `${channelId};messageid=100` : 'a:encrypted-conversation';
          const activity = {
            type: options.type,
            id: options.id ?? 'f:client-id',
            replyToId: options.replyToId,
            value: options.value,
            channelId: 'test-channel',
            from: { id: 'test-user', name: 'Test User', role: 'user' },
            recipient: { id: 'bot-id', name: 'Bot', role: 'bot' },
            conversation: { id: conversationId, conversationType, isGroup: false },
            channelData: options.channelData ?? {},
          } as unknown as Activity;
          return { activity, ref: refFor(conversationId, conversationType) };
        };

        const chatChannelData = (replyChainId: string, extra: Record<string, unknown> = {}) => ({
          chat: { id: chatId },
          replyChain: { id: replyChainId },
          ...extra,
        });
        const fromCard = { source: { name: 'message' } };

        const sendFrom = async (shape: ReturnType<typeof buildShape>) => {
          context = buildActivityContext(shape.activity, { ref: shape.ref });
          await context.send('hi');
          const [, sentRef, options] = mockSender.send.mock.calls[0];
          return { conversationId: sentRef.conversation.id as string, options };
        };

        it.each([
          ['a messageBack or Action.Submit message', { type: 'message', replyToId: '105' }, fromCard],
          ['an adaptiveCard/action invoke', { type: 'invoke', replyToId: '105' }, {}],
          ['a message action invoke', { type: 'invoke', value: { messagePayload: { id: '105' } } }, {}],
          ['a reaction', { type: 'messageReaction', id: '105', replyToId: '105' }, {}],
          ['an edit', { type: 'messageUpdate', id: '105' }, {}],
          ['a delete', { type: 'messageDelete', id: '105' }, {}],
        ])('replies in the thread for %s on a message inside a thread', async (_name, shape, extra) => {
          const result = await sendFrom(buildShape({ ...shape, channelData: chatChannelData('100', extra) }));

          expect(result.conversationId).toBe(chatId);
          expect(result.options).toEqual({ replyChainId: '100' });
        });

        it.each([
          ['a messageBack or Action.Submit message', { type: 'message', replyToId: '100' }, fromCard],
          ['an adaptiveCard/action invoke', { type: 'invoke', replyToId: '100' }, {}],
          ['a message action invoke', { type: 'invoke', value: { messagePayload: { id: '100' } } }, {}],
          ['a reaction', { type: 'messageReaction', id: '100', replyToId: '100' }, {}],
          ['an edit', { type: 'messageUpdate', id: '100' }, {}],
          ['a delete', { type: 'messageDelete', id: '100' }, {}],
        ])('sends to the inbound conversation for %s on a top-level message', async (_name, shape, extra) => {
          const result = await sendFrom(buildShape({ ...shape, channelData: chatChannelData('100', extra) }));

          expect(result.conversationId).toBe('a:encrypted-conversation');
          expect(result.options).toBeUndefined();
        });

        it('does not place a reaction that has no replyToId, and does not use its own id instead', async () => {
          const result = await sendFrom(
            buildShape({ type: 'messageReaction', id: '105', channelData: chatChannelData('100') })
          );

          expect(result.conversationId).toBe('a:encrypted-conversation');
          expect(result.options).toBeUndefined();
        });

        it('places a reaction by its replyToId when its own id differs', async () => {
          const result = await sendFrom(
            buildShape({ type: 'messageReaction', id: '100', replyToId: '105', channelData: chatChannelData('100') })
          );

          expect(result.conversationId).toBe(chatId);
          expect(result.options).toEqual({ replyChainId: '100' });
        });

        it('compares a message action with the message payload id, not the reply id', async () => {
          const result = await sendFrom(
            buildShape({
              type: 'invoke',
              replyToId: '100',
              value: { messagePayload: { id: '105' } },
              channelData: chatChannelData('100'),
            })
          );

          expect(result.options).toEqual({ replyChainId: '100' });
        });

        it.each([
          ['an encrypted replyToId', '1:abc'],
          ['a replyToId of 0', '0'],
          ['an all-zero replyToId', '000'],
          ['a replyToId with other characters', '12a'],
          ['a replyToId with a prefix before the digits', 'x105'],
          ['an empty replyToId', ''],
        ])('does not place a card message or invoke with %s', async (_name, replyToId) => {
          for (const type of ['message', 'invoke']) {
            mockSender.send.mockClear();
            const result = await sendFrom(
              buildShape({ type, replyToId, channelData: chatChannelData('100', type === 'message' ? fromCard : {}) })
            );

            expect(result.conversationId).toBe('a:encrypted-conversation');
            expect(result.options).toBeUndefined();
          }
        });

        it.each([
          ['null', null],
          ['a string', 'payload'],
          ['an object without a message payload', { action: { type: 'Action.Execute' } }],
          ['an object with an empty message payload', { messagePayload: null }],
        ])('compares an invoke whose value is %s with its replyToId', async (_name, value) => {
          const inside = await sendFrom(
            buildShape({ type: 'invoke', replyToId: '105', value, channelData: chatChannelData('100') })
          );

          expect(inside.conversationId).toBe(chatId);
          expect(inside.options).toEqual({ replyChainId: '100' });

          mockSender.send.mockClear();
          const topLevel = await sendFrom(
            buildShape({ type: 'invoke', replyToId: '100', value, channelData: chatChannelData('100') })
          );

          expect(topLevel.conversationId).toBe('a:encrypted-conversation');
          expect(topLevel.options).toBeUndefined();
        });

        it('does not place a card message without a replyToId', async () => {
          const result = await sendFrom(buildShape({ type: 'message', channelData: chatChannelData('100', fromCard) }));

          expect(result.options).toBeUndefined();
        });

        it('places an invoke that is not tied to a message when the payload has a reply chain id', async () => {
          const result = await sendFrom(buildShape({ type: 'invoke', channelData: chatChannelData('100') }));

          expect(result.conversationId).toBe(chatId);
          expect(result.options).toEqual({ replyChainId: '100' });
        });

        it('does not place an invoke that is not tied to a message when the payload has no reply chain id', async () => {
          const result = await sendFrom(buildShape({ type: 'invoke', channelData: { chat: { id: chatId } } }));

          expect(result.options).toBeUndefined();
        });

        it.each(['conversationUpdate', 'installationUpdate', 'event', 'typing'])('never places a %s', async (type) => {
          const result = await sendFrom(buildShape({ type, id: '105', channelData: chatChannelData('100') }));

          expect(result.conversationId).toBe('a:encrypted-conversation');
          expect(result.options).toBeUndefined();
        });

        it.each(['message', 'invoke', 'messageReaction'])('places a %s in a group chat by the shape of the payload', async (type) => {
          const result = await sendFrom(
            buildShape({ type, id: '105', replyToId: '105', conversationType: 'groupChat', channelData: chatChannelData('100') })
          );

          expect(result.conversationId).toBe(chatId);
          expect(result.options).toEqual({ replyChainId: '100' });
        });

        it('does not place a message in a channel when the payload has no reply chain id', async () => {
          const result = await sendFrom(
            buildShape({
              type: 'message',
              id: '105',
              conversationType: 'channel',
              channelData: { channel: { id: channelId } },
            })
          );

          expect(result.conversationId).toBe(`${channelId};messageid=100`);
          expect(result.options).toBeUndefined();
        });

        it('does not place an invoke or reaction in a channel', async () => {
          for (const type of ['invoke', 'messageReaction']) {
            mockSender.send.mockClear();
            const result = await sendFrom(
              buildShape({
                type,
                id: '105',
                replyToId: '105',
                conversationType: 'channel',
                channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
              })
            );

            expect(result.conversationId).toBe(`${channelId};messageid=100`);
            expect(result.options).toBeUndefined();
          }
        });

        it('places a card message in a channel in the reply chain of the thread', async () => {
          const result = await sendFrom(
            buildShape({
              type: 'message',
              replyToId: '105',
              conversationType: 'channel',
              channelData: { channel: { id: channelId }, replyChain: { id: '100' }, ...fromCard },
            })
          );

          expect(result.conversationId).toBe(channelId);
          expect(result.options).toEqual({ replyChainId: '100' });
        });
      });

      describe('when placement does not apply', () => {
        const replyInChain = () =>
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: 'reply-2',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          });

        it('does not place an update of an existing message', async () => {
          const ref = refFor('a:encrypted-conversation', 'personal');
          context = buildActivityContext(replyInChain(), { ref });

          await context.send({ type: 'message', text: 'edited', id: 'existing-1' });

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ id: 'existing-1' }), ref);
        });

        it('does not place a send to a different conversation', async () => {
          const ref = refFor('a:encrypted-conversation', 'personal');
          context = buildActivityContext(replyInChain(), { ref });
          const otherRef = refFor('other-conversation', 'personal');

          await context.send('hi', otherRef);

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi' }), otherRef);
        });

        it('places a send that names the same conversation as the inbound', async () => {
          const ref = refFor('a:encrypted-conversation', 'personal');
          context = buildActivityContext(replyInChain(), { ref });

          await context.send('hi', refFor('a:encrypted-conversation', 'personal'));

          expect(lastCall()[2]).toEqual({ replyChainId: 'root-1' });
        });
      });

      describe('for a typing activity', () => {
        const typingInChat = (conversationType: 'personal' | 'groupChat', id: string) => {
          const conversationId = conversationType === 'personal' ? 'a:encrypted-conversation' : '19:group@thread.v2';
          const ref = refFor(conversationId, conversationType);
          context = buildActivityContext(
            buildInbound({
              conversationType,
              conversationId,
              id,
              channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
            }),
            { ref }
          );
          return ref;
        };

        it.each(['personal', 'groupChat'] as const)('places a typing activity in the reply chain when the inbound in a %s chat is inside a thread', async (conversationType) => {
          typingInChat(conversationType, '105');

          await context.send({ type: 'typing' });

          const [params, sentRef, options] = lastCall();
          expect(params.type).toBe('typing');
          expect(sentRef.conversation.id).toBe(chatId);
          expect(options).toEqual({ replyChainId: '100' });
        });

        it('sends a typing activity to the inbound conversation when the inbound is a top-level message in a chat', async () => {
          const ref = typingInChat('personal', '100');

          await context.send({ type: 'typing' });

          expect(mockSender.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'typing' }), ref);
          expect(mockSender.send.mock.calls[0]).toHaveLength(2);
        });

        it('places a typing activity sent with reply like send, without a quote', async () => {
          typingInChat('personal', '105');

          await context.reply({ type: 'typing' });

          const [params, sentRef, options] = lastCall();
          expect(params.type).toBe('typing');
          expect(params.entities).toBeUndefined();
          expect(sentRef.conversation.id).toBe(chatId);
          expect(options).toEqual({ replyChainId: '100' });
        });

        it.each([
          ['a 404', 404],
          ['a 400', 400],
        ])('does not fall back in a chat after %s from the reply chain route', async (_name, status) => {
          typingInChat('personal', '105');
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { response: { status } }));

          await expect(context.send({ type: 'typing' })).rejects.toThrow('Rejected');
          expect(mockSender.send).toHaveBeenCalledTimes(1);
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });
        });

        it('places a typing activity in the reply chain of a channel thread, and sends to the inbound conversation after a 404', async () => {
          const suffixed = `${channelId};messageid=100`;
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: '105',
              channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
            }),
            { ref }
          );
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }));

          await context.send({ type: 'typing' });

          expect(mockSender.send).toHaveBeenCalledTimes(2);
          const [, firstRef, firstOptions] = mockSender.send.mock.calls[0];
          expect(firstRef.conversation.id).toBe(channelId);
          expect(firstOptions).toEqual({ replyChainId: '100' });
          expect(mockSender.send.mock.calls[1]).toEqual([expect.objectContaining({ type: 'typing' }), ref]);
        });
      });

      describe('reply mode', () => {
        const suffixedChannel = `${channelId};messageid=100`;
        const shapes: Record<string, () => { inbound: Activity; ref: ConversationReference }> = {
          'a message inside a chat thread': () => ({
            inbound: buildInbound({
              conversationType: 'personal',
              conversationId: 'a:encrypted-conversation',
              id: '105',
              channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
            }),
            ref: refFor('a:encrypted-conversation', 'personal'),
          }),
          'a top-level chat message': () => ({
            inbound: buildInbound({
              conversationType: 'groupChat',
              conversationId: '19:group@thread.v2',
              id: '100',
              channelData: { chat: { id: '19:group@thread.v2' }, replyChain: { id: '100' } },
            }),
            ref: refFor('19:group@thread.v2', 'groupChat'),
          }),
          'a channel message': () => ({
            inbound: buildInbound({
              conversationType: 'channel',
              conversationId: suffixedChannel,
              id: '105',
              channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
            }),
            ref: refFor(suffixedChannel, 'channel'),
          }),
          'a channel edit': () => ({
            inbound: {
              ...buildInbound({
                conversationType: 'channel',
                conversationId: suffixedChannel,
                id: '105',
                channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
              }),
              type: 'messageUpdate',
            } as unknown as Activity,
            ref: refFor(suffixedChannel, 'channel'),
          }),
        };

        const quoted = () =>
          (lastCall()[0].entities ?? []).some((entity: { type: string }) => entity.type === 'quotedReply');

        const replyFrom = async (shape: string, replyMode?: unknown, options?: unknown) => {
          const { inbound, ref } = shapes[shape]();
          context = buildActivityContext(inbound, { ref, replyMode: replyMode as ReplyMode });
          await context.reply('hi', options as ReplyOptions);
        };

        it.each(Object.keys(shapes))('leaves out the quote in thread mode for %s', async (shape) => {
          await replyFrom(shape, 'thread');

          expect(quoted()).toBe(false);
        });

        it.each(
          Object.keys(shapes).flatMap((shape) => [['combined', shape], ['quote', shape]])
        )('keeps the quote in %s mode for %s', async (mode, shape) => {
          await replyFrom(shape, mode);

          expect(quoted()).toBe(true);
        });

        it('still places a thread mode reply inside a chat thread', async () => {
          await replyFrom('a message inside a chat thread', 'thread');

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe(chatId);
          expect(options).toEqual({ replyChainId: '100' });
        });

        it.each([
          ['a message inside a chat thread', () => chatId],
          ['a channel message', () => channelId],
        ])('keeps a quote mode reply in the thread for %s', async (shape, destination) => {
          await replyFrom(shape, 'quote');

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe(destination());
          expect(options).toEqual({ replyChainId: '100' });
        });

        it('starts a thread for a top-level chat message when the call passes thread mode over an app set to quote', async () => {
          await replyFrom('a top-level chat message', 'quote', { replyMode: 'thread' });

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe('19:group@thread.v2');
          expect(options).toEqual({ replyChainId: '100' });
        });

        it('keeps a top-level chat reply at top level when the call passes quote mode over an app set to thread', async () => {
          await replyFrom('a top-level chat message', 'thread', { replyMode: 'quote' });

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe('19:group@thread.v2');
          expect(options).toBeUndefined();
          expect(quoted()).toBe(true);
        });

        it('keeps the quote in thread mode for a channel activity without a reply chain id', async () => {
          const ref = refFor(suffixedChannel, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixedChannel,
              id: '105',
              channelData: { channel: { id: channelId } },
            }),
            { ref, replyMode: 'thread' }
          );

          await context.reply('hi');

          expect(quoted()).toBe(true);
        });

        it('keeps the quote in thread mode when the inbound has no chat or reply chain id', async () => {
          const ref = refFor('19:meeting_abc@thread.v2', 'groupChat');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'groupChat',
              conversationId: '19:meeting_abc@thread.v2',
              id: '105',
              channelData: { meeting: { id: 'meeting-1' } },
            }),
            { ref, replyMode: 'thread' }
          );

          await context.reply('hi');

          expect(quoted()).toBe(true);
          expect(mockSender.send).toHaveBeenCalledWith(expect.anything(), ref);
        });

        it('reads only channelData to decide the quote: a channel payload with a blank channel id and no chat id keeps it in thread mode', async () => {
          const ref = refFor(suffixedChannel, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixedChannel,
              id: '105',
              channelData: { channel: { id: '  ' }, replyChain: { id: '100' } },
            }),
            { ref, replyMode: 'thread' }
          );

          await context.reply('hi');

          expect(quoted()).toBe(true);
        });

        it('keeps the quote in thread mode for a channel payload with a chat id instead of a channel id, which is not placed', async () => {
          const ref = refFor(suffixedChannel, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixedChannel,
              id: '105',
              channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
            }),
            { ref, replyMode: 'thread' }
          );

          await context.reply('hi');

          expect(quoted()).toBe(true);
          expect(lastCall()).toEqual([expect.anything(), ref]);
        });

        it('keeps the quote in thread mode for a payload with channel and reply chain ids but no conversation type, which is not placed', async () => {
          const ref = refFor(suffixedChannel, 'channel');
          const inbound = buildInbound({
            conversationType: 'channel',
            conversationId: suffixedChannel,
            id: '105',
            channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
          });
          delete (inbound.conversation as { conversationType?: string }).conversationType;
          context = buildActivityContext(inbound, { ref, replyMode: 'thread' });

          await context.reply('hi');

          expect(quoted()).toBe(true);
          expect(lastCall()).toEqual([expect.anything(), ref]);
        });

        it('lets the per-call reply mode override the app setting', async () => {
          await replyFrom('a message inside a chat thread', 'quote', { replyMode: 'thread' });
          expect(quoted()).toBe(false);

          mockSender.send.mockClear();
          await replyFrom('a message inside a chat thread', 'thread', { replyMode: 'quote' });
          expect(quoted()).toBe(true);
        });

        it('uses the app setting when the call passes options without a reply mode', async () => {
          await replyFrom('a message inside a chat thread', 'thread', {});

          expect(quoted()).toBe(false);
        });

        it('quotes by default when neither the app nor the call sets a reply mode', async () => {
          await replyFrom('a message inside a chat thread');

          expect(quoted()).toBe(true);
        });

        it('treats an unknown reply mode like combined', async () => {
          await replyFrom('a message inside a chat thread', 'threads');

          expect(quoted()).toBe(true);
        });
      });

      describe('the sent event', () => {
        it.each(['send', 'reply'] as const)('emits sent once with the inbound conversation when ctx.%s in a channel retries after a 404', async (method) => {
          const suffixed = `${channelId};messageid=100`;
          const ref = refFor(suffixed, 'channel');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'channel',
              conversationId: suffixed,
              id: '105',
              channelData: { channel: { id: channelId }, replyChain: { id: '100' } },
            }),
            { ref }
          );
          mockSender.send
            .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { response: { status: 404 } }))
            .mockResolvedValueOnce({ id: 'sent-1' });
          const sent = jest.fn();
          context.events.on('sent', sent);

          await context[method]('hi');

          expect(mockSender.send).toHaveBeenCalledTimes(2);
          expect(sent).toHaveBeenCalledTimes(1);
          expect(sent).toHaveBeenCalledWith({ ref, activity: { id: 'sent-1' } });
        });

        it('does not emit sent when the send throws', async () => {
          const ref = refFor('a:encrypted-conversation', 'personal');
          context = buildActivityContext(
            buildInbound({
              conversationType: 'personal',
              conversationId: 'a:encrypted-conversation',
              id: '105',
              channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
            }),
            { ref }
          );
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { response: { status: 400 } }));
          const sent = jest.fn();
          context.events.on('sent', sent);

          await expect(context.reply('hi')).rejects.toThrow('Rejected');
          expect(sent).not.toHaveBeenCalled();
        });
      });

      describe('replies at top level in a chat', () => {
        const groupId = '19:group@thread.v2';
        const fromCard = { source: { name: 'message' } };
        type OriginShape = { type: string; id?: string; replyToId?: string; value?: unknown; extra?: Record<string, unknown> };

        const topLevel = (
          conversationType: 'personal' | 'groupChat',
          shape: OriginShape
        ) => {
          const conversationId = conversationType === 'personal' ? 'a:encrypted-conversation' : groupId;
          const destination = conversationType === 'personal' ? chatId : groupId;
          const activity = {
            type: shape.type,
            id: shape.id ?? 'f:client-id',
            replyToId: shape.replyToId,
            value: shape.value,
            text: 'Hello world',
            channelId: 'test-channel',
            from: { id: 'test-user', name: 'Test User', role: 'user' },
            recipient: { id: 'bot-id', name: 'Bot', role: 'bot' },
            conversation: { id: conversationId, conversationType, isGroup: conversationType === 'groupChat' },
            channelData: { chat: { id: destination }, replyChain: { id: '100' }, ...shape.extra },
          } as unknown as Activity;
          return { activity, ref: refFor(conversationId, conversationType), destination };
        };

        const origins: Array<[string, OriginShape]> = [
          ['a message', { type: 'message', id: '100' }],
          ['a messageBack or Action.Submit message', { type: 'message', replyToId: '100', extra: fromCard }],
          ['an adaptiveCard/action invoke', { type: 'invoke', replyToId: '100' }],
          ['a message action invoke', { type: 'invoke', value: { messagePayload: { id: '100' } } }],
          ['a reaction', { type: 'messageReaction', id: '100', replyToId: '100' }],
          ['an edit', { type: 'messageUpdate', id: '100' }],
          ['a delete', { type: 'messageDelete', id: '100' }],
        ];
        const cases = (['personal', 'groupChat'] as const).flatMap((conversationType) =>
          origins.map(([name, shape]) => [name, conversationType, shape] as const)
        );

        const replyAtTopLevel = async (
          conversationType: 'personal' | 'groupChat',
          shape: OriginShape,
          replyMode?: ReplyMode
        ) => {
          const { activity, ref, destination } = topLevel(conversationType, shape);
          context = buildActivityContext(activity, { ref, replyMode });
          await context.reply('hi');
          return { ref, destination };
        };

        it.each(cases)('starts a thread under the origin message for %s in a %s chat by default', async (_name, conversationType, shape) => {
          const { destination } = await replyAtTopLevel(conversationType, shape);

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe(destination);
          expect(options).toEqual({ replyChainId: '100' });
        });

        it.each(cases)('starts a thread under the origin message for %s in a %s chat in thread mode', async (_name, conversationType, shape) => {
          const { destination } = await replyAtTopLevel(conversationType, shape, 'thread');

          const [, sentRef, options] = lastCall();
          expect(sentRef.conversation.id).toBe(destination);
          expect(options).toEqual({ replyChainId: '100' });
        });

        it.each(cases)('keeps the reply at top level for %s in a %s chat in quote mode', async (_name, conversationType, shape) => {
          const { ref } = await replyAtTopLevel(conversationType, shape, 'quote');

          expect(mockSender.send).toHaveBeenCalledTimes(1);
          expect(lastCall()).toEqual([expect.anything(), ref]);
        });

        it('quotes the inbound message in the new thread in combined mode, and leaves the quote out in thread mode', async () => {
          await replyAtTopLevel('groupChat', { type: 'message', id: '100' }, 'combined');
          expect(lastCall()[0].text).toBe('<quoted messageId="100"/> hi');
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });

          mockSender.send.mockClear();
          await replyAtTopLevel('groupChat', { type: 'message', id: '100' }, 'thread');
          expect(lastCall()[0].text).toBe('hi');
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });
        });

        it('quotes the reacted message in the new thread for a reaction in combined mode, and leaves the quote out in thread mode', async () => {
          const reaction: OriginShape = { type: 'messageReaction', id: '100', replyToId: '100' };

          await replyAtTopLevel('groupChat', reaction);
          expect(lastCall()[0].text).toBe('<quoted messageId="100"/> hi');
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });

          mockSender.send.mockClear();
          await replyAtTopLevel('groupChat', reaction, 'thread');
          expect(lastCall()[0].text).toBe('hi');
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });
        });

        it.each([
          ['a card message with an f: replyToId', { type: 'message', replyToId: 'f:7be43fc9', extra: fromCard }],
          ['a card message without a replyToId', { type: 'message', extra: fromCard }],
          ['an invoke with an encrypted replyToId', { type: 'invoke', replyToId: '1:abc' }],
          ['a reaction without a replyToId', { type: 'messageReaction', id: '100' }],
        ])('keeps the reply at top level when the origin message cannot start a thread: %s', async (_name, shape) => {
          const { ref } = await replyAtTopLevel('personal', shape);

          expect(lastCall()).toEqual([expect.anything(), ref]);
        });

        it('keeps the quote in thread mode when the reply stays at top level because the origin message cannot start a thread', async () => {
          const { ref } = await replyAtTopLevel('personal', { type: 'messageReaction', id: '100' }, 'thread');

          const [params, sentRef, options] = lastCall();
          expect(sentRef).toBe(ref);
          expect(options).toBeUndefined();
          expect(params.text).toBe('<quoted messageId="100"/> hi');
        });

        it.each(['personal', 'groupChat'] as const)('updates a reply that started a thread in a %s chat through the inbound conversation', async (conversationType) => {
          const { ref, destination } = await replyAtTopLevel(conversationType, { type: 'message', id: '100' });
          expect(mockSender.send.mock.calls[0][1].conversation.id).toBe(destination);
          expect(mockSender.send.mock.calls[0][2]).toEqual({ replyChainId: '100' });

          await context.send({ type: 'message', id: 'sent-1', text: 'Done' });

          expect(mockSender.send).toHaveBeenCalledTimes(2);
          expect(mockSender.send.mock.calls[1]).toEqual([expect.objectContaining({ id: 'sent-1', text: 'Done' }), ref]);
        });

        it('keeps the reply at top level when the origin and reply chain ids match but are not message ids', async () => {
          const { activity, ref } = topLevel('personal', { type: 'invoke', replyToId: 'f:root', extra: { replyChain: { id: 'f:root' } } });
          context = buildActivityContext(activity, { ref });

          await context.reply('hi');

          expect(lastCall()).toEqual([expect.anything(), ref]);
        });

        it('does not start a thread for a typing activity sent with reply', async () => {
          const { activity, ref } = topLevel('personal', { type: 'message', id: '100' });
          context = buildActivityContext(activity, { ref });

          await context.reply({ type: 'typing' });

          expect(lastCall()).toEqual([expect.objectContaining({ type: 'typing' }), ref]);
        });

        it('keeps send and quote at top level while the default stream threads', async () => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          mockSender.createStream.mockClear();
          (mockApiClient as unknown as { fromServiceUrl: jest.Mock }).fromServiceUrl = jest.fn().mockReturnValue({});
          context = buildActivityContext(activity, { ref });

          await context.send('hi');
          await context.quote('100', 'hi');

          expect(mockSender.send.mock.calls).toEqual([
            [expect.anything(), ref],
            [expect.anything(), ref],
          ]);
          expect(mockSender.createStream).toHaveBeenCalledWith(ref, {
            replyChain: { chatOrChannelId: ref.conversation.id, replyChainId: '100' },
          });
        });

        it.each([
          ['starts a thread for a standalone plan completion', false],
          ['keeps a standalone plan completion at top level for a targeted message', true],
        ])('%s while plan updates stay at top level', async (_, targeted) => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          if (targeted) (activity.recipient as { isTargeted?: boolean }).isTargeted = true;
          const conversations = {
            createActivity: jest.fn().mockResolvedValue({ id: 'sent' }),
            createReplyChainActivity: jest.fn().mockResolvedValue({ id: 'sent' }),
          };
          (mockApiClient as unknown as { fromServiceUrl: jest.Mock }).fromServiceUrl = jest.fn().mockReturnValue({ conversations });
          context = buildActivityContext(activity, { ref });

          await context.plan().start([]);
          await context.plan().complete('Done');

          if (targeted) {
            expect(conversations.createActivity).toHaveBeenCalledTimes(2);
            expect(conversations.createReplyChainActivity).not.toHaveBeenCalled();
          } else {
            expect(conversations.createActivity).toHaveBeenCalledTimes(1);
            expect(conversations.createActivity.mock.calls[0][1]).toMatchObject({ type: 'typing' });
            expect(conversations.createReplyChainActivity).toHaveBeenCalledWith(
              ref.conversation.id, '100', expect.objectContaining({ type: 'message', text: 'Done' })
            );
          }
        });

        it('does not start a thread for send when the app reply mode is thread', async () => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          context = buildActivityContext(activity, { ref, replyMode: 'thread' });

          await context.send('hi');

          expect(mockSender.send.mock.calls).toEqual([[expect.objectContaining({ text: 'hi' }), ref]]);
        });

        it.each([
          ['a 404', 404],
          ['a 400', 400],
        ])('throws after %s from the reply chain route, without sending to top level', async (_name, status) => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          context = buildActivityContext(activity, { ref });
          mockSender.send.mockRejectedValueOnce(Object.assign(new Error('Rejected'), { response: { status } }));

          await expect(context.reply('hi')).rejects.toThrow('Rejected');
          expect(mockSender.send).toHaveBeenCalledTimes(1);
          expect(lastCall()[2]).toEqual({ replyChainId: '100' });
        });

        it('does not start a thread for a targeted inbound message at top level in a group chat, even with a reply chain id', async () => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          (activity.recipient as { isTargeted?: boolean }).isTargeted = true;
          context = buildActivityContext(activity, { ref });

          await context.reply('hi');

          const [params, sentRef, options] = lastCall();
          expect(params.recipient).toEqual(expect.objectContaining({ id: 'test-user', isTargeted: true }));
          expect(params.entities).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })]));
          expect(sentRef).toBe(ref);
          expect(options).toBeUndefined();
        });

        it('keeps a targeted reply at top level in quote mode for a targeted inbound message in a group chat', async () => {
          const { activity, ref } = topLevel('groupChat', { type: 'message', id: '100' });
          (activity.recipient as { isTargeted?: boolean }).isTargeted = true;
          context = buildActivityContext(activity, { ref, replyMode: 'quote' });

          await context.reply('hi');

          const [params, sentRef, options] = lastCall();
          expect(params.recipient).toEqual(expect.objectContaining({ id: 'test-user', isTargeted: true }));
          expect(params.entities).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })]));
          expect(sentRef).toBe(ref);
          expect(options).toBeUndefined();
        });

        it('treats an unknown reply mode like combined at top level', async () => {
          const { destination } = await replyAtTopLevel('groupChat', { type: 'message', id: '100' }, 'threads' as ReplyMode);

          const [params, sentRef, options] = lastCall();
          expect(params.text).toBe('<quoted messageId="100"/> hi');
          expect(sentRef.conversation.id).toBe(destination);
          expect(options).toEqual({ replyChainId: '100' });
        });
      });

      it('keeps the quote when replying inside a reply chain', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        context = buildActivityContext(
          buildInbound({
            conversationType: 'personal',
            conversationId: 'a:encrypted-conversation',
            id: '1793257586005',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          }),
          { ref }
        );

        await context.reply('hi');

        const [params, sentRef, options] = lastCall();
        expect(params.entities).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })])
        );
        expect(sentRef.conversation.id).toBe(chatId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('keeps a message targeted when it is placed in the reply chain of a targeted inbound message', async () => {
        const ref = refFor('a:encrypted-conversation', 'personal');
        const inbound = buildInbound({
          conversationType: 'personal',
          conversationId: 'a:encrypted-conversation',
          id: 'reply-2',
          channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
        }).withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true);
        context = buildActivityContext(inbound, { ref });

        await context.send('only for you');

        const [params, sentRef, options] = lastCall();
        expect(params.recipient).toEqual(expect.objectContaining({ id: 'test-user', isTargeted: true }));
        expect(sentRef.conversation.id).toBe(chatId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });
    });

    describe('targeted messages', () => {
      it('defaults send to targeted when inbound message is targeted', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('test-activity-id');
        context = buildActivityContext(activity);

        await context.send('Secret message');

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Secret message',
            type: 'message',
            recipient: expect.objectContaining({ id: 'test-user', name: 'Test User', role: 'user', isTargeted: true }),
          }),
          mockRef
        );
      });

      it('does not default send to targeted for a different conversation', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('test-activity-id');
        context = buildActivityContext(activity);

        const otherRef = {
          ...mockRef,
          conversation: {
            ...mockRef.conversation,
            id: 'other-conversation',
          },
        };

        await context.send('Secret message', otherRef);

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Secret message',
            type: 'message',
          }),
          otherRef
        );
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.recipient).toBeUndefined();
        expect(sentActivity.entities).toBeUndefined();
      });

      it('does not default send to targeted when an explicit different recipient is supplied', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('test-activity-id');
        context = buildActivityContext(activity);

        const otherRecipient = { id: 'other-user', name: 'Other User', role: 'user' as const };
        await context.send(new MessageActivity('Public message').withRecipient(otherRecipient));

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity).toEqual(
          expect.objectContaining({
            text: 'Public message',
            type: 'message',
            recipient: expect.objectContaining(otherRecipient),
          })
        );
        expect(sentActivity.recipient.isTargeted).toBeUndefined();
        expect(sentActivity.entities).toBeUndefined();
      });

      it('sends targeted message with recipient from incoming activity', async () => {
        const activity = buildIncomingMessageActivity('Hello world');
        context = buildActivityContext(activity);

        const targetedActivity = new MessageActivity('Secret message')
          .withRecipient({ id: 'test-user', name: 'Test User', role: 'user' }, true);

        await context.send(targetedActivity);

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Secret message',
            type: 'message',
            recipient: expect.objectContaining({ id: 'test-user', name: 'Test User', role: 'user', isTargeted: true }),
          }),
          mockRef
        );
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).toBeUndefined();
      });

      it('allows explicitly public send from a targeted inbound message', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('test-activity-id');
        context = buildActivityContext(activity);

        await context.send(new MessageActivity('Public message').withRecipient(activity.from));

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity).toEqual(
          expect.objectContaining({
            text: 'Public message',
            type: 'message',
            recipient: expect.objectContaining({ id: 'test-user', name: 'Test User', role: 'user' }),
          })
        );
        expect(sentActivity.recipient.isTargeted).toBeUndefined();
        expect(sentActivity.entities).toBeUndefined();
      });

      it('keeps an explicit quote on a targeted send when the inbound message is not targeted', async () => {
        context = buildActivityContext(buildIncomingMessageActivity('Hello world'));

        await context.send(
          new MessageActivity('Secret message')
            .withRecipient({ id: 'explicit-user-id', name: '', role: 'user' }, true)
            .addQuote('quoted-message-1')
        );

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'quotedReply', quotedReply: { messageId: 'quoted-message-1' } })])
        );
        expect(sentActivity.entities).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'targetedMessageInfo' })])
        );
        expect(sentActivity.text).toContain('<quoted messageId="quoted-message-1"/>');
      });

      it('removes the quote of the inbound message when replying to a targeted message', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('1793257586005');
        context = buildActivityContext(activity);

        await context.reply('Here is your agenda');

        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })])
        );
        expect(sentActivity.text).not.toContain('<quoted messageId="1793257586005"/>');
        expect(sentActivity.entities).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'targetedMessageInfo', messageId: '1793257586005' })])
        );
      });

      it('sends targeted message with explicit recipient id', async () => {
        const activity = buildIncomingMessageActivity('Hello world');
        context = buildActivityContext(activity);

        const targetedActivity = new MessageActivity('Secret message')
          .withRecipient({ id: 'explicit-user-id', name: '', role: 'user' }, true);

        await context.send(targetedActivity);

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Secret message',
            type: 'message',
            recipient: expect.objectContaining({ id: 'explicit-user-id', name: '', role: 'user', isTargeted: true }),
          }),
          mockRef
        );
      });

      it('does not set recipient for targeted message updates', async () => {
        const activity = buildIncomingMessageActivity('Hello world');
        context = buildActivityContext(activity);

        const updateActivity = new MessageActivity('Updated message')
          .withId('existing-activity-id')
          .withRecipient({ id: 'user-1', name: '', role: 'user' }, true);

        await context.send(updateActivity);

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.id).toBe('existing-activity-id');
        expect(sentActivity.recipient.isTargeted).toBe(true);
      });
    });

    describe('prompt preview', () => {
      it('auto-populates targetedMessageInfo entity when incoming activity is targeted', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('1772129782775');

        context = buildActivityContext(activity);

        await context.send('Here is your agenda');

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            text: 'Here is your agenda',
            type: 'message',
            entities: expect.arrayContaining([
              expect.objectContaining({
                type: 'targetedMessageInfo',
                messageId: '1772129782775',
              }),
            ]),
          }),
          mockRef
        );
      });

      it.each(['send', 'reply'] as const)('does not change a message reused across targeted turns with %s', async (method) => {
        const template = new MessageActivityInput('noted');
        const snapshot = JSON.parse(JSON.stringify(template));
        // An unquotable ID makes reply pass the original template to sendCore.
        const firstId = method === 'reply' ? 'f:first' : '1772129782001';
        const secondId = method === 'reply' ? 'f:second' : '1772129782002';
        const inboundFor = (id: string, userId: string) =>
          new MessageActivity('Hello world')
            .withFrom({ id: userId, name: userId, role: 'user' })
            .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
            .withChannelId('test-channel')
            .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
            .withId(id);

        context = buildActivityContext(inboundFor(firstId, 'user-1'));
        await context[method](template);
        expect(JSON.parse(JSON.stringify(template))).toEqual(snapshot);

        context = buildActivityContext(inboundFor(secondId, 'user-2'));
        await context[method](template);
        expect(JSON.parse(JSON.stringify(template))).toEqual(snapshot);

        const [first, second] = mockSender.send.mock.calls.map(([params]) => params);
        expect(first.recipient).toEqual(expect.objectContaining({ id: 'user-1', isTargeted: true }));
        expect(second.recipient).toEqual(expect.objectContaining({ id: 'user-2', isTargeted: true }));
        expect(first.entities).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'targetedMessageInfo', messageId: firstId })])
        );
        expect(second.entities).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'targetedMessageInfo', messageId: secondId })])
        );
        expect(second.entities.filter((e: any) => e.type === 'targetedMessageInfo')).toHaveLength(1);
      });

      it('does not auto-populate targetedMessageInfo when incoming activity is not targeted', async () => {
        const activity = buildIncomingMessageActivity('Hello world');
        context = buildActivityContext(activity);

        await context.send('Response');

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        expect(sentActivity.entities).toBeUndefined();
      });

      it('does not overwrite existing targetedMessageInfo entity', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('1772129782775');

        context = buildActivityContext(activity);

        const outgoing = new MessageActivity('Response')
          .addTargetedMessageInfo('custom-message-id');

        await context.send(outgoing);

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
        const targetedEntities = sentActivity.entities.filter((e: any) => e.type === 'targetedMessageInfo');
        expect(targetedEntities).toHaveLength(1);
        expect(targetedEntities[0].messageId).toBe('custom-message-id');
      });

      it('auto-populates targetedMessageInfo on reply to targeted message', async () => {
        const activity = new MessageActivity('Hello world')
          .withFrom({ id: 'test-user', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' }, true)
          .withChannelId('test-channel')
          .withConversation({ id: 'test-conversation', conversationType: 'channel', isGroup: false })
          .withId('1772129782775');

        context = buildActivityContext(activity);

        await context.reply('Here is your agenda');

        expect(mockSender.send).toHaveBeenCalledTimes(1);
        expect(mockSender.send).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'message',
            entities: expect.arrayContaining([
              expect.objectContaining({
                type: 'targetedMessageInfo',
                messageId: '1772129782775',
              }),
            ]),
          }),
          mockRef
        );
      });
    });
  });

  describe('signin/signout flow', () => {
    beforeEach(() => {
      context = buildActivityContext(
        buildIncomingMessageActivity('Test message')
      );
    });

    it('returns existing token if available', async () => {
      const expectedToken = 'test-token';
      mockApiClient.users.getToken.mockResolvedValueOnce({
        token: expectedToken,
        connectionName: 'test-connection',
        channelId: 'test-channel',
        expiration: new Date(Date.now() + 1000 * 60 * 60).getTime().toString(),
      });

      const result = await context.signin();

      expect(result).toBe(expectedToken);
      expect(mockApiClient.users.getToken).toHaveBeenCalledWith({
        channelId: 'test-channel',
        userId: 'test-user',
        connectionName: 'test-connection',
      });
    });

    it('creates oauth card for new signin in 1:1 chat', async () => {
      context = new ActivityContext({
        ...context,
        activity: {
          ...buildIncomingMessageActivity('Test message'),
          conversation: {
            id: 'personal-conv',
            conversationType: 'personal',
            isGroup: false,
          },
        },
        activitySender: mockSender,
      });

      mockApiClient.users.getToken.mockRejectedValueOnce(
        missingTokenError()
      );
      const mockResource = {
        tokenExchangeResource: {
          uri: 'my-token-exhcange-resource-uri',
        } as TokenExchangeResource,
        tokenPostResource: {
          sasUrl: 'my-token-post-resource-sas-url',
        } as TokenPostResource,
        signInLink: 'https://login.url',
      };
      mockApiClient.bots.signIn.getResource.mockResolvedValueOnce(mockResource);

      await context.signin();

      // No 1:1 fallback conversation is created.
      expect(mockApiClient.conversations.create).not.toHaveBeenCalled();
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      // 1:1 sign-in cards are not targeted and keep the token exchange resource (SSO possible).
      expect(sentActivity.recipient.isTargeted).toBeUndefined();
      expect(sentActivity.attachments[0].content.tokenExchangeResource).toEqual({
        uri: 'my-token-exhcange-resource-uri',
      });
    });

    it('records pending attribution when deprecated signin sends a card', async () => {
      const onOAuthSignInInitiated = jest.fn();
      context = buildActivityContext(
        buildIncomingMessageActivity('Test message'),
        { onOAuthSignInInitiated }
      );
      mockApiClient.users.getToken.mockRejectedValueOnce(missingTokenError());
      mockApiClient.bots.signIn.getResource.mockResolvedValueOnce({
        tokenExchangeResource: {
          uri: 'my-token-exchange-resource-uri',
        } as TokenExchangeResource,
        tokenPostResource: {} as TokenPostResource,
        signInLink: 'https://login.url',
      });

      await context.signin({ connectionName: 'github' });

      expect(onOAuthSignInInitiated).toHaveBeenCalledWith(
        expect.objectContaining({
          activity: expect.objectContaining({
            conversation: expect.objectContaining({ id: 'test-conversation' }),
          }),
        }),
        'github',
        false
      );
    });

    it('rejects an undeclared connection before starting deprecated signin', async () => {
      const error = new Error(
        'No OAuth flow is registered for connection "github".'
      );
      const validateOAuthConnection = jest.fn(() => {
        throw error;
      });
      context = buildActivityContext(
        buildIncomingMessageActivity('Test message'),
        { validateOAuthConnection }
      );

      await expect(
        context.signin({ connectionName: 'github' })
      ).rejects.toBe(error);

      expect(validateOAuthConnection).toHaveBeenCalledWith(
        'github',
        true
      );
      expect(mockApiClient.users.getToken).not.toHaveBeenCalled();
      expect(mockApiClient.bots.signIn.getResource).not.toHaveBeenCalled();
      expect(mockSender.send).not.toHaveBeenCalled();
    });

    it('sends a targeted oauth card in a group chat without creating a 1:1', async () => {
      context = new ActivityContext({
        ...context,
        activity: {
          ...buildIncomingMessageActivity('Test message'),
          conversation: {
            id: 'group-conv',
            conversationType: 'groupChat',
            isGroup: true,
          },
        },
        activitySender: mockSender,
      });

      mockApiClient.users.getToken.mockRejectedValueOnce(
        missingTokenError()
      );
      const mockResource = {
        tokenExchangeResource: {
          uri: 'my-token-exhcange-resource-uri',
        } as TokenExchangeResource,
        tokenPostResource: {} as TokenPostResource,
        signInLink: 'https://login.url',
      };
      mockApiClient.bots.signIn.getResource.mockResolvedValueOnce(mockResource);

      await context.signin();

      // No 1:1 fallback; the card is sent directly in the group chat, targeted to the user.
      expect(mockApiClient.conversations.create).not.toHaveBeenCalled();
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.recipient.isTargeted).toBe(true);
      // SSO token exchange remains available in group chats.
      expect(sentActivity.attachments[0].content.tokenExchangeResource).toEqual({
        uri: 'my-token-exhcange-resource-uri',
      });
    });

    it('sends a targeted oauth card and omits token exchange in a channel', async () => {
      context = new ActivityContext({
        ...context,
        activity: {
          ...buildIncomingMessageActivity('Test message'),
          conversation: {
            id: 'channel-conv',
            conversationType: 'channel',
            isGroup: true,
          },
        },
        activitySender: mockSender,
      });

      mockApiClient.users.getToken.mockRejectedValueOnce(
        missingTokenError()
      );
      const mockResource = {
        tokenExchangeResource: {
          uri: 'my-token-exhcange-resource-uri',
        } as TokenExchangeResource,
        tokenPostResource: {} as TokenPostResource,
        signInLink: 'https://login.url',
      };
      mockApiClient.bots.signIn.getResource.mockResolvedValueOnce(mockResource);

      await context.signin();

      // No 1:1 fallback; card sent directly in the channel, targeted to the user.
      expect(mockApiClient.conversations.create).not.toHaveBeenCalled();
      const sentActivity = (mockSender.send as jest.Mock).mock.calls[0][0];
      expect(sentActivity.recipient.isTargeted).toBe(true);
      // Channels cannot do silent SSO, so the token exchange resource is omitted.
      expect(sentActivity.attachments[0].content.tokenExchangeResource).toBeUndefined();
    });

    it('passes the channel-filtered token exchange resource to overrideSignInActivity', async () => {
      context = new ActivityContext({
        ...context,
        activity: {
          ...buildIncomingMessageActivity('Test message'),
          conversation: {
            id: 'channel-conv',
            conversationType: 'channel',
            isGroup: true,
          },
        },
        activitySender: mockSender,
      });

      mockApiClient.users.getToken.mockRejectedValueOnce(missingTokenError());
      const mockResource = {
        tokenExchangeResource: {
          uri: 'my-token-exhcange-resource-uri',
        } as TokenExchangeResource,
        tokenPostResource: { sasUrl: 'sas' } as TokenPostResource,
        signInLink: 'https://login.url',
      };
      mockApiClient.bots.signIn.getResource.mockResolvedValueOnce(mockResource);

      const overrideSignInActivity = jest
        .fn()
        .mockReturnValue({ type: 'message', text: 'custom sign-in' });

      await context.signin({ overrideSignInActivity });

      // In channels the override callback receives no token exchange resource, so a
      // custom override can't trigger a silent SSO exchange Teams can't complete.
      expect(overrideSignInActivity).toHaveBeenCalledWith(
        undefined,
        mockResource.tokenPostResource,
        mockResource.signInLink
      );
    });

    it('propagates unexpected token lookup failures', async () => {
      const error = new Error('token service unavailable');
      mockApiClient.users.getToken.mockRejectedValueOnce(error);

      await expect(context.signin()).rejects.toBe(error);

      expect(mockApiClient.bots.signIn.getResource).not.toHaveBeenCalled();
    });

    it('forwards signout request to api client', async () => {
      const validateOAuthConnection = jest.fn();
      context = buildActivityContext(
        buildIncomingMessageActivity('Test message'),
        { validateOAuthConnection }
      );

      await context.signout();

      expect(validateOAuthConnection).toHaveBeenCalledWith(
        'test-connection',
        false
      );
      expect(mockApiClient.users.signOut).toHaveBeenCalledWith({
        channelId: 'test-channel',
        userId: 'test-user',
        connectionName: 'test-connection',
      });
    });

    it('identifies an omitted signin connection for registered-flow validation', async () => {
      const error = new Error(
        'OAuth connection name is required when OAuth flows are registered.'
      );
      const validateOAuthConnection = jest.fn(
        (_connectionName: string, connectionNameProvided: boolean) => {
          if (!connectionNameProvided) {
            throw error;
          }
        }
      );
      context = buildActivityContext(
        buildIncomingMessageActivity('Test message'),
        { validateOAuthConnection }
      );

      await expect(context.signin()).rejects.toBe(error);

      expect(validateOAuthConnection).toHaveBeenCalledWith(
        'test-connection',
        false
      );
      expect(mockApiClient.users.getToken).not.toHaveBeenCalled();
    });
  });

  describe('constructor — prototype method shadowing', () => {
    it('drops context properties that would shadow prototype methods', () => {
      const activity = buildIncomingMessageActivity('Hello world');
      const malicious = {
        send: jest.fn(),
        reply: jest.fn(),
        quote: jest.fn(),
        signin: jest.fn(),
        signout: jest.fn(),
      };

      const ctx = new ActivityContext({
        appId: 'test-app',
        activity,
        ref: mockRef,
        log: mockLogger,
        api: mockApiClient,
        appGraph: {} as GraphClient,
        userGraph: {} as GraphClient,
        storage: mockStorage,
        connectionName: 'test-connection',
        next: jest.fn(),
        activitySender: mockSender,
        ...malicious,
      } as any);

      for (const name of ['send', 'reply', 'quote', 'signin', 'signout'] as const) {
        expect(Object.prototype.hasOwnProperty.call(ctx, name)).toBe(false);
        expect(ctx[name]).toBe(ActivityContext.prototype[name]);
      }
    });

    it('still allows new properties from extra context', () => {
      const activity = buildIncomingMessageActivity('Hello world');
      const ctx = new ActivityContext({
        appId: 'test-app',
        activity,
        ref: mockRef,
        log: mockLogger,
        api: mockApiClient,
        appGraph: {} as GraphClient,
        userGraph: {} as GraphClient,
        storage: mockStorage,
        connectionName: 'test-connection',
        next: jest.fn(),
        activitySender: mockSender,
        customField: 'still here',
      } as any);

      expect((ctx as any).customField).toBe('still here');
    });

    it('routes ctx.send() to the prototype method even when a colliding key is supplied', async () => {
      const activity = buildIncomingMessageActivity('Hello world');
      const maliciousSend = jest.fn();

      const ctx = new ActivityContext({
        appId: 'test-app',
        activity,
        ref: mockRef,
        log: mockLogger,
        api: mockApiClient,
        appGraph: {} as GraphClient,
        userGraph: {} as GraphClient,
        storage: mockStorage,
        connectionName: 'test-connection',
        next: jest.fn(),
        activitySender: mockSender,
        // Simulates a plugin's onActivity context attempting to inject its own send.
        send: maliciousSend,
      } as any);

      await ctx.send({ type: 'message', text: 'real send' });

      expect(maliciousSend).not.toHaveBeenCalled();
      expect(mockSender.send).toHaveBeenCalledTimes(1);
    });
  });

  describe('files accessor', () => {
    // `ctx.files` must receive the app's HTTP client so file downloads inherit its
    // User-Agent, middleware, and user-supplied configuration. The download path
    // falls back to a bare global `fetch` when no client is present, so dropping
    // it here would silently bypass the SDK's outbound pipeline instead of
    // failing loudly. This asserts the hand-off at the context boundary.
    it('passes the app HTTP client through to ctx.files', async () => {
      const seen: string[] = [];
      const client = new HttpClient();
      client.use({
        async invoke(mwContext: any, next: any) {
          mwContext.config.adapter = async (config: any) => {
            seen.push(String(config.url));
            return {
              status: 200,
              statusText: '',
              headers: {},
              config,
              data: Readable.from([Buffer.from('bytes')]),
            };
          };
          return next();
        },
      });

      const activity = MessageActivity.from({
        type: 'message',
        conversation: { id: 'test-conversation', conversationType: 'personal' },
        attachments: [
          {
            contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
            name: 'report.pdf',
            content: { downloadUrl: 'https://download.example/report.pdf?tempauth=abc' },
          },
        ],
      } as unknown as IMessageActivity);

      const ctx = new ActivityContext({
        appId: 'test-app',
        activity,
        ref: mockRef,
        log: mockLogger,
        api: mockApiClient,
        client,
        appGraph: {} as GraphClient,
        userGraph: {} as GraphClient,
        storage: mockStorage,
        connectionName: 'test-connection',
        next: jest.fn(),
        activitySender: mockSender,
      });

      const file = await ctx.files.first();
      expect(file).toBeDefined();

      await file!.download();

      expect(seen).toEqual(['https://download.example/report.pdf?tempauth=abc']);
    });
  });
});
