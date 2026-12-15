import { context, propagation, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Baggage, Context, ContextManager, Span, Tracer } from '@opentelemetry/api';
import axios, { AxiosError, AxiosHeaders, InternalAxiosRequestConfig } from 'axios';

import { ActivityParams, AgenticIdentity, ConversationClient, IMessageActivity, IMessageActivityInput, ITypingActivityInput, InvokeResponse, ISignInFailureInvokeActivity, ITaskFetchInvokeActivity, IToken, MessageActivity, SentActivity, TaskModuleResponse, TokenStatus } from '@microsoft/teams.api';
import { Client as HttpClient, IStorage } from '@microsoft/teams.common';

import { ActivitySender } from './activity-sender';
import { App } from './app';
import { ActivityContext } from './contexts/activity';
import { Agent365BaggageKeys } from './diagnostics/agent365-baggage';
import {
  getTeamsBotApplicationTracer,
  recordTeamsBotActivityReceived,
  recordTeamsBotApplicationException,
  recordTeamsBotHandlerDispatched,
  recordTeamsBotHandlerDuration,
  recordTeamsBotHandlerFailure,
  recordTeamsBotHandlerUnmatched,
  recordTeamsBotActivityProcessDuration
} from './diagnostics/helpers';
import { IActivityResponseEvent, IActivitySentEvent, IErrorEvent } from './events';
import { IActivityEvent } from './events/activity';
import { FileCredentialError } from './files/errors';
import { Plan } from './plan';
import { TurnStateContainer } from './state';
import { createTestApp } from './test-utils';
import { IPlugin, IStreamer, PlanConflictStreamError, StreamNotAllowedError, TerminalStreamError } from './types';
import { Plugin } from './types/plugin/decorators';

jest.mock('./diagnostics/helpers', () => ({
  getTeamsBotApplicationTracer: jest.fn(),
  recordTeamsBotActivityReceived: jest.fn(),
  recordTeamsBotApplicationException: jest.fn(),
  recordTeamsBotHandlerDispatched: jest.fn(),
  recordTeamsBotHandlerDuration: jest.fn(),
  recordTeamsBotHandlerFailure: jest.fn(),
  recordTeamsBotHandlerUnmatched: jest.fn(),
  recordTeamsBotOAuthError: jest.fn(),
  recordTeamsBotOAuthOperation: jest.fn(),
  recordTeamsBotOAuthOperationDuration: jest.fn(),
  recordTeamsBotActivityProcessDuration: jest.fn(),
}));

type SpanRecord = {
  readonly name: string;
  readonly options: any;
  readonly span: Span;
  /** baggage active at the moment the span was created */
  readonly baggage?: Baggage;
};

class TestContextManager implements ContextManager {
  private current = ROOT_CONTEXT;

  active(): Context {
    return this.current;
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    scopedContext: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const previous = this.current;
    this.current = scopedContext;

    try {
      const result = fn.apply(thisArg, args);

      if (isPromiseLike(result)) {
        return result.finally(() => {
          this.current = previous;
        }) as ReturnType<F>;
      }

      this.current = previous;
      return result;
    } catch (error) {
      this.current = previous;
      throw error;
    }
  }

  bind<T>(_context: Context, target: T): T {
    return target;
  }

  enable(): this {
    return this;
  }

  disable(): this {
    this.current = ROOT_CONTEXT;
    return this;
  }
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return !!value && typeof value === 'object' && 'finally' in value && typeof value.finally === 'function';
}

