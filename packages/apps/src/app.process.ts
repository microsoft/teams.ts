import type { Span, SpanAttributes } from '@opentelemetry/api';

import {
  Activity,
  ApiClientSettings,
  AgenticIdentity,
  Account,
  ChannelID,
  ConversationReference,
  InvokeResponse,
  isInvokeResponse,
  IToken,
  TokenStatus,
} from '@microsoft/teams.api';
import { Client as HttpClient, ILogger, IStorage } from '@microsoft/teams.common';

import { ActivitySender } from './activity-sender';
import { type ApiClient, GraphClient } from './api';
import { EventManager } from './app.events';
import type { AppActivityOptions } from './app.options';
import { ActivityContext, IActivityContext } from './contexts';
import {
  agent365BaggageFromActivity,
  withAgent365Baggage,
  type IAgent365BaggageOptions
} from './diagnostics/agent365-baggage';
import { APP_ATTRIBUTE_NAMES, APP_HANDLER_DISPATCH, APP_SPAN_NAMES, AppAuthCredentialKind } from './diagnostics/constants';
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
import { IActivityEvent, IActivitySentEvent } from './events';
import { selectFilesCredential, selectInlineImageCredential, selectSharePointCredential } from './files-credential';
import { Router } from './router';
import type { Route } from './router/route';
import { IRoutes } from './routes';
import { TurnStateLoader } from './state';
import { IActivitySender, IPlugin, IStreamer, ReplyMode, RouteHandler } from './types';
import { PluginAdditionalContext } from './types/app-routing';
import { extractTenantId } from './utils';

function getAgenticIdentity(account?: Account): AgenticIdentity | undefined {
  if (!account?.agenticAppBlueprintId) {
    return undefined;
  }

  return {
    agenticAppId: account.agenticAppId,
    agenticUserId: account.agenticUserId,
    tenantId: account.tenantId,
    agenticAppBlueprintId: account.agenticAppBlueprintId,
  };
}

/**
 * Dependencies the {@link ActivityProcessor} needs to process an inbound activity
 * into a response. The owning {@link App} constructs the processor and passes
 * these in, which is what lets `App` keep these primitives private instead of
 * exposing them just so a free `this: App`-bound `$process` function could reach
 * them.
 */
export interface IActivityProcessorOptions<TPlugin extends IPlugin = IPlugin> {
  readonly router: Router<PluginAdditionalContext<TPlugin>>;
  readonly plugins: ReadonlyArray<TPlugin>;
  readonly eventManager: EventManager<TPlugin>;
  /**
   * Acquires an app-only Microsoft Graph token for a tenant, or `null` when the
   * app has no credentials configured.
   */
  readonly getAppGraphToken: (tenantId?: string) => Promise<IToken | null>;
  /** Acquires a Microsoft Graph token for an Agentic User, or `null` when the app has no credentials or the identity is not user-backed. */
  readonly getAgenticGraphToken: (identity: AgenticIdentity, tenantId?: string) => Promise<IToken | null>;
  /**
   * Acquires the bot's app-only SharePoint token for a scope in a tenant, never
   * with a client secret, or `null` when the app has no other credential.
   */
  readonly getSharePointToken: (scope: string, tenantId?: string) => Promise<IToken | null>;
  /** Acquires an agentic app instance's own app-only SharePoint token for a scope in a tenant. */
  readonly getAgenticSharePointToken: (scope: string, agenticAppId: string, tenantId?: string) => Promise<IToken | null>;
  /** The kind of credential `getSharePointToken` uses, for telemetry. */
  readonly getSharePointCredentialKind?: () => AppAuthCredentialKind;
  readonly activitySender: IActivitySender;
  readonly api: ApiClient;
  readonly client: HttpClient;
  readonly storage: IStorage;
  /**
   * Gets the loader used to attach and persist state for each activity turn.
   * The loader can become available after an OAuth flow is registered.
   */
  readonly getStateLoader: () => TurnStateLoader | undefined;
  readonly log: ILogger;
  readonly getId: () => string | undefined;
  /**
   * Gets the connection name used by deprecated context OAuth fields.
   *
   * @deprecated Registered OAuth flows own their connection names.
   */
  readonly getConnectionName: () => string;
  /**
   * Gets the app's {@link AppActivityOptions.replyMode} setting, passed to each activity context.
   */
  readonly getReplyMode: () => ReplyMode | undefined;
  /**
   * Whether to proactively fetch the legacy default-flow token for each inbound
   * activity. The result populates deprecated context OAuth fields.
   *
   * @deprecated Registered flows fetch tokens only when their methods are called.
   */
  readonly shouldFetchUserToken: () => boolean;
  /**
   * Validates a connection selected through the deprecated activity-context
   * OAuth helpers before any token service request is made.
   */
  readonly validateOAuthConnection?: (
    connectionName: string,
    connectionNameProvided: boolean
  ) => void;
  /**
   * Records which registered OAuth flow emitted a card through the deprecated
   * activity-context sign-in helper.
   */
  readonly onOAuthSignInInitiated?: (
    context: IActivityContext,
    connectionName: string,
    supportsSso: boolean
  ) => void | Promise<void>;
  /**
   * Gets corrected status for all OAuth connections registered on the app.
   */
  readonly getOAuthConnectionStatus?: (
    context: IActivityContext
  ) => Promise<TokenStatus[]>;
  readonly apiClientSettings?: ApiClientSettings;
  readonly graphBaseUrl?: string;
  /**
   * Agent365 baggage settings, or `false` to disable the bridge.
   */
  readonly agent365Baggage?: IAgent365BaggageOptions | false;
}

