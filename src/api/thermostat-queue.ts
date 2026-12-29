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
  /** Shared with other thermostats that are changed by the same command. */
  readonly pace?: WritePace
}

interface SentWrite extends QueuedWrite {
  readonly sentAtMs: number
  readonly end: AbortController
}

/** Why Nest did not take the Eco position or the rest of a write. Turned on, Eco is a request of its own. */
export interface WriteFailures {
  readonly eco?: Error
  readonly setpoints?: Error
}

export interface QueueHooks {
  /** Sends a change. Never rejects. */
  readonly send: (change: ThermostatChange, signal: AbortSignal) => Promise<WriteFailures>
  /** Called after the requests of a write were answered. */
  readonly onAnswered: (change: ThermostatChange, failure?: Error) => void
  /** The part of a change that may go out once more, although nobody asks for it at that moment. */
  readonly readRepeatable: (change: ThermostatChange) => ThermostatChange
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
    pace: older.pace && newer.pace,
  }
}

/** Take a write apart into the rest and Eco. Nest can refuse one and take the other. */
function split({ change, requests, pace }: QueuedWrite): ReadonlyArray<readonly [keyof WriteFailures, QueuedWrite]> {
  const { isEcoActive, ...setpoints } = change
  const eco = isEcoActive === undefined ? {} : { isEcoActive }
  return ([
    ['setpoints', { change: setpoints, requests: requests.filter(({ ecoOn }) => ecoOn === undefined), pace }],
    ['eco', { change: eco, requests: requests.filter(({ ecoOn }) => ecoOn !== undefined), pace }],
  ] as const).filter(([, part]) => Object.keys(part.change).length > 0)
}

export class ThermostatQueue {
  readonly #hooks: QueueHooks
  #current: SentWrite | null = null
  #waiting: QueuedWrite | null = null
  /** What Nest took since a write was ended, and when that goes out once more. `null` when none can still land. */
  #repeat: { readonly change: ThermostatChange, readonly atMs: number } | null = null
  #timer: NodeJS.Timeout | undefined
  #isStopped = false

  constructor(hooks: QueueHooks) {
    this.#hooks = hooks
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

  /**
   * Let Nest's report decide the write on its way, when its answer is not there yet.
   *
   * One that hangs is sent again after half a minute. By then somebody can have
   * changed the mode at the wall, and that would undo it.
   *
   * @param judge Returns `true` when the report shows that the write landed, and
   *   an error when it must not be sent again.
   */
  noteReport(judge: (change: ThermostatChange) => Error | boolean): void {
    const write = this.#current
    // With a repeat to come, the report can be about a write that was ended.
    const verdict = write && !this.#repeat && judge(write.change)
    if (write && verdict) {
      this.#current = null
      if (verdict === true) {
        write.end.abort()
        this.#answer(write)
      } else {
        this.#end(write)
        this.#answer(write, verdict)
      }
      this.#advance()
    }
  }

  /** End everything. Nothing is sent after this. */
  stop(): void {
    this.#isStopped = true
    clearTimeout(this.#timer)
    const open = [this.#current, this.#waiting]
    this.#current?.end.abort()
    this.#current = null
    this.#waiting = null
    this.#repeat = null
    for (const write of open) {
      if (write) {
        this.#answer(write, new ConfigurationError('Nest transport is stopped'))
      }
    }
  }

  /** When the next write goes out, unless the one on its way is over before that. */
  #readNextAtMs(): number {
    const older = this.#current
    if (!this.#waiting) {
      return older ? Infinity : this.#repeat?.atMs ?? Infinity
    }
    // An older "off" does the same, and ending it would only start it over.
    const isOffAtOnce = this.#waiting.change.mode === 'off' && older?.change.mode !== 'off'
    return older && !isOffAtOnce ? older.sentAtMs + WRITE_HANG_MS : 0
  }

  /** Send the next write, if it is its turn. */
  readonly #advance = (): void => {
    clearTimeout(this.#timer)
    const waitMs = this.#readNextAtMs() - Date.now()
    if (waitMs === Infinity) {
      return
    }
    if (waitMs > 0) {
      this.#timer = setTimeout(this.#advance, waitMs)
      // Homebridge owns the process lifetime; this must not hold Node open.
      this.#timer.unref?.()
      return
    }
    const older = this.#current
    const next = this.#waiting ?? this.#takeRepeat()
    if (!next || next.pace?.take(this.#advance) === false) {
      return
    }

    this.#waiting = null
    this.#current = {
      ...(older ? join(older, next) : next),
      sentAtMs: Date.now(),
      end: new AbortController(),
    }
    if (older) {
      this.#end(older)
    }
    void this.#run(this.#current, next.pace)
  }

  /** Stop waiting for a write that has not landed. It still can, and then undoes what Nest takes from now on. */
  #end(write: SentWrite): void {
    write.end.abort()
    this.#repeat = { change: this.#repeat?.change ?? {}, atMs: Date.now() + WRITE_HANG_MS }
  }

  #takeRepeat(): QueuedWrite | null {
    const change = this.#hooks.readRepeatable(this.#repeat?.change ?? {})
    this.#repeat = null
    return Object.keys(change).length > 0 ? { change, requests: [] } : null
  }

  async #run(write: SentWrite, pace: WritePace | undefined): Promise<void> {
    const failures = await this.#hooks.send(write.change, write.end.signal)
    pace?.release()
    // Ended by a newer write, which answers for this one too.
    if (this.#current !== write) {
      return
    }

    this.#current = null
    for (const [name, part] of split(write)) {
      if (failures[name] && this.#waiting) {
        this.#waiting = join(part, this.#waiting)
      } else {
        this.#answer(part, failures[name])
      }
    }
    this.#advance()
  }

  #answer(write: QueuedWrite, failure?: Error): void {
    if (this.#repeat && !failure) {
      this.#repeat = { ...this.#repeat, change: { ...this.#repeat.change, ...write.change } }
    }
    write.requests.forEach((request) => request.settle(failure))
    this.#hooks.onAnswered(write.change, write.requests.length > 0 ? failure : undefined)
  }
}
