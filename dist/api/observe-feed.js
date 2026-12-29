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
 * is the connection. While a session that has sent device data is open, Nest
 * would have said if a reading changed. Once it ends, the readings are only
 * good until {@link FEED_LOSS_GRACE_MS} runs out.
 *
 * An open stream that has gone dead is bounded elsewhere: `observe.ts` ends a
 * session that delivers nothing for its idle deadline.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.ObserveFeedClock = void 0;
const settings_1 = require("../settings");
class ObserveFeedClock {
    /** The open session has sent device data. */
    #isDelivering = false;
    /** When the last session that sent device data ended. */
    #lostAt = null;
    /** The open session sent at least one device trait. */
    noteDeviceData() {
        this.#isDelivering = true;
        this.#lostAt = null;
    }
    /** The session ended. One that sent no device data does not restart the grace. */
    noteSessionEnd(nowMs) {
        if (this.#isDelivering) {
            this.#isDelivering = false;
            this.#lostAt = nowMs;
        }
    }
    isCurrent(nowMs) {
        return this.#isDelivering
            || (this.#lostAt !== null && nowMs - this.#lostAt <= settings_1.FEED_LOSS_GRACE_MS);
    }
}
exports.ObserveFeedClock = ObserveFeedClock;