describe('App', () => {
  let app: App;
  let spans: SpanRecord[];
  const startActiveSpan = jest.fn();
  const tracer = { startActiveSpan } as unknown as Tracer;
  const token: IToken = {
    appId: 'app-id',
    serviceUrl: 'https://service.url',
    from: 'bot',
    fromId: 'bot-id',
    toString: () => 'token',
    isExpired: () => false,
  };
  const activity: IMessageActivity = new MessageActivity();

  beforeEach(() => {
    spans = [];
    jest.clearAllMocks();
    context.disable();
    context.setGlobalContextManager(new TestContextManager());
    jest.mocked(getTeamsBotApplicationTracer).mockReturnValue(tracer);
    startActiveSpan.mockImplementation((name: string, options: unknown, callback: (span: Span) => unknown) => {
      const span = {
        setAttribute: jest.fn(),
        setAttributes: jest.fn(),
        recordException: jest.fn(),
        setStatus: jest.fn(),
        end: jest.fn(),
      } as unknown as Span;
      spans.push({ name, options, span, baggage: propagation.getActiveBaggage() });
      return callback(span);
    });
    app = createTestApp();
    app.start();
  });

  afterEach(() => {
    app.stop();
    jest.restoreAllMocks();
    context.disable();
  });

  describe('process', () => {
    describe('created streams', () => {
      type Request = { path: string; payload: IMessageActivityInput | ITypingActivityInput };
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      const inbound = (id = '100', text = 'hello') => new MessageActivity(text).withId(id)
        .withFrom({ id: 'user', role: 'user' })
        .withConversation({ id: 'flat', conversationType: 'personal' })
        .withChannelData({ chat: { id: 'chat' }, replyChain: { id } }).toInterface();

      function capture(onRequest?: (request: Request, config: InternalAxiosRequestConfig) => void | Promise<void>) {
        const requests: Request[] = [];
        let nextId = 0;
        jest.spyOn(app.tokenProvider, 'getAppToken').mockResolvedValue(token);
        jest.replaceProperty(axios.defaults, 'adapter', async (config: InternalAxiosRequestConfig) => {
          const request: Request = { path: new URL(config.url ?? '').pathname, payload: JSON.parse(config.data) };
          requests.push(request);
          await onRequest?.(request, config);
          return {
            config, headers: {}, statusText: '',
            status: request.payload.id ? 202 : 201,
            data: request.payload.id ? '' : { id: `stream-${++nextId}` },
          };
        });
        return requests;
      }

      it.each([
        ['combined', false], ['quote', true], ['thread', false], [undefined, true],
      ] as const)('keeps streams independent of replyMode %s (sequential: %s)', async (replyMode, sequential) => {
        await app.stop();
        app = createTestApp({ activity: { replyMode } });
        await app.start();
        const requests = capture();
        const sent = jest.fn<void, [IActivitySentEvent]>();
        const defaults = jest.fn();
        const childClose = jest.fn();
        app.event('activity.sent', sent);
        app.on('message', async (ctx) => {
          ctx.stream.events.on('chunk', defaults);
          ctx.stream.events.on('close', defaults);
          ctx.stream.create();
          await ctx.plan().complete('Standalone plan');
          const threaded = ctx.stream.create();
          const matching = ctx.stream.create({ placement: 'matchLevel' });
          threaded.events.on('close', childClose);
          threaded.emit(ctx.plan().completion().withText('Threaded'));
          if (sequential) await threaded.close();
          matching.emit('Match level');
          if (sequential) await matching.close();
          else await Promise.all([threaded.close(), matching.close()]);
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        const streamRequests = requests.filter(({ payload }) => payload.entities?.some((entity) => entity.type === 'streaminfo'));
        expect(streamRequests).toHaveLength(4);
        expect(streamRequests.filter(({ path }) => path.endsWith('/replyChains/100'))).toHaveLength(2);
        expect(streamRequests.filter(({ path }) => path.endsWith('/flat/activities'))).toHaveLength(2);
        const final = streamRequests.find(({ payload }) => payload.type === 'message' && payload.text === 'Threaded');
        expect(final?.path).toBe('/v3/conversations/chat/replyChains/100');
        expect(final?.payload.entities).toContainEqual({ type: 'planInfo', planType: 'complete' });
        expect(requests.find(({ payload }) => payload.text === 'Standalone plan')?.path).toBe('/v3/conversations/chat/replyChains/100');
        expect(defaults).not.toHaveBeenCalled();
        expect(childClose).toHaveBeenCalledTimes(1);
        expect(sent).toHaveBeenCalledTimes(5);
        for (const text of ['Threaded', 'Match level']) {
          expect(sent.mock.calls.filter(([event]) => event.activity.text === text)).toHaveLength(2);
        }
      });

      it.each([
        ['personal', 'combined'], ['groupChat', 'quote'], ['personal', 'thread'], ['groupChat', undefined],
      ] as const)('threads the %s default and a standalone Plan completion independently of replyMode %s while preserving opt-out', async (conversationType, replyMode) => {
        await app.stop();
        app = createTestApp({ activity: { replyMode } });
        await app.start();
        const requests = capture();
        app.on('message', async (ctx) => {
          ctx.stream.emit('Threaded default');
          await ctx.plan().complete('Standalone plan');
          ctx.stream.emit(ctx.plan().completion());
          const matching = ctx.stream.create({ placement: 'matchLevel' });
          matching.emit('Match level');
          await matching.close();
        });
        const activity = inbound();
        const body = { ...activity, conversation: { ...activity.conversation, conversationType } };
        const processing = app.process({ token, body });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        const defaults = requests.filter(({ payload }) => payload.text === 'Threaded default');
        expect(defaults.length).toBeGreaterThanOrEqual(2);
        expect(defaults.every(({ path }) => path === '/v3/conversations/chat/replyChains/100')).toBe(true);
        expect(defaults[0].payload.type).toBe('typing');
        const final = defaults.find(({ payload }) => payload.type === 'message');
        expect(final?.payload.id).toBeDefined();
        expect(final?.payload.entities).toContainEqual({ type: 'planInfo', planType: 'complete' });
        expect(defaults.slice(1).every(({ payload }) => payload.id === final?.payload.id)).toBe(true);
        const matching = requests.filter(({ payload }) => payload.text === 'Match level');
        expect(matching.map(({ payload }) => payload.type)).toEqual(['typing', 'message']);
        expect(matching.every(({ path }) => path === '/v3/conversations/flat/activities')).toBe(true);
        const plan = requests.filter(({ payload }) => payload.text === 'Standalone plan');
        expect(plan).toHaveLength(1);
        expect(plan[0].path).toBe('/v3/conversations/chat/replyChains/100');
      });

      it.each((['personal', 'groupChat'] as const).flatMap((scope) =>
        [400, 403, 404, 429, 500].map((status) => [scope, status] as const)
      ))('surfaces a failed %s default stream start without fallback (status: %s)', async (conversationType, status) => {
        const message = 'Reply chain not supported in this conversation';
        let original: AxiosError | undefined;
        const requests = capture(({ path, payload }, config) => {
          if (path === '/v3/conversations/chat/replyChains/100' && !payload.id) {
            original = new AxiosError(message, 'REJECTED', config, { path }, {
              config, status, statusText: 'Rejected', headers: {},
              data: { error: { message } },
            });
            throw original;
          }
        });
        const errors = jest.fn<void, [IErrorEvent]>();
        const sent = jest.fn();
        app.event('error', errors);
        app.event('activity.sent', sent);
        app.on('message', (ctx) => { ctx.stream.emit('Rejected default'); });
        const activity = inbound();
        const body = { ...activity, conversation: { ...activity.conversation, conversationType } };
        const start = Date.now();
        const processing = app.process({ token, body });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(500);
        const terminal = status === 400 || status === 403;
        expect(Date.now() - start).toBeLessThan(20000);
        expect(requests).toHaveLength(terminal ? 1 : 10);
        expect(requests[0].path).toBe('/v3/conversations/chat/replyChains/100');
        expect(requests[0].payload.type).toBe('typing');
        expect(requests[0].payload.id).toBeUndefined();
        expect(requests.every(({ path, payload }) =>
          path === requests[0].path && payload.type === 'typing' && payload.id === undefined
        )).toBe(true);
        expect(sent).not.toHaveBeenCalled();
        expect(errors).toHaveBeenCalledTimes(1);
        if (terminal) expect(errors.mock.calls[0][0].error).toBeInstanceOf(TerminalStreamError);
        else expect(errors.mock.calls[0][0].error).toBe(original);
        expect(errors.mock.calls[0][0].error.message).toBe(message);
      });

      it('finishes the default response when its close-time start recovers', async () => {
        let starts = 0;
        const requests = capture(({ payload, path }, config) => {
          if (!payload.id && ++starts <= 5) {
            throw new AxiosError('Unavailable', 'REJECTED', config, { path }, {
              config, status: 500, statusText: 'Unavailable', headers: {},
              data: { error: { message: 'Unavailable' } },
            });
          }
        });
        const errors = jest.fn();
        app.event('error', errors);
        app.on('message', (ctx) => { ctx.stream.emit('Recovered answer'); });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        expect(errors).not.toHaveBeenCalled();
        expect(requests).toHaveLength(7);
        expect(requests.every(({ path }) => path === '/v3/conversations/chat/replyChains/100')).toBe(true);
        expect(requests[6].payload).toMatchObject({ type: 'message', text: 'Recovered answer' });
      });

      it('closes the default without finalizing or reporting unclosed children', async () => {
        const requests = capture(({ payload }, config) => {
          if (payload.text === 'Rejected child') {
            throw new AxiosError('Forbidden', '403', config, undefined, {
              config, status: 403, statusText: 'Forbidden', headers: {},
              data: { error: { message: 'Rejected child' } },
            });
          }
        });
        const errors = jest.fn();
        app.event('error', errors);
        app.on('message', (ctx) => {
          ctx.stream.emit('Default');
          ctx.stream.create().emit('Unclosed child');
          ctx.stream.create().emit('Rejected child');
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        expect(errors).not.toHaveBeenCalled();
        expect(requests.filter(({ payload }) => payload.text === 'Default').map(({ payload }) => payload.type))
          .toEqual(['typing', 'message']);
        for (const text of ['Unclosed child', 'Rejected child']) {
          expect(requests.filter(({ payload }) => payload.text === text).map(({ payload }) => payload.type))
            .toEqual(['typing']);
        }
      });

      it.each(['created', 'default'] as const)('preserves %s stream ownership after a caught ordinary final failure', async (kind) => {
        const requests = capture(({ payload }, config) => {
          if (payload.type === 'message' && payload.text === 'Rejected final') {
            throw new AxiosError('Forbidden', '403', config, undefined, {
              config, status: 403, statusText: 'Forbidden', headers: {},
              data: { error: { message: 'Rejected final' } },
            });
          }
        });
        const errors = jest.fn();
        let caught: unknown;
        app.event('error', errors);
        app.on('message', async (ctx) => {
          if (kind === 'created') ctx.stream.emit('Default');
          const stream = kind === 'created' ? ctx.stream.create() : ctx.stream;
          stream.emit('Rejected final');
          try {
            await stream.close();
          } catch (error) {
            caught = error;
          }
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(kind === 'created' ? 200 : 500);
        expect(caught).toBeInstanceOf(TerminalStreamError);
        expect(caught).toHaveProperty('message', 'Rejected final');
        expect(errors).toHaveBeenCalledTimes(kind === 'created' ? 0 : 1);
        expect(requests.filter(({ payload }) => payload.text === 'Rejected final').map(({ payload }) => payload.type))
          .toEqual(kind === 'created' ? ['typing', 'message'] : ['typing', 'message', 'message']);
        if (kind === 'created') {
          expect(requests.filter(({ payload }) => payload.text === 'Default').map(({ payload }) => payload.type))
            .toEqual(['typing', 'message']);
        }
      });

      it('reports an uncaught awaited child close failure through the handler error path', async () => {
        const requests = capture(({ payload }, config) => {
          if (payload.text === 'Rejected child') {
            throw new AxiosError('Forbidden', '403', config, undefined, {
              config, status: 403, statusText: 'Forbidden', headers: {},
              data: { error: { message: 'Rejected child' } },
            });
          }
        });
        const errors = jest.fn<void, [IErrorEvent]>();
        let caught: unknown;
        app.event('error', errors);
        app.on('message', async (ctx) => {
          ctx.stream.emit('Unfinalized default');
          const child = ctx.stream.create();
          child.emit('Rejected child');
          try {
            await child.close();
          } catch (error) {
            caught = error;
            throw error;
          }
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(500);
        expect(caught).toBeInstanceOf(TerminalStreamError);
        expect(errors).toHaveBeenCalledTimes(1);
        expect(errors.mock.calls[0][0].error).toBe(caught);
        expect(requests).toHaveLength(2);
        expect(requests.every(({ payload }) => payload.type === 'typing')).toBe(true);
      });

      it.each([false, true])('does not replay a handled child rejection (reused: %s)', async (reuse) => {
        const requests = capture(({ payload }, config) => {
          if (payload.text === 'Rejected') {
            throw new AxiosError('Forbidden', '403', config, undefined, {
              config, status: 403, statusText: 'Forbidden', headers: {},
              data: { error: { message: 'Rejected' } },
            });
          }
        });
        const errors = jest.fn();
        let caught: unknown;
        app.event('error', errors);
        app.on('message', async (ctx) => {
          const child = ctx.stream.create();
          child.emit('Rejected');
          try {
            await child.close();
          } catch (error) {
            caught = error;
          }
          if (reuse) {
            child.emit('Recovered');
            await child.close();
          }
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        expect(caught).toBeInstanceOf(TerminalStreamError);
        expect(errors).not.toHaveBeenCalled();
        expect(requests.filter(({ payload }) => payload.text === 'Rejected')).toHaveLength(1);
        expect(requests.filter(({ payload }) => payload.text === 'Recovered')).toHaveLength(reuse ? 2 : 0);
      });

      it('does not close the default or a child when its handler throws', async () => {
        const original = new Error('Handler failed');
        const requests = capture();
        let closeDefault!: jest.SpyInstance;
        app.on('message', (ctx) => {
          closeDefault = jest.spyOn(ctx.stream, 'close');
          ctx.stream.emit('Unfinalized default');
          ctx.stream.create().emit('Unfinalized');
          throw original;
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(500);
        expect(closeDefault).not.toHaveBeenCalled();
        expect(requests).toHaveLength(2);
        expect(requests.every(({ payload }) => payload.type === 'typing')).toBe(true);
      });

      it('keeps the wrapped factory usable after the turn and notifies each child send once', async () => {
        const requests = capture();
        const sent = jest.fn<void, [IActivitySentEvent]>();
        let create!: () => IStreamer;
        app.event('activity.sent', sent);
        app.on('message', (ctx) => {
          create = () => ctx.stream.create();
          ctx.stream.emit('Default');
        });
        const processing = app.process({ token, body: inbound() });
        await jest.runAllTimersAsync();
        expect((await processing).status).toBe(200);
        expect(requests).toHaveLength(2);
        let child!: IStreamer;
        expect(() => { child = create(); }).not.toThrow();
        expect(requests).toHaveLength(2);
        child.emit('After turn');
        const closing = child.close();
        await jest.runAllTimersAsync();
        await closing;
        const childRequests = requests.filter(({ payload }) => payload.text === 'After turn');
        expect(childRequests.map(({ payload }) => payload.type)).toEqual(['typing', 'message']);
        expect(childRequests.every(({ path }) => path.endsWith('/replyChains/100'))).toBe(true);
        expect(sent.mock.calls.map(([event]) => event.activity.text))
          .toEqual(['Default', 'Default', 'After turn', 'After turn']);
      });

      it('keeps overlapping turns in one conversation isolated and preserves default placement', async () => {
        const requests = capture();
        let secondReady!: () => void;
        const bothStarted = new Promise<void>((resolve) => { secondReady = resolve; });
        let releaseSecond!: () => void;
        const secondHandler = new Promise<void>((resolve) => { releaseSecond = resolve; });
        app.on('message', async (ctx) => {
          ctx.stream.emit(`Default ${ctx.activity.id}`);
          const child = ctx.stream.create();
          child.emit(`Child ${ctx.activity.id}`);
          if (ctx.activity.id === '200') {
            secondReady();
            await secondHandler;
          } else {
            await bothStarted;
          }
          await child.close();
        });
        const turns = [
          app.process({ token, body: inbound('100') }),
          app.process({ token, body: inbound('200') }),
        ];
        const processing = Promise.all(turns);
        await jest.runAllTimersAsync();
        expect((await turns[0]).status).toBe(200);
        const heldOpen = requests.filter(({ payload }) => payload.text?.endsWith('200'));
        expect(heldOpen).toHaveLength(2);
        expect(heldOpen.every(({ payload }) => payload.type === 'typing')).toBe(true);
        releaseSecond();
        await jest.runAllTimersAsync();
        expect((await processing).map(({ status }) => status)).toEqual([200, 200]);
        expect(requests).toHaveLength(8);
        for (const id of ['100', '200']) {
          const thread = requests.filter(({ path }) => path.endsWith(`/replyChains/${id}`));
          expect(thread).toHaveLength(4);
          const child = thread.filter(({ payload }) => payload.text === `Child ${id}`);
          expect(child).toHaveLength(2);
          expect(child[1].payload.id).toBeDefined();
          const defaults = thread.filter(({ payload }) => payload.text === `Default ${id}`);
          expect(defaults).toHaveLength(2);
          expect(defaults[1].payload.id).toBeDefined();
          expect(defaults[1].payload.id).not.toBe(child[1].payload.id);
        }
      });
    });

    it.each([false, true])('surfaces first stream rejection without replaying a handled close (handled: %s)', async (handled) => {
      jest.useFakeTimers();
      try {
        const message = 'Reply chain not supported in this conversation';
        const rejection = new AxiosError('Forbidden', '403', undefined, undefined, {
          status: 403, statusText: 'Forbidden', headers: {},
          config: { headers: new AxiosHeaders() },
          data: { error: { message } },
        });
        const create = jest.spyOn(ConversationClient.prototype, 'createReplyChainActivity').mockRejectedValue(rejection);
        const fallback = jest.spyOn(ConversationClient.prototype, 'createActivity');
        const onError = jest.fn();
        const onSent = jest.fn();
        let caught: unknown;
        app.event('error', onError);
        app.event('activity.sent', onSent);
        app.on('message', async (ctx) => {
          ctx.stream.emit('Rejected answer');
          if (handled) {
            try {
              await ctx.stream.close();
            } catch (error) {
              caught = error;
            }
          }
        });

        const processing = app.process({
          token,
          body: new MessageActivity('hello').withId('105').withChannelData({
            chat: { id: 'chat-id' }, replyChain: { id: '100' },
          }).toInterface(),
        });
        await jest.runAllTimersAsync();
        const response = await processing;

        expect(response.status).toBe(handled ? 200 : 500);
        expect(create).toHaveBeenCalledTimes(1);
        expect(fallback).not.toHaveBeenCalled();
        expect(onSent).not.toHaveBeenCalled();
        const error: unknown = handled ? caught : onError.mock.calls[0]?.[0].error;
        expect(error).toBeInstanceOf(TerminalStreamError);
        expect(error).toHaveProperty('message', message);
        expect(onError).toHaveBeenCalledTimes(handled ? 0 : 1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('loads, exposes, persists, and seals per-turn state', async () => {
      const data = new Map<string, string>();
      const storage: IStorage<string, string> = {
        get: (key) => data.get(key),
        set: (key, value) => {
          data.set(key, value);
        },
        delete: (key) => {
          data.delete(key);
        },
      };
      await app.stop();
      app = createTestApp({ state: { storage } });
      await app.start();
      const turnStates: TurnStateContainer[] = [];
      const counts: number[] = [];
      app.on('message', ({ state }) => {
        if (!state) {
          throw new Error('Expected state to be enabled.');
        }
        turnStates.push(state);
        const count = (state.conversation.get<number>('count') ?? 0) + 1;
        counts.push(count);
        state.conversation.set('count', count);
      });
      const stateActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .toInterface();

      await app.process({ token, body: stateActivity });
      await app.process({ token, body: stateActivity });

      expect(turnStates).toHaveLength(2);
      expect(counts).toEqual([1, 2]);
      expect(turnStates[0].conversation.isSealed).toBe(true);
      expect(() => turnStates[0].conversation.get('count')).toThrow();
      expect(spans.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          'microsoft.teams.state.load',
          'microsoft.teams.state.save',
        ])
      );
    });

    it('persists dirty state when a handler fails', async () => {
      const data = new Map<string, string>();
      const storage: IStorage<string, string> = {
        get: (key) => data.get(key),
        set: (key, value) => {
          data.set(key, value);
        },
        delete: (key) => {
          data.delete(key);
        },
      };
      await app.stop();
      app = createTestApp({ state: { storage } });
      await app.start();
      app.on('message', ({ state }) => {
        state?.conversation.set('saved', true);
        throw new Error('handler failed');
      });
      const stateActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .toInterface();

      const response = await app.process({ token, body: stateActivity });

      expect(response.status).toBe(500);
      expect(data.get('ts:conv:conv-1')).toBe('{"saved":true}');
    });

    it('reports a state load failure without dispatching handlers', async () => {
      const loadError = new Error('load failed');
      const errors: IErrorEvent[] = [];
      const storage: IStorage<string, string> = {
        get: () => {
          throw loadError;
        },
        set: () => undefined,
        delete: () => undefined,
      };
      await app.stop();
      app = createTestApp({ state: { storage } });
      await app.start();
      const handler = jest.fn();
      app.on('message', handler);
      app.event('error', (event) => {
        errors.push(event);
      });
      const stateActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .toInterface();

      const response = await app.process({ token, body: stateActivity });

      expect(response.status).toBe(500);
      expect(handler).not.toHaveBeenCalled();
      expect(errors).toHaveLength(1);
      expect(errors[0].error).toBe(loadError);
    });

    it('seals state, reports save failure, and returns 500', async () => {
      const saveError = new Error('save failed');
      const errors: IErrorEvent[] = [];
      const storage: IStorage<string, string> = {
        get: () => undefined,
        set: () => {
          throw saveError;
        },
        delete: () => undefined,
      };
      await app.stop();
      app = createTestApp({ state: { storage } });
      await app.start();
      let capturedState: TurnStateContainer | undefined;
      app.on('message', ({ state }) => {
        capturedState = state;
        state?.conversation.set('saved', true);
      });
      app.event('error', (event) => {
        errors.push(event);
      });
      const stateActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .toInterface();

      const response = await app.process({ token, body: stateActivity });

      expect(response.status).toBe(500);
      expect(errors).toHaveLength(1);
      expect(errors[0].error).toBe(saveError);
      expect(capturedState?.conversation.isSealed).toBe(true);
      expect(() => capturedState?.conversation.get('saved')).toThrow();
    });

    it('reports handler and persistence failures separately', async () => {
      const handlerError = new Error('handler failed');
      const saveError = new Error('save failed');
      const errors: IErrorEvent[] = [];
      const storage: IStorage<string, string> = {
        get: () => undefined,
        set: () => {
          throw saveError;
        },
        delete: () => undefined,
      };
      await app.stop();
      app = createTestApp({ state: { storage } });
      await app.start();
      app.on('message', ({ state }) => {
        state?.conversation.set('saved', true);
        throw handlerError;
      });
      app.event('error', (event) => {
        errors.push(event);
      });
      const stateActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .toInterface();

      const response = await app.process({ token, body: stateActivity });

      expect(response.status).toBe(500);
      expect(errors.map(({ error }) => error)).toEqual([
        handlerError,
        saveError,
      ]);
    });

    it('should return status 200 if no route matches', async () => {
      const event: IActivityEvent = {
        token: token,
        body: activity,
      };

      const response = await app.process(event);
      expect(response.status).toBe(200);
      expect(response.body).toBeUndefined();
    });

    it('dispatches channel meeting events, which carry a null JoinUrl', async () => {
      // Captured from a live meeting held inside a channel on 2026-09-17.
      // A channel meeting has no join link, so the platform sends JoinUrl as null on both the start and the end event.
      const channelMeetingEvent = (name: string, value: string) => JSON.parse(`{
        "type": "event",
        "id": "activity-id",
        "name": "${name}",
        "channelId": "msteams",
        "serviceUrl": "https://service.url",
        "from": { "id": "user-1", "name": "Test User", "role": "user" },
        "recipient": { "id": "bot-1", "name": "Test Bot", "role": "bot" },
        "conversation": { "id": "conv-1", "conversationType": "channel" },
        "value": ${value}
      }`);
      const meetingId = 'MCMxOTpPOThDcWI2UHJIVExzMUB0aHJlYWQudGFjdjIjMTc4OTY2NjYwODA4MA==';
      const startEvent = channelMeetingEvent(
        'application/vnd.microsoft.meetingStart',
        `{ "MeetingType": "", "Title": "Meeting in \\"General\\" ", "Id": "${meetingId}", "JoinUrl": null, "StartTime": "2026-09-17T17:10:02.000000Z" }`
      );
      const endEvent = channelMeetingEvent(
        'application/vnd.microsoft.meetingEnd',
        `{ "MeetingType": "", "Title": "Meeting in \\"General\\" ", "Id": "${meetingId}", "JoinUrl": null, "StartTime": null, "EndTime": "2026-09-17T17:40:13.081877Z" }`
      );
      const errors: IErrorEvent[] = [];
      const handled: unknown[] = [];
      app.event('error', (event) => {
        errors.push(event);
      });
      app.on('meetingStart', ({ activity: incoming }) => {
        handled.push({ route: 'meetingStart', title: incoming.value.Title, joinUrl: incoming.value.JoinUrl });
      });
      app.on('meetingEnd', ({ activity: incoming }) => {
        handled.push({ route: 'meetingEnd', title: incoming.value.Title, joinUrl: incoming.value.JoinUrl });
      });

      const startResponse = await app.process({ token, body: startEvent });
      const endResponse = await app.process({ token, body: endEvent });

      expect(startResponse.status).toBe(200);
      expect(endResponse.status).toBe(200);
      expect(errors).toEqual([]);
      // Inbound activities are cast rather than normalized, so the wire null reaches the handler as null rather than undefined.
      expect(handled).toEqual([
        { route: 'meetingStart', title: 'Meeting in "General" ', joinUrl: null },
        { route: 'meetingEnd', title: 'Meeting in "General" ', joinUrl: null },
      ]);
    });

    it('emits activity process telemetry and unmatched metrics without recording payload text', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('do not record this')
        .withId('activity-id')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      const response = await app.process({
        token,
        body: incomingActivity,
      });

      const activityProcessSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');
      expect(response.status).toBe(200);
      expect(recordTeamsBotActivityReceived).toHaveBeenCalledWith('message');
      expect(recordTeamsBotHandlerUnmatched).toHaveBeenCalledWith('message', undefined);
      expect(recordTeamsBotActivityProcessDuration).toHaveBeenCalledWith('message', expect.any(Number));
      expect(activityProcessSpan?.options.attributes).toEqual(expect.objectContaining({
        'activity.type': 'message',
        'activity.id': 'activity-id',
        'conversation.id': 'conv-1',
        'channel.id': 'msteams',
        'bot.id': 'bot-1',
        'service.url': 'https://service.url',
      }));
      expect(activityProcessSpan?.options.attributes).not.toHaveProperty('text');
      expect(activityProcessSpan?.span.end).toHaveBeenCalled();
    });

    it('emits unmatched invoke metrics with invoke name only', async () => {
      await app.process({
        token,
        body: {
          type: 'invoke',
          name: 'task/fetch',
          channelId: 'msteams',
          from: { id: 'user-1' },
          recipient: { id: 'bot-1' },
          conversation: { id: 'conv-1' },
          serviceUrl: 'https://service.url',
          value: { data: { dialog_id: 'not-recorded' } },
        } as any,
      });

      expect(recordTeamsBotHandlerUnmatched).toHaveBeenCalledWith('invoke', 'task/fetch');
    });

    it('emits handler telemetry for selected route handlers', async () => {
      app.on('message', () => undefined);

      const response = await app.process({
        token,
        body: new MessageActivity('hello').toInterface(),
      });

      const handlerSpan = spans.find((span) => span.name === 'microsoft.teams.handler');
      expect(response.status).toBe(200);
      expect(recordTeamsBotHandlerDispatched).toHaveBeenCalledWith('message', 'type');
      expect(recordTeamsBotHandlerDuration).toHaveBeenCalledWith('message', 'type', expect.any(Number));
      expect(handlerSpan?.options.attributes).toEqual({
        'handler.type': 'message',
        'handler.dispatch': 'type',
      });
      expect(handlerSpan?.span.end).toHaveBeenCalled();
    });

    it.each([
      new Error('Test error'),
      new StreamNotAllowedError(),
      new TerminalStreamError(),
      Object.assign(new Error('stream canceled'), { name: 'StreamCancelledError' }),
    ])('records handler and activity process exceptions for %p while preserving error responses', async (error) => {
      app.use(() => {
        throw error;
      });

      const response = await app.process({
        token,
        body: new MessageActivity('hello').toInterface(),
      });

      const activityProcessSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');
      const handlerSpan = spans.find((span) => span.name === 'microsoft.teams.handler');
      expect(response.status).toBe(500);
      expect(recordTeamsBotHandlerFailure).toHaveBeenCalledWith('message', 'catchall');
      expect(recordTeamsBotApplicationException).toHaveBeenCalledWith(handlerSpan?.span, error);
      expect(recordTeamsBotApplicationException).toHaveBeenCalledWith(activityProcessSpan?.span, error);
      expect(recordTeamsBotHandlerDuration).toHaveBeenCalledWith('message', 'catchall', expect.any(Number));
    });

    it('uses catchall dispatch for middleware and activity catchall handlers', async () => {
      app.use((ctx) => ctx.next());
      app.on('activity', () => undefined);

      const response = await app.process({
        token,
        body: new MessageActivity('hello').toInterface(),
      });

      expect(response.status).toBe(200);
      expect(recordTeamsBotHandlerDispatched).toHaveBeenNthCalledWith(1, 'message', 'catchall');
      expect(recordTeamsBotHandlerDispatched).toHaveBeenNthCalledWith(2, 'message', 'catchall');
    });

    it('uses invoke dispatch for invoke-specific handlers', async () => {
      app.on('dialog.open', () => ({
        task: {
          type: 'message',
          value: 'opened',
        },
      }));

      const response = await app.process({
        token,
        body: {
          type: 'invoke',
          name: 'task/fetch',
          channelId: 'msteams',
          from: { id: 'user-1' },
          recipient: { id: 'bot-1' },
          conversation: { id: 'conv-1' },
          serviceUrl: 'https://service.url',
          value: {},
        } as ITaskFetchInvokeActivity,
      });

      expect(response.status).toBe(200);
      expect(recordTeamsBotHandlerDispatched).toHaveBeenCalledWith('task/fetch', 'invoke');
    });

    describe('agent365 baggage', () => {
      const inbound: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot', tenantId: 'tenant-id' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url')
        .toInterface();

      it('establishes baggage before the root span so every span in the turn inherits it', async () => {
        let handlerConversationId: string | undefined;
        app.on('message', () => {
          handlerConversationId = propagation.getActiveBaggage()?.getEntry(Agent365BaggageKeys.conversationId)?.value;
        });

        const response = await app.process({ token, body: inbound });
        const rootSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');

        expect(response.status).toBe(200);
        // the root span is the point a route-level middleware could never reach
        expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.conversationId)?.value).toBe('conv-1');
        expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.tenantId)?.value).toBe('tenant-id');
        expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.agentId)?.value).toBe('bot-1');
        expect(handlerConversationId).toBe('conv-1');
      });

      it('does not leak the scope past the turn', async () => {
        await app.process({ token, body: inbound });
        expect(propagation.getActiveBaggage()?.getEntry(Agent365BaggageKeys.conversationId)).toBeUndefined();
      });

      it('omits personal data unless the app opts in', async () => {
        const scoped = createTestApp();
        scoped.start();

        try {
          await scoped.process({ token, body: inbound });
          const rootSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');
          expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.userName)).toBeUndefined();
        } finally {
          scoped.stop();
        }

        spans = [];
        const optedIn = createTestApp({ telemetry: { agent365: { include: ['senderName'], operationSource: 'test-agent' } } });
        optedIn.start();

        try {
          await optedIn.process({ token, body: inbound });
          const rootSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');
          expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.userName)?.value).toBe('Test User');
          expect(rootSpan?.baggage?.getEntry(Agent365BaggageKeys.operationSource)?.value).toBe('test-agent');
        } finally {
          optedIn.stop();
        }
      });

      it('does not let a nested send downgrade the values the activity established', async () => {
        // ctx.send builds its ConversationReference from `activity.recipient`, so its agent id is recipient.id while the activity resolver prefers agenticAppId. The nested send scope must not overwrite the richer value.
        const agenticInbound: IMessageActivity = new MessageActivity('hello')
          .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
          .withRecipient({
            id: 'bot-1',
            name: 'Test Bot',
            role: 'bot',
            tenantId: 'tenant-id',
            agenticAppId: 'agentic-app-instance-id',
            agenticUserId: 'agentic-user-id',
            agenticAppBlueprintId: 'agentic-blueprint-id',
          } as any)
          .withConversation({ id: 'conv-1', conversationType: 'personal' })
          .withChannelId('msteams')
          .withServiceUrl('https://service.url')
          .toInterface();

        let sendBaggage: Record<string, string | undefined> = {};
        // stub the network leg only, so the real send-side baggage wrapper still runs
        jest.spyOn(ActivitySender.prototype as any, 'dispatch').mockImplementation(async () => {
          const baggage = propagation.getActiveBaggage();
          sendBaggage = {
            agentId: baggage?.getEntry(Agent365BaggageKeys.agentId)?.value,
            tenantId: baggage?.getEntry(Agent365BaggageKeys.tenantId)?.value,
            conversationId: baggage?.getEntry(Agent365BaggageKeys.conversationId)?.value,
            agenticUserId: baggage?.getEntry(Agent365BaggageKeys.agenticUserId)?.value,
          };
          return { id: 'sent-1' };
        });

        app.on('message', async ({ send }) => {
          await send('reply');
        });

        await app.process({ token, body: agenticInbound });

        expect(sendBaggage).toEqual({
          agentId: 'agentic-app-instance-id',
          tenantId: 'tenant-id',
          conversationId: 'conv-1',
          agenticUserId: 'agentic-user-id',
        });
      });

      it('sets no baggage when the bridge is disabled', async () => {
        const disabled = createTestApp({ telemetry: { agent365: false } });
        disabled.start();

        try {
          spans = [];
          await disabled.process({ token, body: inbound });
          const rootSpan = spans.find((span) => span.name === 'microsoft.teams.activity.process');
          expect(rootSpan?.baggage).toBeUndefined();
        } finally {
          disabled.stop();
        }
      });
    });

    it('should return an invoke response', async () => {
      const event: IActivityEvent = {
        token: token,
        body: activity,
      };

      app.use(() => {
        const response: InvokeResponse = {
          status: 413,
          body: { result: 'success' }
        };
        // returning invoke response
        return response;
      });

      const response = await app.process(event);
      expect(response.status).toBe(413);
      expect(response.body).toEqual({ result: 'success' });
    });

    it('should return a non-invoke response', async () => {
      const taskFetchInvokeActivity: ITaskFetchInvokeActivity = {
        type: 'invoke',
        name: 'task/fetch',
        value: {}
      } as ITaskFetchInvokeActivity;

      const event: IActivityEvent = {
        token: token,
        body: taskFetchInvokeActivity,
      };

      const dialogOpenResponse: TaskModuleResponse = {
        task: {
          type: 'message',
          value: 'Form was submitted',
        },
      };

      app.on('dialog.open', () => {
        // returning non-invoke response
        return dialogOpenResponse;
      });

      const response = await app.process(event);
      expect(response.status).toBe(200);
      expect(response.body).toEqual(dialogOpenResponse);
    });

    it('should pass htmlwidget/calltool arguments, including __msteams__, to the handler untouched', async () => {
      const value = {
        name: 'refresh',
        arguments: {
          counter: 1,
          nested: { a: [1, 2] },
          __msteams__: { mcpUrl: 'mcp.example.com', correlationId: 'cv.1' },
        },
      };
      const snapshot = JSON.parse(JSON.stringify(value));
      const callToolActivity = { type: 'invoke', name: 'htmlwidget/calltool', value };
      let received: any;
      let receivedActivity: any;

      app.on('widget.callTool', ({ activity }) => {
        received = activity.value;
        receivedActivity = activity;
        return { responseType: 'htmlwidget/calltoolresult', callToolResult: { content: [], structuredContent: {}, isError: false } };
      });

      const response = await app.process({ token, body: callToolActivity as any });

      expect(response.status).toBe(200);
      expect(received).toEqual(snapshot);
      expect(received.arguments.__msteams__).toEqual({ mcpUrl: 'mcp.example.com', correlationId: 'cv.1' });
      expect(value).toEqual(snapshot);
      expect(receivedActivity.value.arguments).toEqual(snapshot.arguments);
    });

    it('should return 500 status response if an error is thrown', async () => {
      const event: IActivityEvent = {
        token: token,
        body: activity,
      };

      app.use(() => {
        throw new Error('Test error');
      });

      const response = await app.process(event);
      expect(response.status).toBe(500);
      expect(response.body).toBeUndefined();
    });

    it('should handle signin/failure invoke with default handler', async () => {
      const signinFailureActivity = {
        type: 'invoke',
        name: 'signin/failure',
        channelId: 'msteams',
        from: { id: 'user-1', name: 'Test User' },
        conversation: { id: 'conv-1' },
        recipient: { id: 'bot-1', name: 'Test Bot' },
        value: {
          code: 'resourcematchfailed',
          message: 'Resource match failed',
        },
      } as unknown as ISignInFailureInvokeActivity;

      const event: IActivityEvent = {
        token: token,
        body: signinFailureActivity,
      };

      const response = await app.process(event);
      expect(response.status).toBe(200);
    });

    it('should use incoming activity serviceUrl when sending replies', async () => {
      const incomingServiceUrl = 'https://incoming-service.botframework.com';

      // Create incoming activity with specific serviceUrl
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(incomingServiceUrl)
        .toInterface();

      const incomingToken: IToken = {
        appId: 'app-id',
        serviceUrl: incomingServiceUrl,
        from: 'bot',
        fromId: 'bot-1',
        toString: () => 'token',
        isExpired: () => false,
      };

      const event: IActivityEvent = {
        token: incomingToken,
        body: incomingActivity,
      };

      // Track what serviceUrl is used when sending
      let capturedServiceUrl: string | undefined;
      jest.spyOn(ActivitySender.prototype, 'send').mockImplementation(async (activity, ref) => {
        capturedServiceUrl = ref.serviceUrl;
        return { ...activity, id: 'sent-1' };
      });

      // Set up handler that replies
      app.on('message', async ({ reply }) => {
        await reply('response');
      });

      await app.process(event);

      // Verify the serviceUrl from incoming activity was used
      expect(capturedServiceUrl).toBe(incomingServiceUrl);
    });

    it('should scope the app API from the incoming activity using clone', async () => {
      const incomingServiceUrl = 'https://incoming-service.botframework.com';
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'agentic-blueprint',
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(incomingServiceUrl)
        .toInterface();
      const clone = jest.spyOn(app.api, 'clone');

      app.on('message', async ({ api }) => {
        expect(api.serviceUrl).toBe(incomingServiceUrl);
      });

      await app.process({
        token: { ...token, serviceUrl: incomingServiceUrl },
        body: incomingActivity,
      });

      expect(clone).toHaveBeenCalledWith({
        serviceUrl: incomingServiceUrl,
        agenticIdentity: expect.objectContaining({
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'agentic-blueprint',
        }),
      });
    });

    it('uses the inbound AgenticIdentity-scoped API client for the user-token precheck', async () => {
      await app.stop();
      app = createTestApp({ oauth: { defaultConnectionName: 'graph' } });
      await app.start();

      const incomingServiceUrl = 'https://incoming-service.botframework.com';
      const agenticIdentity = {
        agenticAppId: 'agent-app',
        agenticUserId: 'agentic-user',
        tenantId: 'tenant-id',
        agenticAppBlueprintId: 'blueprint-id',
      };
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: agenticIdentity.agenticAppId,
          agenticUserId: agenticIdentity.agenticUserId,
          agenticAppBlueprintId: agenticIdentity.agenticAppBlueprintId,
          tenantId: agenticIdentity.tenantId,
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(incomingServiceUrl)
        .toInterface();
      const scopedApi = app.api.clone({
        serviceUrl: incomingServiceUrl,
        agenticIdentity,
      });
      const clone = jest.spyOn(app.api, 'clone').mockReturnValue(scopedApi);
      const rootGetToken = jest.spyOn(app.api.users, 'getToken').mockResolvedValue({ token: 'root-token' } as any);
      const scopedGetToken = jest.spyOn(scopedApi.users, 'getToken').mockResolvedValue({ token: 'agentic-user-token' } as any);

      await app.process({
        token: { ...token, serviceUrl: incomingServiceUrl },
        body: incomingActivity,
      });

      expect(clone).toHaveBeenCalledWith({
        serviceUrl: incomingServiceUrl,
        agenticIdentity,
      });
      expect(rootGetToken).not.toHaveBeenCalled();
      expect(scopedGetToken).toHaveBeenCalledWith({
        channelId: 'msteams',
        userId: 'user-1',
        connectionName: 'graph',
      });
    });

    it('keeps the user-token precheck app-only when the inbound activity has no agentic user', async () => {
      await app.stop();
      app = createTestApp({ oauth: { defaultConnectionName: 'graph' } });
      await app.start();

      const incomingServiceUrl = 'https://incoming-service.botframework.com';
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(incomingServiceUrl)
        .toInterface();
      const scopedApi = app.api.clone({
        serviceUrl: incomingServiceUrl,
        agenticIdentity: undefined,
      });
      const clone = jest.spyOn(app.api, 'clone').mockReturnValue(scopedApi);
      const rootGetToken = jest.spyOn(app.api.users, 'getToken').mockResolvedValue({ token: 'root-token' } as any);
      const scopedGetToken = jest.spyOn(scopedApi.users, 'getToken').mockResolvedValue({ token: 'app-token' } as any);

      await app.process({
        token: { ...token, serviceUrl: incomingServiceUrl },
        body: incomingActivity,
      });

      expect(clone).toHaveBeenCalledWith({
        serviceUrl: incomingServiceUrl,
        agenticIdentity: undefined,
      });
      expect(rootGetToken).not.toHaveBeenCalled();
      expect(scopedGetToken).toHaveBeenCalledWith({
        channelId: 'msteams',
        userId: 'user-1',
        connectionName: 'graph',
      });
    });

    it('gives ctx.files an agentic credential when the inbound activity carries an agentic user', async () => {
      // `selectFilesCredential` and `FilesAccessor` are each covered on their own, and both stay green if nothing connects them, leaving `ctx.files` with no credential and every Graph path unreachable.
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      let credential: any;
      app.on('message', ({ files }) => {
        credential = (files as any).credential;
      });

      await app.process({ token, body: incomingActivity });

      expect(credential).toBeDefined();
      expect(credential.actor).toBe('agenticUser');
    });

    it('wires the agentic credential through to a real token acquisition, not just the right actor label', async () => {
      // The two tests above assert `credential.actor` but never invoke `credential.token()`, so they would both stay
      // green if the token callback were wired to the wrong acquisition, or to nothing. This resolves it, which is
      // the half that proves the seam actually reaches `getAgenticGraphToken` with the inbound identity.
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      const seen: AgenticIdentity[] = [];
      jest.spyOn(app as any, 'getAgenticGraphToken').mockImplementation(async (...args: any[]) => {
        seen.push(args[0] as AgenticIdentity);
        return 'agent-token';
      });

      let credential: any;
      app.on('message', ({ files }) => {
        credential = (files as any).credential;
      });

      await app.process({ token, body: incomingActivity });

      expect(await credential.token()).toBe('agent-token');

      // And it must have been handed the identity off the inbound activity rather than a blank or a default.
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ agenticAppId: 'agent-app', agenticUserId: 'agentic-user' });
    });

    it.each([
      ['an agentic app instance with no user', { agenticAppId: 'agent-app' }],
      ['a blueprint alone', {}],
    ])('gives ctx.files no Graph credential when the recipient is %s, since it is not an agentic user', async (_, ids) => {
      // Without an agentic user ID or the agenticUser role, the recipient isn't an agentic user. It has no Graph token of its own, and the app's token would read as a different identity, so it gets neither.
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
          ...ids,
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      let files: any;
      app.on('message', (ctx) => {
        files = ctx.files;
      });

      await app.process({ token, body: incomingActivity });

      expect(files).toBeDefined();
      expect(files.credential).toBeUndefined();
    });

    /** A 1:1 message to an agentic user, shaped as Teams sends it. */
    function agenticUserMessage(): IMessageActivity {
      return new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user', aadObjectId: 'user-aad-1' })
        .withRecipient({
          id: '28:agentic-user',
          name: 'Test Agent',
          role: 'agenticUser',
          agenticUserId: 'agentic-user',
          agenticAppId: 'agent-app',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
        })
        .withConversation({ id: 'a:conv-123', conversationType: 'personal', tenantId: 'tenant-id' })
        .withChannelId('msteams')
        .withServiceUrl('https://smba.trafficmanager.net/amer/')
        .addAttachments({
          contentType: 'application/vnd.microsoft.teams.file.download.info',
          contentUrl: 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf',
          name: 'report.pdf',
          content: {
            downloadUrl: 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1',
            uniqueId: 'odsp-unique-id',
            fileType: 'pdf',
          },
        })
        .toInterface();
    }

    it('gives ctx.files an agentic credential on an agentic user\'s 1:1 message', async () => {
      const getAgenticGraphToken = jest.spyOn(app as any, 'getAgenticGraphToken').mockResolvedValue('agent-token');

      let credential: any;
      app.on('message', ({ files }) => {
        credential = (files as any).credential;
      });

      await app.process({ token, body: agenticUserMessage() });

      expect(credential.actor).toBe('agenticUser');
      expect(await credential.token()).toBe('agent-token');
      expect(getAgenticGraphToken).toHaveBeenCalledTimes(1);
    });

    it('reads as the agentic user on an agentic user\'s turn whose recipient has no blueprint ID', async () => {
      const body = agenticUserMessage();
      delete (body.recipient as any).agenticAppBlueprintId;
      const getAgenticGraphToken = jest.spyOn(app as any, 'getAgenticGraphToken').mockResolvedValue('agent-token');

      let credential: any;
      app.on('message', ({ files }) => {
        credential = (files as any).credential;
      });

      await app.process({ token, body });

      expect(credential.actor).toBe('agenticUser');
      expect(await credential.token()).toBe('agent-token');
      expect(getAgenticGraphToken).toHaveBeenCalledWith(
        { agenticAppBlueprintId: '', agenticAppId: 'agent-app', agenticUserId: 'agentic-user', tenantId: 'tenant-id' },
        'tenant-id'
      );
    });

    it('fails a file read closed on an agentic user\'s turn whose recipient has no agentic app ID', async () => {
      // Read as a bot's turn, it would read the file from its download URL rather than as the agentic user.
      const body = agenticUserMessage();
      delete (body.recipient as any).agenticAppId;

      const getAppGraphToken = jest.spyOn(app as any, 'getAppGraphToken');
      const getAgenticGraphToken = jest.spyOn(app as any, 'getAgenticGraphToken');
      const get = jest.spyOn(HttpClient.prototype, 'get');

      let read: Promise<unknown> | undefined;
      app.on('message', async ({ files }) => {
        const file = await files.first();
        read = file!.download();
        await read.catch(() => undefined);
      });

      await app.process({ token, body });

      await expect(read).rejects.toBeInstanceOf(FileCredentialError);
      await expect(read).rejects.toMatchObject({
        actor: 'agenticUser',
        message:
          'cannot fetch file bytes through Graph: unexpected activity: agentic user recipient has no agentic app ID',
      });
      expect(getAppGraphToken).not.toHaveBeenCalled();
      expect(getAgenticGraphToken).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });

    it('gives ctx.files no Graph credential when the inbound activity has no agentic user', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      let credential: any = 'unset';
      const getAppGraphToken = jest.spyOn(app as any, 'getAppGraphToken');
      app.on('message', ({ files }) => {
        credential = (files as any).credential;
      });

      await app.process({ token, body: incomingActivity });

      expect(credential).toBeUndefined();
      expect(getAppGraphToken).not.toHaveBeenCalled();
    });

    it('gives ctx.files a SharePoint credential on a bot turn, wired to the SharePoint token and the conversation tenant', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-123', conversationType: 'personal', tenantId: 'conversation-tenant' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();
      const getSharePointToken = jest
        .spyOn((app as any).tokenManager, 'getSharePointToken')
        .mockResolvedValue({ toString: () => 'sp-token' } as unknown as IToken);
      const getAppToken = jest.spyOn(app.tokenProvider, 'getAppToken');

      let credential: any;
      app.on('message', ({ files }) => {
        credential = (files as any).sharePointCredential;
      });

      await app.process({ token, body: incomingActivity });

      expect(credential.conversationTenantId).toBe('conversation-tenant');
      expect(await credential.token('https://contoso.sharepoint.com/.default', 'file-tenant')).toBe('sp-token');
      expect(getSharePointToken).toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', 'file-tenant');
      expect(getAppToken).not.toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', expect.anything());
    });

    it('gives ctx.files no SharePoint credential on an agentic user\'s turn', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      let files: any;
      app.on('message', (ctx) => {
        files = ctx.files;
      });

      await app.process({ token, body: incomingActivity });

      expect(files).toBeDefined();
      expect(files.sharePointCredential).toBeUndefined();
    });

    it('never sends the bot\'s SharePoint token on an agentic user\'s turn whose recipient has no blueprint ID', async () => {
      // An agentic user's turn gets no SharePoint credential, whatever IDs its recipient has.
      const body = agenticUserMessage();
      delete (body.recipient as any).agenticAppBlueprintId;

      const getSharePointToken = jest.spyOn((app as any).tokenManager, 'getSharePointToken');
      const get = jest.spyOn(HttpClient.prototype, 'get');

      let sharePointCredential: unknown = 'unset';
      let read: Promise<unknown> | undefined;
      app.on('message', async ({ files }) => {
        sharePointCredential = (files as any).sharePointCredential;
        const file = await files.first();
        read = file!.download();
        await read.catch(() => undefined);
      });

      await app.process({ token, body });

      expect(sharePointCredential).toBeUndefined();
      await expect(read).rejects.toBeInstanceOf(FileCredentialError);
      expect(getSharePointToken).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });

    it('keeps the files credential off the public context type', () => {
      // Deliberately type-level. Handlers receive `toInterface()` output, which is built from an explicit field list
      // and never carried this, so a runtime assertion passes whether or not the property is declared. What was
      // actually wrong is that the public type advertised a property that could only ever be `undefined`.
      // ts-jest type-checks specs, so this fails the build if the declaration comes back.
      const ctx = {} as import('./contexts/activity').IActivityContext;

      // @ts-expect-error filesCredential is constructor-only and must not appear on the public context type.
      void ctx.filesCredential;

      // @ts-expect-error filesBotApiCredential is constructor-only and must not appear on the public context type.
      void ctx.filesBotApiCredential;

      // @ts-expect-error filesSharePointCredential is constructor-only and must not appear on the public context type.
      void ctx.filesSharePointCredential;
    });

    it('reads inline images with the token of the turn\'s own API client', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({
          id: 'bot-1',
          name: 'Test Bot',
          role: 'bot',
          agenticAppId: 'agent-app',
          agenticUserId: 'agentic-user',
          agenticAppBlueprintId: 'blueprint-id',
          tenantId: 'tenant-id',
        })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/')
        .toInterface();

      let credential: any;
      let api: any;
      app.on('message', (ctx) => {
        credential = (ctx.files as any).botApiCredential;
        api = ctx.api;
      });

      await app.process({ token, body: incomingActivity });

      expect(credential.actor).toBe('agenticUser');

      // The client's token is scoped to the inbound identity, so an agentic identity reads as itself.
      api.http.token = 'turn-client-token';
      expect(await credential.token()).toBe('turn-client-token');
    });

    it('resolves the turn client\'s token factory, the shape a configured token provider installs, and carries the activity service URL', async () => {
      const incomingActivity: IMessageActivity = new MessageActivity('hello')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-123', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl('https://service.url/amer/')
        .toInterface();

      let credential: any;
      let api: any;
      app.on('message', (ctx) => {
        credential = (ctx.files as any).botApiCredential;
        api = ctx.api;
      });

      await app.process({ token, body: incomingActivity });

      const factory = jest.fn(async () => 'factory-token');
      api.http.token = factory;

      expect(await credential.token()).toBe('factory-token');
      expect(factory).toHaveBeenCalled();
      expect(credential.serviceUrl).toBe('https://service.url/amer/');
    });

    it('should use different serviceUrls for different incoming activities', async () => {
      const serviceUrl1 = 'https://service-1.botframework.com';
      const serviceUrl2 = 'https://service-2.botframework.com';

      const capturedServiceUrls: string[] = [];
      jest.spyOn(ActivitySender.prototype, 'send').mockImplementation(async (activity, ref) => {
        capturedServiceUrls.push(ref.serviceUrl);
        return { ...activity, id: 'sent-1' };
      });

      app.on('message', async ({ reply }) => {
        await reply('response');
      });

      // Process first activity with serviceUrl1
      const activity1: IMessageActivity = new MessageActivity('hello1')
        .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-1', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(serviceUrl1)
        .toInterface();

      await app.process({
        token: { ...token, serviceUrl: serviceUrl1 },
        body: activity1,
      });

      // Process second activity with serviceUrl2
      const activity2: IMessageActivity = new MessageActivity('hello2')
        .withFrom({ id: 'user-2', name: 'Test User 2', role: 'user' })
        .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
        .withConversation({ id: 'conv-2', conversationType: 'personal' })
        .withChannelId('msteams')
        .withServiceUrl(serviceUrl2)
        .toInterface();

      await app.process({
        token: { ...token, serviceUrl: serviceUrl2 },
        body: activity2,
      });

      // Verify both serviceUrls were used correctly
      expect(capturedServiceUrls).toEqual([serviceUrl1, serviceUrl2]);
    });

    it('should expose interface methods like getQuotedMessages on message activities', async () => {
      // Use a plain object (as would arrive from JSON deserialization over HTTP) rather than a MessageActivity instance, to verify the context constructor enriches it with bound interface methods.
      const incomingActivity = {
        type: 'message',
        text: 'hello',
        from: { id: 'user-1', name: 'Test User', role: 'user' },
        recipient: { id: 'bot-1', name: 'Test Bot', role: 'bot' },
        conversation: { id: 'conv-1', conversationType: 'personal' },
        channelId: 'msteams',
        serviceUrl: 'https://service.url',
      } as unknown as IMessageActivity;

      const event: IActivityEvent = {
        token: token,
        body: incomingActivity,
      };

      let capturedActivity: IMessageActivity | undefined;
      app.on('message', async ({ activity }) => {
        capturedActivity = activity;
      });

      await app.process(event);

      expect(capturedActivity).toBeDefined();
      expect(typeof capturedActivity!.getQuotedMessages).toBe('function');
      expect(capturedActivity!.getQuotedMessages()).toEqual([]);
    });
  });

  describe('lifecycle events', () => {
    const messageActivity: IMessageActivity = new MessageActivity('hello')
      .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
      .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
      .withConversation({ id: 'conv-1', conversationType: 'personal' })
      .withChannelId('msteams')
      .withServiceUrl('https://service.url')
      .toInterface();

    it('should emit the "activity" event when an activity is received via onActivity', async () => {
      const received: IActivityEvent[] = [];
      app.event('activity', (event) => {
        received.push(event);
      });

      const event: IActivityEvent = {
        token: token,
        body: messageActivity,
      };

      await app.onActivity(event);

      expect(received).toHaveLength(1);
      expect(received[0]).toBe(event);
    });

    it('should emit the "activity.response" event after processing', async () => {
      const responses: IActivityResponseEvent[] = [];
      app.event('activity.response', (event) => {
        responses.push(event);
      });

      app.use(() => {
        const response: InvokeResponse = {
          status: 413,
          body: { result: 'success' },
        };
        return response;
      });

      const event: IActivityEvent = {
        token: token,
        body: messageActivity,
      };

      await app.process(event);

      expect(responses).toHaveLength(1);
      expect(responses[0].response).toEqual({ status: 413, body: { result: 'success' } });
      expect(responses[0].activity).toBeDefined();
    });

    it('should emit a normalized invoke response when a handler returns no data', async () => {
      const responses: IActivityResponseEvent[] = [];
      app.event('activity.response', (event) => {
        responses.push(event);
      });
      app.use(() => undefined);

      await app.process({
        token,
        body: messageActivity,
      });

      expect(responses).toHaveLength(1);
      expect(responses[0].response).toEqual({
        status: 200,
        body: undefined,
      });
    });

    it('should emit the "activity.sent" event when a reply is sent', async () => {
      const sent: IActivitySentEvent[] = [];
      app.event('activity.sent', (event) => {
        sent.push(event);
      });

      jest
        .spyOn(ActivitySender.prototype, 'send')
        .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);

      app.on('message', async ({ reply }) => {
        await reply('response');
      });

      const event: IActivityEvent = {
        token: token,
        body: messageActivity,
      };

      await app.process(event);

      expect(sent.length).toBeGreaterThanOrEqual(1);
      expect(sent.some((e) => e.activity !== undefined)).toBe(true);
    });

    it.each([
      ['a listener that throws', () => {
        throw new Error('listener failed');
      }],
      ['an async listener that rejects', async () => {
        await Promise.resolve();
        throw new Error('listener failed');
      }],
    ])('logs %s on "activity.sent" instead of leaving an unhandled rejection', async (_name, listener) => {
      const unhandled = jest.fn();
      process.on('unhandledRejection', unhandled);
      const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), trace: jest.fn(), log: jest.fn() } as any;
      logger.child = jest.fn().mockReturnValue(logger);
      const logged = createTestApp({ logger });
      logged.start();
      logged.event('activity.sent', listener);
      jest
        .spyOn(ActivitySender.prototype, 'send')
        .mockImplementation(async (activity) => ({ ...activity, id: 'sent-1' }) as any);
      let result: SentActivity | undefined;
      logged.on('message', async (ctx) => {
        result = await ctx.send('response');
      });

      try {
        await logged.process({ token, body: messageActivity });
        await new Promise((resolve) => setImmediate(resolve));

        expect(result).toMatchObject({ id: 'sent-1' });
        expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'listener failed' }));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        logged.stop();
      }
    });

    it.each(['send', 'reply', 'quote'] as const)('emits exactly one "activity.sent" event for ctx.%s', async (method) => {
      const sent: IActivitySentEvent[] = [];
      app.event('activity.sent', (event) => {
        sent.push(event);
      });
      jest
        .spyOn(ActivitySender.prototype, 'send')
        .mockImplementation(async (activity) => ({ ...activity, id: 'sent-1' }) as any);

      app.on('message', async (ctx) => {
        if (method === 'quote') {
          await ctx.quote('100', 'response');
        } else {
          await ctx[method]('response');
        }
      });

      await app.process({ token, body: { ...messageActivity, id: '100' } });

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        activityId: '100',
        conversation: messageActivity.conversation,
        activity: { id: 'sent-1', type: 'message' },
      });
    });

    it('emits one "activity.sent" event with the inbound conversation when a reply starts a thread at top level in a chat', async () => {
      const sent: IActivitySentEvent[] = [];
      app.event('activity.sent', (event) => {
        sent.push(event);
      });
      const senderSpy = jest
        .spyOn(ActivitySender.prototype, 'send')
        .mockImplementation(async (activity) => ({ ...activity, id: 'sent-1' }) as any);
      const conversation = { id: 'a:encrypted-conversation', conversationType: 'personal', isGroup: false };

      app.on('message', async ({ reply }) => {
        await reply('response');
      });

      await app.process({
        token,
        body: {
          ...messageActivity,
          id: '100',
          conversation,
          channelData: { chat: { id: '19:user_bot@unq.gbl.spaces' }, replyChain: { id: '100' } },
        } as any,
      });

      expect(senderSpy).toHaveBeenCalledTimes(1);
      expect(senderSpy.mock.calls[0][2]).toEqual({ replyChainId: '100' });
      expect(sent).toHaveLength(1);
      expect(sent[0].conversation).toEqual(conversation);
    });

    it.each([
      ['start', 'start'], ['update', 'continue'], ['stop', 'stop'], ['error', 'error'], ['complete', 'complete'],
    ] as const)('notifies app listeners once when a context Plan calls %s', async (method, operation) => {
      const sent: IActivitySentEvent[] = [];
      app.event('activity.sent', (event) => {
        sent.push(event);
      });
      const id = operation === 'complete' ? 'answer' : 'DO_NOT_USE_PLACEHOLDER_ID';
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity').mockResolvedValue({ id });
      let result: SentActivity | undefined;
      app.on('message', async (ctx) => {
        const plan = ctx.plan();
        if (method === 'complete') {
          result = await plan.complete('Done');
        } else if (method === 'start' || method === 'update') {
          await plan[method]([{ id: 'lookup', version: 1, title: 'Lookup', status: 'active' }]);
        } else {
          await plan[method]();
        }
      });

      const response = await app.process({ token, body: { ...messageActivity, id: 'inbound-id' } });

      expect(response.status).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        activityId: 'inbound-id',
        serviceUrl: messageActivity.serviceUrl,
        conversation: messageActivity.conversation,
        bot: messageActivity.recipient,
        activity: {
          id,
          type: operation === 'complete' ? 'message' : 'typing',
          replyToId: 'inbound-id',
          conversation: { id: messageActivity.conversation.id },
          entities: [expect.objectContaining({ type: 'planInfo', planType: operation })],
        },
      });
      expect(sent[0].activity).not.toHaveProperty('from');
      if (method === 'complete') {
        expect(sent[0].activity).toBe(result);
      }
    });

    it('subscribes once to the cached Plan without replacing other listeners', async () => {
      const sent: IActivitySentEvent[] = [];
      const onSent = jest.fn<void, [SentActivity]>();
      app.event('activity.sent', (event) => {
        sent.push(event);
      });
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity')
        .mockResolvedValueOnce({ id: 'DO_NOT_USE_PLACEHOLDER_ID' })
        .mockResolvedValueOnce({ id: 'answer' });
      app.on('message', async (ctx) => {
        const plan = ctx.plan();
        plan.events.on('sent', onSent);
        expect(ctx.plan()).toBe(plan);

        await plan.start([]);
        await ctx.plan().complete('Done');
      });

      const response = await app.process({ token, body: { ...messageActivity, id: 'inbound-id' } });

      expect(response.status).toBe(200);
      expect(create).toHaveBeenCalledTimes(2);
      expect(sent.map(({ activity }) => [activity.replyToId, activity.id])).toEqual([
        ['inbound-id', 'DO_NOT_USE_PLACEHOLDER_ID'],
        ['inbound-id', 'answer'],
      ]);
      expect(onSent).toHaveBeenCalledTimes(2);
      expect(onSent.mock.calls[0][0]).toBe(sent[0].activity);
      expect(onSent.mock.calls[1][0]).toBe(sent[1].activity);
    });

    it('does not inherit context targeting when sending a Plan completion', async () => {
      const sent = jest.fn<void, [IActivitySentEvent]>();
      app.event('activity.sent', sent);
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity').mockResolvedValue({ id: 'answer' });
      const createTargeted = jest.spyOn(ConversationClient.prototype, 'createTargetedActivity')
        .mockResolvedValue({ id: 'targeted-answer' });
      app.on('message', async (ctx) => {
        await ctx.plan().complete('Done');
      });

      const incoming: IMessageActivity = {
        ...messageActivity,
        id: 'inbound-id',
        recipient: { ...messageActivity.recipient, isTargeted: true },
      };
      const response = await app.process({ token, body: incoming });

      expect(response.status).toBe(200);
      expect(create).toHaveBeenCalledTimes(1);
      expect(createTargeted).not.toHaveBeenCalled();
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0][0].activity.id).toBe('answer');
      expect(sent.mock.calls[0][0].activity.recipient).toBeUndefined();
    });

    it.each(['start', 'complete'] as const)('does not notify outgoing activity listeners when Plan.%s fails', async (method) => {
      const sent = jest.fn();
      app.event('activity.sent', sent);
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity')
        .mockRejectedValue(new Error('Plan send failed'));
      app.on('message', async (ctx) => {
        if (method === 'complete') {
          await ctx.plan().complete('Done');
        } else {
          await ctx.plan().start([]);
        }
      });

      const response = await app.process({ token, body: { ...messageActivity, id: 'inbound-id' } });

      expect(response.status).toBe(500);
      expect(create).toHaveBeenCalledTimes(1);
      expect(sent).not.toHaveBeenCalled();
    });

    it('does not replay a rejected final Plan completion after the handler recovers with stop', async () => {
      const requests: { config: InternalAxiosRequestConfig; payload: ActivityParams }[] = [];
      const conflicts: AxiosError[] = [];
      const onClose = jest.fn();
      const onError = jest.fn();
      let caught: PlanConflictStreamError | undefined;
      let recovered = false;
      jest.spyOn(app.tokenProvider, 'getAppToken').mockResolvedValue(token);
      jest.replaceProperty(axios.defaults, 'adapter', async (config: InternalAxiosRequestConfig) => {
        const payload: ActivityParams = JSON.parse(config.data);
        requests.push({ config, payload });
        const plan = payload.entities?.find((entity) => entity.type === 'planInfo');
        if (plan?.planType === 'complete') {
          const error = new AxiosError(
            'The Plan cannot be completed.',
            AxiosError.ERR_BAD_REQUEST,
            config,
            { path: config.url },
            {
              config, headers: {}, status: 409, statusText: 'Conflict',
              data: { error: { code: 'PlanConflict', message: 'The Plan cannot be completed.' } },
            }
          );
          conflicts.push(error);
          throw error;
        }
        return {
          config, headers: {}, statusText: '',
          status: plan?.planType === 'stop' ? 202 : 201,
          data: plan?.planType === 'stop' ? null : { id: 'stream-answer' },
        };
      });
      app.event('error', onError);
      app.on('message', async (ctx) => {
        const plan = ctx.plan();
        ctx.stream.events.on('close', onClose);
        ctx.stream.emit('Streamed answer');
        ctx.stream.emit(plan.completion());
        try {
          await ctx.stream.close();
        } catch (error) {
          if (!(error instanceof PlanConflictStreamError)) throw error;
          caught = error;
          await plan.stop();
          recovered = true;
        }
      });

      const response = await app.process({ token, body: { ...messageActivity, id: 'inbound-id' } });

      expect(caught).toBeInstanceOf(PlanConflictStreamError);
      expect(caught?.cause).toBe(conflicts[0]);
      expect(caught?.config).toBe(conflicts[0].config);
      expect(caught?.request).toBe(conflicts[0].request);
      expect(caught?.response).toBe(conflicts[0].response);
      expect(caught?.code).toBe(conflicts[0].code);
      expect(caught?.message).toBe(conflicts[0].message);
      expect(recovered).toBe(true);
      expect(response.status).toBe(200);
      expect(conflicts).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(requests.every(({ config }) => config.method === 'post')).toBe(true);
      const completions = requests.filter(({ payload }) => payload.type === 'message');
      expect(completions).toHaveLength(1);
      expect(completions[0].payload).toMatchObject({
        id: 'stream-answer', text: 'Streamed answer', replyToId: 'inbound-id',
        entities: expect.arrayContaining([
          { type: 'planInfo', planType: 'complete' },
          expect.objectContaining({ type: 'streaminfo', streamType: 'final' }),
        ]),
      });
      expect(requests.at(-1)?.payload).toMatchObject({
        type: 'typing', replyToId: 'inbound-id',
        entities: [{ type: 'planInfo', planType: 'stop' }],
      });
      for (const { payload } of requests.slice(0, -2)) {
        expect(payload.type).toBe('typing');
        expect(payload.entities?.some((entity) => entity.type === 'planInfo')).toBe(false);
      }
    });

    it('keeps a reference snapshot and outgoing notifications for a retained context Plan', async () => {
      const sent: IActivitySentEvent[] = [];
      app.event('activity.sent', (event) => {
        sent.push(event);
      });
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity').mockResolvedValue({ id: 'answer' });
      let savedPlan: Plan | undefined;
      app.on('message', (ctx) => {
        savedPlan = ctx.plan();
        ctx.ref.conversation = { ...ctx.ref.conversation, id: 'changed-chat' };
        ctx.ref.bot.isTargeted = true;
        ctx.ref.serviceUrl = 'https://changed.example.com';
      });

      const incoming: IMessageActivity = {
        ...messageActivity, id: 'inbound-id',
        conversation: { ...messageActivity.conversation },
        recipient: { ...messageActivity.recipient },
      };
      await app.process({ token, body: incoming });
      expect(create).not.toHaveBeenCalled();
      expect(sent).toHaveLength(0);
      if (!savedPlan) throw new Error('Expected the handler to retain a Plan.');
      const result = await savedPlan.complete('Background answer');

      expect(create).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(1);
      expect(sent[0].activity).toBe(result);
      expect(sent[0].activity.replyToId).toBe('inbound-id');
      expect(sent[0]).toMatchObject({
        conversation: messageActivity.conversation,
        bot: messageActivity.recipient,
        serviceUrl: messageActivity.serviceUrl,
      });
      sent[0].conversation = { ...sent[0].conversation, id: 'listener-mutated-chat' };
      sent[0].bot.isTargeted = true;
      await savedPlan.stop();

      expect(create).toHaveBeenCalledTimes(2);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        conversation: messageActivity.conversation,
        bot: messageActivity.recipient,
        serviceUrl: messageActivity.serviceUrl,
        activity: { conversation: { id: messageActivity.conversation.id }, replyToId: 'inbound-id' },
      });
      expect(sent[1].conversation).not.toBe(sent[0].conversation);
      expect(sent[1].bot).not.toBe(sent[0].bot);
      expect(sent[1].bot.isTargeted).toBe(messageActivity.recipient.isTargeted);
    });

    it('does not notify outgoing activity listeners for rejected Plan completion metadata', async () => {
      const sent = jest.fn();
      app.event('activity.sent', sent);
      const create = jest.spyOn(ConversationClient.prototype, 'createActivity').mockResolvedValue({ id: 'answer' });
      app.on('message', async (ctx) => {
        await ctx.plan().complete({
          type: 'message',
          text: 'Done',
          entities: [{ type: 'planInfo', planType: 'start' }],
        });
      });

      const response = await app.process({ token, body: { ...messageActivity, id: 'inbound-id' } });

      expect(response.status).toBe(500);
      expect(create).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
    });

    describe('reactive send placement through the full pipeline', () => {
      const chatId = '19:user_bot@unq.gbl.spaces';
      const channelId = '19:channel@thread.tacv2';

      const inbound = (options: {
        id: string;
        conversationId: string;
        conversationType: 'personal' | 'channel';
        channelData?: Record<string, unknown>;
      }) =>
        new MessageActivity('hello')
          .withId(options.id)
          .withFrom({ id: 'user-1', name: 'Test User', role: 'user' })
          .withRecipient({ id: 'bot-1', name: 'Test Bot', role: 'bot' })
          .withConversation({ id: options.conversationId, conversationType: options.conversationType })
          .withChannelId('msteams')
          .withServiceUrl('https://service.url')
          .withChannelData(options.channelData ?? {})
          .toInterface();

      const sendFromHandler = async (body: IMessageActivity) => {
        const send = jest
          .spyOn(ActivitySender.prototype, 'send')
          .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
        app.on('message', async (ctx) => {
          await ctx.send('response');
        });
        await app.process({ token, body });
        expect(send).toHaveBeenCalledTimes(1);
        return send.mock.calls[0] as unknown as [any, any, any];
      };

      describe('for card, invoke and event payloads', () => {
        const rawInbound = (fields: Record<string, unknown>) =>
          ({
            channelId: 'msteams',
            serviceUrl: 'https://service.url',
            from: { id: 'user-1', name: 'Test User', role: 'user' },
            recipient: { id: 'bot-1', name: 'Test Bot', role: 'bot' },
            conversation: { id: 'a:opaque-conversation', conversationType: 'personal' },
            ...fields,
          }) as any;

        const sendFromEvent = async (event: string, body: any) => {
          const send = jest
            .spyOn(ActivitySender.prototype, 'send')
            .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
          app.on(event as any, async (ctx: any) => {
            await ctx.send('response');
            return { statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: 'OK' };
          });
          await app.process({ token, body });
          expect(send).toHaveBeenCalledTimes(1);
          const [, ref, options] = send.mock.calls[0] as unknown as [any, any, any];
          return { conversationId: ref.conversation.id as string, options };
        };

        const chatData = (replyChainId: string, extra: Record<string, unknown> = {}) => ({
          chat: { id: chatId },
          replyChain: { id: replyChainId },
          ...extra,
        });

        it.each([
          ['an L1 card', '1793229507815', '1793229507815', 'a:opaque-conversation', undefined],
          ['a card in a thread', '1793229764819', '1793229504226', chatId, { replyChainId: '1793229504226' }],
        ])('places a messageBack click on %s', async (_name, cardId, rootId, conversationId, options) => {
          const result = await sendFromEvent(
            'message',
            rawInbound({
              type: 'message',
              id: 'f:75fdb71e-3aeb-8ff2-8bdf-e1709d492142',
              replyToId: cardId,
              value: { type: 'messageBack', text: 'capture mb', displayText: 'messageBack clicked', value: { probe: 'mb' } },
              channelData: chatData(rootId, { source: { name: 'message' } }),
            })
          );

          expect(result.conversationId).toBe(conversationId);
          expect(result.options).toEqual(options);
        });

        it.each([
          ['an L1 card', '1793229507815', '1793229507815', 'a:opaque-conversation', undefined],
          ['a card in a thread', '1793229764819', '1793229504226', chatId, { replyChainId: '1793229504226' }],
        ])('places an adaptiveCard/action invoke on %s', async (_name, cardId, rootId, conversationId, options) => {
          const result = await sendFromEvent(
            'card.action',
            rawInbound({
              type: 'invoke',
              name: 'adaptiveCard/action',
              id: 'f:ec156ed9-f382-40ee-5384-8e38f066fee2',
              replyToId: cardId,
              value: { action: { type: 'Action.Execute', verb: 'capture_execute', data: { action: 'capture_execute' } }, trigger: 'manual' },
              channelData: chatData(rootId, { source: { name: 'message' } }),
            })
          );

          expect(result.conversationId).toBe(conversationId);
          expect(result.options).toEqual(options);
        });

        it.each([
          ['an L1 message', '1793230432295', '1793230432295', 'a:opaque-conversation', undefined],
          ['a message in a thread', '1793230385713', '1793230314269', chatId, { replyChainId: '1793230314269' }],
        ])('places a message action on %s', async (_name, messageId, rootId, conversationId, options) => {
          const result = await sendFromEvent(
            'message.ext.submit',
            rawInbound({
              type: 'invoke',
              name: 'composeExtension/submitAction',
              id: 'f:fa6ab590-4432-37f6-4cf9-93a20a055fb4',
              value: { commandId: 'getMessageDetails', commandContext: 'message', messagePayload: { id: messageId } },
              channelData: chatData(rootId, { source: { name: 'compose' } }),
            })
          );

          expect(result.conversationId).toBe(conversationId);
          expect(result.options).toEqual(options);
        });

        it.each([
          ['an L1 message', '1793229864429', '1793229864429', 'a:opaque-conversation', undefined],
          ['a message in a thread', '1793230177745', '1793229504226', chatId, { replyChainId: '1793229504226' }],
        ])('places a reaction on %s', async (_name, messageId, rootId, conversationId, options) => {
          const result = await sendFromEvent(
            'messageReaction',
            rawInbound({
              type: 'messageReaction',
              id: messageId,
              replyToId: messageId,
              reactionsAdded: [{ type: 'like' }],
              channelData: chatData(rootId),
            })
          );

          expect(result.conversationId).toBe(conversationId);
          expect(result.options).toEqual(options);
        });

        describe('with null or empty fields', () => {
          const placementFor = async (event: string, body: any) => {
            const createStream = jest.spyOn(ActivitySender.prototype, 'createStream');
            const sent = await sendFromEvent(event, body);
            expect(createStream).toHaveBeenCalledTimes(1);
            return { ...sent, streamReplyChain: createStream.mock.calls[0][1]?.replyChain };
          };

          const placed = {
            conversationId: chatId,
            options: { replyChainId: '100' },
            streamReplyChain: { chatOrChannelId: chatId, replyChainId: '100' },
          };
          const notPlaced = {
            conversationId: 'a:opaque-conversation',
            options: undefined,
            streamReplyChain: undefined,
          };
          const defaultThread = { ...notPlaced, streamReplyChain: placed.streamReplyChain };

          const message = (channelData: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
            rawInbound({ type: 'message', id: '105', text: 'hi', channelData: chatData('100', channelData), ...fields });
          const invoke = (fields: Record<string, unknown>, channelData: Record<string, unknown> = chatData('100')) =>
            rawInbound({ type: 'invoke', name: 'composeExtension/submitAction', id: 'f:client-id', channelData, ...fields });
          const messageAction = (messagePayload: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
            invoke({ value: { commandId: 'getMessageDetails', messagePayload }, ...fields });

          it.each([
            ['a message without source', 'message', message({}), placed],
            ['a message with source null', 'message', message({ source: null }), placed],
            ['a message on the root with source null', 'message', message({ source: null }, { id: '100' }), defaultThread],
            ['a message with an empty source and a replyToId on the root', 'message', message({ source: {} }, { replyToId: '100' }), placed],
            ['a message with an empty source and a replyToId in the thread', 'message', message({ source: {} }, { replyToId: '105' }), placed],
            ['a message with a source without a name and a replyToId on the root', 'message', message({ source: { foo: 1 } }, { replyToId: '100' }), placed],
            ['a message with a source with an empty name and a replyToId on the root', 'message', message({ source: { name: '' } }, { replyToId: '100' }), placed],
            ['a message on the root with an empty source and a replyToId in the thread', 'message', message({ source: {} }, { id: '100', replyToId: '105' }), defaultThread],
            ['a message with a blank chat id', 'message', message({ chat: { id: ' ' } }), notPlaced],
            ['a message with a blank reply chain id', 'message', message({ replyChain: { id: '  ' } }), notPlaced],
            [
              'a card message on the root',
              'message',
              message({ source: { name: 'message' } }, { replyToId: '100' }),
              defaultThread,
            ],
            [
              'a card message in the thread',
              'message',
              message({ source: { name: 'message' } }, { replyToId: '105' }),
              placed,
            ],
            ['an invoke without replyToId and without a message payload', 'message.ext.submit', invoke({ value: { commandId: 'x' } }), placed],
            [
              'the same invoke without a reply chain id',
              'message.ext.submit',
              invoke({ value: { commandId: 'x' } }, { chat: { id: chatId } }),
              notPlaced,
            ],
            ['an invoke with replyToId null', 'message.ext.submit', invoke({ replyToId: null, value: { commandId: 'x' } }), placed],
            ['an invoke with an empty replyToId', 'message.ext.submit', invoke({ replyToId: '', value: { commandId: 'x' } }), notPlaced],
            ['a message action with a null payload id in the thread', 'message.ext.submit', messageAction({ id: null }, { replyToId: '105' }), placed],
            ['a message action with a null payload id on the root', 'message.ext.submit', messageAction({ id: null }, { replyToId: '100' }), defaultThread],
            ['a message action with an empty payload id', 'message.ext.submit', messageAction({ id: '' }, { replyToId: '105' }), notPlaced],
            ['a message action on a message in the thread', 'message.ext.submit', messageAction({ id: '105' }), placed],
            ['a message action on the root message', 'message.ext.submit', messageAction({ id: '100' }), defaultThread],
            ['a message action with a numeric payload id', 'message.ext.submit', messageAction({ id: 100 }, { replyToId: '100' }), defaultThread],
          ])('sends and starts the stream for %s', async (_name, event, body, expected) => {
            expect(await placementFor(event, body)).toEqual(expected);
          });
        });

        describe('for invokes through the registered handler', () => {
          const placementFor = async (event: string, body: any) => {
            const createStream = jest.spyOn(ActivitySender.prototype, 'createStream');
            const sent = await sendFromEvent(event, body);
            expect(createStream).toHaveBeenCalledTimes(1);
            return { ...sent, streamReplyChain: createStream.mock.calls[0][1]?.replyChain };
          };

          const flat = {
            conversationId: 'a:opaque-conversation',
            options: undefined,
            streamReplyChain: undefined,
          };
          const placedIn = (rootId: string) => ({
            conversationId: chatId,
            options: { replyChainId: rootId },
            streamReplyChain: { chatOrChannelId: chatId, replyChainId: rootId },
          });
          const defaultThread = (rootId: string) => ({ ...flat, streamReplyChain: placedIn(rootId).streamReplyChain });

          const compose = { source: { name: 'compose' } };
          const fromMessage = { source: { name: 'message' } };

          it.each([
            [
              'composeExtension/fetchTask',
              'message.ext.open',
              { commandId: 'fetchDialog', commandContext: 'compose', context: { theme: 'default' } },
            ],
            [
              'composeExtension/query',
              'message.ext.query',
              {
                commandId: 'searchQuery',
                parameters: [{ name: 'searchQuery', value: 'q' }],
                queryOptions: { count: 25, skip: 0 },
              },
            ],
          ])('places a %s invoke without a message by the reply chain of the payload', async (name, event, value) => {
            const body = (channelData: Record<string, unknown>) =>
              rawInbound({ type: 'invoke', name, id: 'f:client-id', value, channelData });

            expect(await placementFor(event, body({ chat: { id: chatId }, ...compose }))).toEqual(flat);

            jest.restoreAllMocks();
            expect(await placementFor(event, body(chatData('1793230314269', compose)))).toEqual(placedIn('1793230314269'));
          });

          it.each([
            ['task/fetch', 'dialog.open', { data: { dialog_id: 'capture_dialog', type: 'task/fetch' }, context: { theme: 'default' } }],
            ['task/submit', 'dialog.submit', { data: { action: 'capture_dialog' }, context: { theme: 'default' } }],
          ])('places a %s invoke from a card', async (name, event, value) => {
            const body = (cardId: string, rootId: string) =>
              rawInbound({
                type: 'invoke',
                name,
                id: 'f:client-id',
                replyToId: cardId,
                value,
                channelData: chatData(rootId, compose),
              });

            expect(await placementFor(event, body('1793229507815', '1793229507815'))).toEqual(defaultThread('1793229507815'));

            jest.restoreAllMocks();
            expect(await placementFor(event, body('1793229764819', '1793229504226'))).toEqual(placedIn('1793229504226'));
          });

          it.each([
            ['an L1 message', '1793230315283', '1793230315283', defaultThread('1793230315283')],
            ['a message in a thread', '1793230387232', '1793230314269', placedIn('1793230314269')],
          ])('places feedback on %s', async (_name, messageId, rootId, expected) => {
            const result = await placementFor(
              'message.submit',
              rawInbound({
                type: 'invoke',
                name: 'message/submitAction',
                id: 'f:client-id',
                replyToId: messageId,
                value: { actionName: 'feedback', actionValue: { reaction: 'like', feedback: '{"feedbackText":"fb"}' } },
                channelData: chatData(rootId, fromMessage),
              })
            );

            expect(result).toEqual(expected);
          });

          it.each([
            ['an empty message payload', {}],
            ['a message payload id that is not a string', { id: ['105'] }],
          ])('compares a message action with %s with its replyToId', async (_name, messagePayload) => {
            const body = (replyToId: string) =>
              rawInbound({
                type: 'invoke',
                name: 'composeExtension/submitAction',
                id: 'f:client-id',
                replyToId,
                value: { commandId: 'getMessageDetails', commandContext: 'message', messagePayload },
                channelData: chatData('100', compose),
              });

            expect(await placementFor('message.ext.submit', body('105'))).toEqual(placedIn('100'));

            jest.restoreAllMocks();
            expect(await placementFor('message.ext.submit', body('100'))).toEqual(defaultThread('100'));
          });

          it('places a card invoke in a group chat by the shape of the payload', async () => {
            const result = await sendFromEvent(
              'card.action',
              rawInbound({
                type: 'invoke',
                name: 'adaptiveCard/action',
                id: 'f:client-id',
                replyToId: '105',
                conversation: { id: '19:group@thread.v2', conversationType: 'groupChat' },
                value: { action: { type: 'Action.Execute', verb: 'v', data: {} }, trigger: 'manual' },
                channelData: { chat: { id: '19:group@thread.v2' }, replyChain: { id: '100' }, ...fromMessage },
              })
            );

            expect(result).toEqual({ conversationId: '19:group@thread.v2', options: { replyChainId: '100' } });
          });

          it('never places a card invoke in a channel', async () => {
            const suffixed = `${channelId};messageid=100`;
            const result = await sendFromEvent(
              'card.action',
              rawInbound({
                type: 'invoke',
                name: 'adaptiveCard/action',
                id: 'f:client-id',
                replyToId: '105',
                conversation: { id: suffixed, conversationType: 'channel' },
                value: { action: { type: 'Action.Execute', verb: 'v', data: {} }, trigger: 'manual' },
                channelData: { channel: { id: channelId }, replyChain: { id: '100' }, ...fromMessage },
              })
            );

            expect(result).toEqual({ conversationId: suffixed, options: undefined });
          });

          it.each([
            ['an L1 card', '1793229507815', '1793229507815', defaultThread('1793229507815')],
            ['a card in a thread', '1793229764819', '1793229504226', placedIn('1793229504226')],
          ])('starts the default stream of a card invoke handler on %s in its origin thread', async (_name, cardId, rootId, expected) => {
            const createStream = jest.spyOn(ActivitySender.prototype, 'createStream');
            jest.spyOn(ActivitySender.prototype, 'send').mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
            app.on('card.action' as any, async () => ({
              statusCode: 200,
              type: 'application/vnd.microsoft.activity.message',
              value: 'OK',
            }));

            await app.process({
              token,
              body: rawInbound({
                type: 'invoke',
                name: 'adaptiveCard/action',
                id: 'f:client-id',
                replyToId: cardId,
                value: { action: { type: 'Action.Execute', verb: 'v', data: {} }, trigger: 'manual' },
                channelData: chatData(rootId, fromMessage),
              }),
            });

            expect(createStream).toHaveBeenCalledTimes(1);
            expect(createStream.mock.calls[0][1]?.replyChain).toEqual(expected.streamReplyChain);
          });
        });
      });

      it('does not hand the context a conversation reference unless the caller supplied one', async () => {
        const contextSend = jest.spyOn(ActivityContext.prototype, 'send');
        await sendFromHandler(
          inbound({ id: 'm-1', conversationId: 'conv-1', conversationType: 'personal' })
        );

        expect(contextSend).toHaveBeenCalledTimes(1);
        expect((contextSend.mock.calls as unknown[][])[0]).toHaveLength(1);
      });

      it('replies in the reply chain for a reply chain message in a chat', async () => {
        const [, ref, options] = await sendFromHandler(
          inbound({
            id: 'reply-2',
            conversationId: 'a:encrypted',
            conversationType: 'personal',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          })
        );

        expect(ref.conversation.id).toBe(chatId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('applies the app reply mode to ctx.reply', async () => {
        await app.stop();
        app = createTestApp({ activity: { replyMode: 'thread' } });
        await app.start();
        const send = jest
          .spyOn(ActivitySender.prototype, 'send')
          .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
        app.on('message', async (ctx) => {
          await ctx.reply('response');
        });

        await app.process({
          token,
          body: inbound({
            id: '105',
            conversationId: 'a:encrypted',
            conversationType: 'personal',
            channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
          }),
        });

        expect(send).toHaveBeenCalledTimes(1);
        const [params, , options] = send.mock.calls[0] as unknown as [any, any, any];
        expect(params.entities ?? []).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })]));
        expect(options).toEqual({ replyChainId: '100' });
      });

      it('keeps the app reply mode when a plugin context returns a replyMode key', async () => {
        await app.stop();
        @Plugin({ name: 'replyModeContextPlugin', version: '0.0.1', description: 'returns a replyMode context key' })
        class ReplyModeContextPlugin implements IPlugin {
          async onActivity() {
            return { replyMode: 'thread' };
          }
        }
        app = createTestApp({ activity: { replyMode: 'quote' }, plugins: [new ReplyModeContextPlugin() as IPlugin] });
        await app.start();
        const send = jest
          .spyOn(ActivitySender.prototype, 'send')
          .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
        app.on('message', async (ctx) => {
          await ctx.reply('response');
        });

        await app.process({
          token,
          body: inbound({
            id: '100',
            conversationId: 'a:encrypted',
            conversationType: 'personal',
            channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
          }),
        });

        expect(send).toHaveBeenCalledTimes(1);
        const [, ref, options] = send.mock.calls[0] as unknown as [any, any, any];
        expect(ref.conversation.id).toBe('a:encrypted');
        expect(options).toBeUndefined();
      });

      it('keeps ctx.reply at top level with the quote when the app reply mode is quote', async () => {
        await app.stop();
        app = createTestApp({ activity: { replyMode: 'quote' } });
        await app.start();
        const send = jest
          .spyOn(ActivitySender.prototype, 'send')
          .mockImplementation(async (activity) => ({ id: 'sent-1', ...activity }) as any);
        app.on('message', async (ctx) => {
          await ctx.reply('response');
        });

        await app.process({
          token,
          body: inbound({
            id: '100',
            conversationId: 'a:encrypted',
            conversationType: 'personal',
            channelData: { chat: { id: chatId }, replyChain: { id: '100' } },
          }),
        });

        expect(send).toHaveBeenCalledTimes(1);
        const [params, ref, options] = send.mock.calls[0] as unknown as [any, any, any];
        expect(params.entities).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'quotedReply' })]));
        expect(ref.conversation.id).toBe('a:encrypted');
        expect(options).toBeUndefined();
      });

      it('sends to the inbound conversation for a top-level message in a chat', async () => {
        const [, ref, options] = await sendFromHandler(
          inbound({
            id: 'root-1',
            conversationId: 'a:encrypted',
            conversationType: 'personal',
            channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
          })
        );

        expect(ref.conversation.id).toBe('a:encrypted');
        expect(options).toBeUndefined();
      });

      it('sends to the inbound conversation, suffix and all, for a channel message with no reply chain id', async () => {
        const suffixed = `${channelId};messageid=root-1`;
        const [, ref, options] = await sendFromHandler(
          inbound({
            id: 'reply-2',
            conversationId: suffixed,
            conversationType: 'channel',
            channelData: { channel: { id: channelId } },
          })
        );

        expect(ref.conversation.id).toBe(suffixed);
        expect(options).toBeUndefined();
      });

      it('replies in the reply chain of a channel root post', async () => {
        const suffixed = `${channelId};messageid=root-1`;
        const [, ref, options] = await sendFromHandler(
          inbound({
            id: 'root-1',
            conversationId: suffixed,
            conversationType: 'channel',
            channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
          })
        );

        expect(ref.conversation.id).toBe(channelId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      it('replies in the reply chain of the thread for a channel reply', async () => {
        const suffixed = `${channelId};messageid=root-1`;
        const [, ref, options] = await sendFromHandler(
          inbound({
            id: 'reply-2',
            conversationId: suffixed,
            conversationType: 'channel',
            channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
          })
        );

        expect(ref.conversation.id).toBe(channelId);
        expect(options).toEqual({ replyChainId: 'root-1' });
      });

      describe('for a context Plan', () => {
        const planFromHandler = async (body: IMessageActivity, run: (plan: ReturnType<ActivityContext['plan']>) => Promise<unknown>) => {
          const create = jest.spyOn(ConversationClient.prototype, 'createActivity').mockResolvedValue({ id: 'answer' });
          const createChain = jest.spyOn(ConversationClient.prototype, 'createReplyChainActivity')
            .mockResolvedValue({ id: 'answer' });
          app.on('message', async (ctx) => {
            await run(ctx.plan());
          });
          await app.process({ token, body });
          return { create, createChain };
        };

        it('completes in the reply chain of a chat thread', async () => {
          const { create, createChain } = await planFromHandler(
            inbound({
              id: 'reply-2',
              conversationId: 'a:encrypted',
              conversationType: 'personal',
              channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
            }),
            (plan) => plan.complete('Done')
          );

          expect(create).not.toHaveBeenCalled();
          expect(createChain).toHaveBeenCalledTimes(1);
          const [conversationId, rootId, payload] = createChain.mock.calls[0];
          expect([conversationId, rootId]).toEqual([chatId, 'root-1']);
          expect(payload).toMatchObject({ replyToId: 'reply-2', conversation: { id: chatId } });
        });

        it('completes in the conversation for a top-level chat message', async () => {
          const { create, createChain } = await planFromHandler(
            inbound({
              id: 'root-1',
              conversationId: 'a:encrypted',
              conversationType: 'personal',
              channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
            }),
            (plan) => plan.complete('Done')
          );

          expect(createChain).not.toHaveBeenCalled();
          expect(create).toHaveBeenCalledTimes(1);
          expect(create.mock.calls[0][0]).toBe('a:encrypted');
        });

        it('completes in the conversation for a channel message, which already carries the thread', async () => {
          const suffixed = `${channelId};messageid=root-1`;
          const { create, createChain } = await planFromHandler(
            inbound({
              id: 'reply-2',
              conversationId: suffixed,
              conversationType: 'channel',
              channelData: { channel: { id: channelId }, replyChain: { id: 'root-1' } },
            }),
            (plan) => plan.complete('Done')
          );

          expect(createChain).not.toHaveBeenCalled();
          expect(create.mock.calls[0][0]).toBe(suffixed);
        });

        it('sends typing updates to the conversation in a chat thread', async () => {
          const { create, createChain } = await planFromHandler(
            inbound({
              id: 'reply-2',
              conversationId: 'a:encrypted',
              conversationType: 'personal',
              channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
            }),
            (plan) => plan.start([])
          );

          expect(createChain).not.toHaveBeenCalled();
          expect(create.mock.calls[0][0]).toBe('a:encrypted');
        });

        it('saves the placement of a chat thread so a rebuilt Plan completes in the thread', async () => {
          let saved: unknown;
          await planFromHandler(
            inbound({
              id: 'reply-2',
              conversationId: 'a:encrypted',
              conversationType: 'personal',
              channelData: { chat: { id: chatId }, replyChain: { id: 'root-1' } },
            }),
            async (plan) => {
              saved = JSON.parse(JSON.stringify(plan));
            }
          );

          expect(saved).toEqual({
            conversationId: 'a:encrypted',
            replyToId: 'reply-2',
            replyChain: { chatOrChannelId: chatId, replyChainId: 'root-1' },
          });
        });
      });
    });

    it('should emit the "error" event when a route throws', async () => {
      const errors: IErrorEvent[] = [];
      app.event('error', (event) => {
        errors.push(event);
      });

      app.use(() => {
        throw new Error('Test error');
      });

      const event: IActivityEvent = {
        token: token,
        body: messageActivity,
      };

      const response = await app.process(event);

      expect(response.status).toBe(500);
      expect(errors).toHaveLength(1);
      expect(errors[0].error.message).toBe('Test error');
      expect(errors[0].activity).toBeDefined();
    });
  });

  describe('user token lookup', () => {
    let testApp: App;
    const userActivity = new MessageActivity('hi', {
      id: 'a1',
      channelId: 'msteams',
      from: { id: 'user-1', name: 'User' },
      conversation: { id: 'c1' },
      recipient: { id: 'bot' },
    } as Partial<IMessageActivity>);

    afterEach(() => {
      testApp?.stop();
    });

    it('does not fetch the user token when no OAuth connection is configured', async () => {
      testApp = createTestApp();
      testApp.start();
      const spy = jest.spyOn(testApp.api.users, 'getToken');

      await testApp.process({ token, body: userActivity });

      expect(spy).not.toHaveBeenCalled();
    });

    it('fetches the user token when an OAuth connection is configured', async () => {
      testApp = createTestApp({ oauth: { defaultConnectionName: 'graph' } });
      await testApp.start();
      jest.spyOn(testApp.api, 'clone').mockReturnValue(testApp.api);
      let hasState = true;
      testApp.on('message', ({ state }) => {
        hasState = state !== undefined;
      });
      const spy = jest
        .spyOn(testApp.api.users, 'getToken')
        .mockResolvedValue({ token: 'user-token' } as any);

      await testApp.process({ token, body: userActivity });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(hasState).toBe(false);
    });

    it('enables state without eagerly fetching tokens for configured OAuth flows', async () => {
      testApp = createTestApp({ oauthFlows: ['graph'] });
      testApp.start();
      let hasState = false;
      testApp.on('message', ({ state }) => {
        hasState = state !== undefined;
      });
      const spy = jest.spyOn(testApp.api.users, 'getToken');

      await testApp.process({ token, body: userActivity });

      expect(spy).not.toHaveBeenCalled();
      expect(hasState).toBe(true);
    });

    it('corrects stale and missing connection statuses with direct token lookups', async () => {
      testApp = createTestApp({ oauthFlows: ['graph', 'github'] });
      testApp.start();
      jest.spyOn(testApp.api, 'clone').mockReturnValue(testApp.api);
      const staleGraphStatus = {
        channelId: 'msteams',
        connectionName: 'graph',
        hasToken: false,
        serviceProviderDisplayName: 'Microsoft Entra ID',
      };
      jest
        .spyOn(testApp.api.users, 'getTokenStatus')
        .mockResolvedValue([staleGraphStatus]);
      const getToken = jest
        .spyOn(testApp.api.users, 'getToken')
        .mockImplementation(async ({ connectionName }) => ({
          channelId: 'msteams',
          connectionName,
          expiration: new Date(Date.now() + 60_000).toISOString(),
          token: `${connectionName}-token`,
        }));
      let statuses: TokenStatus[] | undefined;
      testApp.on('message', async (ctx) => {
        statuses = await ctx.getConnectionStatus();
      });

      await testApp.process({ token, body: userActivity });

      expect(statuses!).toEqual([
        {
          ...staleGraphStatus,
          hasToken: true,
        },
        {
          channelId: 'msteams',
          connectionName: 'github',
          hasToken: true,
          serviceProviderDisplayName: '',
        },
      ]);
      expect(staleGraphStatus.hasToken).toBe(false);
      expect(getToken).toHaveBeenCalledWith(expect.objectContaining({
        connectionName: 'graph',
      }));
      expect(getToken).toHaveBeenCalledWith(expect.objectContaining({
        connectionName: 'github',
      }));
    });

    it('requires deprecated context OAuth helpers to name a registered flow', async () => {
      testApp = createTestApp({ oauthFlows: ['github'] });
      testApp.start();
      const errors: Error[] = [];
      testApp.on('message', async ({ signin, signout }) => {
        for (const operation of [
          () => signin(),
          () => signout(),
          () => signin({ connectionName: 'graph' }),
          () => signout('graph'),
        ]) {
          try {
            await operation();
          } catch (error) {
            errors.push(error as Error);
          }
        }
      });
      const getToken = jest.spyOn(testApp.api.users, 'getToken');
      const signOut = jest.spyOn(testApp.api.users, 'signOut');

      await testApp.process({ token, body: userActivity });

      expect(errors.map(error => error.message)).toEqual([
        'OAuth connection name is required when OAuth flows are registered.',
        'OAuth connection name is required when OAuth flows are registered.',
        'No OAuth flow is registered for connection "graph". Registered connections: github.',
        'No OAuth flow is registered for connection "graph". Registered connections: github.',
      ]);
      expect(getToken).not.toHaveBeenCalled();
      expect(signOut).not.toHaveBeenCalled();
    });

    it('preserves legacy connection overrides when a default is configured', async () => {
      testApp = createTestApp({
        oauth: {
          defaultConnectionName: 'github',
          fetchUserToken: false,
        },
      });
      testApp.start();
      jest.spyOn(testApp.api, 'clone').mockReturnValue(testApp.api);
      const getToken = jest
        .spyOn(testApp.api.users, 'getToken')
        .mockResolvedValue({
          token: 'github-token',
          connectionName: 'github',
          channelId: 'msteams',
          expiration: new Date(Date.now() + 60_000).toISOString(),
        });
      const signOut = jest
        .spyOn(testApp.api.users, 'signOut')
        .mockResolvedValue(undefined);
      testApp.on('message', async ({ signin, signout }) => {
        await signin();
        await signout();
        await signin({ connectionName: 'graph' });
        await signout('graph');
        await signin({ connectionName: 'github' });
        await signout('github');
      });

      await testApp.process({ token, body: userActivity });

      expect(getToken).toHaveBeenNthCalledWith(1, {
        channelId: 'msteams',
        connectionName: 'github',
        userId: 'user-1',
      });
      expect(getToken).toHaveBeenNthCalledWith(2, {
        channelId: 'msteams',
        connectionName: 'graph',
        userId: 'user-1',
      });
      expect(getToken).toHaveBeenNthCalledWith(3, {
        channelId: 'msteams',
        connectionName: 'github',
        userId: 'user-1',
      });
      expect(signOut).toHaveBeenNthCalledWith(1, {
        channelId: 'msteams',
        connectionName: 'github',
        userId: 'user-1',
      });
      expect(signOut).toHaveBeenNthCalledWith(2, {
        channelId: 'msteams',
        connectionName: 'graph',
        userId: 'user-1',
      });
      expect(signOut).toHaveBeenNthCalledWith(3, {
        channelId: 'msteams',
        connectionName: 'github',
        userId: 'user-1',
      });
    });

    it('preserves legacy card initiation for a non-default connection', async () => {
      testApp = createTestApp({
        oauth: {
          defaultConnectionName: 'github',
          fetchUserToken: false,
        },
      });
      testApp.start();
      jest.spyOn(testApp.api, 'clone').mockReturnValue(testApp.api);
      jest.spyOn(testApp.api.users, 'getToken').mockRejectedValue(
        new AxiosError('No token', undefined, undefined, undefined, {
          status: 404,
          statusText: 'Not Found',
          headers: {},
          config: {} as never,
          data: {},
        })
      );
      const getResource = jest
        .spyOn(testApp.api.bots.signIn, 'getResource')
        .mockResolvedValue({
          signInLink: 'https://login.example.com',
          tokenPostResource: {},
        } as any);
      jest.spyOn(ActivitySender.prototype, 'send').mockResolvedValue({
        id: 'signin-card',
      } as any);
      testApp.on('message', async ({ signin }) => {
        await signin({ connectionName: 'graph' });
      });

      const response = await testApp.process({ token, body: userActivity });

      expect(response.status).toBe(200);
      expect(getResource).toHaveBeenCalledWith({ state: expect.any(String) });
      const [{ state }] = getResource.mock.calls[0];
      expect(JSON.parse(Buffer.from(state, 'base64').toString())).toEqual(
        expect.objectContaining({ connectionName: 'graph' })
      );
    });

    it('enables state when an OAuth flow is added imperatively', async () => {
      testApp = createTestApp();
      testApp.addOAuthFlow('github');
      testApp.start();
      let hasState = false;
      testApp.on('message', ({ state }) => {
        hasState = state !== undefined;
      });

      await testApp.process({ token, body: userActivity });

      expect(hasState).toBe(true);
    });

    it('keeps state disabled for registered OAuth flows when explicitly disabled', async () => {
      testApp = createTestApp({
        oauthFlows: ['github'],
        state: false,
      });
      testApp.start();
      let hasState = true;
      testApp.on('message', ({ state }) => {
        hasState = state !== undefined;
      });

      await testApp.process({ token, body: userActivity });

      expect(hasState).toBe(false);
    });

    it('honors an explicit fetchUserToken=false override even when OAuth is configured', async () => {
      testApp = createTestApp({ oauth: { defaultConnectionName: 'graph', fetchUserToken: false } });
      testApp.start();
      const spy = jest.spyOn(testApp.api.users, 'getToken');

      await testApp.process({ token, body: userActivity });

      expect(spy).not.toHaveBeenCalled();
    });

    it('honors an explicit fetchUserToken=true override when no OAuth connection is configured', async () => {
      testApp = createTestApp({ oauth: { fetchUserToken: true } });
      await testApp.start();
      jest.spyOn(testApp.api, 'clone').mockReturnValue(testApp.api);
      const spy = jest
        .spyOn(testApp.api.users, 'getToken')
        .mockResolvedValue({ token: 'user-token' } as any);

      await testApp.process({ token, body: userActivity });

      expect(spy).toHaveBeenCalledTimes(1);
    });
  });
});
