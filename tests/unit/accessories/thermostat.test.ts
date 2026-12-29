/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The thermostat accessory, against the real HAP implementation.
 */

import type { Characteristic as HapCharacteristic, PlatformAccessory } from 'homebridge'
import { ThermostatAccessory } from '../../../src/accessories/thermostat'
import { buildThermostatSetpointWrite, type ThermostatSetpointWrite } from '../../../src/api/thermostat-write'
import { THERMOSTAT_WRITE_ECHO_MAX_MS } from '../../../src/settings'
import type { DeviceOfKind } from '../../../src/types/device'
import type { ThermostatState } from '../../../src/types/device'
import { Characteristic, Service, createAccessory, createPlatformStub } from '../../helpers/hap'
import { createRecordingLogger } from '../../helpers/logger'

/**
 * Record HAP's own complaints about a characteristic into `sink`.
 *
 * Debug-level ones are dropped: `setProps` corrects an out-of-range cached
 * value on purpose and reports it at debug for exactly that reason, so it is
 * the warn and error entries that mean the plugin pushed something illegal.
 */
function captureWarnings(characteristic: HapCharacteristic, sink: string[]): void {
  characteristic.on('characteristic-warning', (type, message) => {
    if (String(type) !== 'debug-message') {
      sink.push(message)
    }
  })
}

/**
 * @param restoreCache Runs before the accessory is published, so a test can set
 *   up the Thermostat service the way Homebridge's cache hands one back after a
 *   restart — and watch what binding then does to it.
 */
function build(
  state: ThermostatState,
  restoreCache?: (accessory: PlatformAccessory) => void,
  sources = { observe: true, rest: false },
) {
  const platform = createPlatformStub()
  const accessory = createAccessory('Zone One Thermostat')
  const log = createRecordingLogger()

  restoreCache?.(accessory)

  const device: DeviceOfKind<'thermostat'> = {
    identity: {
      id: 'THERM01',
      kind: 'thermostat',
      name: 'Zone One Thermostat',
      sources,
      model: 'Nest Thermostat E',
      serialNumber: 'THERM01',
      firmwareVersion: '6.3-5',
    },
    state,
  }

  const handler = new ThermostatAccessory(platform, accessory, device, log)
  const service = accessory.getService(Service.Thermostat as never)!

  const read = (type: typeof Characteristic.CurrentTemperature): unknown =>
    service.getCharacteristic(type as never).value

  return { handler, accessory, service, platform, log, read, device }
}

const heating: ThermostatState = {
  currentTemperatureC: 19.5,
  mode: 'heat',
  activity: 'heating',
  targetTemperatureC: 21,
  canHeat: true,
  canCool: false,
  displayUnit: 'C',
}

