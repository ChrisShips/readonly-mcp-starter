/**
 * Errors the core knows how to turn into safe tool results. Anything else is
 * reported to the model as a generic internal error with a reference id, and
 * the details go to the audit log only.
 */

/** An outbound request broke the tool's allowlist. Nothing was sent. */
export class UpstreamBlockedError extends Error {
  override readonly name = 'UpstreamBlockedError';
  constructor(readonly reason: string) {
    super(`Outbound request blocked: ${reason}`);
  }
}

/** The upstream system answered with a status outside 2xx, or with a body we couldn't use. */
export class UpstreamHttpError extends Error {
  override readonly name = 'UpstreamHttpError';
  constructor(
    readonly status: number,
    readonly detail = `HTTP ${status}`,
  ) {
    super(`Upstream request failed: ${detail}`);
  }
}

/** The upstream system didn't answer in time. */
export class UpstreamTimeoutError extends Error {
  override readonly name = 'UpstreamTimeoutError';
  constructor() {
    super('Upstream request timed out');
  }
}

/** A record from upstream belongs to another tenant. The whole call fails closed. */
export class TenantMismatchError extends Error {
  override readonly name = 'TenantMismatchError';
  constructor() {
    super('Upstream returned a record from another tenant');
  }
}

/**
 * The thing the model asked for doesn't exist for this tenant. The message is
 * shown to the model, so build it from validated input only.
 */
export class NotFoundError extends Error {
  override readonly name = 'NotFoundError';
}

/**
 * The input passed the schema but still can't be used, such as a date range
 * that's too long. The message is shown to the model.
 */
export class UserInputError extends Error {
  override readonly name = 'UserInputError';
}

/** Missing or invalid server configuration. Never shown to callers. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export type Outcome = 'error' | 'blocked' | 'not_found' | 'invalid_input' | 'tenant_mismatch';

export interface MappedError {
  /** Text the model sees. Never includes upstream bodies, keys, or stack traces. */
  message: string;
  outcome: Outcome;
  /** Extra detail for the audit log. */
  detail: string;
}

export function mapError(error: unknown): MappedError {
  if (error instanceof NotFoundError) {
    return { message: error.message, outcome: 'not_found', detail: error.message };
  }
  if (error instanceof UserInputError) {
    return { message: error.message, outcome: 'invalid_input', detail: error.message };
  }
  if (error instanceof UpstreamBlockedError) {
    return {
      message: "Blocked by this server's outbound policy. Nothing was sent.",
      outcome: 'blocked',
      detail: error.reason,
    };
  }
  if (error instanceof TenantMismatchError) {
    return { message: 'Internal error.', outcome: 'tenant_mismatch', detail: error.message };
  }
  if (error instanceof UpstreamTimeoutError) {
    return { message: 'The upstream system timed out. Try again.', outcome: 'error', detail: error.message };
  }
  if (error instanceof UpstreamHttpError) {
    const message =
      error.status === 401 || error.status === 403
        ? 'The upstream system refused the request.'
        : error.status === 429
          ? 'The upstream system is rate limiting requests. Try again later.'
          : 'The upstream system returned an error.';
    return { message, outcome: 'error', detail: error.detail };
  }
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { message: 'Internal error.', outcome: 'error', detail };
}
