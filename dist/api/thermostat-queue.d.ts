/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The order in which changes to one thermostat reach Nest.
 *
 * Two writes that overlap can land in either order. So a thermostat has one
 * write on its way and at most one that waits. A change that comes in the
 * meantime joins the one that waits.
 *
 * The waiting write goes out when the one before it is over. It overtakes that
 * one after {@link WRITE_HANG_MS}, and at once when it switches the thermostat
 * off. It then carries what the older one asked for too.
 *
 * An overtaken write gets no retry, but its request is left to finish. When Nest
 * can have taken it after a newer one, it has undone that one, and what Nest took
 * since then goes out once more. A report can show that before the answer, or
 * without one.
 *
 * A HomeKit request is done when Nest takes a write that carries it, also when
 * a newer mode or setpoint replaced its value on the way. A replaced Eco
 * position fails, because another switch or a temperature can have replaced it.
 */
import { type ThermostatChange } from './thermostat-write';
/** One HomeKit request that is not answered yet. */
export interface ThermostatRequest {
    /** Only for a request about Eco. */
    readonly ecoOn?: boolean;
    /** Only the first call counts. */
    readonly settle: (failure?: Error) => void;
}
/** A change to make, with the requests that it answers. A repeat answers none. */
export interface QueuedWrite {
    readonly change: ThermostatChange;
    readonly requests: readonly ThermostatRequest[];
    /** Shared with other thermostats that are changed by the same command. */
    readonly pace?: WritePace;
}
export interface QueueHooks {
    /**
     * Makes one request to Nest. Never rejects. `retries` ends the retries, but a
     * request that is out is left to finish. A repeat gets no retry.
     *
     * @returns The change as Nest will report it, or why Nest did not take it.
     */
    readonly send: (change: ThermostatChange, retries: AbortSignal, isRepeat: boolean) => Promise<ThermostatChange | Error>;
    /** Called after an answer to HomeKit. `result` is what Nest took, if it is the newest, or why it failed. */
    readonly onAnswered: (change: ThermostatChange, result: ThermostatChange | Error | undefined, isRepeat: boolean) => void;
    /** The part of a change that may go out although nobody asks for it at that moment. */
    readonly readRepeatable: (change: ThermostatChange) => ThermostatChange;
    /** Whether a report proves that Nest took an overtaken change. `undefined` when it no longer can. */
    readonly hasLanded: (change: ThermostatChange) => boolean | undefined;
}
/**
 * Lets only a few writes of a house-wide command out at the same time.
 *
 * A write takes its place when nothing else holds it back, so one that waits for
 * an older write does not keep the other rooms waiting.
 */
export declare class WritePace {
    #private;
    constructor(limit: number);
    /** @param retry Runs when a place is free again, if there is none now. */
    take(retry: () => void): boolean;
    release(): void;
}
export declare class ThermostatQueue {
    #private;
    constructor(hooks: QueueHooks);
    /** Everything that Nest has not answered yet. */
    get pending(): ThermostatChange;
    add(write: QueuedWrite): void;
    /**
     * Let Nest's report decide a write before its answer does.
     *
     * @param judge Returns `true` when Nest took the write, and an error when
     *   somebody has changed the mode since. A mode that waits is older than that,
     *   and it is not an "off", because that one does not wait.
     */
    noteReport(judge: (change: ThermostatChange) => Error | boolean): void;
    /** Answer everything. Nothing is sent after this. */
    stop(): void;
}
