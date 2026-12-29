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

import { ConfigurationError, NestError, WriteReplacedError } from '../errors'
import { WRITE_HANG_MS } from '../settings'
import { hasSetpoints, type ThermostatChange } from './thermostat-write'

/** One HomeKit request that is not answered yet. */
export interface ThermostatRequest {
  /** Only for a request about Eco. */
  readonly ecoOn?: boolean
  /** Only the first call counts. */
  readonly settle: (failure?: Error) => void
}

/** A change to make, with the requests that it answers. A repeat answers none. */
export interface QueuedWrite {
  readonly change: ThermostatChange
  readonly requests: readonly ThermostatRequest[]
  /** Shared with other thermostats that are changed by the same command. */
  readonly pace?: WritePace
}

/** A write that Nest has not answered. */
interface OpenWrite extends QueuedWrite {
  readonly sentAtMs: number
  readonly retries: AbortController
  /** What Nest took after this one was overtaken. */
  since: ThermostatChange | null
  /** An older one landed while this one was open, so either can have been the last. */
  isUnsure: boolean
  /** A report has shown that Nest took it, so every newer one came after it. */
  isReported: boolean
}

export interface QueueHooks {
  /**
   * Makes one request to Nest. Never rejects. `retries` ends the retries, but a
   * request that is out is left to finish. A repeat gets no retry.
   *
   * @returns The change as Nest will report it, or why Nest did not take it.
   */
  readonly send: (change: ThermostatChange, retries: AbortSignal, isRepeat: boolean) => Promise<ThermostatChange | Error>
  /** Called after an answer to HomeKit. `result` is what Nest took, if it is the newest, or why it failed. */
  readonly onAnswered: (change: ThermostatChange, result: ThermostatChange | Error | undefined, isRepeat: boolean) => void
  /** The part of a change that may go out although nobody asks for it at that moment. */
  readonly readRepeatable: (change: ThermostatChange) => ThermostatChange
  /** Whether a report proves that Nest took an overtaken change. `undefined` when it no longer can. */
  readonly hasLanded: (change: ThermostatChange) => boolean | undefined
}

/**
 * Lets only a few writes of a house-wide command out at the same time.
 *
 * A write takes its place when nothing else holds it back, so one that waits for
 * an older write does not keep the other rooms waiting.
 */
export class WritePace {
  readonly #waiting = new Set<() => void>()
  #free: number

  constructor(limit: number) {
    this.#free = limit
  }

  /** @param retry Runs when a place is free again, if there is none now. */
  take(retry: () => void): boolean {
    if (this.#free === 0) {
      this.#waiting.add(retry)
      return false
    }
    this.#waiting.delete(retry)
    this.#free--
    return true
  }

