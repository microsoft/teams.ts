import { metrics, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Counter, Histogram, Meter, MetricAttributes, ObservableGauge, Span, Tracer } from '@opentelemetry/api';

import pkg from '../../package.json';

import { APP_ATTRIBUTE_NAMES, APP_METRIC_NAMES } from './constants';
import { TeamsBotApplicationTelemetry } from './telemetry';

let activitiesReceivedCounter: Counter<MetricAttributes> | undefined;
let activityProcessDurationHistogram: Histogram<MetricAttributes> | undefined;
let handlerDispatchedCounter: Counter<MetricAttributes> | undefined;
let handlerDurationHistogram: Histogram<MetricAttributes> | undefined;
let handlerFailuresCounter: Counter<MetricAttributes> | undefined;
let handlerUnmatchedCounter: Counter<MetricAttributes> | undefined;
let oauthOperationsCounter: Counter<MetricAttributes> | undefined;
let oauthOperationDurationHistogram: Histogram<MetricAttributes> | undefined;
let oauthErrorsCounter: Counter<MetricAttributes> | undefined;
let configuredCredentialsGauge: ObservableGauge<MetricAttributes> | undefined;
let appTokenClientSecretSharePointCounter: Counter<MetricAttributes> | undefined;
let filesDownloadRequestsCounter: Counter<MetricAttributes> | undefined;

/** The distinct sets of credential attributes reported so far, keyed by their JSON. */
const configuredCredentials = new Map<string, MetricAttributes>();

const ENTRA_ERROR_CODE = /\bAADSTS\d+\b/;

/**
 * @internal
 * Gets the OpenTelemetry tracer used by future Teams apps package instrumentation.
 */
export function getTeamsBotApplicationTracer(): Tracer {
  return trace.getTracer(TeamsBotApplicationTelemetry.tracerName, pkg.version);
}

/**
 * @internal
 * Gets the OpenTelemetry meter used by future Teams apps package instrumentation.
 */
export function getTeamsBotApplicationMeter(): Meter {
  return metrics.getMeter(TeamsBotApplicationTelemetry.meterName, pkg.version);
}

/**
 * @internal
 * Records an inbound activity received by the Teams apps package.
 */
export function recordTeamsBotActivityReceived(activityType: string): void {
  activitiesReceivedCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.activitiesReceived, {
    description: 'Number of inbound activities received by Teams apps.',
  });
  activitiesReceivedCounter.add(1, { [APP_ATTRIBUTE_NAMES.activityType]: activityType });
}

/**
 * @internal
 * Records activity processing duration in milliseconds.
 */
export function recordTeamsBotActivityProcessDuration(activityType: string, durationMs: number): void {
  activityProcessDurationHistogram ??= getTeamsBotApplicationMeter().createHistogram(APP_METRIC_NAMES.activityProcessDuration, {
    description: 'Duration of Teams app activity processing.',
    unit: 'ms',
  });
  activityProcessDurationHistogram.record(durationMs, { [APP_ATTRIBUTE_NAMES.activityType]: activityType });
}

/**
 * @internal
 * Records a selected Teams app handler dispatch.
 */
export function recordTeamsBotHandlerDispatched(handlerType: string, handlerDispatch: string): void {
  handlerDispatchedCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.handlerDispatched, {
    description: 'Number of Teams app handlers dispatched.',
  });
  handlerDispatchedCounter.add(1, {
    [APP_ATTRIBUTE_NAMES.handlerType]: handlerType,
    [APP_ATTRIBUTE_NAMES.handlerDispatch]: handlerDispatch,
  });
}

/**
 * @internal
 * Records Teams app handler duration in milliseconds.
 */
export function recordTeamsBotHandlerDuration(handlerType: string, handlerDispatch: string, durationMs: number): void {
  handlerDurationHistogram ??= getTeamsBotApplicationMeter().createHistogram(APP_METRIC_NAMES.handlerDuration, {
    description: 'Duration of Teams app handler execution.',
    unit: 'ms',
  });
  handlerDurationHistogram.record(durationMs, {
    [APP_ATTRIBUTE_NAMES.handlerType]: handlerType,
    [APP_ATTRIBUTE_NAMES.handlerDispatch]: handlerDispatch,
  });
}

/**
 * @internal
 * Records a failed Teams app handler dispatch.
 */
export function recordTeamsBotHandlerFailure(handlerType: string, handlerDispatch: string): void {
  handlerFailuresCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.handlerFailures, {
    description: 'Number of failed Teams app handler dispatches.',
  });
  handlerFailuresCounter.add(1, {
    [APP_ATTRIBUTE_NAMES.handlerType]: handlerType,
    [APP_ATTRIBUTE_NAMES.handlerDispatch]: handlerDispatch,
  });
}

/**
 * @internal
 * Records an inbound activity that did not match any Teams app handler.
 */