/**
 * Encapsulates inbound activity processing: building the activity context,
 * running the middleware/route chain, wiring streaming + send events, and
 * producing the {@link InvokeResponse}.
 *
 * This replaces the `this: App`-bound `$process` free function. All of its
 * collaborators are supplied via the constructor so the processor can be
 * reasoned about (and tested) without reaching into `App` internals.
 */
export class ActivityProcessor<TPlugin extends IPlugin = IPlugin> {
  constructor(private readonly options: IActivityProcessorOptions<TPlugin>) { }

  /**
   * activity handler called when an inbound activity is received
   * @param event the received activity event
   */
  async process(event: IActivityEvent): Promise<InvokeResponse> {
    const { token, body } = event;

    if (!body) {
      throw new Error('Activity body is required');
    }

    // TODO: We currently simply cast the models to Activity,
    // but we should probably be validating this conversion
    const activity = body as Activity;

    this.options.log.debug(
      `activity/${activity.type}${activity.type === 'invoke' ? `/${activity.name}` : ''}`
    );

    let serviceUrl = activity.serviceUrl || token.serviceUrl;

    if (serviceUrl.endsWith('/')) {
      serviceUrl = serviceUrl.slice(0, serviceUrl.length - 1);
    }

    // Establish Agent365 baggage before any span starts, so every span in the
    // turn observes the same identity. A route-level middleware runs too late:
    // the root span already exists by then.
    return this.withActivityBaggage(activity, () => traceActivityProcess(activity, serviceUrl, async (activityProcessSpan) => {
      const agenticIdentity = getAgenticIdentity(activity.recipient);
      const apiClient = this.options.api.clone({
        serviceUrl,
        agenticIdentity,
      });

      let userToken: string | undefined;
      // Legacy context OAuth fields opt into this eager lookup.
      if (this.options.shouldFetchUserToken()) {
        try {
          userToken = await this.getUserToken(apiClient, activity.channelId, activity.from.id);
        } catch (err) {
          // noop
        }
      }

      const client = this.options.client.clone();
      const apiClientFactory = (senderServiceUrl: string, senderAgenticIdentity?: AgenticIdentity) => apiClient.clone({
        serviceUrl: senderServiceUrl,
        agenticIdentity: senderAgenticIdentity ?? agenticIdentity,
      });
      const userGraph = new GraphClient(
        client.clone({ token: () => userToken }),
        { baseUrlRoot: this.options.graphBaseUrl }
      );
      const appGraph = new GraphClient(
        client.clone({
          // The token provider returns null when the app has no credentials, but the HTTP token contract treats only undefined as "no token"; coerce so null is never forwarded as an auth header.
          token: async () => (await this.options.getAppGraphToken(extractTenantId(activity))) ?? undefined,
        }),
        { baseUrlRoot: this.options.graphBaseUrl }
      );

      const ref: ConversationReference = {
        serviceUrl,
        activityId: activity.id,
        bot: activity.recipient,
        channelId: activity.channelId,
        conversation: activity.conversation,
        locale: activity.locale,
        user: activity.from,
      };

      const routes = this.options.router.selectRoutes(activity);
      if (routes.length === 0) {
        recordTeamsBotHandlerUnmatched(activity.type, getInvokeName(activity));
      }

      // Collect plugin contexts BEFORE creating the activity context
      let pluginContexts: {} = {};
      for (let i = this.options.plugins.length - 1; i > -1; i--) {
        const plugin = this.options.plugins[i];

        if (plugin.onActivity) {
          const additionalPluginContext = await plugin.onActivity({
            ...ref,
            activity,
            token,
          });

          if (additionalPluginContext) {
            for (const key in additionalPluginContext) {
              if (key in pluginContexts) {
                this.options.log.warn(`Plugin context key "${key}" already exists. Overriding.`);
              }
            }
            pluginContexts = {
              ...pluginContexts,
              ...additionalPluginContext,
            };
          }
        }
      }

      let i = -1;
      let data: any = undefined;

      const next = async (ctx?: IActivityContext) => {
        if (i === routes.length - 1) return data;
        i++;

        const mergedContext = ctx || {
          ...context.toInterface(),
          ...pluginContexts,
        };
        const route = routes[i];
        const handler = route.callback as RouteHandler<IActivityContext, any>;
        const res = await traceHandler(activity, route, async () => handler(mergedContext));

        if (res) {
          data = res;
        }

        return data;
      };

      const activitySender = new ActivitySender(this.options.log, apiClientFactory);

      // Resolved at fetch time rather than eagerly, so a turn that never touches files pays nothing for it.
      //
      // An agentic user reads as itself. An app-only token sees what the app may read tenant-wide, a different set from what was shared with the agentic user, so it would 403 on exactly the files the agentic user was given. Any other turn gets no Graph credential.
      const filesCredential = selectFilesCredential({
        agenticIdentity,
        recipient: activity.recipient,
        tenantId: extractTenantId(activity),
        graphBaseUrlRoot: this.options.graphBaseUrl,
        getAgenticGraphToken: (i, t) => this.options.getAgenticGraphToken(i, t),
      });

      // Inline images are read with the turn's Bot API token, not Graph.
      const filesBotApiCredential = selectInlineImageCredential({
        agenticIdentity,
        serviceUrl: activity.serviceUrl,
        getToken: () => apiClient.http.token,
      });

      // On a Teams turn, a personal file's `downloadUrl` is read with the bot's or the agentic app instance's own app-only SharePoint token. An agentic user's turn has none.
      const filesSharePointCredential = selectSharePointCredential({
        channelId: activity.channelId,
        recipient: activity.recipient,
        tenantId: extractTenantId(activity),
        credentialKind: this.options.getSharePointCredentialKind?.(),
        getSharePointToken: (s, t) => this.options.getSharePointToken(s, t),
        getAgenticSharePointToken: (s, a, t) => this.options.getAgenticSharePointToken(s, a, t),
      });

      const context = new ActivityContext({
        activity,
        next,
        api: apiClient,
        client: this.options.client,
        userGraph,
        appGraph,
        appId: this.options.getId() || '',
        log: this.options.log,
        userToken: userToken,
        ref,
        storage: this.options.storage,
        isSignedIn: !!userToken,
        connectionName: this.options.getConnectionName(),
        validateOAuthConnection: this.options.validateOAuthConnection,
        onOAuthSignInInitiated: this.options.onOAuthSignInInitiated,
        getOAuthConnectionStatus: this.options.getOAuthConnectionStatus,
        filesCredential,
        filesBotApiCredential,
        filesSharePointCredential,
        activitySender,
        ...pluginContexts,
        replyMode: this.options.getReplyMode(),
      });

      const conversationId = activity.conversation?.id;
      const userId = activity.from?.id;
      const stateLoader = this.options.getStateLoader();

      context.events.on('sent', ({ ref, activity }) => {
        this.notifyActivitySent({ ...ref, activity });
      });

      let planAttached = false;
      const getPlan = context.plan.bind(context);
      context.plan = () => {
        const plan = getPlan();
        if (!planAttached) {
          const planRef = structuredClone(context.ref);
          plan.events.on('sent', (activity) => {
            this.notifyActivitySent({ ...structuredClone(planRef), activity });
          });
          planAttached = true;
        }
        return plan;
      };

      const subscribeToStream = (stream: IStreamer) => {
        stream.events.on('chunk', (activity) => {
          this.notifyActivitySent({ ...ref, activity });
        });
        stream.events.on('close', (activity) => {
          this.notifyActivitySent({ ...ref, activity });
        });
      };
      subscribeToStream(context.stream);
      const createStream = context.stream.create.bind(context.stream);
      context.stream.create = (options) => {
        const stream = createStream(options);
        subscribeToStream(stream);
        return stream;
      };

      const response = await this.executeTurnLifecycle(
        context,
        activity,
        activityProcessSpan,
        conversationId,
        userId,
        stateLoader,
        async () => {
          const res = await next();
          await context.stream.close();
          return isInvokeResponse(res)
            ? res
            : { status: 200, body: res };
        }
      );

      this.options.eventManager.onActivityResponse({
        ...ref,
        activity,
        response,
      });

      return response;
    }));
  }

