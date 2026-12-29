"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Whether readings from the Observe stream are still current.
 *
 * Nest sends device data only when something changes, so silence on an open
 * stream is normal and the age of the last reading proves nothing. What counts
 * is the connection. Every session opens with a snapshot, and while a session
 * that has named a device is open, Nest would have said if a reading of that
 * device changed. Once it ends, the readings are only good until
 * {@link FEED_LOSS_GRACE_MS} runs out.
 *
 * This is kept per device. A reconnect can name part of the house and leave the
 * rest out, and the readings of a device that it did not name are still the
 * ones from before the outage. A thermostat counts as named only once its mode
 * and setpoints are there. A temperature alone would pass the old mode off as
 * current, and a change built on that could start a system that is off.
 *
 * An open stream that has gone dead is bounded elsewhere: `observe.ts` ends a
 * session that delivers nothing for its idle deadline.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ObserveFeedClock = void 0;
const settings_1 = require("../settings");
/** The trait that carries a thermostat's mode and setpoints. */
const SETPOINT_TRAIT_KEY = 'target_temperature_settings';
class ObserveFeedClock {
    /** Devices that the open session has named. */
    #named = new Set();
    /** For every other device, when the last session that named it ended. */
    #lostAt = new Map();
    /** Devices that have ever sent a mode and setpoints. */
    #thermostats = new Set();
    /** The open session sent this trait of a device. */
    noteDeviceData(resourceId, traitKey) {
        if (traitKey === SETPOINT_TRAIT_KEY) {
            this.#thermostats.add(resourceId);
        }
        else if (this.#thermostats.has(resourceId)) {
            return;
        }
        this.#named.add(resourceId);
        this.#lostAt.delete(resourceId);
    }
    /** The session ended. The grace does not restart for devices it did not name. */
    noteSessionEnd(nowMs) {
        for (const [resourceId, lostAt] of this.#lostAt) {
            if (nowMs - lostAt > settings_1.FEED_LOSS_GRACE_MS) {
                this.#lostAt.delete(resourceId);
            }
        }
        for (const resourceId of this.#named) {
            this.#lostAt.set(resourceId, nowMs);
        }
        this.#named.clear();
    }
    isCurrent(resourceId, nowMs) {
        const lostAt = this.#lostAt.get(resourceId);
        return this.#named.has(resourceId)
            || (lostAt !== undefined && nowMs - lostAt <= settings_1.FEED_LOSS_GRACE_MS);
    }
    /**
     * The next instant at which some device stops being current.
     *
     * One past the last current millisecond, so a timer set for it sees the
     * change. `null` when nothing is running out.
     */
    nextExpiryAt(nowMs) {
        const expiries = [...this.#lostAt.values()]
            .map((lostAt) => lostAt + settings_1.FEED_LOSS_GRACE_MS + 1)
            .filter((expiresAt) => expiresAt > nowMs);
        return expiries.length > 0 ? Math.min(...expiries) : null;
    }
}
exports.ObserveFeedClock = ObserveFeedClock;
