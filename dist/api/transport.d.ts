/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Runs both Nest transports for the lifetime of the plugin.
 *
 * The two loops are deliberately independent. Observe carries thermostats and
 * is the only place several devices appear at all; REST carries Protect alarm
 * state and battery levels. Either can fail without the other, and a home
 * where one is broken should keep updating through the one that works rather
 * than going dark.
 */
import { type NestEndpoints } from '../settings';
import type { BucketMap } from '../types/nest';
import type { TraitUpdate } from './protobuf';
import type { TokenSource } from './google-auth';
import { type Http2Connect } from './observe';
import type { FetchLike } from './http';
import { type ThermostatSetpointWrite } from './thermostat-write';
import { CircuitBreaker, type CircuitBreakerStatus } from './circuit-breaker';
import { SignInRefusals } from './sign-in-refusals';
import type { Logger } from '../utils/logger';
export interface NestTransportOptions {
    /** Produces the Nest token behind each session. */
    auth: TokenSource;
    endpoints: NestEndpoints;
    log: Logger;
    /** Called with every trait the Observe stream reports, snapshot or patch. */
    onTraits: (traits: readonly TraitUpdate[]) => void;
    /**
     * Called with the full bucket map after any REST change.
     *
     * `updatedKeys` are the object keys in this response (`topaz.{id}`, and so
     * on). Absent on callers that only have the merged map.
     */
    onBuckets: (buckets: BucketMap, updatedKeys?: readonly string[]) => void;
    /**
     * Called when a new Observe connection is about to open.
     *
     * The platform uses this to collect the reconnect device snapshot so
     * Observe-only devices that Nest no longer reports can leave HomeKit.
     */
    onObserveSessionStart?: () => void;
    /** Called when a failure is not recoverable and the plugin should give up. */
    onFatal: (error: Error) => void;
    /**
     * Called when a transport circuit breaker opens (CLOSED/HALF_OPEN → OPEN).
     * Used by diagnostics to count trips; does not alter loop behaviour.
     */
    onCircuitOpen?: (transport: 'rest' | 'observe') => void;
    /**
     * Called when Protect smoke/CO may no longer (or may again) be treated as
     * live from cached REST topaz. The platform forces a Protect refresh so
     * StatusActive / StatusFault update; services are not removed.
     */
    onRestAlarmFeedChange?: (available: boolean) => void;
    /**
     * Called when readings of some device stop being current, or are again.
     *
     * A device that both feeds report is read from the one that is up, and the
     * platform makes that choice when it syncs. On a quiet house nothing else
     * causes a sync at that moment.
     */
    onReadingCurrencyChange?: () => void;
    /**
     * Optional metrics hooks for the opt-in diagnostics collector.
     * All callbacks are fire-and-forget; failures must not reach the loops.
     */
    metrics?: TransportMetrics;
    /**
     * When false, skip the fixed 15-minute transport status line (diagnostics
     * owns operator visibility instead). Defaults to true.
     */
    statusHeartbeatEnabled?: boolean;
    /**
     * Overridable for tests; production uses the module constants.
     *
     * Both of these are quarter-hour and five-minute intervals, which no test can
     * wait out — and they are the only two operator signals that are on by
     * default, so leaving them unexercised is not an option either.
     */
    statusHeartbeatMs?: number;
    observeSilenceCheckMs?: number;
    forbiddenReprobeMs?: number;
    /** Shared by every transport that the platform makes. Defaults to a fresh one. */
    signInRefusals?: SignInRefusals;
    /** Injected REST subscribe breaker (tests); defaults to a fresh instance. */
    restCircuitBreaker?: CircuitBreaker;
    /** Injected `app_launch` breaker (tests); defaults to a fresh instance. */
    appLaunchCircuitBreaker?: CircuitBreaker;
    /** Injected Observe breaker (tests); defaults to a fresh instance. */
    observeCircuitBreaker?: CircuitBreaker;
    fetchImpl?: FetchLike;
    connect?: Http2Connect;
}
/** Counter hooks used by the platform diagnostics collector. */
export interface TransportMetrics {
    apiRequest?: (latencyMs: number, ok: boolean, options?: boolean | {
        networked?: boolean;
        sampleLatency?: boolean;
    }) => void;
    sessionLogin?: () => void;
    restCycle?: (ok: boolean, durationMs: number) => void;
    observeReconnect?: () => void;
    retry?: () => void;
}
/** What each loop is currently doing, for diagnostics. */
export interface TransportStatus {
    readonly hasSession: boolean;
    readonly observeFrames: number;
    readonly restCycles: number;
    readonly knownObjects: number;
    readonly observeState: 'connected' | 'connecting' | 'stopped' | 'forbidden_dead' | 'sign_in_refused';
    readonly restState: 'running' | 'stopped' | 'forbidden_dead' | 'sign_in_refused';
    readonly lastObserveFrameAgeSec: number | null;
    /**
     * Seconds since the last REST refresh. An unanswered subscribe idle counts.
     * A truncated `app_launch` does not. `null` until the first refresh.
     */
    readonly lastRestSuccessAgeSec: number | null;
    /**
     * Whether Protect smoke/CO (and REST occupancy) may be treated as live from
     * cached topaz. Decided by {@link AlarmFeedClock}. Accessories stay
     * published and are marked inactive and faulted when this is false.
     */
    readonly isRestAlarmFeedAvailable: boolean;
    /**
     * Whether readings other than Protect alarms that came from REST may be shown
     * as current. Looser than {@link isRestAlarmFeedAvailable}: an alarm that may
     * be stale is marked at once, a temperature is not worth a flapping tile.
     */
    readonly isRestDataCurrent: boolean;
    /**
     * True while most recent Observe frames fail to decode.
     *
     * Surfaced so health can go degraded: the stream still reports `connected`
     * and the frame counter still climbs, so nothing else distinguishes a Nest
     * schema change from a healthy home.
     */
    readonly isDecodeDegraded: boolean;
    readonly circuitBreaker: {
        readonly rest: CircuitBreakerStatus;
        readonly observe: CircuitBreakerStatus;
    };
}
/** Owns the Nest session and both read loops. */
export declare class NestTransport {
    #private;
    constructor(options: NestTransportOptions);
    get status(): TransportStatus;
    /**
     * Whether what Observe has said about a device may be shown as current.
     * Decided by {@link ObserveFeedClock}.
     */
    isObserveCurrent(resourceId: string): boolean;
    /**
     * Authenticate and take the first full read of the account.
     *
     * Resolves once REST has been enumerated, which is enough to publish
     * accessories; the Observe snapshot follows within a second or two and is
     * pushed as an update rather than being waited for. Blocking on it would
     * delay every REST-visible device behind the slower transport.
     *
     * @throws {AuthenticationError} When the sign-in is rejected. Nothing can
     *   proceed without a session, so this is surfaced rather than retried.
     * @throws {SignInRefusedError | SessionShapeError} When it is refused in a way
     *   that can pass.
     */
    start(): Promise<void>;
    /**
     * Push a thermostat mode/setpoint change through BatchUpdateState.
     *
     * Observe-only thermostats have no REST `/v5/put` path; this is the write
     * Nest's own web app uses. Callers should already have gated on
     * `allowThermostatControl`.
     *
     * @param build Makes the write from what Nest reports now. Called again each
     *   time it goes out, because a write can wait, or be retried half a minute
     *   later, and someone can switch the thermostat off in between.
     * @param isUrgent Send it now, and end an older write that contradicts it. For
     *   an "off".
     * @returns The write that Nest accepted.
     * @throws {WriteReplacedError} When a newer write for the same thermostat
     *   took this one's place.
     */
    updateThermostatSettings(build: () => ThermostatSetpointWrite, isUrgent: boolean): Promise<ThermostatSetpointWrite>;
    /**
     * Push Eco on/off through BatchUpdateState for one thermostat.
     *
     * @throws {WriteReplacedError} When a newer write for the same thermostat
     *   took this one's place.
     */
    updateEcoMode(resourceId: string, ecoOn: boolean): Promise<void>;
    /** Stop both loops and release the session. */
    stop(): void;
}
