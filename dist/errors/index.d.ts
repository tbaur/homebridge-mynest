/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Structured error hierarchy for predictable error handling.
 */
/**
 * Base class for all plugin errors.
 *
 * Carries a stable machine-readable `code` and an `isRetryable` hint so callers
 * can make retry decisions without string-matching messages — which matters
 * here because Nest's error text is inconsistent and unversioned.
 */
export declare abstract class NestError extends Error {
    abstract readonly code: string;
    abstract readonly isRetryable: boolean;
    readonly httpStatus?: number;
    readonly timestamp: Date;
    constructor(message: string, options?: {
        cause?: Error;
    });
}
/** Configuration is missing or invalid; not recoverable without user action. */
export declare class ConfigurationError extends NestError {
    readonly code = "CONFIG_ERROR";
    readonly isRetryable = false;
}
/**
 * A credential was refused: Google rejected the sign-in cookies, or Nest
 * answered HTTP 401 anywhere, or HTTP 400 from the session endpoint (see
 * {@link isSessionTokenRejection}).
 *
 * Not retryable as-is. The transport renews a session once when Nest refuses
 * one that has been in use for a while (its token may simply have expired); a
 * refusal of a fresh sign-in means the cookies need to be captured again.
 * Retrying a rejected sign-in is also how an account attracts attention it
 * does not want.
 */
export declare class AuthenticationError extends NestError {
    readonly code = "AUTH_ERROR";
    readonly isRetryable = false;
    readonly httpStatus: number;
    /** A complete operator instruction that replaces the generic sign-in message. */
    readonly operatorMessage: string | undefined;
    constructor(message?: string, options?: {
        cause?: Error;
        status?: number;
        operatorMessage?: string;
    });
}
/**
 * Whether a failed session open proves the Nest token is unusable.
 *
 * The session endpoint takes nothing but the token, and Nest answers a
 * missing or bad one with 400 (`invalid_request`) or 401. Every other failure
 * retries, because a 403 or an unfamiliar code can be an edge block that
 * clears on its own. Retrying never hides an outage: the alarm feed goes stale
 * and alarm-feed-stale pages whatever the cause.
 */
export declare function isSessionTokenRejection(error: unknown): error is NestError & {
    httpStatus: number;
};
/**
 * Nest answered HTTP 403 Forbidden.
 *
 * Retryable with backoff: on the per-account transport host a 403 can be a WAF
 * or bot-detection blip against the pinned browser user agent, not a dead
 * token. The transport does not treat HTTP 403 as a dead token. After several
 * consecutive 403s that loop stops and probes again later. HTTP 401 is the
 * auth failure that stops.
 */
export declare class ForbiddenError extends NestError {
    readonly code = "FORBIDDEN_ERROR";
    readonly isRetryable = true;
    readonly httpStatus = 403;
    constructor(message: string, options?: {
        cause?: Error;
    });
}
/**
 * Google answered the sign-in with HTTP 403.
 *
 * Google names a signed-out cookie, and answers a bad request with 400 or 401.
 * A 403 can be a block that clears on its own. `SignInRefusals` spaces the next
 * tries, so it is not retried within a request.
 */
export declare class SignInRefusedError extends NestError {
    readonly code = "SIGN_IN_REFUSED";
    readonly isRetryable = false;
    readonly httpStatus = 403;
    constructor();
}
/**
 * The session JSON was accepted but did not carry what the plugin needs.
 *
 * Distinguished from an authentication failure because new cookies do not help.
 * One bad answer passes. If Nest changed the shape of the response, the remedy
 * is a plugin update. `SignInRefusals` spaces the next tries.
 */
