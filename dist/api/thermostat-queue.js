"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.ThermostatQueue = exports.WritePace = void 0;
const errors_1 = require("../errors");
const settings_1 = require("../settings");
const thermostat_write_1 = require("./thermostat-write");
/**
 * Lets only a few writes of a house-wide command out at the same time.
 *
 * A write takes its place when nothing else holds it back, so one that waits for
 * an older write does not keep the other rooms waiting.
 */
class WritePace {
    #waiting = new Set();
    #free;
    constructor(limit) {
        this.#free = limit;
    }
    /** @param retry Runs when a place is free again, if there is none now. */
    take(retry) {
        if (this.#free === 0) {
            this.#waiting.add(retry);
            return false;
        }
        this.#waiting.delete(retry);
        this.#free--;
        return true;
    }
    release() {
        this.#free++;
        this.#waiting.forEach((retry) => retry());
    }
}
exports.WritePace = WritePace;
/** Put two writes together. The newer one wins where both set the same thing. */
function join(older, newer) {
    const change = { ...older.change, ...newer.change };
    const requests = [...older.requests, ...newer.requests];
    const isReplaced = ({ ecoOn }) => ecoOn !== undefined && ecoOn !== change.isEcoActive;
    requests.filter(isReplaced).forEach((request) => request.settle(new errors_1.WriteReplacedError()));
    return {
        change,
        requests: requests.filter((request) => !isReplaced(request)),
        pace: older.pace && newer.pace,
    };
}
/** The requests to Nest that a write takes. "Eco off" goes along with the setpoints, "Eco on" does not. */
function split({ change, requests }) {
    const { isEcoActive, ...setpoints } = change;
    if (!isEcoActive || !(0, thermostat_write_1.hasSetpoints)(change)) {
        return [{ change, requests }];
    }
    return [
        { change: setpoints, requests: requests.filter(({ ecoOn }) => ecoOn === undefined) },
        { change: { isEcoActive }, requests: requests.filter(({ ecoOn }) => ecoOn !== undefined) },
    ];
}
class ThermostatQueue {
    #hooks;
    /** The write on its way. It is two requests when it also turns Eco on. */
    #current = new Set();
    #overtaken = new Set();
    #waiting = null;
    /** What goes out once more, because Nest took an overtaken write. */
    #repeat = null;
    #timer;
    #isStopped = false;
    constructor(hooks) {
        this.#hooks = hooks;
    }
    /** Everything that Nest has not answered yet. */
    get pending() {
        return [...this.#current, this.#waiting].reduce((all, write) => ({ ...all, ...write?.change }), {});
    }
    add(write) {
        // Also when nothing waits: one request can ask for both Eco positions.
        this.#waiting = join(this.#waiting ?? { change: {}, requests: [], pace: write.pace }, write);
        if (this.#isStopped) {
            this.stop();
            return;
        }
        this.#advance();
    }
    /**
     * Let Nest's report decide a write before its answer does.
     *
     * @param judge Returns `true` when Nest took the write, and an error when
     *   somebody has changed the mode since. A mode that waits is older than that,
     *   and it is not an "off", because that one does not wait.
     */
    noteReport(judge) {
        for (const write of this.#overtaken) {
            const hasLanded = this.#hooks.hasLanded(write.change);
            if (hasLanded) {
                this.#noteLate(write);
            }
            else if (hasLanded === undefined) {
                this.#overtaken.delete(write);
            }
        }
        for (const write of this.#current) {
            const verdict = judge(write.change);
            if (verdict === true) {
                this.#noteTaken(write);
                this.#overtake(write);
                write.isReported = true;
            }
            else if (verdict) {
                this.#answer(write, verdict);
                this.#overtake(write);
                if (this.#waiting?.change.mode) {
                    this.#answer(this.#waiting, verdict);
                    this.#waiting = null;
                }
            }
        }
        this.#advance();
    }
    /** Answer everything. Nothing is sent after this. */
    stop() {
        this.#isStopped = true;
        clearTimeout(this.#timer);
        const left = [...this.#current, ...(this.#waiting ? [this.#waiting] : [])];
        this.#current.forEach((write) => this.#overtake(write));
        this.#overtaken.clear();
        this.#waiting = null;
        this.#repeat = null;
        left.forEach((write) => this.#answer(write, new errors_1.ConfigurationError('Nest transport is stopped')));
    }
    /** Send the next write, if it is its turn. */
    #advance = () => {
        clearTimeout(this.#timer);
        const older = [...this.#current];
        const next = this.#waiting ?? (older[0] ? null : this.#takeRepeat());
        if (!next) {
            return;
        }
        // An older "off" does the same, and overtaking it would only start it over.
        const isOffAtOnce = next.change.mode === 'off' && !older.some(({ change }) => change.mode === 'off');
        const waitMs = older[0] && !isOffAtOnce ? older[0].sentAtMs + settings_1.WRITE_HANG_MS - Date.now() : 0;
        if (waitMs > 0) {
            this.#timer = setTimeout(this.#advance, waitMs);
            // Homebridge owns the process lifetime; this must not hold Node open.
            this.#timer.unref?.();
            return;
        }
        if (next.pace?.take(this.#advance) === false) {
            return;
        }
        this.#waiting = null;
        older.forEach((write) => this.#overtake(write));
        const writes = split([...older.map((write) => this.#readCarried(write)), next].reduce(join));
        void Promise.all(writes.map((write) => this.#send(write))).then(() => next.pace?.release());
    };
    async #send({ change, requests }) {
        const retries = new AbortController();
        const write = { change, requests, sentAtMs: Date.now(), retries, since: null, isUnsure: false, isReported: false };
        const answer = this.#hooks.send(change, retries.signal, requests.length === 0);
        this.#current.add(write);
        const result = await answer;
        const isCurrent = this.#current.delete(write);
        if (isCurrent && !(result instanceof Error)) {
            this.#noteTaken(write, result);
        }
        else if (isCurrent && this.#waiting) {
            this.#waiting = join(this.#readCarried(write), this.#waiting);
        }
        else if (isCurrent) {
            this.#answer(write, result);
        }
        else if (!(result instanceof Error) && this.#overtaken.has(write)) {
            this.#noteLate(write);
        }
        else if (result instanceof errors_1.NestError && result.httpStatus !== undefined) {
            // Nest refused it. Without any answer, a report can still show that it landed.
            this.#overtaken.delete(write);
        }
        this.#advance();
    }
    #overtake(write) {
        write.retries.abort();
        this.#current.delete(write);
        this.#overtaken.add(write);
    }
    #noteTaken(write, sent = write.change) {
        this.#overtaken.forEach((older) => { older.since = { ...older.since, ...sent }; });
        if (this.#repeat || write.isUnsure) {
            this.#repeat = { ...this.#repeat, ...sent };
        }
        this.#answer(write, sent);
    }
    /** Nest took an overtaken write. It lands only once, so nothing that comes after this says anything new. */
    #noteLate(write) {
        this.#overtaken.delete(write);
        this.#repeat = write.since ? { ...this.#repeat, ...write.since } : this.#repeat;
        this.#current.forEach((newer) => { newer.isUnsure ||= !write.isReported; });
        this.#answer(write);
    }
    /** What the next write takes over from this one. Of a repeat, only what may still go out. */
    #readCarried(write) {
        return write.requests.length > 0 ? write : { ...write, change: this.#hooks.readRepeatable(write.change) };
    }
    #takeRepeat() {
        const repeat = this.#readCarried({ change: this.#repeat ?? {}, requests: [] });
        this.#repeat = null;
        return Object.keys(repeat.change).length > 0 ? repeat : null;
    }
    #answer(write, result) {
        write.requests.forEach((request) => request.settle(result instanceof Error ? result : undefined));
        this.#hooks.onAnswered(write.change, result, write.requests.length === 0);
    }
}
exports.ThermostatQueue = ThermostatQueue;
