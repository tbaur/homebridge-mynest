/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Nest thermostat as a HomeKit Thermostat service.
 *
 * Mode and setpoints write through Nest `BatchUpdateState` when
 * `allowThermostatControl` is enabled. Target characteristics keep write
 * permissions either way — stripping them makes the Home app show
 * "No Response" and hide room tiles.
 */

import type { CharacteristicValue, Perms, PlatformAccessory, Service } from 'homebridge'
import {
  applyChange,
  applySentChange,
  hasOtherSetpoints,
  clampSetpoint,
  formatThermostatUpdateLog,
  isChangeIncluded,
  isSentChangeConfirmed,
  isSetpointReported,
  readOutstandingChange,
  readSentChange,
  type SentChange,
  type SetpointPatch,
} from '../api/thermostat-write'
import {
  MAX_REPORTED_TEMPERATURE_C,
  MAX_SETPOINT_C,
  MIN_REPORTED_TEMPERATURE_C,
  MIN_SETPOINT_C,
  REPORTED_TEMPERATURE_STEP_C,
  SETPOINT_STEP_C,
  THERMOSTAT_WRITE_ECHO_MAX_MS,
} from '../settings'
import type { HvacActivity, HvacMode, NestDevice, ThermostatState } from '../types/device'
import type { Logger } from '../utils/logger'
import { sanitizeError } from '../utils/sanitizers'
import type { MyNestPlatform } from '../platform'
import { NestAccessory } from './base'

/** Midpoint of the two setpoints, used for HomeKit's single target in range mode. */
function midpoint(low: number | undefined, high: number | undefined): number | undefined {
  if (low === undefined || high === undefined) {
    return undefined
  }
  return (low + high) / 2
}

/**
 * A Nest setpoint on the grid this accessory publishes.
 *
 * HAP quantizes and clamps whatever it is handed against the characteristic's
 * props, so pushing Nest's raw Celsius leaves HomeKit holding a number the
 * plugin never computed. A thermostat set to Fahrenheit makes that the normal
 * case rather than an edge one: it stores 72 °F as 22.222 °C, and every push
 * lands a quarter degree from what the Nest app shows. Doing the arithmetic
 * here keeps `onGet`, plugin state, and HomeKit's cache on one number.
 *
 * Quantize first and anchor the grid at {@link MIN_SETPOINT_C}, because that is
 * what HAP does with `minStep` and `minValue`.
 */
function toPublishedSetpoint(celsius: number): number {
  const steps = Math.round((celsius - MIN_SETPOINT_C) / SETPOINT_STEP_C)
  return clampSetpoint(steps * SETPOINT_STEP_C + MIN_SETPOINT_C)
}

/** One HomeKit change that Nest has not answered yet. */
interface PendingChange {
  readonly patch: SetpointPatch
  /** The HomeKit request it came with, see `MyNestPlatform.currentRequest`. */
  readonly request: number
  /** Ends the `onSet` call. Only the first call counts. */
  readonly settle: (failure?: Error) => void
  /** Whether Nest took it, so that a newer write does not make it again. */
  isTaken: boolean
}

/** What Nest accepted but has not reported through Observe yet. */
interface UnconfirmedChange {
  /** What the user changed, with every write since Nest last confirmed one. */
  readonly change: SentChange
  /** The mode of the last write, which decides the bounds that Nest reports. */
  readonly mode: HvacMode
  readonly sentAtMs: number
  /**
   * What Nest reported when this took over from another unconfirmed change.
   *
   * A mode that is switched and switched straight back matches this already,
   * while the reports of both writes are still to come. A match proves nothing
   * until Nest has reported something else. `null` once it has.
   */
  readonly stale: ThermostatState | null
}

/** A write that is on its way. */
interface SentChanges {
  readonly changes: readonly PendingChange[]
  /** The write after it, which answers for the changes that it includes too. */
  next: SentChanges | null
}

type HapFailure = 'SERVICE_COMMUNICATION_FAILURE' | 'NOT_ALLOWED_IN_CURRENT_STATE'

