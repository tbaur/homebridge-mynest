/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The Nest Temperature Sensor accessory.
 */

import type { PlatformAccessory } from 'homebridge'
import { TemperatureSensorAccessory } from '../../../src/accessories/temperature-sensor'
import type { DeviceOfKind, TemperatureSensorState } from '../../../src/types/device'
import {
  Characteristic,
  Service,
  createAccessory,
  createPlatformStub,
  readValue,
} from '../../helpers/hap'
import { createRecordingLogger } from '../../helpers/logger'

function build(state: TemperatureSensorState, restoreCache?: (accessory: PlatformAccessory) => void) {
  const platform = createPlatformStub()
  const accessory = createAccessory('Study Sensor')
  restoreCache?.(accessory)
  const log = createRecordingLogger()

  const device: DeviceOfKind<'temperature_sensor'> = {
    identity: {
      id: 'SENSOR01',
      kind: 'temperature_sensor',
      name: 'Study Sensor',
      sources: { observe: true, rest: true },
      model: 'KR1',
      serialNumber: 'SENSOR01',
    },
    state,
  }

  const handler = new TemperatureSensorAccessory(platform, accessory, device, log)
  const read = (serviceType: unknown, type: unknown): unknown =>
    readValue(accessory, serviceType, type)
  /** What a HomeKit read gets, which is not always the stored value. */
  const request = (serviceType: unknown, type: unknown): Promise<unknown> => accessory
    .getService(serviceType as never)!
    .getCharacteristic(type as never)
    .handleGetRequest()

  return { handler, accessory, log, read, request, device, platform }
}

