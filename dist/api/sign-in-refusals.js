"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview When to sign in again after a refusal that can pass.
 *
 * Trying a refused sign-in every few minutes is how an account attracts
 * attention, and stopping for good leaves the alarms dead after the refusal has
 * passed. So the wait grows with every refusal in a row, up to an hour. The
 * platform keeps one of these for all its transports, because every startup try
 * makes a new one.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.SignInRefusals = void 0;
const settings_1 = require("../settings");
const retry_1 = require("../utils/retry");
class SignInRefusals {
    #count = 0;
    #last = null;
    /** The last refusal, until a sign-in works. */
    get last() {
        return this.#last;
    }
    /** @returns Whether it is a new problem, which the log has to explain. */
    note(error, nowMs) {
        const isNew = this.#last?.error.message !== error.message;
        this.#count++;
        const waitMs = (0, retry_1.computeBackoffMs)(this.#count, settings_1.SIGN_IN_REFUSED_BASE_MS, settings_1.SIGN_IN_REFUSED_MAX_MS);
        this.#last = { error, retryAt: nowMs + waitMs };
        return isNew;
    }
    /** A sign-in worked. */
    clear() {
        this.#count = 0;
        this.#last = null;
    }
}
exports.SignInRefusals = SignInRefusals;