export declare class SessionShapeError extends NestError {
    readonly code = "SESSION_SHAPE_ERROR";
    readonly isRetryable = false;
    /**
     * @param problem Missing field names, or a sentence fragment describing the
     *   unusable value (completes "The Nest session response …").
     */
    constructor(problem: readonly string[] | string, options?: {
        cause?: Error;
    });
}
/** Network-level failure (DNS, connection reset, etc.). Safe to retry. */
export declare class NetworkError extends NestError {
    readonly code = "NETWORK_ERROR";
    readonly isRetryable = true;
}
/** Request exceeded the configured timeout. Safe to retry. */
export declare class TimeoutError extends NestError {
    readonly code = "TIMEOUT_ERROR";
    readonly isRetryable = true;
}
/** Rate limited by Nest (429). Retryable with backoff. */
export declare class RateLimitError extends NestError {
    readonly code = "RATE_LIMIT_ERROR";
    readonly isRetryable = true;
    readonly httpStatus = 429;
    /** Server-suggested wait from `Retry-After`, when present. */
    readonly retryAfterMs?: number;
    constructor(message: string, options?: {
        cause?: Error;
        retryAfterMs?: number;
    });
}
/** Non-2xx response that isn't auth or rate limiting. Retryable only for 5xx. */
export declare class ApiResponseError extends NestError {
    readonly code = "API_RESPONSE_ERROR";
    readonly isRetryable: boolean;
    readonly httpStatus: number;
    constructor(status: number, message: string, options?: {
        cause?: Error;
    });
}
/**
 * Response body could not be parsed as expected.
 *
 * Usually an HTML error or interstitial served where JSON was expected, which
 * is what Nest returns when a request is refused at the edge. Retryable,
 * because a single bad payload should not permanently stop the poll loop.
 */
export declare class ApiParseError extends NestError {
    readonly code = "API_PARSE_ERROR";
    readonly isRetryable = true;
}
/**
 * The Observe stream failed or went silent.
 *
 * Retryable by design: this is the primary state source for thermostats, so
 * the run loop reconnects with backoff rather than giving up.
 */
export declare class ObserveStreamError extends NestError {
    readonly code = "OBSERVE_STREAM_ERROR";
    readonly isRetryable = true;
}
/**
 * A Nest transport circuit breaker is open.
 *
 * Not retryable inside a single logical request — the loop should wait out
 * {@link retryAfterMs} and try again on the next cycle.
 */
export declare class CircuitBreakerError extends NestError {
    readonly code = "CIRCUIT_OPEN";
    readonly isRetryable = false;
    readonly resetTime: Date;
    constructor(resetTimeMs: number, options?: {
        cause?: Error;
    });
    get retryAfterMs(): number;
}
/**
 * A thermostat write was dropped because a newer one took its place.
 *
 * Not retryable: sending it now would undo the newer change.
 */
export declare class WriteReplacedError extends NestError {
    readonly code = "WRITE_REPLACED";
    readonly isRetryable = false;
    constructor();
}
/**
 * Whether a failure cannot clear without user action.
 *
 * A rejected credential or a config problem. Everything else (DNS, TLS,
 * timeouts, 5xx, 403, an open breaker, a session answer this plugin cannot use)
 * can pass, and the loops recover from it.
 */
export declare function isFatalTransportError(error: unknown): boolean;
/** Whether a sign-in was refused in a way that can pass, see `SignInRefusals`. */
export declare function isTemporaryRefusal(error: unknown): error is SignInRefusedError | SessionShapeError;
/**
 * Whether a failure should count toward opening a Nest transport breaker.
 *
 * Auth, 403, and rate-limit paths have their own handling and must not trip
 * the breaker. Sustained 5xx / network / parse / Observe stream failures do.
 */
export declare function isCircuitBreakerFailure(error: unknown): boolean;
/**
 * Parse an HTTP `Retry-After` value into a millisecond delay.
 *
 * Accepts either a delay in seconds or an HTTP-date. Invalid values are ignored
 * so callers fall back to computed backoff; valid ones are clamped, because the
 * header is remote input and is fed straight to `setTimeout`.
 */
export declare function parseRetryAfterMs(header: string | null | undefined): number | undefined;
/**
 * Map an HTTP status to the appropriate error type.
 *
 * Nest and Google answer a bad or expired credential with 401. A 403 on the transport host
 * becomes {@link ForbiddenError}. Repeated 403s stop that loop until the
 * cooldown. They are not a fatal auth failure.
 */
export declare function createApiError(status: number, message: string, options?: {
    cause?: Error;
    retryAfterMs?: number;
}): NestError;
/** Recognise the several shapes an aborted or timed-out request arrives in. */
export declare function isAbortError(error: unknown): boolean;