  /**
   * Notifies plugins and `activity.sent` listeners without delaying the send.
   * A failing listener is logged, so it cannot become an unhandled rejection.
   */
  private notifyActivitySent(event: IActivitySentEvent) {
    this.options.eventManager.onActivitySent(event).catch((err) => {
      this.options.log.error('activity.sent handler failed', err);
    });
  }

  private async executeTurnLifecycle(
    context: ActivityContext,
    activity: Activity,
    activityProcessSpan: Span,
    conversationId: string | undefined,
    userId: string | undefined,
    stateLoader: TurnStateLoader | undefined,
    dispatch: () => Promise<InvokeResponse>
  ): Promise<InvokeResponse> {
    let response: InvokeResponse = { status: 500 };
    let dispatchError: unknown;
    let saveError: unknown;

    try {
      if (stateLoader && conversationId) {
        context.state = await stateLoader.load(
          conversationId,
          userId
        );
      }
      response = await dispatch();
    } catch (error) {
      dispatchError = error;
    } finally {
      if (context.state && stateLoader && conversationId) {
        try {
        await stateLoader.save(context.state);
        } catch (error) {
          saveError = error;
        } finally {
          context.state.seal();
        }
      }
    }

    if (dispatchError) {
      await this.reportTurnError(
        dispatchError,
        activity,
        activityProcessSpan
      );
    }
    if (saveError) {
      await this.reportTurnError(saveError, activity, activityProcessSpan);
    }

    if (dispatchError || saveError) {
      return { status: 500 };
    }

    return response;
  }