describe('ThermostatAccessory', () => {
  it('publishes the current and target temperatures', () => {
    const { read } = build(heating)

    expect(read(Characteristic.CurrentTemperature)).toBe(19.5)
    expect(read(Characteristic.TargetTemperature)).toBe(21)
  })

  // A reading is not a setpoint. Constraining CurrentTemperature to the
  // setpoint range clamped an unheated room up to the floor and rounded every
  // reading to the nearest half degree.
  // `toBeCloseTo` because HAP quantizes with
  // `step * Math.round((value - minValue) / step) + minValue`, which carries
  // floating-point noise well below a millidegree.
  it('reports a sub-zero reading without clamping it', () => {
    expect(build({ ...heating, currentTemperatureC: -3.4 }).read(Characteristic.CurrentTemperature))
      .toBeCloseTo(-3.4, 5)
  })

  it('keeps tenth-of-a-degree precision on the reading', () => {
    expect(build({ ...heating, currentTemperatureC: 19.7 }).read(Characteristic.CurrentTemperature))
      .toBeCloseTo(19.7, 5)
  })

  it('falls back to a mode the equipment actually supports', () => {
    // The fallback is used before Nest reports a mode, and HAP rejects any
    // value outside validValues. A cool-only unit publishes [OFF, COOL], so a
    // HEAT fallback would be refused and warn on every push.
    const { read, service } = build({
      currentTemperatureC: 22,
      canHeat: false,
      canCool: true,
    })

    const target = read(Characteristic.TargetHeatingCoolingState)
    const validValues = service
      .getCharacteristic(Characteristic.TargetHeatingCoolingState as never)
      .props.validValues

    expect(target).toBe(Characteristic.TargetHeatingCoolingState.OFF)
    expect(validValues).toContain(target)
  })

  it('reports what the equipment is doing', () => {
    expect(build(heating).read(Characteristic.CurrentHeatingCoolingState))
      .toBe(Characteristic.CurrentHeatingCoolingState.HEAT)

    expect(build({ ...heating, activity: 'cooling' }).read(Characteristic.CurrentHeatingCoolingState))
      .toBe(Characteristic.CurrentHeatingCoolingState.COOL)

    expect(build({ ...heating, activity: 'idle' }).read(Characteristic.CurrentHeatingCoolingState))
      .toBe(Characteristic.CurrentHeatingCoolingState.OFF)
  })

  it('maps every Nest mode onto its HomeKit equivalent', () => {
    const cases = [
      ['off', Characteristic.TargetHeatingCoolingState.OFF],
      ['heat', Characteristic.TargetHeatingCoolingState.HEAT],
      ['cool', Characteristic.TargetHeatingCoolingState.COOL],
      ['range', Characteristic.TargetHeatingCoolingState.AUTO],
    ] as const

    for (const [mode, expected] of cases) {
      const { read } = build({ ...heating, mode, canHeat: true, canCool: true })
      expect(read(Characteristic.TargetHeatingCoolingState)).toBe(expected)
    }
  })

  it('offers only the modes the equipment supports', () => {
    // A heat-only thermostat offering "Cool" produces a control that cannot
    // work. Nest reports the capability by omitting it, so this is the visible
    // consequence of reading proto3 absence correctly.
    const { service } = build(heating)
    const valid = service.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.validValues

    expect(valid).toEqual([
      Characteristic.TargetHeatingCoolingState.OFF,
      Characteristic.TargetHeatingCoolingState.HEAT,
    ])
  })

  it('offers auto only when the equipment can both heat and cool', () => {
    const { service } = build({ ...heating, canHeat: true, canCool: true })
    const valid = service.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.validValues

    expect(valid).toContain(Characteristic.TargetHeatingCoolingState.AUTO)
  })

  it('publishes both bounds in range mode', () => {
    const { read } = build({
      ...heating,
      mode: 'range',
      canCool: true,
      targetTemperatureC: undefined,
      targetTemperatureLowC: 18,
      targetTemperatureHighC: 24,
    })

    expect(read(Characteristic.HeatingThresholdTemperature)).toBe(18)
    expect(read(Characteristic.CoolingThresholdTemperature)).toBe(24)
    // HomeKit still requires a single target; the midpoint is the meaningful
    // answer when Nest is regulating to a band.
    expect(read(Characteristic.TargetTemperature)).toBe(21)
  })

  it('never returns null from cooling-threshold onGet on a heat-only unit', async () => {
    // HomeKit polls onGet; null for Apple temperature characteristics spam the
    // log ("characteristic was supplied illegal value: null").
    const { service } = build(heating)
    const value = await service
      .getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .handleGetRequest()

    expect(value).toEqual(expect.any(Number))
    expect(value).not.toBeNull()
  })

  it('never lists null for a required characteristic before Nest reports', async () => {
    // A null value in the accessory list makes Home hide the room tile even
    // when Favorites / Home View are on. HAP replaces a failed read with the
    // characteristic default there, so a failed read does not cause that.
    const { service } = build({})
    const required = [
      Characteristic.CurrentTemperature,
      Characteristic.CurrentHeatingCoolingState,
      Characteristic.TargetHeatingCoolingState,
      Characteristic.TargetTemperature,
      Characteristic.TemperatureDisplayUnits,
    ] as const

    for (const [index, type] of required.entries()) {
      const characteristic = service.getCharacteristic(type)
      characteristic.iid = index + 1
      const listed = await characteristic.toHAP(undefined as never, true)
      expect(listed.value).not.toBeNull()
      expect(listed.value).not.toBeUndefined()
    }
  })

  it.each([
    ['mode', Characteristic.TargetHeatingCoolingState],
    ['activity', Characteristic.CurrentHeatingCoolingState],
    ['target temperature', Characteristic.TargetTemperature],
    ['heating threshold', Characteristic.HeatingThresholdTemperature],
    ['cooling threshold', Characteristic.CoolingThresholdTemperature],
  ])('answers No Response for the %s until Nest reports it', async (_label, type) => {
    // Off and 9 °C are placeholders, not something the thermostat said.
    const { service, handler, device } = build({ currentTemperatureC: 19 })
    const characteristic = service.getCharacteristic(type as never)

    await expect(characteristic.handleGetRequest()).rejects.toBe(-70402)

    handler.update({
      ...device,
      state: { ...heating, targetTemperatureLowC: 21, targetTemperatureHighC: 26 },
    })
    await expect(characteristic.handleGetRequest()).resolves.toEqual(expect.any(Number))
  })

  it('answers No Response for a temperature restored from before the restart', async () => {
    const { service, handler, device } = build({}, (accessory) => {
      accessory.addService(Service.Thermostat as never)
        .getCharacteristic(Characteristic.CurrentTemperature as never).value = 23.4
    })
    const current = service.getCharacteristic(Characteristic.CurrentTemperature)

    await expect(current.handleGetRequest()).rejects.toBe(-70402)

    handler.update({ ...device, state: heating })
    await expect(current.handleGetRequest()).resolves.toBe(19.5)
  })

  describe('when the readings are no longer current', () => {
    const readable = [
      Characteristic.CurrentTemperature,
      Characteristic.CurrentHeatingCoolingState,
      Characteristic.TargetHeatingCoolingState,
      Characteristic.TargetTemperature,
      Characteristic.HeatingThresholdTemperature,
      Characteristic.CoolingThresholdTemperature,
      Characteristic.CurrentRelativeHumidity,
    ] as const
    const full: ThermostatState = {
      ...heating,
      canCool: true,
      currentHumidity: 40,
      targetTemperatureLowC: 21,
      targetTemperatureHighC: 26,
      isEcoActive: false,
    }

    it('answers No Response while the feed is down, and recovers with it', async () => {
      const { service, accessory, platform } = build(full)
      const characteristics = [
        ...readable.map((type) => service.getCharacteristic(type)),
        accessory.getService(Service.Switch as never)!.getCharacteristic(Characteristic.On),
      ]
      const isFeedLive = jest.mocked(platform.isFeedLive)

      isFeedLive.mockReturnValue(false)
      for (const characteristic of characteristics) {
        await expect(characteristic.handleGetRequest()).rejects.toBe(-70402)
      }

      isFeedLive.mockReturnValue(true)
      for (const characteristic of characteristics) {
        await expect(characteristic.handleGetRequest()).resolves.not.toBeNull()
      }
    })

    it('answers No Response once Nest stops reporting the thermostat', async () => {
      const { service, handler } = build(full)

      handler.markUnreported()

      await expect(service.getCharacteristic(Characteristic.CurrentTemperature).handleGetRequest())
        .rejects.toBe(-70402)
    })

    it('answers No Response for Eco while only REST is up, which never carries it', async () => {
      const { accessory, service, platform, handler, device } = build(full)
      const eco = accessory.getService(Service.Switch as never)!.getCharacteristic(Characteristic.On)
      jest.mocked(platform.isFeedLive).mockImplementation((source) => source === 'rest')

      handler.update({ ...device, state: { ...full, isEcoActive: undefined, readingSource: 'rest' } })

      await expect(service.getCharacteristic(Characteristic.CurrentTemperature).handleGetRequest())
        .resolves.toBe(19.5)
      await expect(eco.handleGetRequest()).rejects.toBe(-70402)
    })

    it('refuses a change that would send an old mode or setpoint, and still sends Off', async () => {
      // Nest takes the mode and the setpoints in one write. A thermostat that
      // was switched off in the Nest app would be switched back on, and a
      // setpoint that was changed there would be changed back.
      const { service, platform, log } = build(full)
      const spy = jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue({
        resourceId: 'DEVICE_THERM01',
        mode: 'off',
        targetTemperatureHeatC: 21,
        targetTemperatureCoolC: 26,
        standbyMode: 'heat',
        clearEco: false,
      })
      jest.mocked(platform.isFeedLive).mockReturnValue(false)

      await expect(service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(24))
        .rejects.toBe(-70402)
      await expect(service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)).rejects.toBe(-70402)
      expect(spy).not.toHaveBeenCalled()
      expect(log.warns.join('\n')).toMatch(/current mode is not known/)
      expect(log.warns.join('\n')).toMatch(/current setpoints are not known/)

      await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .handleSetRequest(Characteristic.TargetHeatingCoolingState.OFF)
      expect(spy).toHaveBeenCalledWith('THERM01', expect.anything(), { mode: 'off' }, expect.any(Number))
    })
  })

  it('does not switch the heat on for a temperature change before Nest reports the mode', async () => {
    const { service, platform } = build({ currentTemperatureC: 19 })
    const spy = jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue(null)

    await expect(service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(24))
      .rejects.toBe(-70402)

    expect(spy).not.toHaveBeenCalled()
  })

  describe('before Nest has sent the setpoints', () => {
    it('does not switch the heat on at a made-up temperature, and still sends Off', async () => {
      const { service, platform } = build({ currentTemperatureC: 19, canHeat: true })
      const spy = jest.spyOn(platform, 'applyThermostatWrite')
        .mockImplementation((deviceId, readState, patch) => Promise.resolve(
          buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch),
        ))
      const mode = service.getCharacteristic(Characteristic.TargetHeatingCoolingState)

      await expect(mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)).rejects.toBe(-70402)
      expect(spy).not.toHaveBeenCalled()

      await mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.OFF)
      expect(spy).toHaveBeenCalledTimes(1)
      // The numbers that went out with Off are not a reading, nor a base for Heat.
      await expect(service.getCharacteristic(Characteristic.TargetTemperature).handleGetRequest())
        .rejects.toBe(-70402)
      await expect(mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)).rejects.toBe(-70402)
      expect(spy).toHaveBeenCalledTimes(1)
    })

    it('does not present a change as a reading once Nest failed to confirm it', async () => {
      jest.useFakeTimers({ now: 0 })
      try {
        const { service, platform } = build({ currentTemperatureC: 19 })
        jest.spyOn(platform, 'applyThermostatWrite').mockImplementation((deviceId, readState, patch) => Promise.resolve(
          buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch),
        ))
        const mode = service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        const pending = mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.OFF)
        await jest.advanceTimersByTimeAsync(1)
        await pending
        await expect(mode.handleGetRequest()).resolves.toBe(Characteristic.TargetHeatingCoolingState.OFF)

        await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

        await expect(mode.handleGetRequest()).rejects.toBe(-70402)
      } finally {
        jest.useRealTimers()
      }
    })
  })

  it('constrains setpoints to the range Nest accepts', () => {
    const { service } = build(heating)
    const { minValue, maxValue, minStep } = service
      .getCharacteristic(Characteristic.TargetTemperature).props

    expect(minValue).toBe(9)
    // Nest's own 90 °F ceiling is 32.222 °C, which HAP quantizes onto the step
    // grid as 32.0 before range-checking it, so 32 contains every setpoint Nest
    // can report. Going higher would only let the Home app offer a setpoint
    // above Nest's limit.
    expect(maxValue).toBe(32)
    expect(minStep).toBe(0.5)
  })

  describe('publishing a setpoint', () => {
    // HAP validates every value against the characteristic's props, so a raw
    // Nest reading outside them is corrected and complained about on every
    // single push and poll. The write path has always clamped; the publish path
    // is what was missing, and matching HAP's own arithmetic here is also what
    // keeps `onGet`, plugin state, and HomeKit's cache on one number.

    /** Watch a setpoint characteristic from before the accessory publishes. */
    const watch = (
      type: typeof Characteristic.TargetTemperature,
      warnings: string[],
    ) => (accessory: PlatformAccessory) => {
      captureWarnings(
        accessory.addService(Service.Thermostat as never).getCharacteristic(type as never),
        warnings,
      )
    }

    it('publishes Nest\'s 90 °F cooling ceiling within the props it declared', () => {
      // 90 °F is 32.222 °C, which HAP quantizes to 32.0 before range-checking,
      // so it lands inside the declared ceiling without any headroom above 32.
      const warnings: string[] = []
      const { service } = build({
        currentTemperatureC: 30,
        mode: 'cool',
        activity: 'cooling',
        targetTemperatureC: 32.222,
        canHeat: false,
        canCool: true,
        displayUnit: 'F',
      }, watch(Characteristic.TargetTemperature, warnings))

      const characteristic = service.getCharacteristic(Characteristic.TargetTemperature)
      expect(characteristic.value).toBeLessThanOrEqual(characteristic.props.maxValue!)
      expect(characteristic.value).toBeGreaterThanOrEqual(32)
      expect(warnings).toEqual([])
    })

    it('quantizes a Fahrenheit thermostat\'s setpoint onto the half-degree grid', () => {
      // Nest stores 72 °F as 22.222 °C. Publishing that leaves the plugin
      // believing it pushed 22.222 while HomeKit holds 22.
      const { read } = build({ ...heating, targetTemperatureC: 22.222 })

      expect(read(Characteristic.TargetTemperature)).toBe(22)
    })

    it('clamps a setpoint below Nest\'s floor without HAP objecting', () => {
      const warnings: string[] = []
      const { read } = build(
        { ...heating, targetTemperatureC: 4 },
        watch(Characteristic.TargetTemperature, warnings),
      )

      expect(read(Characteristic.TargetTemperature)).toBe(9)
      expect(warnings).toEqual([])
    })

    it('answers a HomeKit poll for an out-of-range setpoint without objecting', async () => {
      // HomeKit polls onGet, and HAP validates the answer the same way it
      // validates a push — so an unclamped reader complains on every poll, not
      // just once.
      const warnings: string[] = []
      const { service } = build(
        { ...heating, targetTemperatureC: 4 },
        watch(Characteristic.TargetTemperature, warnings),
      )

      await expect(
        service.getCharacteristic(Characteristic.TargetTemperature).handleGetRequest(),
      ).resolves.toBe(9)
      expect(warnings).toEqual([])
    })

    it('publishes both range bounds on the grid', () => {
      const { read } = build({
        ...heating,
        mode: 'range',
        canCool: true,
        targetTemperatureC: undefined,
        targetTemperatureLowC: 18.888,
        targetTemperatureHighC: 32.222,
      })

      expect(read(Characteristic.HeatingThresholdTemperature)).toBe(19)
      expect(read(Characteristic.CoolingThresholdTemperature)).toBe(32)
    })
  })

  describe('a setpoint restored from the Homebridge cache', () => {
    // `Characteristic.deserialize` assigns `value` directly, with no
    // validation, so a restored accessory really can hold a setpoint outside
    // every prop range now in force. Seeding through `updateValue` would
    // validate against HAP's defaults and correct the thing under test.
    //
    // State is empty in both cases so the reader has no Nest value and falls
    // back to what binding left on the characteristic.
    const restore = (
      type: typeof Characteristic.TargetTemperature,
      value: number,
      warnings: string[],
    ) => (accessory: PlatformAccessory) => {
      const characteristic = accessory
        .addService(Service.Thermostat as never)
        .getCharacteristic(type as never)
      characteristic.value = value
      captureWarnings(characteristic, warnings)
    }

    it('is brought inside the range when it sits above the ceiling', () => {
      const warnings: string[] = []
      const { service } = build(
        {},
        restore(Characteristic.CoolingThresholdTemperature, 34, warnings),
      )

      expect(service.getCharacteristic(Characteristic.CoolingThresholdTemperature).value)
        .toBe(32)
      expect(warnings).toEqual([])
    })

    it('is brought inside the range when it sits below the floor', () => {
      // Heating Threshold is the one that actually arrives out of range: HAP
      // defaults it to 0 °C, below Nest's floor.
      const warnings: string[] = []
      const { service } = build(
        {},
        restore(Characteristic.HeatingThresholdTemperature, -40, warnings),
      )

      expect(service.getCharacteristic(Characteristic.HeatingThresholdTemperature).value)
        .toBe(9)
      expect(warnings).toEqual([])
    })
  })

  it('reports the unit the device itself displays', () => {
    expect(build({ ...heating, displayUnit: 'F' }).read(Characteristic.TemperatureDisplayUnits))
      .toBe(Characteristic.TemperatureDisplayUnits.FAHRENHEIT)
    expect(build(heating).read(Characteristic.TemperatureDisplayUnits))
      .toBe(Characteristic.TemperatureDisplayUnits.CELSIUS)
  })

  it('does not offer to change the display unit, which it cannot do', () => {
    const { service } = build(heating)
    const perms = service.getCharacteristic(Characteristic.TemperatureDisplayUnits).props.perms

    expect(perms).not.toContain('pw')
  })

  it('publishes humidity only when the thermostat measures it', () => {
    const withHumidity = build({ ...heating, currentHumidity: 44 })
    expect(withHumidity.read(Characteristic.CurrentRelativeHumidity)).toBe(44)
  })

  it('binds humidity when it arrives after the first publish', () => {
    const { handler, read, device } = build(heating)

    handler.update({ ...device, state: { ...heating, currentHumidity: 41 } })

    expect(read(Characteristic.CurrentRelativeHumidity)).toBe(41)
  })

  it('narrows target modes when equipment capabilities arrive later', () => {
    const { handler, service, device } = build({
      ...heating,
      canHeat: undefined,
      canCool: undefined,
    })

    expect(service.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.validValues)
      .toContain(Characteristic.TargetHeatingCoolingState.AUTO)

    handler.update({ ...device, state: { ...heating, canHeat: true, canCool: false } })

    expect(service.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.validValues)
      .toEqual([
        Characteristic.TargetHeatingCoolingState.OFF,
        Characteristic.TargetHeatingCoolingState.HEAT,
      ])
  })

  it('pushes new readings into HomeKit as they arrive', () => {
    const { handler, read, device } = build(heating)

    handler.update({
      ...device,
      state: { ...heating, currentTemperatureC: 22.5, targetTemperatureC: 23, activity: 'idle' },
    })

    expect(read(Characteristic.CurrentTemperature)).toBe(22.5)
    expect(read(Characteristic.TargetTemperature)).toBe(23)
    expect(read(Characteristic.CurrentHeatingCoolingState))
      .toBe(Characteristic.CurrentHeatingCoolingState.OFF)
  })

  it('keeps the last reading when Nest stops reporting one', () => {
    const { handler, read, device } = build(heating)

    handler.update({ ...device, state: { ...heating, currentTemperatureC: undefined } })

    expect(read(Characteristic.CurrentTemperature)).toBe(19.5)
  })

  it('answers No Response, not a made-up temperature, before Nest reports one', async () => {
    const { accessory, read } = build({})

    // Kept off HAP's 0 °C default, which would be a legal room temperature.
    expect(read(Characteristic.CurrentTemperature)).toBe(20)
    await expect(accessory.getService(Service.Thermostat)!
      .getCharacteristic(Characteristic.CurrentTemperature).handleGetRequest()).rejects.toBe(-70402)
  })

  it('publishes a real 0 °C and keeps it when the next reading is missing', () => {
    const { handler, read, device } = build({ ...heating, currentTemperatureC: 0 })

    expect(read(Characteristic.CurrentTemperature)).toBe(0)

    handler.update({ ...device, state: { ...heating, currentTemperatureC: undefined } })

    expect(read(Characteristic.CurrentTemperature)).toBe(0)
  })

  it('keeps write permission on target characteristics (Home needs them for tiles)', () => {
    // Stripping PAIRED_WRITE made the Home app show "No Response" and hide
    // room tiles even when Favorites / Home View were on.
    const { service } = build(heating)

    expect(service.getCharacteristic(Characteristic.TargetTemperature).props.perms)
      .toContain('pw')
    expect(service.getCharacteristic(Characteristic.TargetHeatingCoolingState).props.perms)
      .toContain('pw')
  })

  it('leaves Eco unchanged but unreadable until Nest reports it', async () => {
    // The stored position is from before the restart, so a read must not
    // present it as the current one.
    const { accessory, handler, device } = build({ ...heating, isEcoActive: undefined })
    const eco = accessory.getService(Service.Switch as never)!
    eco.getCharacteristic(Characteristic.On).updateValue(true)

    handler.update({ ...device, state: { ...heating, isEcoActive: undefined } })

    expect(eco.getCharacteristic(Characteristic.On).value).toBe(true)
    await expect(eco.getCharacteristic(Characteristic.On).handleGetRequest()).rejects.toBe(-70402)

    handler.update({ ...device, state: { ...heating, isEcoActive: true } })
    handler.update({ ...device, state: { ...heating, isEcoActive: undefined } })
    await expect(eco.getCharacteristic(Characteristic.On).handleGetRequest()).resolves.toBe(true)
  })

  it('publishes an Eco Mode switch reflecting Nest Eco state', () => {
    const { accessory, read } = build({ ...heating, isEcoActive: true })
    const eco = accessory.getService(Service.Switch as never)
    expect(eco).toBeDefined()
    expect(eco!.getCharacteristic(Characteristic.On).value).toBe(true)
    expect(read(Characteristic.CurrentTemperature)).toBe(19.5)
  })

  describe('the Eco switch of a thermostat that only REST reports', () => {
    const restOnly = { observe: false, rest: true }
    const hasSwitch = (accessory: PlatformAccessory): boolean => (
      accessory.getService(Service.Switch as never) !== undefined
    )

    it('is added once Observe reports the thermostat', () => {
      const { accessory, handler, device } = build(heating, undefined, restOnly)
      expect(hasSwitch(accessory)).toBe(false)

      handler.update({
        ...device,
        identity: { ...device.identity, sources: { observe: true, rest: true } },
        state: { ...heating, isEcoActive: false },
      })
      expect(hasSwitch(accessory)).toBe(true)
    })

    it('stays when HomeKit already has it, with its automations', () => {
      const { accessory } = build(heating, (cached) => {
        cached.addService(new Service.Switch('Eco Mode', 'eco') as never)
      }, restOnly)

      expect(hasSwitch(accessory)).toBe(true)
    })
  })

  it('does not wait for Nest to confirm an "Eco off" that was only a precaution', async () => {
    jest.useFakeTimers({ now: 0 })
    try {
      const { service, platform, log, handler, device } = build({ ...heating, targetTemperatureLowC: 21 })
      jest.spyOn(platform, 'applyThermostatWrite').mockImplementation((deviceId, readState, patch) => Promise.resolve(
        buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch),
      ))
      const pending = service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22)
      await jest.advanceTimersByTimeAsync(1)
      await pending
      handler.update({ ...device, state: { ...heating, targetTemperatureC: 22, targetTemperatureLowC: 22 } })
      await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

      expect(log.warns).toEqual([])
    } finally {
      jest.useRealTimers()
    }
  })

  it('routes Eco switch writes through the platform', async () => {
    const { accessory, platform, log } = build(heating)
    const spy = jest.spyOn(platform, 'applyEcoWrite').mockResolvedValue(true)
    const eco = accessory.getService(Service.Switch as never)!

    await eco.getCharacteristic(Characteristic.On).handleSetRequest(true)

    expect(spy).toHaveBeenCalledWith('THERM01', true)
    expect(log.infos.join('\n')).toMatch(/Zone One Thermostat: Eco on/)
  })

  it('reports a failed Eco write to HomeKit', async () => {
    // Same distinction the setpoint path draws between a refusal and a genuine
    // failure. -70402 is HAPStatus.SERVICE_COMMUNICATION_FAILURE.
    const { accessory, platform, log } = build(heating)
    jest.spyOn(platform, 'applyEcoWrite').mockRejectedValue(new Error('Nest 503'))
    const eco = accessory.getService(Service.Switch as never)!

    await expect(eco.getCharacteristic(Characteristic.On).handleSetRequest(true))
      .rejects.toBe(-70402)

    expect(log.warns.join('\n')).toMatch(/Zone One Thermostat: Eco update failed/)
  })

  it('refuses an Eco write when thermostat control is off, and keeps the old position', async () => {
    // Resolving makes HAP store the refused position and send it to every other
    // phone. -70412 is HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE.
    const { accessory, platform, log } = build({ ...heating, isEcoActive: false })
    jest.spyOn(platform, 'applyEcoWrite').mockResolvedValue(false)
    const eco = accessory.getService(Service.Switch as never)!.getCharacteristic(Characteristic.On)
    const shown: unknown[] = []
    eco.on('change', ({ newValue }) => shown.push(newValue))

    await expect(eco.handleSetRequest(true)).rejects.toBe(-70412)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(shown).not.toContain(true)
    expect(eco.value).toBe(false)
    expect(log.warns.join('\n')).toMatch(/thermostat control is off/)
  })

  describe('an Eco change that Nest has not echoed yet', () => {
    function buildEco(isEcoActive: boolean) {
      const built = build({ ...heating, isEcoActive })
      jest.spyOn(built.platform, 'applyEcoWrite').mockResolvedValue(true)
      const on = built.accessory.getService(Service.Switch as never)!.getCharacteristic(Characteristic.On)
      return { ...built, on }
    }

    it('keeps showing the change over an unrelated Nest update', async () => {
      const { handler, device, on } = buildEco(false)

      await on.handleSetRequest(true)
      handler.update({ ...device, state: { ...heating, isEcoActive: false, currentTemperatureC: 20 } })
      expect(on.value).toBe(true)

      handler.update({ ...device, state: { ...heating, isEcoActive: true } })
      handler.update({ ...device, state: { ...heating, isEcoActive: false } })
      expect(on.value).toBe(false)
    })

    it('goes back to what Nest reports, and says so, when Nest never confirms it', async () => {
      jest.useFakeTimers()
      try {
        const { on, log } = buildEco(false)

        await on.handleSetRequest(true)
        jest.advanceTimersByTime(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

        expect(on.value).toBe(false)
        expect(log.warns.join('\n')).toMatch(/Zone One Thermostat: Eco change not confirmed in 60s/)
      } finally {
        jest.useRealTimers()
      }
    })

    it('clears Eco with a temperature change that follows at once', async () => {
      const { service, platform, on } = buildEco(false)
      const sent: ThermostatSetpointWrite[] = []
      jest.spyOn(platform, 'applyThermostatWrite').mockImplementation((deviceId, readState, patch) => {
        const write = buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch)
        sent.push(write)
        return Promise.resolve(write)
      })

      await on.handleSetRequest(true)
      await service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(24)

      expect(sent.at(-1)?.clearEco).toBe(true)
      await expect(on.handleGetRequest()).resolves.toBe(false)
    })
  })

  it('routes target temperature writes through the platform', async () => {
    const { service, platform, log } = build(heating)
    const spy = jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue({
      resourceId: 'DEVICE_THERM01',
      mode: 'heat',
      targetTemperatureHeatC: 22.5,
      targetTemperatureCoolC: 26,
      standbyMode: 'heat',
      clearEco: false,
    })

    await service.getCharacteristic(Characteristic.TargetTemperature)
      .handleSetRequest(22.5)

    expect(spy).toHaveBeenCalledWith(
      'THERM01',
      expect.any(Function),
      { targetTemperatureC: 22.5 },
      expect.any(Number),
    )
    expect(log.infos.join('\n')).toMatch(/Zone One Thermostat: set Heat 22\.5°C/)
  })

  it('routes a HomeKit mode change through the platform', async () => {
    const { service, platform } = build({ ...heating, canCool: true, targetTemperatureHighC: 26 })
    const spy = jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue({
      resourceId: 'DEVICE_THERM01',
      mode: 'cool',
      targetTemperatureHeatC: 21,
      targetTemperatureCoolC: 26,
      standbyMode: 'cool',
      clearEco: false,
    })

    await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .handleSetRequest(Characteristic.TargetHeatingCoolingState.COOL)

    expect(spy).toHaveBeenCalledWith(
      'THERM01',
      expect.anything(),
      { mode: 'cool' },
      expect.any(Number),
    )
  })

  it('routes both range threshold writes through the platform', async () => {
    const { service, platform } = build({ ...heating, mode: 'range', canHeat: true, canCool: true })
    const spy = jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue({
      resourceId: 'DEVICE_THERM01',
      mode: 'range',
      targetTemperatureHeatC: 19,
      targetTemperatureCoolC: 25,
      standbyMode: 'range',
      clearEco: false,
    })

    await service.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .handleSetRequest(19)
    expect(spy).toHaveBeenCalledWith('THERM01', expect.anything(), { targetTemperatureLowC: 19 }, expect.any(Number))

    await service.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .handleSetRequest(25)
    expect(spy).toHaveBeenCalledWith('THERM01', expect.anything(), { targetTemperatureHighC: 25 }, expect.any(Number))
  })

  describe('several HomeKit changes before Nest echoes', () => {
    const offWithRange: ThermostatState = {
      currentTemperatureC: 19,
      mode: 'off',
      lastHvacMode: 'heat',
      targetTemperatureC: 18,
      targetTemperatureLowC: 18,
      targetTemperatureHighC: 26,
      canHeat: true,
      canCool: true,
      isEcoActive: false,
      displayUnit: 'C',
    }

    /** Let the platform build writes the way production does. */
    function buildWriting(state: ThermostatState) {
      const built = build(state)
      const sent: ThermostatSetpointWrite[] = []
      jest.spyOn(built.platform, 'applyThermostatWrite').mockImplementation(
        (deviceId, readState, patch) => {
          const write = buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch)
          sent.push(write)
          return Promise.resolve(write)
        },
      )
      return { ...built, sent }
    }

    it('sends a scene that sets mode and setpoint together as one write', async () => {
      // hap-nodejs starts every write in one request without awaiting the last.
      const { service, sent } = buildWriting(offWithRange)

      await Promise.all([
        service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
          .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT),
        service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22),
      ])

      expect(sent.map((write) => [write.mode, write.targetTemperatureHeatC])).toEqual([['heat', 22]])
    })

    it('sends both range thresholds from one request as one write', async () => {
      const { service, sent } = buildWriting({ ...offWithRange, mode: 'range', lastHvacMode: 'range' })

      await Promise.all([
        service.getCharacteristic(Characteristic.HeatingThresholdTemperature).handleSetRequest(21),
        service.getCharacteristic(Characteristic.CoolingThresholdTemperature).handleSetRequest(25),
      ])

      expect(sent.map((write) => [write.targetTemperatureHeatC, write.targetTemperatureCoolC]))
        .toEqual([[21, 25]])
    })

    it('builds a later change on an earlier one Nest has not echoed yet', async () => {
      const { service, sent } = buildWriting(offWithRange)

      await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)
      await service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22)

      expect(sent.map((write) => [write.mode, write.targetTemperatureHeatC]))
        .toEqual([['heat', 18], ['heat', 22]])
    })

    it('goes back to Nest state once Nest echoes the write', async () => {
      const { service, sent, handler, device } = buildWriting(offWithRange)

      await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)
      // Nest echoes the heat mode, then someone changes the setpoint in the Nest app.
      handler.update({ ...device, state: { ...offWithRange, mode: 'heat' } })
      handler.update({ ...device, state: { ...offWithRange, mode: 'heat', targetTemperatureLowC: 17 } })
      await service.getCharacteristic(Characteristic.CoolingThresholdTemperature).handleSetRequest(27)

      expect(sent.at(-1)).toMatchObject({ mode: 'heat', targetTemperatureHeatC: 17, targetTemperatureCoolC: 27 })
    })

    it('holds a sent write over a Nest report that does not show it yet', async () => {
      const { service, sent, handler, device } = buildWriting(offWithRange)

      await service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
        .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)
      handler.update({ ...device, state: offWithRange })
      await service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22)

      expect(sent.at(-1)).toMatchObject({ mode: 'heat', targetTemperatureHeatC: 22 })
    })

    it('keeps showing the latest write when Nest echoes an earlier one', async () => {
      const heating = { ...offWithRange, mode: 'heat' as const, targetTemperatureC: 22, targetTemperatureLowC: 22 }
      const { service, handler, device } = buildWriting(heating)
      const target = service.getCharacteristic(Characteristic.TargetTemperature)

      await target.handleSetRequest(23)
      await target.handleSetRequest(24)
      handler.update({ ...device, state: { ...heating, targetTemperatureC: 23, targetTemperatureLowC: 23 } })
      expect(target.value).toBe(24)

      handler.update({ ...device, state: { ...heating, targetTemperatureC: 24, targetTemperatureLowC: 24 } })
      handler.update({ ...device, state: { ...heating, targetTemperatureC: 21, targetTemperatureLowC: 21 } })
      expect(target.value).toBe(21)
    })

    it('stops holding a sent write that Nest never confirms', async () => {
      jest.useFakeTimers({ now: 0 })
      try {
        const { service, sent, handler, device } = buildWriting(offWithRange)
        const pending = service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
          .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT)
        await jest.runOnlyPendingTimersAsync()
        await pending

        jest.setSystemTime(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)
        handler.update({ ...device, state: offWithRange })
        const next = service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22)
        await jest.runOnlyPendingTimersAsync()
        await next

        expect(sent.at(-1)).toMatchObject({ mode: 'off', targetTemperatureHeatC: 22 })
      } finally {
        jest.useRealTimers()
      }
    })

    it('goes back to Nest values, and says so, when nothing else arrives to correct them', async () => {
      // Observe can go quiet right after a write. Without a timer the phones
      // that follow this tile keep the setpoint Nest never applied.
      jest.useFakeTimers({ now: 0 })
      try {
        const { service, log } = buildWriting({ ...offWithRange, mode: 'heat' })
        const target = service.getCharacteristic(Characteristic.TargetTemperature)
        const pending = target.handleSetRequest(22)
        await jest.advanceTimersByTimeAsync(1)
        await pending
        expect(target.value).toBe(22)

        await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

        expect(target.value).toBe(18)
        expect(log.warns.join('\n')).toMatch(/Zone One Thermostat: change not confirmed in 60s/)
      } finally {
        jest.useRealTimers()
      }
    })

    it('says nothing when Nest echoed the write, or once the accessory is released', async () => {
      jest.useFakeTimers({ now: 0 })
      try {
        const { service, handler, device, log } = buildWriting({ ...offWithRange, mode: 'heat' })
        const target = service.getCharacteristic(Characteristic.TargetTemperature)
        const first = target.handleSetRequest(22)
        await jest.advanceTimersByTimeAsync(1)
        await first
        handler.update({
          ...device,
          state: { ...offWithRange, mode: 'heat', targetTemperatureC: 22, targetTemperatureLowC: 22 },
        })
        await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

        const second = target.handleSetRequest(23)
        await jest.advanceTimersByTimeAsync(1)
        await second
        handler.dispose()
        await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

        expect(log.warns).toEqual([])
      } finally {
        jest.useRealTimers()
      }
    })

    describe('while an older write is still on its way', () => {
      const heat = { ...offWithRange, mode: 'heat' as const }
      const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

      /** Each write waits until the test answers it, as a hung request does. */
      function buildHanging(state: ThermostatState) {
        const built = build(state)
        const writes: Array<{ write: ThermostatSetpointWrite, accept: () => void, fail: () => void }> = []
        jest.spyOn(built.platform, 'applyThermostatWrite').mockImplementation(
          (deviceId, readState, patch) => new Promise((resolve, reject) => {
            const write = buildThermostatSetpointWrite(`DEVICE_${deviceId}`, readState(), patch)
            writes.push({ write, accept: () => resolve(write), fail: () => reject(new Error('replaced')) })
          }),
        )
        const outcomes: Record<string, unknown> = {}
        const request = async (label: string, type: typeof Characteristic.TargetTemperature, value: number) => {
          void built.service.getCharacteristic(type as never).handleSetRequest(value)
            .then(() => { outcomes[label] = 'done' }, (status: unknown) => { outcomes[label] = status })
          await nextTick()
        }
        return { ...built, writes, outcomes, request }
      }

      it('sends Off at once, with the temperature that the older write asked for', async () => {
        const { writes, outcomes, request } = buildHanging(heat)

        await request('target', Characteristic.TargetTemperature, 23)
        await request('off', Characteristic.TargetHeatingCoolingState as never, Characteristic.TargetHeatingCoolingState.OFF)

        expect(writes.map(({ write }) => [write.mode, write.targetTemperatureHeatC])).toEqual([['heat', 23], ['off', 23]])
        writes[0]?.fail()
        await nextTick()
        expect(outcomes).toEqual({})
        writes[1]?.accept()
        await nextTick()
        expect(outcomes).toEqual({ target: 'done', off: 'done' })
      })

      it('reports the older change as failed when the newer one replaces its value', async () => {
        const { service, writes, outcomes, request, log } = buildHanging(heat)

        await request('older', Characteristic.TargetTemperature, 23)
        await request('newer', Characteristic.TargetTemperature, 24)
        expect(outcomes).toEqual({})
        writes[0]?.fail()
        await nextTick()
        expect(outcomes).toEqual({ older: -70402 })
        writes[1]?.accept()
        await nextTick()

        expect(outcomes).toEqual({ older: -70402, newer: 'done' })
        expect(service.getCharacteristic(Characteristic.TargetTemperature).value).toBe(24)
        expect(log.warns).toEqual([])
      })

      it('reports the older change as done when Nest took it before the newer one', async () => {
        const { service, writes, outcomes, request } = buildHanging(heat)

        await request('older', Characteristic.TargetTemperature, 23)
        await request('newer', Characteristic.TargetTemperature, 24)
        writes[0]?.accept()
        await nextTick()
        expect(outcomes).toEqual({ older: 'done' })
        writes[1]?.accept()
        await nextTick()

        expect(outcomes).toEqual({ older: 'done', newer: 'done' })
        expect(service.getCharacteristic(Characteristic.TargetTemperature).value).toBe(24)
      })

      it('answers each change once when three writes overlap and an Off ends the others', async () => {
        const { writes, outcomes, request } = buildHanging(heat)

        await request('older', Characteristic.TargetTemperature, 23)
        await request('newer', Characteristic.TargetTemperature, 24)
        await request('off', Characteristic.TargetHeatingCoolingState as never, Characteristic.TargetHeatingCoolingState.OFF)
        writes[0]?.fail()
        writes[1]?.fail()
        await nextTick()
        // The Off sends the newer temperature too, so that one is still open.
        expect(outcomes).toEqual({ older: -70402 })
        writes[2]?.accept()
        await nextTick()

        expect(writes[2]?.write).toMatchObject({ mode: 'off', targetTemperatureHeatC: 24 })
        expect(outcomes).toEqual({ older: -70402, newer: 'done', off: 'done' })
      })

      it('does not bring back a mode that was switched off at the wall meanwhile', async () => {
        const { writes, request, handler, device } = buildHanging(heat)

        await request('older', Characteristic.TargetTemperature, 23)
        handler.update({ ...device, state: { ...heat, mode: 'off' } })
        await request('newer', Characteristic.TargetTemperature, 24)

        expect(writes.at(-1)?.write).toMatchObject({ mode: 'off', targetTemperatureHeatC: 24 })
      })

      it('reports every change in the newer write as failed when that one fails', async () => {
        const { service, writes, outcomes, request } = buildHanging(heat)

        await request('target', Characteristic.TargetTemperature, 23)
        await request('off', Characteristic.TargetHeatingCoolingState as never, Characteristic.TargetHeatingCoolingState.OFF)
        writes[0]?.fail()
        writes[1]?.fail()
        await nextTick()
        await nextTick()

        expect(outcomes).toEqual({ target: -70402, off: -70402 })
        expect(service.getCharacteristic(Characteristic.TargetTemperature).value).toBe(18)
      })

      it('keeps the older write when the newer change must not be sent', async () => {
        const { writes, outcomes, request, platform } = buildHanging(heat)

        await request('off', Characteristic.TargetHeatingCoolingState as never, Characteristic.TargetHeatingCoolingState.OFF)
        jest.mocked(platform.isFeedLive).mockReturnValue(false)
        await request('heat', Characteristic.TargetHeatingCoolingState as never, Characteristic.TargetHeatingCoolingState.HEAT)
        expect(outcomes).toEqual({ heat: -70402 })
        writes[0]?.accept()
        await nextTick()

        expect(writes).toHaveLength(1)
        expect(outcomes).toEqual({ heat: -70402, off: 'done' })
      })
    })

    it('reports a failed merged write to every HomeKit change in it', async () => {
      const { service, platform } = build(offWithRange)
      const spy = jest.spyOn(platform, 'applyThermostatWrite').mockRejectedValue(new Error('Nest 503'))

      const results = await Promise.allSettled([
        service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
          .handleSetRequest(Characteristic.TargetHeatingCoolingState.HEAT),
        service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(22),
      ])

      expect(spy).toHaveBeenCalledTimes(1)
      expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    })
  })

  it('tells HomeKit a failed Nest write failed', async () => {
    // Resolving would report the HVAC as changed when it was not, leaving the
    // user with a slider that springs back and no reason given.
    const { service, platform, read, log } = build(heating)
    jest.spyOn(platform, 'applyThermostatWrite').mockRejectedValue(new Error('Nest 503'))

    await expect(
      service.getCharacteristic(Characteristic.TargetTemperature).handleSetRequest(24),
    ).rejects.toBe(-70402)

    expect(log.warns.join('\n')).toMatch(/Zone One Thermostat: update failed/)
    // Nest's last known values still go back, so the error status cannot stick:
    // updateValue clears it, as does the next onGet.
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(read(Characteristic.TargetTemperature)).toBe(21)
    expect(service.getCharacteristic(Characteristic.TargetTemperature).statusCode).toBe(0)
  })

  it('does not surface the Nest error text to HomeKit', async () => {
    // A rethrown Nest error takes HAP's unhandled-error path, which prints the
    // stack. The message is already logged above, redacted.
    const { service, platform } = build(heating)
    jest.spyOn(platform, 'applyThermostatWrite')
      .mockRejectedValue(new Error('Nest 503 for token abc123'))

    const rejection = await service.getCharacteristic(Characteristic.TargetTemperature)
      .handleSetRequest(24)
      .then(() => undefined, (error: unknown) => error)

    expect(String(rejection)).not.toContain('abc123')
  })

  it('refuses a change when thermostat control is disabled, and keeps the old value', async () => {
    // Nothing malfunctioned, so this is not the communication failure that a
    // lost write reports, and the refresh a tick later clears it. It still has
    // to be an error: HAP stores the value of a write that resolves and sends
    // it to every other phone, and a scene counts it as done.
    const { service, platform, read, log } = build(heating)
    jest.spyOn(platform, 'applyThermostatWrite').mockResolvedValue(null)
    const target = service.getCharacteristic(Characteristic.TargetTemperature)
    const shown: unknown[] = []
    target.on('change', ({ newValue }) => shown.push(newValue))

    await expect(target.handleSetRequest(24)).rejects.toBe(-70412)
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(shown).not.toContain(24)
    expect(read(Characteristic.TargetTemperature)).toBe(21)
    expect(target.statusCode).toBe(0)
    expect(log.warns.join('\n')).toMatch(/Zone One Thermostat: thermostat control is off/)
  })

  it('records the device details HomeKit shows', () => {
    const { accessory } = build(heating)
    const information = accessory.getService(Service.AccessoryInformation as never)!

    expect(information.getCharacteristic(Characteristic.Manufacturer).value).toBe('Nest')
    expect(information.getCharacteristic(Characteristic.Model).value).toBe('Nest Thermostat E')
    expect(information.getCharacteristic(Characteristic.SerialNumber).value).toBe('THERM01')
    expect(information.getCharacteristic(Characteristic.FirmwareRevision).value).toBe('6.3-5')
  })

  it('propagates a Nest rename into AccessoryInformation', () => {
    const { handler, accessory, device } = build(heating)

    handler.update({
      ...device,
      identity: { ...device.identity, name: 'Zone Two', firmwareVersion: '6.4-1' },
    })

    const information = accessory.getService(Service.AccessoryInformation as never)!
    expect(information.getCharacteristic(Characteristic.Name).value).toBe('Zone Two')
    expect(information.getCharacteristic(Characteristic.FirmwareRevision).value).toBe('6.4-1')
  })

  it('announces the first reading, then logs changes but not repeats', () => {
    const { handler, log, device } = build(heating)

    // The first summary is info: it is the only default-visible confirmation
    // that a newly published device is actually reporting anything.
    handler.update({ ...device, state: heating })
    expect(log.infos.join('\n')).toContain('19.5')

    log.infos.length = 0
    handler.update({ ...device, state: heating })
    expect(log.infos).toEqual([])

    handler.update({ ...device, state: { ...heating, currentTemperatureC: 25 } })
    expect(log.infos.join('\n')).toContain('25.0')
  })

  it('says so plainly when nothing has been reported yet', () => {
    const { handler, log, device } = build({})

    handler.update({ ...device, state: {} })

    expect(log.infos.join('\n')).toContain('No readings yet')
  })
})
