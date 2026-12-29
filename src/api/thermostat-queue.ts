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

import { ConfigurationError, WriteReplacedError } from '../errors'
import { WRITE_HANG_MS } from '../settings'
import type { ThermostatChange } from './thermostat-write'

/** One HomeKit request that is not answered yet. */
export interface ThermostatRequest {
  /** The Eco position that it asks for, if it is about Eco. */
  readonly ecoOn?: boolean
  readonly settle: (failure?: Error) => void
}

/** A write to make, with the requests that it answers. */
export interface QueuedWrite {
  readonly change: ThermostatChange
  readonly requests: readonly ThermostatRequest[]
  /** Do not wait for an older write. For an "off". */
  readonly isUrgent?: boolean
  /** Shared with other thermostats that are changed by the same command. */
  readonly pace?: WritePace
}

interface SentWrite extends QueuedWrite {
  readonly sentAtMs: number
  readonly end: AbortController
}

/**
 * Lets only a few writes of a house-wide command out at the same time.
 *
 * A write takes its place when nothing else holds it back, so one that waits for
 * an older write does not keep the other rooms waiting.
 */
export class WritePace {
  readonly #limit: number
  readonly #waiting = new Set<() => void>()
  #count = 0

  constructor(limit: number) {
    this.#limit = limit
  }

  /** @param retry Runs when a place is free again, if there is none now. */
  take(retry: () => void): boolean {
    if (this.#count >= this.#limit) {
      this.#waiting.add(retry)
      return false
    }
    this.#waiting.delete(retry)
    this.#count++
    return true
  }

  release(): void {
    this.#count--
    this.#waiting.forEach((retry) => retry())
  }
}

/** Put two writes together. The newer one wins where both set the same thing. */
function join(older: QueuedWrite, newer: QueuedWrite): QueuedWrite {
  const change = { ...older.change, ...newer.change }
  const requests = [...older.requests, ...newer.requests]
  const isReplaced = ({ ecoOn }: ThermostatRequest): boolean => ecoOn !== undefined && ecoOn !== change.isEcoActive
  requests.filter(isReplaced).forEach((request) => request.settle(new WriteReplacedError()))
  return {
    change,
    requests: requests.filter((request) => !isReplaced(request)),
    isUrgent: newer.isUrgent,
    pace: older.pace && newer.pace,
  }
}

export class ThermostatQueue {
  readonly #send: (change: ThermostatChange, signal: AbortSignal) => Promise<void>
  readonly #onAnswered: (change: ThermostatChange, failure?: Error) => void
  #current: SentWrite | null = null
  #waiting: QueuedWrite | null = null
  #hangTimer: NodeJS.Timeout | undefined
  #isStopped = false

  /**
   * @param send Sends a change. Rejects when Nest did not take it.
   * @param onAnswered Called after the requests of a write were answered.
   */
  constructor(
    send: (change: ThermostatChange, signal: AbortSignal) => Promise<void>,
    onAnswered: (change: ThermostatChange, failure?: Error) => void,
  ) {
    this.#send = send
    this.#onAnswered = onAnswered
  }

  /** Everything that Nest has not answered yet. */
  get pending(): ThermostatChange {
    return { ...this.#current?.change, ...this.#waiting?.change }
  }

  add(write: QueuedWrite): void {
    // Also when nothing waits: one request can ask for both Eco positions.
    this.#waiting = join(this.#waiting ?? { change: {}, requests: [], pace: write.pace }, write)
    if (this.#isStopped) {
      this.stop()
      return
    }
    this.#advance()
  }

  /** End everything. Nothing is sent after this. */
  stop(): void {
    this.#isStopped = true
    clearTimeout(this.#hangTimer)
    const open = [this.#current, this.#waiting]
    this.#current?.end.abort()
    this.#current = null
    this.#waiting = null
    for (const write of open) {
      if (write) {
        this.#answer(write, new ConfigurationError('Nest transport is stopped'))
      }
    }
  }

  /** Send the waiting write, if it is its turn. */
  readonly #advance = (): void => {
    clearTimeout(this.#hangTimer)
    const next = this.#waiting
    const older = this.#current
    if (!next) {
      return
    }
    const waitMs = older && !next.isUrgent ? older.sentAtMs + WRITE_HANG_MS - Date.now() : 0
    if (waitMs > 0) {
      this.#hangTimer = setTimeout(this.#advance, waitMs)
      // Homebridge owns the process lifetime; this must not hold Node open.
      this.#hangTimer.unref?.()
      return
    }
    if (next.pace?.take(this.#advance) === false) {
      return
    }

    this.#waiting = null
    this.#current = { ...(older ? join(older, next) : next), sentAtMs: Date.now(), end: new AbortController() }
    older?.end.abort()
    void this.#run(this.#current, next.pace)
  }

  async #run(write: SentWrite, pace: WritePace | undefined): Promise<void> {
    let failure: Error | undefined
    try {
      await this.#send(write.change, write.end.signal)
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    pace?.release()
    // Ended by a newer write, which answers for this one too.
    if (this.#current !== write) {
      return
    }

    this.#current = null
    if (failure && this.#waiting) {
      this.#waiting = join(write, this.#waiting)
    } else {
      this.#answer(write, failure)
    }
    this.#advance()
  }

  #answer(write: QueuedWrite, failure?: Error): void {
    write.requests.forEach((request) => request.settle(failure))
    this.#onAnswered(write.change, failure)
  }
}