  release(): void {
    this.#free++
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

/** The requests to Nest that a write takes. "Eco off" goes along with the setpoints, "Eco on" does not. */
function split({ change, requests }: QueuedWrite): QueuedWrite[] {
  const { isEcoActive, ...setpoints } = change
  if (!isEcoActive || !hasSetpoints(change)) {
    return [{ change, requests }]
  }
  return [
    { change: setpoints, requests: requests.filter(({ ecoOn }) => ecoOn === undefined) },
    { change: { isEcoActive }, requests: requests.filter(({ ecoOn }) => ecoOn !== undefined) },
  ]
}

export class ThermostatQueue {
  readonly #hooks: QueueHooks
  /** The write on its way. It is two requests when it also turns Eco on. */
  readonly #current = new Set<OpenWrite>()
  readonly #overtaken = new Set<OpenWrite>()
  #waiting: QueuedWrite | null = null
  /** What goes out once more, because Nest took an overtaken write. */
  #repeat: ThermostatChange | null = null
  #timer: NodeJS.Timeout | undefined
  #isStopped = false

  constructor(hooks: QueueHooks) {
    this.#hooks = hooks
  }

  /** Everything that Nest has not answered yet. */
  get pending(): ThermostatChange {
    return [...this.#current, this.#waiting].reduce<ThermostatChange>((all, write) => ({ ...all, ...write?.change }), {})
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
   * Let Nest's report decide a write before its answer does.
   *
   * @param judge Returns `true` when Nest took the write, and an error when
   *   somebody has changed the mode since. A mode that waits is older than that,
   *   and it is not an "off", because that one does not wait.
   */
  noteReport(judge: (change: ThermostatChange) => Error | boolean): void {
    for (const write of this.#overtaken) {
      const hasLanded = this.#hooks.hasLanded(write.change)
      if (hasLanded) {
        this.#noteLate(write)
      } else if (hasLanded === undefined) {
        this.#overtaken.delete(write)
      }
    }
    for (const write of this.#current) {
      const verdict = judge(write.change)
      if (verdict === true) {
        this.#noteTaken(write)
        this.#overtake(write)
        write.isReported = true
      } else if (verdict) {
        this.#answer(write, verdict)
        this.#overtake(write)
        if (this.#waiting?.change.mode) {
          this.#answer(this.#waiting, verdict)
          this.#waiting = null
        }
      }
    }
    this.#advance()
  }

  /** Answer everything. Nothing is sent after this. */
  stop(): void {
    this.#isStopped = true
    clearTimeout(this.#timer)
    const left = [...this.#current, ...(this.#waiting ? [this.#waiting] : [])]
    this.#current.forEach((write) => this.#overtake(write))
    this.#overtaken.clear()
    this.#waiting = null
    this.#repeat = null
    left.forEach((write) => this.#answer(write, new ConfigurationError('Nest transport is stopped')))
  }

  /** Send the next write, if it is its turn. */
  readonly #advance = (): void => {
    clearTimeout(this.#timer)
    const older = [...this.#current]
    const next = this.#waiting ?? (older[0] ? null : this.#takeRepeat())
    if (!next) {
      return
    }
    // An older "off" does the same, and overtaking it would only start it over.
    const isOffAtOnce = next.change.mode === 'off' && !older.some(({ change }) => change.mode === 'off')
    const waitMs = older[0] && !isOffAtOnce ? older[0].sentAtMs + WRITE_HANG_MS - Date.now() : 0
    if (waitMs > 0) {
      this.#timer = setTimeout(this.#advance, waitMs)
      // Homebridge owns the process lifetime; this must not hold Node open.
      this.#timer.unref?.()
      return
    }
    if (next.pace?.take(this.#advance) === false) {
      return
    }

    this.#waiting = null
    older.forEach((write) => this.#overtake(write))
    const writes = split([...older.map((write) => this.#readCarried(write)), next].reduce(join))
    void Promise.all(writes.map((write) => this.#send(write))).then(() => next.pace?.release())
  }

  async #send({ change, requests }: QueuedWrite): Promise<void> {
    const retries = new AbortController()
    const write: OpenWrite = { change, requests, sentAtMs: Date.now(), retries, since: null, isUnsure: false, isReported: false }
    const answer = this.#hooks.send(change, retries.signal, requests.length === 0)
    this.#current.add(write)

    const result = await answer
    const isCurrent = this.#current.delete(write)
    if (isCurrent && !(result instanceof Error)) {
      this.#noteTaken(write, result)
    } else if (isCurrent && this.#waiting) {
      this.#waiting = join(this.#readCarried(write), this.#waiting)
    } else if (isCurrent) {
      this.#answer(write, result)
    } else if (!(result instanceof Error) && this.#overtaken.has(write)) {
      this.#noteLate(write)
    } else if (result instanceof NestError && result.httpStatus !== undefined) {
      // Nest refused it. Without any answer, a report can still show that it landed.
      this.#overtaken.delete(write)
    }
    this.#advance()
  }

  #overtake(write: OpenWrite): void {
    write.retries.abort()
    this.#current.delete(write)
    this.#overtaken.add(write)
  }

  #noteTaken(write: OpenWrite, sent = write.change): void {
    this.#overtaken.forEach((older) => { older.since = { ...older.since, ...sent } })
    if (this.#repeat || write.isUnsure) {
      this.#repeat = { ...this.#repeat, ...sent }
    }
    this.#answer(write, sent)
  }

  /** Nest took an overtaken write. It lands only once, so nothing that comes after this says anything new. */
  #noteLate(write: OpenWrite): void {
    this.#overtaken.delete(write)
    this.#repeat = write.since ? { ...this.#repeat, ...write.since } : this.#repeat
    this.#current.forEach((newer) => { newer.isUnsure ||= !write.isReported })
    this.#answer(write)
  }

  /** What the next write takes over from this one. Of a repeat, only what may still go out. */
  #readCarried(write: QueuedWrite): QueuedWrite {
    return write.requests.length > 0 ? write : { ...write, change: this.#hooks.readRepeatable(write.change) }
  }

  #takeRepeat(): QueuedWrite | null {
    const repeat = this.#readCarried({ change: this.#repeat ?? {}, requests: [] })
    this.#repeat = null
    return Object.keys(repeat.change).length > 0 ? repeat : null
  }

  #answer(write: QueuedWrite, result?: ThermostatChange | Error): void {
    write.requests.forEach((request) => request.settle(result instanceof Error ? result : undefined))
    this.#hooks.onAnswered(write.change, result, write.requests.length === 0)
  }
}