describe('TemperatureSensorAccessory', () => {
  it('publishes the temperature', () => {
    const { read } = build({ temperatureC: 18.2, batteryLevel: 80, isBatteryLow: false })

    // HomeKit quantises to 0.1 °C, so the fixture sits on that grid; a Nest
    // reading with more precision arrives rounded, which is HAP's business.
    expect(read(Service.TemperatureSensor, Characteristic.CurrentTemperature))
      .toBeCloseTo(18.2, 5)
  })

  it('publishes a battery service so the level is visible in the Home app', () => {
    const { read } = build({ temperatureC: 18, batteryLevel: 80, isBatteryLow: false })

    expect(read(Service.Battery, Characteristic.BatteryLevel)).toBe(80)
    expect(read(Service.Battery, Characteristic.StatusLowBattery))
      .toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL)
  })

  it('reports the cell as not chargeable, which it is not', () => {
    const { read } = build({ temperatureC: 18 })

    expect(read(Service.Battery, Characteristic.ChargingState))
      .toBe(Characteristic.ChargingState.NOT_CHARGEABLE)
  })

  it('warns on both services when the battery is low', () => {
    const { read } = build({ temperatureC: 18, batteryLevel: 12, isBatteryLow: true })

    expect(read(Service.TemperatureSensor, Characteristic.StatusLowBattery))
      .toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW)
    expect(read(Service.Battery, Characteristic.StatusLowBattery))
      .toBe(Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW)
  })

  it('pushes a new reading into HomeKit', () => {
    const { handler, read, device } = build({ temperatureC: 18 })

    handler.update({ ...device, state: { temperatureC: 21.5, batteryLevel: 60 } })

    expect(read(Service.TemperatureSensor, Characteristic.CurrentTemperature)).toBe(21.5)
    expect(read(Service.Battery, Characteristic.BatteryLevel)).toBe(60)
  })

  it('keeps the last reading when the sensor goes quiet', () => {
    const { handler, read, device } = build({ temperatureC: 18 })

    handler.update({ ...device, state: {} })

    expect(read(Service.TemperatureSensor, Characteristic.CurrentTemperature)).toBe(18)
    expect(read(Service.TemperatureSensor, Characteristic.StatusFault))
      .toBe(Characteristic.StatusFault.GENERAL_FAULT)
  })

  it('faults the sensor and answers No Response until Nest reports a temperature', async () => {
    const { read, request } = build({})

    expect(read(Service.TemperatureSensor, Characteristic.StatusFault))
      .toBe(Characteristic.StatusFault.GENERAL_FAULT)
    await expect(request(Service.TemperatureSensor, Characteristic.CurrentTemperature))
      .rejects.toBe(-70402)
  })

  it('faults the sensor and answers No Response while its feed is down', async () => {
    const { request, platform } = build({
      temperatureC: 18, batteryLevel: 80, isBatteryLow: false, readingSource: 'rest',
    })
    jest.mocked(platform.isFeedLive).mockImplementation((feed) => feed !== 'rest')

    await expect(request(Service.TemperatureSensor, Characteristic.CurrentTemperature))
      .rejects.toBe(-70402)
    await expect(request(Service.TemperatureSensor, Characteristic.StatusFault))
      .resolves.toBe(Characteristic.StatusFault.GENERAL_FAULT)
  })

  it('does not report an empty or a healthy battery that Nest never mentioned', async () => {
    const { accessory, request } = build({ temperatureC: 18 })
    const battery = accessory.getService(Service.Battery as never)!

    expect(battery.testCharacteristic(Characteristic.BatteryLevel as never)).toBe(false)
    await expect(request(Service.Battery, Characteristic.StatusLowBattery)).rejects.toBe(-70402)
    expect(accessory.getService(Service.TemperatureSensor as never)!
      .testCharacteristic(Characteristic.StatusLowBattery as never)).toBe(false)
  })

  describe('battery values from an earlier run', () => {
    const cached = (accessory: PlatformAccessory): void => {
      accessory.addService(Service.TemperatureSensor as never)
        .getCharacteristic(Characteristic.StatusLowBattery as never).updateValue(0)
      accessory.addService(Service.Battery as never)
        .getCharacteristic(Characteristic.BatteryLevel as never).updateValue(0)
    }

    it('are taken off when Nest reports none, because they would fail every read', () => {
      const { accessory, handler, device, read } = build({ temperatureC: 18 }, cached)
      const battery = accessory.getService(Service.Battery as never)!
      const sensor = accessory.getService(Service.TemperatureSensor as never)!

      expect(battery.testCharacteristic(Characteristic.BatteryLevel as never)).toBe(false)
      expect(sensor.testCharacteristic(Characteristic.StatusLowBattery as never)).toBe(false)

      handler.update({ ...device, state: { temperatureC: 18, batteryLevel: 60, isBatteryLow: false } })
      expect(read(Service.Battery, Characteristic.BatteryLevel)).toBe(60)
      handler.update({ ...device, state: { temperatureC: 18 } })
      expect(battery.testCharacteristic(Characteristic.BatteryLevel as never)).toBe(true)
    })

    it('stay when Nest reports them', () => {
      const { accessory, read } = build({ temperatureC: 18, batteryLevel: 60, isBatteryLow: false }, cached)

      expect(read(Service.Battery, Characteristic.BatteryLevel)).toBe(60)
      expect(accessory.getService(Service.TemperatureSensor as never)!
        .testCharacteristic(Characteristic.StatusLowBattery as never)).toBe(true)
    })
  })

  it('publishes a real 0 °C without a fault', () => {
    const { read } = build({ temperatureC: 0 })

    expect(read(Service.TemperatureSensor, Characteristic.CurrentTemperature)).toBe(0)
    expect(read(Service.TemperatureSensor, Characteristic.StatusFault))
      .toBe(Characteristic.StatusFault.NO_FAULT)
  })

  it('summarises its state, once on arrival and again on a change', () => {
    const { handler, log, device } = build({ temperatureC: 18 })

    handler.update({ ...device, state: { temperatureC: 18, batteryLevel: 60 } })
    expect(log.infos.join('\n')).toContain('18.0')

    log.infos.length = 0
    handler.update({ ...device, state: { temperatureC: 18, batteryLevel: 60 } })
    expect(log.infos).toEqual([])
    expect(log.debugs.join('\n')).toContain('18.0')

    handler.update({ ...device, state: { temperatureC: 21.5, batteryLevel: 60 } })
    expect(log.infos.join('\n')).toContain('21.5')
    expect(log.infos.join('\n')).toContain('Battery 60%')
  })
})
