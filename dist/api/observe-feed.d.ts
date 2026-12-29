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
export declare class ObserveFeedClock {
    #private;
    /** The open session sent this trait of a device. */
    noteDeviceData(resourceId: string, traitKey: string): void;
    /** The session ended. The grace does not restart for devices it did not name. */
    noteSessionEnd(nowMs: number): void;
    isCurrent(resourceId: string, nowMs: number): boolean;
    /**
     * The next instant at which some device stops being current.
     *
     * One past the last current millisecond, so a timer set for it sees the
     * change. `null` when nothing is running out.
     */
    nextExpiryAt(nowMs: number): number | null;
}