export function recordTeamsBotHandlerUnmatched(activityType: string, invokeName?: string): void {
  handlerUnmatchedCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.handlerUnmatched, {
    description: 'Number of inbound activities that did not match a Teams app handler.',
  });
  const attributes: MetricAttributes = { [APP_ATTRIBUTE_NAMES.activityType]: activityType };
  if (invokeName) {
    attributes[APP_ATTRIBUTE_NAMES.invokeName] = invokeName;
  }
  handlerUnmatchedCounter.add(1, attributes);
}

/**
 * @internal
 * Records a completed Teams app OAuth operation.
 */
export function recordTeamsBotOAuthOperation(connectionName: string, operation: string, result: string): void {
  oauthOperationsCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.oauthOperations, {
    description: 'Number of Teams app OAuth operations.',
  });
  oauthOperationsCounter.add(1, {
    [APP_ATTRIBUTE_NAMES.oauthConnection]: connectionName,
    [APP_ATTRIBUTE_NAMES.oauthOperation]: operation,
    [APP_ATTRIBUTE_NAMES.oauthResult]: result,
  });
}

/**
 * @internal
 * Records Teams app OAuth operation duration in milliseconds.
 */
export function recordTeamsBotOAuthOperationDuration(
  connectionName: string,
  operation: string,
  result: string,
  durationMs: number
): void {
  oauthOperationDurationHistogram ??= getTeamsBotApplicationMeter().createHistogram(
    APP_METRIC_NAMES.oauthOperationDuration,
    {
      description: 'Duration of Teams app OAuth operations.',
      unit: 'ms',
    }
  );
  oauthOperationDurationHistogram.record(durationMs, {
    [APP_ATTRIBUTE_NAMES.oauthConnection]: connectionName,
    [APP_ATTRIBUTE_NAMES.oauthOperation]: operation,
    [APP_ATTRIBUTE_NAMES.oauthResult]: result,
  });
}

/**
 * @internal
 * Records an unexpected Teams app OAuth error.
 */
export function recordTeamsBotOAuthError(connectionName: string, operation: string, errorType: string): void {
  oauthErrorsCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.oauthErrors, {
    description: 'Number of unexpected Teams app OAuth errors.',
  });
  oauthErrorsCounter.add(1, {
    [APP_ATTRIBUTE_NAMES.oauthConnection]: connectionName,
    [APP_ATTRIBUTE_NAMES.oauthOperation]: operation,
    [APP_ATTRIBUTE_NAMES.oauthErrorType]: errorType,
  });
}

/**
 * @internal
 * Records the kinds of credential an app is configured with. An observable gauge
 * reports each distinct set of attributes with the value 1 on every collection.
 */
export function recordTeamsBotConfiguredCredentials(attributeSets: MetricAttributes[]): void {
  for (const attributes of attributeSets) {
    configuredCredentials.set(JSON.stringify(attributes), attributes);
  }

  if (!configuredCredentialsGauge) {
    configuredCredentialsGauge = getTeamsBotApplicationMeter().createObservableGauge(APP_METRIC_NAMES.authCredentials, {
      description: 'The kinds of credential Teams apps are configured with. Always 1.',
    });
    configuredCredentialsGauge.addCallback((result) => {
      for (const attributes of configuredCredentials.values()) {
        result.observe(1, attributes);
      }
    });
  }
}

/**
 * @internal
 * Records getAppToken returning a token issued for a client secret for a SharePoint scope.
 */
export function recordTeamsBotAppTokenClientSecretSharePoint(): void {
  appTokenClientSecretSharePointCounter ??= getTeamsBotApplicationMeter().createCounter(
    APP_METRIC_NAMES.appTokenClientSecretSharePoint,
    {
      description: 'Number of tokens issued for a client secret that getAppToken returned for a SharePoint scope.',
    }
  );
  appTokenClientSecretSharePointCounter.add(1);
}

/**
 * @internal
 * Records a request the file helpers sent to a personal file's download URL or, on an agentic user's turn, to Graph, or a download stopped because there was no SharePoint token for a URL that isn't pre-authorized. A request that failed carries its error reason.
 */
export function recordTeamsBotFilesDownloadRequest(attributes: MetricAttributes): void {
  filesDownloadRequestsCounter ??= getTeamsBotApplicationMeter().createCounter(APP_METRIC_NAMES.filesDownloadRequests, {
    description: 'Number of requests the file helpers sent to a personal file\'s download URL or, on an agentic user\'s turn, to Graph, plus downloads stopped because there was no SharePoint token for a URL that isn\'t pre-authorized.',
  });
  filesDownloadRequestsCounter.add(1, attributes);
}

/**
 * @internal
 * The first Entra error code, such as `AADSTS700016`, in an error's message or
 * the messages of its causes. `undefined` when there's none.
 */
export function entraErrorCodeOf(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 5; depth++) {
    const message = current instanceof Error ? current.message : String(current);
    const match = ENTRA_ERROR_CODE.exec(message);
    if (match) {
      return match[0];
    }

    current = current instanceof Error ? current.cause : undefined;
  }

  return undefined;
}

/**
 * @internal
 * Records an exception on a span and marks the span status as an error.
 */
export function recordTeamsBotApplicationException(span: Span, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  span.recordException(error instanceof Error ? error : message);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}
