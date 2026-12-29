/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Nest Temperature Sensor as a HomeKit temperature sensor.
 *
 * These are battery-only pucks that report through whichever thermostat they
 * are paired to, so their readings arrive on both transports and can lag by a
 * few minutes. That is the device, not the plugin.
 */

import type { Characteristic, CharacteristicValue, PlatformAccessory, Service } from 'homebridge'
import type { NestDevice, TemperatureSensorState } from '../types/device'
import type { Logger } from '../utils/logger'
import type { MyNestPlatform } from '../platform'
import { NestAccessory } from './base'

export class TemperatureSensorAccessory extends NestAccessory<TemperatureSensorState> {
  #service!: Service
  #battery!: Service

  constructor(
    platform: MyNestPlatform,
    accessory: PlatformAccessory,
    device: Extract<NestDevice, { identity: { kind: 'temperature_sensor' } }>,
    log: Logger,
  ) {
    super(platform, accessory, device, log)
    this.bindCharacteristics()
    this.binder.refresh()
  }

  protected bindCharacteristics(): void {
    const { Characteristic, Service: HapService } = this.platform

    this.#service = this.resolveService(HapService.TemperatureSensor)
    this.#service.setCharacteristic(Characteristic.Name, this.identity.name)
    // No temperature yet is not a live 0 °C. HAP's default for this
    // characteristic is 0, and 0 is inside the legal range, so the fault and
    // the failed read are what tell Home the number is not a reading. A later
    // real 0 °C clears both.
    this.binder.bind(this.#service, Characteristic.StatusFault, () => (
      this.#isTemperatureCurrent()
        ? Characteristic.StatusFault.NO_FAULT
        : Characteristic.StatusFault.GENERAL_FAULT
    ))

    this.binder.bind(
      this.#service,
      Characteristic.CurrentTemperature,
      () => this.state.temperatureC,
      { isCurrent: () => this.#isTemperatureCurrent(), unavailable: this.noResponse },
    )

    // A separate battery service is what makes the level visible in the Home
    // app; StatusLowBattery on the sensor alone only ever shows a warning.
    this.#battery = this.resolveService(HapService.Battery)
    this.#battery.setCharacteristic(Characteristic.Name, `${this.identity.name} Battery`)
    this.#battery.setCharacteristic(
      Characteristic.ChargingState,
      Characteristic.ChargingState.NOT_CHARGEABLE,
    )
    this.binder.bind(
      this.#battery,
      Characteristic.StatusLowBattery,
      () => this.#toLowBatteryValue(),
      { unavailable: this.noResponse },
    )
    // One from an earlier run can be in the cache, and until it is bound it
    // refuses every read. Nest may never report a value for it.
    if (this.state.batteryLevel === undefined) {
      this.#removeCharacteristic(this.#battery, Characteristic.BatteryLevel)
    }
    if (this.state.isBatteryLow === undefined) {
      this.#removeCharacteristic(this.#service, Characteristic.StatusLowBattery)
    }
    this.#bindBattery()
  }

  #removeCharacteristic(service: Service, type: typeof Characteristic.BatteryLevel): void {
    if (service.testCharacteristic(type)) {
      service.removeCharacteristic(service.getCharacteristic(type))
    }
  }

  protected onServicesMayChange(): void {
    this.#bindBattery()
  }

  /**
   * Publish what Nest has said about the battery, once it has said it.
   *
   * HAP's defaults are 0 % and "normal", and neither is a reading. Both
   * characteristics are optional, so they are left out until there is one.
   */
  #bindBattery(): void {
    const { Characteristic } = this.platform
    if (this.state.batteryLevel !== undefined) {
      this.binder.bind(this.#battery, Characteristic.BatteryLevel, () => this.state.batteryLevel)
    }
    if (this.state.isBatteryLow !== undefined) {
      this.binder.bind(this.#service, Characteristic.StatusLowBattery, () => this.#toLowBatteryValue())
    }
  }

  #isTemperatureCurrent(): boolean {
    return this.state.temperatureC !== undefined && this.isReadingCurrent(this.state.readingSource)
  }

  #toLowBatteryValue(): CharacteristicValue | undefined {
    return this.toLowBatteryValue(this.state.isBatteryLow)
  }

  protected describeState(): string {
    const parts: string[] = []

    if (this.state.temperatureC !== undefined) {
      parts.push(`${this.state.temperatureC.toFixed(1)}\u00B0C`)
    }
    if (this.state.batteryLevel !== undefined) {
      parts.push(`Battery ${Math.round(this.state.batteryLevel)}%`)
    }
    if (this.state.isBatteryLow) {
      parts.push('Battery low')
    }

    return parts.length > 0 ? parts.join(', ') : 'No readings yet'
  }
}