export class ThermostatAccessory extends NestAccessory<ThermostatState> {
  #service!: Service
  #ecoService: Service | null = null
  /** Last Eco boolean Nest sent. Keeps a HomeKit read off `null`. */
  #lastEco: boolean | undefined = undefined
  /** Changes that wait for the end of this tick, oldest first. */
  #queuedChanges: PendingChange[] = []
  /** The newest write that is on its way. */
  #sending: SentChanges | null = null
  #unconfirmedChange: UnconfirmedChange | null = null
  /** Last Eco position Nest accepted but has not echoed through Observe yet. */
  #unconfirmedEco: { readonly ecoOn: boolean, readonly sentAtMs: number } | null = null
  /**
   * Runs when Nest has not echoed a change in time, by what the log calls it.
   *
   * The age check only runs when Nest sends another report. If Observe goes
   * quiet right after a write, nothing else would take the value back.
   */
  readonly #echoTimers = new Map<string, NodeJS.Timeout>()

  constructor(
    platform: MyNestPlatform,
    accessory: PlatformAccessory,
    device: Extract<NestDevice, { identity: { kind: 'thermostat' } }>,
    log: Logger,
  ) {
    super(platform, accessory, device, log)
    this.bindCharacteristics()
    this.binder.refresh()
  }

  protected bindCharacteristics(): void {
    const { Characteristic, Service: HapService } = this.platform
    this.#service = this.resolveService(HapService.Thermostat)
    this.#service.setCharacteristic(Characteristic.Name, this.identity.name)
    // This HAP build's Thermostat service does not list StatusFault. Adding it
    // warns once, when the characteristic is first added. Temperature sensors
    // carry the fault. A thermostat whose readings are not current answers "No
    // Response" instead.
    // Homebridge PlatformAccessory may expose setPrimaryService; Hap Accessory does.
    ;(this.accessory as PlatformAccessory & { setPrimaryService?: (service: Service) => void })
      .setPrimaryService?.(this.#service)

    // Required Thermostat characteristics must never return null from onGet —
    // Home then hides the room tile. A failed read does not do that.
    // HAP's CurrentTemperature default is 0, which is a legal room temperature.
    // Until Nest has sent a reading, that default is not one. A cached value
    // other than 0 is from before the restart: it is kept, but not readable.
    this.#bindRequired(
      Characteristic.CurrentTemperature,
      (state) => state.currentTemperatureC,
      20,
      { untouchedDefault: 0 },
    )
    this.#bindRequired(
      Characteristic.CurrentHeatingCoolingState,
      (state) => this.#currentHeatingCoolingState(state),
      Characteristic.CurrentHeatingCoolingState.OFF,
    )

