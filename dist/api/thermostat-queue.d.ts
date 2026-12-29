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
 * an "off" is not lost when something newer ends it, and it does not matter
 * whether Nest got a write that was ended.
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
    /** Do not wait for an older write. For an "off". */
    readonly isUrgent?: boolean;
    /** Shared with other thermostats that are changed by the same command. */
    readonly pace?: WritePace;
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
    /**
     * @param send Sends a change. Rejects when Nest did not take it.
     * @param onAnswered Called after the requests of a write were answered.
     */
    constructor(send: (change: ThermostatChange, signal: AbortSignal) => Promise<void>, onAnswered: (change: ThermostatChange, failure?: Error) => void);
    /** Everything that Nest has not answered yet. */
    get pending(): ThermostatChange;
    add(write: QueuedWrite): void;
    /** End everything. Nothing is sent after this. */
    stop(): void;
}