  private async reportTurnError(
    error: unknown,
    activity: Activity,
    activityProcessSpan: Span
  ): Promise<void> {
    recordTeamsBotApplicationException(activityProcessSpan, error);
    await this.options.eventManager.onError({
      error: error instanceof Error ? error : new Error(String(error)),
      activity,
    });
  }

  /**
   * Runs the inbound turn inside an Agent365 baggage scope derived from the
   * activity, unless the bridge is disabled.
   */
  private withActivityBaggage<T>(activity: Activity, execute: () => Promise<T>): Promise<T> {
    const options = this.options.agent365Baggage;
    if (options === false) {
      return execute();
    }

    return withAgent365Baggage(agent365BaggageFromActivity(activity, options ?? {}), execute);
  }

  /**
   * fetch the user's token for the given channel/user, if signed in
   */
  private async getUserToken(apiClient: ApiClient, channelId: ChannelID, userId: string) {
    const res = await apiClient.users.getToken({
      channelId,
      userId,
      connectionName: this.options.getConnectionName(),
    });

    return res.token;
  }
}

function getInvokeName(activity: Activity): string | undefined {
  return activity.type === 'invoke' ? activity.name : undefined;
}

function getHandlerType(activity: Activity): string {
  return getInvokeName(activity) ?? activity.type;
}

