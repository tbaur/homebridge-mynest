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

import type { SessionShapeError, SignInRefusedError } from '../errors'
import { SIGN_IN_REFUSED_BASE_MS, SIGN_IN_REFUSED_MAX_MS } from '../settings'
import { computeBackoffMs } from '../utils/retry'

interface Refusal {
  readonly error: SignInRefusedError | SessionShapeError
  /** No sign-in is tried before this. */
  readonly retryAt: number
}

export class SignInRefusals {
  #count = 0
  #last: Refusal | null = null

  /** The last refusal, until a sign-in works. */
  get last(): Refusal | null {
    return this.#last
  }

  /** @returns Whether it is a new problem, which the log has to explain. */
  note(error: Refusal['error'], nowMs: number): boolean {
    const isNew = this.#last?.error.message !== error.message
    this.#count++
    const waitMs = computeBackoffMs(this.#count, SIGN_IN_REFUSED_BASE_MS, SIGN_IN_REFUSED_MAX_MS)
    this.#last = { error, retryAt: nowMs + waitMs }
    return isNew
  }

  /** A sign-in worked. */
  clear(): void {
    this.#count = 0
    this.#last = null
  }
}
