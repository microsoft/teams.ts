import { ILogger } from '@microsoft/teams.common';

export type RetryOptions = {
  readonly max?: number;
  readonly delay?: number;
  readonly logger?: ILogger;
  readonly nonRetryable?: ReadonlyArray<new (...args: any[]) => Error>;
  /** return a delay in ms to override the default backoff, or null to use default */
  readonly getDelay?: (err: unknown, attempt: number) => number | null;
  /** return false to stop retrying this error */
  readonly shouldRetry?: (err: unknown, attempt: number) => boolean;
};

export async function retry<T = any>(factory: () => Promise<T>, options?: RetryOptions) {
  const max = options?.max ?? 5;
  const delay = options?.delay ?? 500;
  const log = options?.logger?.child('retry');
  const nonRetryable = options?.nonRetryable ?? [];

  try {
    return await factory();
  } catch (err) {
    if (nonRetryable.some((type) => err instanceof type)) {
      log?.debug('non-retryable error, not retrying');
      throw err;
    }

    if (options?.shouldRetry && !options.shouldRetry(err, max)) {
      log?.debug('shouldRetry returned false, not retrying');
      throw err;
    }

    if (max > 1) {
      const override = options?.getDelay?.(err, max) ?? null;
      const wait = override ?? delay;
      if (override !== null && (!Number.isFinite(override) || override > 2_147_483_647)) {
        log?.debug('retry delay is outside the supported timer range, not retrying');
        throw err;
      }
      log?.debug(`delaying ${wait}ms...`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      return retry(factory, {
        max: max - 1,
        delay: override !== null ? delay : delay * 2,
        logger: options?.logger,
        nonRetryable,
        getDelay: options?.getDelay,
        shouldRetry: options?.shouldRetry,
      });
    }

    log?.error(err);
    throw err;
  }
}