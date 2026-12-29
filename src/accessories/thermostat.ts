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
  applySentWrite,
  clampSetpoint,
  formatThermostatUpdateLog,
  isSentWriteConfirmed,
  type ThermostatSetpointWrite,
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

type SetpointPatch = Partial<{
  mode: HvacMode
  targetTemperatureC: number
  targetTemperatureLowC: number
  targetTemperatureHighC: number
}>

/** HomeKit changes waiting to go out as one Nest write. */
interface QueuedSetpointWrite {
  patch: SetpointPatch
  /** One per `onSet` call merged into this write. */
  readonly settlers: Array<(failure: Error | undefined) => void>
}

export class ThermostatAccessory extends NestAccessory<ThermostatState> {
  #service!: Service
  #ecoService: Service | null = null
  /** Last Eco boolean Nest sent. Keeps a HomeKit read off `null`. */
  #lastEco: boolean | undefined = undefined
  /** Changes that arrived since the last write started. */
  #queuedWrite: QueuedSetpointWrite | null = null
  /** Serializes writes so each builds on the one before it. */
  #writeChain: Promise<void> = Promise.resolve()
  /** Last write Nest accepted but has not echoed through Observe yet. */
  #unconfirmedWrite: { readonly write: ThermostatSetpointWrite, readonly sentAtMs: number } | null = null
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
      () => this.state.currentTemperatureC,
      20,
      { untouchedDefault: 0 },
    )
    this.#bindRequired(
      Characteristic.CurrentHeatingCoolingState,
      () => this.#currentHeatingCoolingState(),
      Characteristic.CurrentHeatingCoolingState.OFF,
    )

    // OFF, not HEAT: the fallback is used before Nest reports a mode, and it
    // must be a member of every set #supportedTargetStates() can return. A
    // cool-only unit publishes [OFF, COOL], and HAP rejects (and warns about) a
    // value outside validValues.
    this.#bindRequired(
      Characteristic.TargetHeatingCoolingState,
      () => this.#targetHeatingCoolingState(),
      Characteristic.TargetHeatingCoolingState.OFF,
      {
        write: async (value) => {
          await this.#write({ mode: this.#modeFromHomeKit(value) })
        },
      },
    )

    this.#bindSetpoint(
      Characteristic.TargetTemperature,
      () => this.#targetTemperature(),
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
      () => this.#writeBaseState().targetTemperatureLowC,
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
      () => this.#writeBaseState().targetTemperatureHighC,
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
      () => this.state.displayUnit === 'F'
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
    return new Promise<void>((resolve, reject) => {
      const settle = (failure: Error | undefined): void => {
        if (failure) {
          reject(failure)
        } else {
          resolve()
        }
      }
      if (this.#queuedWrite) {
        this.#queuedWrite.patch = { ...this.#queuedWrite.patch, ...patch }
        this.#queuedWrite.settlers.push(settle)
        return
      }
      this.#queuedWrite = { patch: { ...patch }, settlers: [settle] }
      setImmediate(() => {
        this.#writeChain = this.#writeChain.then(() => this.#flushQueuedWrite())
      })
    })
  }

  async #flushQueuedWrite(): Promise<void> {
    const queued = this.#queuedWrite
    this.#queuedWrite = null
    if (!queued) {
      return
    }
    const failure = await this.#sendWrite(queued.patch)
    for (const settle of queued.settlers) {
      settle(failure)
    }
  }

  /** @returns The HAP error for HomeKit when the write failed; `undefined` otherwise. */
  async #sendWrite(patch: SetpointPatch): Promise<Error | undefined> {
    const { HAPStatus, HapStatusError } = this.platform.api.hap
    try {
      const base = this.#writeBaseState()
      // Nest takes the mode and the setpoints in one write. With no mode, or an
      // old one, a temperature change could start a system that someone has
      // switched off. A change that names the mode does not have that problem.
      if (patch.mode === undefined && (base.mode === undefined || !this.#isCurrent())) {
        throw new Error('the current mode is not known, so the temperature was not sent')
      }

      const write = await this.platform.applyThermostatWrite(this.deviceId, base, patch)
      if (!write) {
        this.log.warn(`${this.identity.name}: thermostat control is off, change ignored`)
        this.#revertHomeKitValues()
        return new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
      }
      this.log.info(`${this.identity.name}: ${formatThermostatUpdateLog(write)}`)
      this.#unconfirmedWrite = { write, sentAtMs: Date.now() }
      this.#startEchoTimer('change', () => { this.#unconfirmedWrite = null })
      if (write.clearEco) {
        this.#awaitEcoEcho(false)
      }
      this.#forgetSettledWrites()
      return undefined
    } catch (error) {
      this.log.warn(`${this.identity.name}: update failed: ${sanitizeError(error)}`)
      this.#revertHomeKitValues()

      // `HapStatusError` rather than the Nest error: rethrowing that would put a
      // stack trace in the Homebridge log through HAP's unhandled-error path,
      // and Nest's message is already logged above without the token in it.
      return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
  }

  override update(device: NestDevice): void {
    super.update(device)
    // Checked on every report, not only at the next write: a report after the
    // echo can be a change made in the Nest app, and it must not be masked.
    this.#forgetSettledWrites()
  }

  /**
   * Nest state with the last accepted, not yet echoed writes applied.
   *
   * HomeKit is shown this too. Nest can echo an earlier write after a later
   * one was accepted, and showing that echo bounces the Home app slider.
   */
  #writeBaseState(): ThermostatState {
    this.#forgetSettledWrites()
    const unconfirmed = this.#unconfirmedWrite
    const state = unconfirmed ? applySentWrite(this.state, unconfirmed.write) : this.state
    return this.#unconfirmedEco ? { ...state, isEcoActive: this.#unconfirmedEco.ecoOn } : state
  }

  #forgetSettledWrites(): void {
    const isExpired = (sentAtMs: number): boolean => Date.now() - sentAtMs > THERMOSTAT_WRITE_ECHO_MAX_MS

    const write = this.#unconfirmedWrite
    if (write && isSentWriteConfirmed(this.state, write.write)) {
      this.#unconfirmedWrite = null
      this.#stopEchoTimer('change')
    } else if (write && isExpired(write.sentAtMs)) {
      this.#unconfirmedWrite = null
    }

    const eco = this.#unconfirmedEco
    if (eco && eco.ecoOn === this.state.isEcoActive) {
      this.#unconfirmedEco = null
      this.#stopEchoTimer('Eco change')
    } else if (eco && isExpired(eco.sentAtMs)) {
      this.#unconfirmedEco = null
    }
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
   */
  #bindEcoSwitch(): void {
    const { Characteristic, Service: HapService } = this.platform
    if (!this.#ecoService) {
      const byId = (
        this.accessory as PlatformAccessory & {
          getServiceById?: (type: typeof HapService.Switch, subType: string) => Service | undefined
        }
      ).getServiceById?.(HapService.Switch, 'eco')
      this.#ecoService = byId
        ?? this.accessory.getService(HapService.Switch)
        ?? this.accessory.addService(HapService.Switch, 'Eco Mode', 'eco')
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
        // from before the restart.
        isCurrent: () => this.#isCurrent(),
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
    const { HAPStatus, HapStatusError } = this.platform.api.hap
    let sent: boolean
    try {
      sent = await this.platform.applyEcoWrite(this.deviceId, ecoOn)
    } catch (error) {
      this.log.warn(`${this.identity.name}: Eco update failed: ${sanitizeError(error)}`)
      this.#revertHomeKitValues()
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }

    if (!sent) {
      this.log.warn(`${this.identity.name}: thermostat control is off, Eco change ignored`)
      this.#revertHomeKitValues()
      throw new HapStatusError(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE)
    }
    this.log.info(`${this.identity.name}: Eco ${ecoOn ? 'on' : 'off'}`)
    this.#awaitEcoEcho(ecoOn)
  }

  #awaitEcoEcho(ecoOn: boolean): void {
    this.#unconfirmedEco = { ecoOn, sentAtMs: Date.now() }
    this.#startEchoTimer('Eco change', () => { this.#unconfirmedEco = null })
    this.#forgetSettledWrites()
  }

  /** Take back what HomeKit shows if Nest has not echoed the change in time. */
  #startEchoTimer(change: string, forget: () => void): void {
    this.#stopEchoTimer(change)
    const timer = setTimeout(() => {
      this.#echoTimers.delete(change)
      forget()
      this.log.warn(
        `${this.identity.name}: ${change} not confirmed in ${THERMOSTAT_WRITE_ECHO_MAX_MS / 1000}s, showing Nest state`,
      )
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
   * default or a value from before the restart. CurrentTemperature is the
   * exception on a new accessory, where HAP's untouched 0 °C is replaced with
   * the fallback and that is what a read gets.
   */
  #bindRequired(
    type: Parameters<typeof this.binder.bind>[1],
    read: () => CharacteristicValue | undefined,
    fallback: CharacteristicValue,
    options: {
      write?: (value: CharacteristicValue) => Promise<void>
      /** HAP's own initial value, which is not a Nest reading. */
      untouchedDefault?: CharacteristicValue
    } = {},
  ): void {
    let hasReading = false
    const readNest = (): CharacteristicValue | undefined => {
      const value = read()
      hasReading ||= value !== undefined
      return value
    }
    const characteristic = this.binder.bind(
      this.#service,
      type,
      () => readNest() ?? this.#service.getCharacteristic(type).value ?? fallback,
      {
        isCurrent: () => this.#isCurrent() && (readNest() !== undefined || hasReading),
        unavailable: this.noResponse,
        ...(options.write ? { write: options.write } : {}),
      },
    )

    const current = characteristic.value
    const isUntouched = options.untouchedDefault !== undefined && current === options.untouchedDefault
    if (current === null || current === undefined || isUntouched) {
      characteristic.updateValue(fallback)
      // The placeholder that a new accessory shows until its first reading.
      hasReading = isUntouched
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
    read: () => number | undefined,
    options: {
      write?: (value: CharacteristicValue) => Promise<void>
      /** Whether the current mode leaves this setpoint out, as heat does the cooling one. */
      isUnused?: () => boolean
    } = {},
  ): void {
    let hasReading = false
    const characteristic = this.binder.bind(this.#service, type, () => {
      const value = read()
      if (value !== undefined) {
        hasReading = true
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
      isCurrent: () => this.#isCurrent()
        && (hasReading || read() !== undefined || options.isUnused?.() === true),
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

  #currentHeatingCoolingState(): CharacteristicValue | undefined {
    const { Characteristic } = this.platform
    const byActivity: Record<HvacActivity, number> = {
      idle: Characteristic.CurrentHeatingCoolingState.OFF,
      heating: Characteristic.CurrentHeatingCoolingState.HEAT,
      cooling: Characteristic.CurrentHeatingCoolingState.COOL,
    }

    return this.state.activity === undefined ? undefined : byActivity[this.state.activity]
  }

  #targetHeatingCoolingState(): CharacteristicValue | undefined {
    const { Characteristic } = this.platform
    const byMode: Record<HvacMode, number> = {
      off: Characteristic.TargetHeatingCoolingState.OFF,
      heat: Characteristic.TargetHeatingCoolingState.HEAT,
      cool: Characteristic.TargetHeatingCoolingState.COOL,
      range: Characteristic.TargetHeatingCoolingState.AUTO,
    }

    const { mode } = this.#writeBaseState()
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
  #targetTemperature(): number | undefined {
    const state = this.#writeBaseState()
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