function getHandlerDispatch<TPlugin extends IPlugin>(
  activity: Activity,
  route: Route<keyof IRoutes, PluginAdditionalContext<TPlugin>>
): string {
  if (!route.name) {
    return APP_HANDLER_DISPATCH.catchall;
  }

  if (route.name === 'activity') {
    return APP_HANDLER_DISPATCH.catchall;
  }

  if (route.name === activity.type) {
    return APP_HANDLER_DISPATCH.type;
  }

  if (activity.type === 'invoke') {
    return APP_HANDLER_DISPATCH.invoke;
  }

  return APP_HANDLER_DISPATCH.catchall;
}

function getActivityProcessAttributes(activity: Activity, serviceUrl: string): SpanAttributes {
  const attributes: SpanAttributes = {
    [APP_ATTRIBUTE_NAMES.activityType]: activity.type,
  };

  if (activity.id) {
    attributes[APP_ATTRIBUTE_NAMES.activityId] = activity.id;
  }

  if (activity.conversation?.id) {
    attributes[APP_ATTRIBUTE_NAMES.conversationId] = activity.conversation.id;
  }

  if (activity.channelId) {
    attributes[APP_ATTRIBUTE_NAMES.channelId] = activity.channelId;
  }

  if (activity.recipient?.id) {
    attributes[APP_ATTRIBUTE_NAMES.botId] = activity.recipient.id;
  }

  if (serviceUrl) {
    attributes[APP_ATTRIBUTE_NAMES.serviceUrl] = serviceUrl;
  }

  return attributes;
}

async function traceActivityProcess<T>(activity: Activity, serviceUrl: string, execute: (span: Span) => Promise<T>): Promise<T> {
  const activityType = activity.type;
  const startedAt = Date.now();
  recordTeamsBotActivityReceived(activityType);

  return getTeamsBotApplicationTracer().startActiveSpan(
    APP_SPAN_NAMES.activityProcess,
    { attributes: getActivityProcessAttributes(activity, serviceUrl) },
    async (span) => {
      try {
        return await execute(span);
      } catch (error) {
        recordTeamsBotApplicationException(span, error);
        throw error;
      } finally {
        recordTeamsBotActivityProcessDuration(activityType, Date.now() - startedAt);
        span.end();
      }
    }
  );
}

async function traceHandler<TPlugin extends IPlugin, T>(
  activity: Activity,
  route: Route<keyof IRoutes, PluginAdditionalContext<TPlugin>>,
  execute: () => Promise<T>
): Promise<T> {
  if (route.type === 'system') {
    return execute();
  }

  const handlerType = getHandlerType(activity);
  const handlerDispatch = getHandlerDispatch(activity, route);
  const startedAt = Date.now();
  recordTeamsBotHandlerDispatched(handlerType, handlerDispatch);

  return getTeamsBotApplicationTracer().startActiveSpan(
    APP_SPAN_NAMES.handler,
    {
      attributes: {
        [APP_ATTRIBUTE_NAMES.handlerType]: handlerType,
        [APP_ATTRIBUTE_NAMES.handlerDispatch]: handlerDispatch,
      },
    },
    async (span) => {
      try {
        return await execute();
      } catch (error) {
        recordTeamsBotHandlerFailure(handlerType, handlerDispatch);
        recordTeamsBotApplicationException(span, error);
        throw error;
      } finally {
        recordTeamsBotHandlerDuration(handlerType, handlerDispatch, Date.now() - startedAt);
        span.end();
      }
    }
  );
}
