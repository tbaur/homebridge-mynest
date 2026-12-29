/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The order in which changes to one thermostat reach Nest.
 *
 * Two writes that overlap can land in either order, so a thermostat has one
 * write on its way, and at most one that waits. A change that comes in the
 * meantime joins the one that waits.
 *
 * The waiting write goes out when the one before it is over. It goes out sooner,
 * and ends the one before it, when that one has been on its way for
 * {@link WRITE_HANG_MS}, and at once when it switches the thermostat off.
 *
 * Whatever the write before did not get done goes along with the next one. So
 * an "off" is not lost when something newer ends it.
 *
 * Nest can still finish a write that was ended, and that undoes the newer one.
 * So what Nest took since then goes out once more, {@link WRITE_HANG_MS} after
 * the end.
 *
 * A HomeKit request is answered by the write that carries it. One whose value a
 * newer request replaced on the way shares that answer, because by then HomeKit
 * shows the newer value. An Eco position is different: another switch or a
 * temperature can replace it, so it is reported as failed.
 */
import type { ThermostatChange } from './thermostat-write';
/** One HomeKit request that is not answered yet. */
export interface ThermostatRequest {
    /** The Eco position that it asks for, if it is about Eco. */
    readonly ecoOn?: boolean;
    readonly settle: (failure?: Error) => void;
}
/** A write to make, with the requests that it answers. */
export interface QueuedWrite {
    readonly change: ThermostatChange;
    readonly requests: readonly ThermostatRequest[];
    /** Shared with other thermostats that are changed by the same command. */
    readonly pace?: WritePace;
}
/** Why Nest did not take the Eco position or the rest of a write. Turned on, Eco is a request of its own. */
export interface WriteFailures {
    readonly eco?: Error;
    readonly setpoints?: Error;
}
export interface QueueHooks {
    /** Sends a change. Never rejects. */
    readonly send: (change: ThermostatChange, signal: AbortSignal) => Promise<WriteFailures>;
    /** Called after the requests of a write were answered. */
    readonly onAnswered: (change: ThermostatChange, failure?: Error) => void;
    /** The part of a change that may go out once more, although nobody asks for it at that moment. */
    readonly readRepeatable: (change: ThermostatChange) => ThermostatChange;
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
     * Let Nest's report decide the write on its way, when its answer is not there yet.
     *
     * One that hangs is sent again after half a minute. By then somebody can have
     * changed the mode at the wall, and that would undo it.
     *
     * @param judge Returns `true` when the report shows that the write landed, and
     *   an error when it must not be sent again.
     */
    noteReport(judge: (change: ThermostatChange) => Error | boolean): void;
    /** End everything. Nothing is sent after this. */
    stop(): void;
}