    // OFF, not HEAT: the fallback is used before Nest reports a mode, and it
    // must be a member of every set #supportedTargetStates() can return. A
    // cool-only unit publishes [OFF, COOL], and HAP rejects (and warns about) a
    // value outside validValues.
    this.#bindRequired(
      Characteristic.TargetHeatingCoolingState,
      (state) => this.#targetHeatingCoolingState(state),
      Characteristic.TargetHeatingCoolingState.OFF,
      {
        write: async (value) => {
          await this.#write({ mode: this.#modeFromHomeKit(value) })
        },
      },
    )

    this.#bindSetpoint(
      Characteristic.TargetTemperature,
      (state) => this.#targetTemperature(state),
      {
        write: async (value) => {
          if (typeof value !== 'number') {
            return
          }
          await this.#write({ targetTemperatureC: value })
        },
      },
    )
    this.#bindSetpoint(
      Characteristic.HeatingThresholdTemperature,
      (state) => state.targetTemperatureLowC,
      {
        isUnused: () => this.#isSingleSetpointMode(),
        write: async (value) => {
          if (typeof value !== 'number') {
            return
          }
          await this.#write({ targetTemperatureLowC: value })
        },
      },
    )
    this.#bindSetpoint(
      Characteristic.CoolingThresholdTemperature,
      (state) => state.targetTemperatureHighC,
      {
        isUnused: () => this.#isSingleSetpointMode(),
        write: async (value) => {
          if (typeof value !== 'number') {
            return
          }
          await this.#write({ targetTemperatureHighC: value })
        },
      },
    )

    // Temperature values are always Celsius. The display-unit characteristic
    // follows the Nest screen.
    this.#bindRequired(
      Characteristic.TemperatureDisplayUnits,
      (state) => state.displayUnit === 'F'
        ? Characteristic.TemperatureDisplayUnits.FAHRENHEIT
        : Characteristic.TemperatureDisplayUnits.CELSIUS,
      Characteristic.TemperatureDisplayUnits.CELSIUS,
    )

    this.#applyCharacteristicProps()
    this.#bindHumidity()
    this.#bindEcoSwitch()
  }

  protected onServicesMayChange(): void {
    this.#applyCharacteristicProps()
    this.#bindHumidity()
    this.#bindEcoSwitch()
  }

  /**
   * Refresh mode/setpoint props when Nest capabilities arrive after first publish.
   *
   * The opening Observe snapshot often omits equipment capabilities; applying
   * props only at construction would freeze HEAT/COOL/AUTO forever.
   */
  #applyCharacteristicProps(): void {
    const { Characteristic } = this.platform

    // A reading is not a setpoint. Constraining it to the setpoint range would
    // clamp an unheated room's sub-zero reading up to the floor (and log a HAP
    // warning on every push), and the setpoint's half-degree step would round
    // away precision the sensor actually has.
    this.#service.getCharacteristic(Characteristic.CurrentTemperature).setProps({
      minValue: MIN_REPORTED_TEMPERATURE_C,
      maxValue: MAX_REPORTED_TEMPERATURE_C,
      minStep: REPORTED_TEMPERATURE_STEP_C,
    })

    this.#service.getCharacteristic(Characteristic.TargetHeatingCoolingState).setProps({
      validValues: this.#supportedTargetStates(),
    })

    // Setpoint ranges are owned by #bindSetpoint, which applies them at bind
    // time; repeating them here would be a second place to keep in step.

    this.#service.getCharacteristic(Characteristic.TemperatureDisplayUnits).setProps({
      perms: this.#readOnlyPerms(),
    })
  }

  /**
   * Send a Nest write when control is enabled; otherwise refuse it so HomeKit
   * does not keep a slider position Nest never accepted.
   *
   * A refused write and a failed one are different events and must not look
   * alike. Refused means `allowThermostatControl` is off: nothing malfunctioned,
   * so HomeKit is told the change is not allowed now. Failed means the change
   * did not reach Nest, and is a communication failure.
   *
   * Both have to throw. HAP stores the value of an `onSet` that resolves and
   * sends it to every other phone, and a scene or automation counts it as done.
   * Safe here only because every characteristic is bound with an `onGet` handler
   * and the deferred refresh pushes a value a tick later: HAP resets the error
   * status on both paths, so it cannot settle into a sticky "No Response".
   */
  #write(patch: SetpointPatch): Promise<void> {
    // HomeKit sends a scene's mode and setpoint as separate `onSet` calls in
    // the same tick. Merged here, they become one Nest write; sent apart, each
    // carries the other's old value and the last one to land wins.
    const request = this.platform.currentRequest()
    return new Promise<void>((resolve, reject) => {
      const settle = (failure?: Error): void => {
        if (failure) {
          reject(failure)
        } else {
          resolve()
        }
      }
      this.#queuedChanges.push({ patch, request, settle, isTaken: false })
      if (this.#queuedChanges.length === 1) {
        setImmediate(() => { void this.#sendQueuedChanges() })
      }
    })
  }

  /**
   * Send the queued changes, on top of a write that is still on its way.
   *
   * The transport lets the older write finish first, unless it hangs or the new
   * one is an "off". It is then ended, so the new write includes what it asked
   * for. A change that the new one leaves out never reached Nest, and HomeKit is
   * told that it failed.
   */
  async #sendQueuedChanges(): Promise<void> {
    const queued = this.#queuedChanges.splice(0)
    const older = this.#sending
    const olderChanges = older?.changes ?? []
    // From what Nest reports now, not from when the older write started. Someone
    // can have switched the thermostat off since.
    const readBase = (): ThermostatState => olderChanges
      .filter((change) => !change.isTaken)
      .reduce((state, change) => applyChange(state, change.patch), this.#writeBaseState())
    const base = readBase()
    const patch = queued.reduce<SetpointPatch>((merged, change) => ({ ...merged, ...change.patch }), {})

    const refusal = this.#findRefusal(base, patch)
    if (refusal !== undefined) {
      // Only the new changes. The write that is on its way stays on its way.
      this.#failChanges(queued, `update failed: ${refusal}`)
      return
    }

    const state = applyChange(base, patch)
    const sending: SentChanges = {
      changes: [...olderChanges.filter((change) => isChangeIncluded(state, change.patch)), ...queued],
      next: null,
    }
    if (older) {
      older.next = sending
    }
    this.#sending = sending

    try {
      const isSent = await this.#sendWrite(readBase, patch, Math.max(...queued.map((change) => change.request)))
      if (isSent) {
        for (const change of sending.changes) {
          change.isTaken = true
          change.settle()
        }
      } else {
        this.#failChanges(sending.changes, 'thermostat control is off, change ignored', 'NOT_ALLOWED_IN_CURRENT_STATE')
      }
    } catch (error) {
      const reason = `update failed: ${sanitizeError(error)}`
      const { next } = sending
      if (next) {
        // The next write shows its own values, so nothing is taken back here.
        this.log.debug(`${this.identity.name}: ${reason}`)
        sending.changes.filter((change) => !next.changes.includes(change))
          .forEach((change) => change.settle(this.#toHapError('SERVICE_COMMUNICATION_FAILURE')))
      } else {
        this.#failChanges(sending.changes, reason)
      }
    } finally {
      if (this.#sending === sending) {
        this.#sending = null
      }
    }
  }

  /**
   * Why a change must not be sent now, or `undefined` when it can be.
   *
   * Nest takes the mode and the setpoints in one write, so a change of one
   * sends what is known of the other. An old mode could start a system that
   * someone has switched off, and an old or made-up setpoint would overwrite
   * the real one. Off is always sent, because leaving the heat on is worse.
   */
  #findRefusal(base: ThermostatState, patch: SetpointPatch): string | undefined {
    if (patch.mode === 'off') {
      return undefined
    }
    if (patch.mode === undefined) {
      return this.#isCurrent() && base.mode !== undefined
        ? undefined
        : 'the current mode is not known, so the temperature was not sent'
    }
    return this.#isCurrent() && isSetpointReported(this.state, patch.mode)
      ? undefined
      : 'the current setpoints are not known, so the mode was not sent'
  }

  /** @returns `false` when thermostat control is off and nothing was sent. */
  async #sendWrite(readBase: () => ThermostatState, patch: SetpointPatch, request: number): Promise<boolean> {
    // With Eco unknown, "Eco off" is a precaution that Nest may never echo.
    const isEcoKnown = readBase().isEcoActive !== undefined
    let reported = this.state
    let base = readBase()
    const write = await this.platform.applyThermostatWrite(this.deviceId, () => {
      reported = this.state
      base = readBase()
      return base
    }, patch, request)
    if (!write) {
      return false
    }
    this.log.info(`${this.identity.name}: ${formatThermostatUpdateLog(write)}`)
    // Everything that differs is the user's: from what Nest reported, with what
    // is unconfirmed now, and from the state that this write was built on. Nest
    // can take or report an older change while this one is on its way.
    const older = this.#unconfirmedChange
    this.#unconfirmedChange = {
      change: {
        ...older?.change,
        ...readSentChange(applySentChange(reported, older?.change ?? {}), write),
        ...readSentChange(base, write),
      },
      mode: write.mode,
      sentAtMs: Date.now(),
      stale: older ? older.stale ?? this.state : null,
    }
    this.#startEchoTimer('change', () => {
      const isReported = this.#isReported(this.#unconfirmedChange)
      this.#unconfirmedChange = null
      return isReported
    })
    if (write.clearEco && isEcoKnown) {
      this.#awaitEcoEcho(false)
    }
    this.#forgetSettledWrites()
    return true
  }

  /** Tell HomeKit that changes did not reach Nest, and show Nest's values again. */
  #failChanges(
    changes: readonly PendingChange[],
    reason: string,
    status: HapFailure = 'SERVICE_COMMUNICATION_FAILURE',
  ): void {
    this.log.warn(`${this.identity.name}: ${reason}`)
    this.#revertHomeKitValues()
    for (const change of changes) {
      change.settle(this.#toHapError(status))
    }
  }

  /**
   * `HapStatusError` rather than the Nest error: rethrowing that would put a
   * stack trace in the Homebridge log through HAP's unhandled-error path, and
   * Nest's message is already logged without the token in it.
   */
  #toHapError(status: HapFailure): Error {
    const { HAPStatus, HapStatusError } = this.platform.api.hap
    return new HapStatusError(HAPStatus[status])
  }

  override update(device: NestDevice): void {
    super.update(device)
    // Checked on every report, not only at the next write: a report after the
    // echo can be a change made in the Nest app, and it must not be masked.
    this.#forgetSettledWrites()
  }

  /**
   * Nest state with what was accepted, but not reported yet, applied.
   *
   * Only what the user changed. A write carries the mode along with a
   * temperature, and someone can switch the thermostat off at the wall before
   * Nest reports that temperature.
   *
   * HomeKit is shown this too. Nest can echo an earlier write after a later
   * one was accepted, and showing that echo bounces the Home app slider.
   */
  #writeBaseState(): ThermostatState {
    this.#forgetSettledWrites()
    const unconfirmed = this.#unconfirmedChange
    const state = unconfirmed ? applySentChange(this.state, unconfirmed.change) : this.state
    return this.#unconfirmedEco ? { ...state, isEcoActive: this.#unconfirmedEco.ecoOn } : state
  }

  #forgetSettledWrites(): void {
    const isExpired = (sentAtMs: number): boolean => Date.now() - sentAtMs > THERMOSTAT_WRITE_ECHO_MAX_MS

    const sent = this.#unconfirmedChange
    if (sent?.stale && hasOtherSetpoints(this.state, sent.stale)) {
      this.#unconfirmedChange = { ...sent, stale: null }
    }
    if (sent && this.#unconfirmedChange?.stale === null && this.#isReported(sent)) {
      this.#unconfirmedChange = null
      this.#stopEchoTimer('change')
    } else if (sent && isExpired(sent.sentAtMs)) {
      this.#unconfirmedChange = null
    }

    const eco = this.#unconfirmedEco
    if (eco && eco.ecoOn === this.state.isEcoActive) {
      this.#unconfirmedEco = null
      this.#stopEchoTimer('Eco change')
    } else if (eco && isExpired(eco.sentAtMs)) {
      this.#unconfirmedEco = null
    }
  }

  /** Whether Nest reports what a change asked for. */
  #isReported(sent: UnconfirmedChange | null): boolean {
    return sent !== null && isSentChangeConfirmed(readOutstandingChange(this.state, sent.change), sent.mode)
  }

  /**
   * Push Nest's last known values after a refused or failed write.
   *
   * HAP records the error status *after* `onSet` throws, so a synchronous
   * `refresh()` inside the handler could not clear it. Defer one tick.
   */
  #revertHomeKitValues(): void {
    setImmediate(() => {
      this.binder.refresh()
    })
  }

  /** Humidity often arrives after the first Observe snapshot; bind when present. */
  #bindHumidity(): void {
    if (this.state.currentHumidity === undefined) {
      return
    }

    this.binder.bind(
      this.#service,
      this.platform.Characteristic.CurrentRelativeHumidity,
      () => this.state.currentHumidity,
      { isCurrent: () => this.#isCurrent(), unavailable: this.noResponse },
    )
  }

  /**
   * Nest Eco as a Switch — HomeKit's thermostat mode list has no Eco slot.
   *
   * Same pattern as classic homebridge-nest. Writes require
   * `allowThermostatControl`; the switch stays writable either way so Home
   * does not mark the accessory No Response.
   *
   * Only Observe carries Eco, so a thermostat that it has not reported gets no
   * switch. One that is in HomeKit already stays, with its automations.
   */
  #bindEcoSwitch(): void {
    const { Characteristic, Service: HapService } = this.platform
    if (!this.#ecoService) {
      const byId = (
        this.accessory as PlatformAccessory & {
          getServiceById?: (type: typeof HapService.Switch, subType: string) => Service | undefined
        }
      ).getServiceById?.(HapService.Switch, 'eco')
      const existing = byId ?? this.accessory.getService(HapService.Switch)
      if (!existing && !this.identity.sources.observe) {
        return
      }
      this.#ecoService = existing ?? this.accessory.addService(HapService.Switch, 'Eco Mode', 'eco')
      this.#ecoService.setCharacteristic(Characteristic.Name, 'Eco Mode')
    }

    this.binder.bind(
      this.#ecoService,
      Characteristic.On,
      () => {
        if (this.state.isEcoActive !== undefined) {
          this.#lastEco = this.state.isEcoActive
        }
        return this.#writeBaseState().isEcoActive ?? this.#lastEco
      },
      {
        // Until Nest reports Eco, the stored position is HAP's default or one
        // from before the restart. REST never reports it, so the position is
        // old while Observe is down, also when REST vouches for the rest.
        isCurrent: () => this.isReadingCurrent('observe'),
        unavailable: this.noResponse,
        write: async (value) => {
          await this.#writeEco(value === true || value === 1)
        },
      },
    )
  }

  /**
   * Send an Eco write, drawing the same line between refused and failed as
   * {@link #write}.
   */
  async #writeEco(ecoOn: boolean): Promise<void> {
    let sent: boolean
    try {
      sent = await this.platform.applyEcoWrite(this.deviceId, ecoOn)
    } catch (error) {
      this.log.warn(`${this.identity.name}: Eco update failed: ${sanitizeError(error)}`)
      this.#revertHomeKitValues()
      throw this.#toHapError('SERVICE_COMMUNICATION_FAILURE')
    }

    if (!sent) {
      this.log.warn(`${this.identity.name}: thermostat control is off, Eco change ignored`)
      this.#revertHomeKitValues()
      throw this.#toHapError('NOT_ALLOWED_IN_CURRENT_STATE')
    }
    this.log.info(`${this.identity.name}: Eco ${ecoOn ? 'on' : 'off'}`)
    this.#awaitEcoEcho(ecoOn)
  }

  #awaitEcoEcho(ecoOn: boolean): void {
    this.#unconfirmedEco = { ecoOn, sentAtMs: Date.now() }
    this.#startEchoTimer('Eco change', () => {
      this.#unconfirmedEco = null
      return false
    })
    this.#forgetSettledWrites()
  }

  /**
   * Take back what HomeKit shows if Nest has not echoed the change in time.
   *
   * @param forget Drops the change. Returns whether Nest reports it after all.
   */
  #startEchoTimer(change: string, forget: () => boolean): void {
    this.#stopEchoTimer(change)
    const timer = setTimeout(() => {
      this.#echoTimers.delete(change)
      if (!forget()) {
        this.log.warn(
          `${this.identity.name}: ${change} not confirmed in ${THERMOSTAT_WRITE_ECHO_MAX_MS / 1000}s, showing Nest state`,
        )
      }
      this.binder.refresh()
    }, THERMOSTAT_WRITE_ECHO_MAX_MS)
    // Homebridge owns the process lifetime; this must not hold Node open.
    timer.unref?.()
    this.#echoTimers.set(change, timer)
  }

  #stopEchoTimer(change: string): void {
    clearTimeout(this.#echoTimers.get(change))
    this.#echoTimers.delete(change)
  }

  override dispose(): void {
    for (const change of [...this.#echoTimers.keys()]) {
      this.#stopEchoTimer(change)
    }
  }

  /** Whether these readings describe the thermostat now. */
  #isCurrent(): boolean {
    return this.isReadingCurrent(this.state.readingSource)
  }

  /**
   * Bind a required characteristic that must never answer `onGet` with null.
   *
   * Prefer Nest's value, then the last one Nest sent since startup. Before Nest
   * has sent one, a read answers "No Response": what HAP holds then is its own
   * default, the fallback, or a value from before the restart. A sent change is
   * shown while it waits for Nest to confirm it, but it is not a reading.
   */
  #bindRequired(
    type: Parameters<typeof this.binder.bind>[1],
    read: (state: ThermostatState) => CharacteristicValue | undefined,
    fallback: CharacteristicValue,
    options: {
      write?: (value: CharacteristicValue) => Promise<void>
      /** HAP's own initial value, which is not a Nest reading. */
      untouchedDefault?: CharacteristicValue
    } = {},
  ): void {
    let hasReading = false
    const isReported = (): boolean => (hasReading ||= read(this.state) !== undefined)
    const readShown = (): CharacteristicValue | undefined => read(this.#writeBaseState())
    const characteristic = this.binder.bind(
      this.#service,
      type,
      () => readShown() ?? this.#service.getCharacteristic(type).value ?? fallback,
      {
        isCurrent: () => (isReported() || readShown() !== undefined) && this.#isCurrent(),
        unavailable: this.noResponse,
        ...(options.write ? { write: options.write } : {}),
      },
    )

    const current = characteristic.value
    const isUntouched = options.untouchedDefault !== undefined && current === options.untouchedDefault
    if (current === null || current === undefined || isUntouched) {
      characteristic.updateValue(fallback)
    }
  }

  /**
   * Publish one setpoint characteristic within the range Nest accepts.
   *
   * HAP validates the characteristic's current value against new props, and a
   * setpoint that has not been reported yet still holds HAP's own default of
   * 0 °C — below Nest's floor. Worse: HomeKit polls `onGet`, and returning
   * `null` for Apple temperature characteristics logs a warning on every poll
   * (Cooling Threshold on heat-only units was the noisy case). So the reader
   * always returns an in-range number: Nest's value when known, otherwise the
   * last HAP value or Nest's floor. Before Nest has sent a value, that number is
   * a placeholder and a read answers "No Response", unless the setpoint is one
   * the current mode does not use.
   */
  #bindSetpoint(
    type: Parameters<typeof this.binder.bind>[1],
    read: (state: ThermostatState) => number | undefined,
    options: {
      write?: (value: CharacteristicValue) => Promise<void>
      /** Whether the current mode leaves this setpoint out, as heat does the cooling one. */
      isUnused?: () => boolean
    } = {},
  ): void {
    let hasReading = false
    const isReported = (): boolean => (hasReading ||= read(this.state) !== undefined)
    const characteristic = this.binder.bind(this.#service, type, () => {
      const value = read(this.#writeBaseState())
      if (value !== undefined) {
        return toPublishedSetpoint(value)
      }
      const current = this.#service.getCharacteristic(type).value
      return typeof current === 'number'
        && Number.isFinite(current)
        && current >= MIN_SETPOINT_C
        && current <= MAX_SETPOINT_C
        ? current
        : MIN_SETPOINT_C
    }, {
      isCurrent: () => (isReported() || options.isUnused?.() === true) && this.#isCurrent(),
      unavailable: this.noResponse,
      ...(options.write ? { write: options.write } : {}),
    })

    // Correct both bounds; only the floor used to be. `setProps` clamps a
    // cached value into the range itself, but it reports doing so, and Heating
    // Threshold arrives holding HAP's default of 0 °C on every fresh
    // thermostat, so pre-correcting is what keeps that off the log.
    //
    // Push only when the clamp actually moves the value. `updateValue` runs
    // before the props below and is validated against the ones still in force,
    // whose Heating Threshold ceiling is 25 °C, so re-sending an already-legal
    // 30 °C would push it down to 25 instead of leaving it alone.
    const cached = characteristic.value
    if (typeof cached === 'number') {
      const clamped = clampSetpoint(cached)
      if (clamped !== cached) {
        characteristic.updateValue(clamped)
      }
    }

    characteristic.setProps({
      minValue: MIN_SETPOINT_C,
      maxValue: MAX_SETPOINT_C,
      minStep: SETPOINT_STEP_C,
    })
  }

  /** Permissions for a control this plugin does not act on (display units). */
  #readOnlyPerms(): Perms[] {
    const { Perms: perms } = this.platform.api.hap
    return [perms.PAIRED_READ, perms.NOTIFY]
  }

  /** Which modes this thermostat's equipment can actually deliver. */
  #supportedTargetStates(): number[] {
    const { Characteristic } = this.platform
    const states = [Characteristic.TargetHeatingCoolingState.OFF]

    // Until Nest reports capabilities, offer the full set rather than freezing
    // on OFF-only (proto3 defaults look like canHeat=false / canCool=false).
    const capabilitiesKnown = this.state.canHeat !== undefined || this.state.canCool !== undefined
    if (!capabilitiesKnown) {
      return [
        Characteristic.TargetHeatingCoolingState.OFF,
        Characteristic.TargetHeatingCoolingState.HEAT,
        Characteristic.TargetHeatingCoolingState.COOL,
        Characteristic.TargetHeatingCoolingState.AUTO,
      ]
    }

    if (this.state.canHeat) {
      states.push(Characteristic.TargetHeatingCoolingState.HEAT)
    }
    if (this.state.canCool) {
      states.push(Characteristic.TargetHeatingCoolingState.COOL)
    }
    if (this.state.canHeat && this.state.canCool) {
      states.push(Characteristic.TargetHeatingCoolingState.AUTO)
    }

    // Degenerate all-false (empty capabilities message) — keep a usable set.
    return states.length > 1
      ? states
      : [
        Characteristic.TargetHeatingCoolingState.OFF,
        Characteristic.TargetHeatingCoolingState.HEAT,
        Characteristic.TargetHeatingCoolingState.COOL,
        Characteristic.TargetHeatingCoolingState.AUTO,
      ]
  }

  #currentHeatingCoolingState({ activity }: ThermostatState): CharacteristicValue | undefined {
    const { Characteristic } = this.platform
    const byActivity: Record<HvacActivity, number> = {
      idle: Characteristic.CurrentHeatingCoolingState.OFF,
      heating: Characteristic.CurrentHeatingCoolingState.HEAT,
      cooling: Characteristic.CurrentHeatingCoolingState.COOL,
    }

    return activity === undefined ? undefined : byActivity[activity]
  }

  #targetHeatingCoolingState({ mode }: ThermostatState): CharacteristicValue | undefined {
    const { Characteristic } = this.platform
    const byMode: Record<HvacMode, number> = {
      off: Characteristic.TargetHeatingCoolingState.OFF,
      heat: Characteristic.TargetHeatingCoolingState.HEAT,
      cool: Characteristic.TargetHeatingCoolingState.COOL,
      range: Characteristic.TargetHeatingCoolingState.AUTO,
    }

    return mode === undefined ? undefined : byMode[mode]
  }

  #modeFromHomeKit(value: CharacteristicValue): HvacMode {
    const { Characteristic } = this.platform
    switch (value) {
      case Characteristic.TargetHeatingCoolingState.OFF:
        return 'off'
      case Characteristic.TargetHeatingCoolingState.COOL:
        return 'cool'
      case Characteristic.TargetHeatingCoolingState.AUTO:
        return 'range'
      case Characteristic.TargetHeatingCoolingState.HEAT:
        return 'heat'
      default:
        // HAP validates against validValues before calling onSet, but
        // #supportedTargetStates mutates that set as capabilities arrive. Off is
        // the safe landing for a value delivered inside that window; heat was
        // the most consequential of the four.
        return 'off'
    }
  }

  /** Whether Nest has reported a mode, and one that does not use the range bounds. */
  #isSingleSetpointMode(): boolean {
    const { mode } = this.#writeBaseState()
    return mode !== undefined && mode !== 'range'
  }

  /**
   * The single setpoint HomeKit asks for.
   *
   * In range mode there are two, and the Home app drives them through the
   * threshold characteristics instead; the midpoint is reported here so the
   * required characteristic still holds something meaningful.
   */
  #targetTemperature(state: ThermostatState): number | undefined {
    if (state.mode === 'range') {
      return midpoint(state.targetTemperatureLowC, state.targetTemperatureHighC)
    }
    return state.targetTemperatureC
  }

  protected describeState(): string {
    const parts: string[] = []

    if (this.state.currentTemperatureC !== undefined) {
      parts.push(`${this.state.currentTemperatureC.toFixed(1)}\u00B0C`)
    }
    const target = this.#writeBaseState()
    if (target.mode !== undefined) {
      parts.push(`Mode ${target.mode}`)
    }
    if (this.state.activity !== undefined && this.state.activity !== 'idle') {
      const activity = this.state.activity
      parts.push(activity.charAt(0).toUpperCase() + activity.slice(1))
    }
    if (target.mode === 'range') {
      const { targetTemperatureLowC: low, targetTemperatureHighC: high } = target
      if (low !== undefined && high !== undefined) {
        parts.push(`Target ${low.toFixed(1)}\u2013${high.toFixed(1)}\u00B0C`)
      }
    } else if (target.targetTemperatureC !== undefined) {
      parts.push(`Target ${target.targetTemperatureC.toFixed(1)}\u00B0C`)
    }
    if (target.isEcoActive) {
      parts.push('Eco')
    }

    return parts.length > 0 ? parts.join(', ') : 'No readings yet'
  }
}
