/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Platform behavior across restarts, partial inventories, and
 * startup failures, against a scripted transport.
 *
 * Each case here is a sequence that once left HomeKit wrong: a cached device
 * removed after one partial snapshot, a dropped Protect left showing a live
 * all-clear, a Protect stuck as a temperature sensor, and a house Eco switch
 * that flipped Off on every restart.
 */

import { uuid } from '@homebridge/hap-nodejs'
import type { PlatformAccessory } from 'homebridge'
import type { NestTransportOptions, TransportStatus } from '../../src/api/transport'
import { decodeFrame } from '../../src/api/protobuf'
import { AuthenticationError } from '../../src/errors'
import {
  GLOBAL_ECO_DEVICE_ID,
  PLATFORM_NAME,
  THERMOSTAT_WRITE_ECHO_MAX_MS,
  UUID_PREFIX,
} from '../../src/settings'
import type { BucketMap } from '../../src/types/nest'
import { createHomebridgeLogging, FakeHomebridgeApi, FakePlatformAccessory } from '../helpers/homebridge'
import { TEST_SIGN_IN } from '../helpers/sign-in'
import { buildFrame, heatingThermostatTraits, protectTraits } from '../helpers/observe-fixtures'

let options: NestTransportOptions
let status: Partial<TransportStatus> = {}
/** Devices whose Observe readings are from before an outage. */
let outdated: string[] = []
let bootBuckets: BucketMap = {}

jest.mock('../../src/api/transport', () => {
  const { CircuitState } = jest.requireActual<typeof import('../../src/api/circuit-breaker')>(
    '../../src/api/circuit-breaker',
  )
  const closed = {
    state: CircuitState.CLOSED,
    failures: 0,
    successes: 0,
    lastFailureTime: null,
    isOpen: false,
    remainingResetTimeMs: null,
  }
  class NestTransport {
    constructor(transportOptions: NestTransportOptions) {
      options = transportOptions
    }

    get status(): TransportStatus {
      return {
        hasSession: true,
        observeFrames: 0,
        restCycles: 1,
        knownObjects: 0,
        observeState: 'connecting',
        restState: 'running',
        lastObserveFrameAgeSec: null,
        lastRestSuccessAgeSec: 0,
        isRestAlarmFeedAvailable: true,
        isRestDataCurrent: true,
        isDecodeDegraded: false,
        circuitBreaker: { rest: { ...closed }, observe: { ...closed } },
        ...status,
      }
    }

    start(): Promise<void> {
      const keys = Object.keys(bootBuckets.topaz ?? {}).map((id) => `topaz.${id}`)
      options.onBuckets(bootBuckets, keys)
      return Promise.resolve()
    }

    stop(): void {
      // Nothing to release.
    }

    isObserveCurrent(resourceId: string): boolean {
      return !outdated.includes(resourceId)
    }

    updateThermostatSettings(build: () => unknown): Promise<unknown> {
      return Promise.resolve(build())
    }

    updateEcoMode(): Promise<void> {
      return Promise.resolve()
    }
  }
  return { NestTransport }
})

import { MyNestPlatform } from '../../src/platform'

const transportModule = jest.requireMock<typeof import('../../src/api/transport')>('../../src/api/transport')

const COALESCE_MS = 250
const SETTLE_MS = 750

const thermostat = (id: string) => decodeFrame(buildFrame(heatingThermostatTraits(`DEVICE_${id}`))).traits

function cachedAccessory(id: string, kind: 'thermostat' | 'protect'): PlatformAccessory {
  const accessory = new FakePlatformAccessory(`Cached ${id}`, uuid.generate(`${UUID_PREFIX}${id}`)) as unknown as PlatformAccessory
  accessory.context = { deviceId: id, kind, displayName: `Cached ${id}` }
  return accessory
}

const deviceIds = (accessories: readonly PlatformAccessory[]): string[] => accessories
  .map((accessory) => (accessory.context as { deviceId: string }).deviceId)

describe('MyNestPlatform lifecycle', () => {
  let api: FakeHomebridgeApi
  let log: ReturnType<typeof createHomebridgeLogging>

  beforeEach(() => {
    jest.useFakeTimers()
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    status = {}
    outdated = []
    bootBuckets = {}
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  async function launch(
    cached: readonly PlatformAccessory[] = [],
    config: Record<string, unknown> = {},
  ): Promise<void> {
    const platform = new MyNestPlatform(
      log,
      { platform: PLATFORM_NAME, ...TEST_SIGN_IN, ...config },
      api.asApi(),
    )
    for (const accessory of cached) {
      platform.configureAccessory(accessory)
    }
    api.emit('didFinishLaunching')
    await Promise.resolve()
    await Promise.resolve()
    jest.advanceTimersByTime(COALESCE_MS)
  }

  /** Open an Observe session, deliver traits, and let the burst settle. */
  function observeBurst(traits: ReturnType<typeof thermostat>, frames: number): void {
    options.onObserveSessionStart?.()
    options.onTraits(traits)
    status = { ...status, observeFrames: frames }
    jest.advanceTimersByTime(COALESCE_MS)
    jest.advanceTimersByTime(SETTLE_MS)
    jest.advanceTimersByTime(COALESCE_MS)
  }

  describe('removing cached accessories', () => {
    it('keeps cached thermostats that a partial first burst omits', async () => {
      await launch([
        cachedAccessory('THERM01', 'thermostat'),
        cachedAccessory('THERM02', 'thermostat'),
        cachedAccessory('THERM03', 'thermostat'),
      ])

      observeBurst(thermostat('THERM01'), 1)
      options.onTraits([...thermostat('THERM02'), ...thermostat('THERM03')])
      jest.advanceTimersByTime(COALESCE_MS)

      expect(api.unregistered).toEqual([])
      expect(deviceIds(api.registered)).toEqual([])
    })

    it('keeps a cached REST-only Protect that the first app_launch omits', async () => {
      bootBuckets = { topaz: { PROTECT01: { serial_number: 'PROTECT01', smoke_status: 0, co_status: 0 } } }
      status = { knownObjects: 1 }
      await launch([
        cachedAccessory('PROTECT01', 'protect'),
        cachedAccessory('PROTECT02', 'protect'),
        cachedAccessory('THERM01', 'thermostat'),
      ])

      observeBurst(thermostat('THERM01'), 1)

      expect(api.unregistered).toEqual([])
    })

    it('keeps a device whose traits keep arriving just after the burst settles', async () => {
      // A slow link splits the opening burst. The late half is still a report
      // from Nest, so two slow reconnects in a row must not add up to a removal.
      await launch()
      observeBurst([...thermostat('THERM01'), ...thermostat('THERM02'), ...thermostat('THERM03')], 1)

      for (const frames of [2, 3, 4]) {
        observeBurst([...thermostat('THERM01'), ...thermostat('THERM02')], frames)
        options.onTraits(thermostat('THERM03'))
        jest.advanceTimersByTime(COALESCE_MS)
      }

      expect(api.unregistered).toEqual([])
    })

    it('keeps the global Eco switch when its setting cannot be read', async () => {
      const ecoSwitch = cachedEcoSwitch(true)
      await launch([ecoSwitch], { exposeGlobalEcoSwitch: 'true' })
      observeBurst(thermostat('THERM01'), 1)

      expect(api.unregistered).toEqual([])
      expect(log.warns.join('\n')).toMatch(/Expose Global Eco Switch must be true or false/)
      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
    })

    it('removes a cached accessory that two settled snapshots both omit', async () => {
      const gone = cachedAccessory('GONE01', 'protect')
      await launch([gone])

      observeBurst(thermostat('THERM01'), 1)
      expect(api.unregistered).toEqual([])

      observeBurst(thermostat('THERM01'), 2)
      expect(api.unregistered).toEqual([gone])
      expect(log.infos.join('\n')).toContain('Removing Cached GONE01')
    })
  })

  describe('a Protect that Nest stops reporting', () => {
    it('marks smoke and CO inactive while HomeKit cannot remove it yet', async () => {
      bootBuckets = {
        topaz: { PROTECT01: { serial_number: 'PROTECT01', smoke_status: 0, co_status: 0, line_power_present: true } },
      }
      await launch()
      const accessory = api.registered[0]
      const smoke = accessory?.getService(api.hap.Service.SmokeSensor)
      const { StatusActive, StatusFault } = api.hap.Characteristic
      expect(smoke?.getCharacteristic(StatusActive).value).toBe(true)

      // REST dropped the topaz object. Observe never connected, so pruning is blocked.
      options.onBuckets({}, [])
      jest.advanceTimersByTime(COALESCE_MS)

      expect(api.unregistered).toEqual([])
      expect(smoke?.getCharacteristic(StatusActive).value).toBe(false)
      expect(smoke?.getCharacteristic(StatusFault).value).toBe(StatusFault.GENERAL_FAULT)
      await expect(smoke?.getCharacteristic(StatusActive).handleGetRequest()).resolves.toBe(false)
      expect(log.warns.join('\n')).toMatch(/no longer reported by Nest/)

      options.onBuckets(bootBuckets, ['topaz.PROTECT01'])
      jest.advanceTimersByTime(COALESCE_MS)

      expect(smoke?.getCharacteristic(StatusActive).value).toBe(true)
    })
  })

  describe('a device whose kind changes after it was published', () => {
    it('rebuilds a Protect first classified as a temperature sensor', async () => {
      await launch()
      const resourceId = 'DEVICE_PROTECT01'
      options.onTraits(decodeFrame(buildFrame([{
        resourceId,
        key: 'temperature',
        typeName: 'nest.trait.sensor.TemperatureTrait',
        value: { temperature: { value: { value: 21 } } },
      }])).traits)
      jest.advanceTimersByTime(COALESCE_MS)
      const accessory = api.registered[0]
      expect((accessory?.context as { kind: string }).kind).toBe('temperature_sensor')

      options.onTraits(decodeFrame(buildFrame(protectTraits(resourceId))).traits)
      jest.advanceTimersByTime(COALESCE_MS)

      expect(api.registered).toHaveLength(1)
      expect((accessory?.context as { kind: string }).kind).toBe('protect')
      expect(accessory?.getService(api.hap.Service.SmokeSensor)).toBeDefined()
      expect(accessory?.getService(api.hap.Service.CarbonMonoxideSensor)).toBeDefined()
    })

    it('classifies a REST topaz device as a Protect even when Observe says temperature sensor', async () => {
      bootBuckets = { topaz: { PROTECT01: { serial_number: 'PROTECT01', smoke_status: 0, co_status: 0 } } }
      await launch()
      options.onTraits(decodeFrame(buildFrame([{
        resourceId: 'DEVICE_PROTECT01',
        key: 'temperature',
        typeName: 'nest.trait.sensor.TemperatureTrait',
        value: { temperature: { value: { value: 21 } } },
      }])).traits)
      jest.advanceTimersByTime(COALESCE_MS)

      expect((api.registered[0]?.context as { kind: string }).kind).toBe('protect')
      expect(log.infos.join('\n')).not.toMatch(/Rebuilding its services/)
    })
  })

  /** HAPStatus.SERVICE_COMMUNICATION_FAILURE, which the Home app shows as "No Response". */
  const NO_RESPONSE = -70402

  function cachedEcoSwitch(isOn: boolean): PlatformAccessory {
    const accessory = new FakePlatformAccessory(
      'Nest Eco Mode',
      uuid.generate(`${UUID_PREFIX}${GLOBAL_ECO_DEVICE_ID}`),
    ) as unknown as PlatformAccessory
    accessory.context = {
      deviceId: GLOBAL_ECO_DEVICE_ID,
      kind: 'thermostat',
      displayName: 'Nest Eco Mode',
      synthetic: 'global_eco',
    }
    accessory.addService(api.hap.Service.Switch, 'Nest Eco Mode')
      .getCharacteristic(api.hap.Characteristic.On)
      .updateValue(isOn)
    return accessory
  }

  function on(accessory: PlatformAccessory) {
    return accessory.getService(api.hap.Service.Switch)!.getCharacteristic(api.hap.Characteristic.On)
  }

  const readOn = (accessory: PlatformAccessory): Promise<unknown> => on(accessory).handleGetRequest()

  /** Turn a switch on or off in a HomeKit request of its own. */
  async function turn(accessory: PlatformAccessory, isOn: boolean): Promise<void> {
    const outcome = on(accessory).handleSetRequest(isOn).then(() => undefined, (error: unknown) => ({ error }))
    await jest.advanceTimersByTimeAsync(1)
    const failure = await outcome
    if (failure) {
      throw failure.error
    }
  }

  /** A thermostat as Homebridge hands it back after a restart. */
  function cachedThermostat(id: string): PlatformAccessory {
    const accessory = cachedAccessory(id, 'thermostat')
    const { Characteristic, Service } = api.hap
    const service = accessory.addService(Service.Thermostat, `Cached ${id}`)
    service.getCharacteristic(Characteristic.CurrentTemperature).updateValue(23)
    service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .updateValue(Characteristic.TargetHeatingCoolingState.HEAT)
    service.getCharacteristic(Characteristic.CurrentRelativeHumidity).updateValue(40)
    accessory.addService(Service.Switch, 'Eco Mode', 'eco').getCharacteristic(Characteristic.On).updateValue(true)
    return accessory
  }

  /** The reads and writes the Home app makes on a thermostat. */
  async function expectNoResponse(accessory: PlatformAccessory): Promise<void> {
    const { Characteristic, Service } = api.hap
    const service = accessory.getService(Service.Thermostat)!
    for (const type of [
      Characteristic.CurrentTemperature,
      Characteristic.TargetHeatingCoolingState,
      Characteristic.TargetTemperature,
      Characteristic.CurrentRelativeHumidity,
    ]) {
      await expect(service.getCharacteristic(type).handleGetRequest()).rejects.toBe(NO_RESPONSE)
    }
    await expect(readOn(accessory)).rejects.toBe(NO_RESPONSE)

    const mode = service.getCharacteristic(Characteristic.TargetHeatingCoolingState)
    const before = mode.value
    await expect(mode.handleSetRequest(Characteristic.TargetHeatingCoolingState.OFF)).rejects.toBe(NO_RESPONSE)
    await expect(turn(accessory, false)).rejects.toBe(NO_RESPONSE)
    expect(mode.value).toBe(before)
    expect(on(accessory).value).toBe(true)
  }

  describe('cached accessories that no device stands behind', () => {
    const CONTROL = { allowThermostatControl: true, exposeGlobalEcoSwitch: true }

    it('refuses reads and writes before Homebridge has launched and until Nest names the device', async () => {
      const cached = cachedThermostat('THERM01')
      const ecoSwitch = cachedEcoSwitch(true)
      const platform = new MyNestPlatform(log, { platform: PLATFORM_NAME, ...TEST_SIGN_IN, ...CONTROL }, api.asApi())
      platform.configureAccessory(cached)
      platform.configureAccessory(ecoSwitch)
      await expectNoResponse(cached)
      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
      await expect(turn(ecoSwitch, false)).rejects.toBe(NO_RESPONSE)
      expect(on(ecoSwitch).value).toBe(true)

      api.emit('didFinishLaunching')
      await Promise.resolve()
      await Promise.resolve()
      jest.advanceTimersByTime(COALESCE_MS)
      await expectNoResponse(cached)

      observeBurst(ecoTraits('THERM01', 'ON'), 1)
      const thermostatService = cached.getService(api.hap.Service.Thermostat)!
      await expect(thermostatService.getCharacteristic(api.hap.Characteristic.CurrentTemperature).handleGetRequest())
        .resolves.toBe(19.5)
      await expect(turn(cached, false)).resolves.toBeUndefined()
      await expect(readOn(ecoSwitch)).resolves.toBe(true)
    })

    it('refuses reads and writes while the configuration cannot be used', async () => {
      const cached = cachedThermostat('THERM01')
      await launch([cached], { cookies: '' })

      await expectNoResponse(cached)
    })

    it('refuses reads and writes on an accessory whose context cannot be read', async () => {
      const cached = cachedThermostat('THERM01')
      ;(cached as { context?: unknown }).context = undefined
      await launch([cached], { cookies: '' })

      await expectNoResponse(cached)
    })

    it('faults smoke and CO on a Protect whose context cannot be read', async () => {
      const cached = cachedAccessory('PROTECT01', 'protect')
      ;(cached as { context?: unknown }).context = undefined
      const { StatusActive } = api.hap.Characteristic
      const smoke = cached.addService(api.hap.Service.SmokeSensor, 'Smoke')
      smoke.getCharacteristic(StatusActive).updateValue(true)
      await launch([cached], { cookies: '' })

      expect(smoke.getCharacteristic(StatusActive).value).toBe(false)
    })

    it('answers No Response for a cached temperature sensor and Protect temperature', async () => {
      const sensor = cachedAccessory('SENSOR01', 'thermostat')
      sensor.context = { deviceId: 'SENSOR01', kind: 'temperature_sensor', displayName: 'Cached SENSOR01' }
      const protect = cachedAccessory('PROTECT01', 'protect')
      const { CurrentTemperature } = api.hap.Characteristic
      const readings = [sensor, protect].map((accessory) => {
        const reading = accessory.addService(api.hap.Service.TemperatureSensor, 'Temperature')
          .getCharacteristic(CurrentTemperature)
        reading.updateValue(21)
        return reading
      })
      await launch([sensor, protect])

      for (const reading of readings) {
        await expect(reading.handleGetRequest()).rejects.toBe(NO_RESPONSE)
      }
    })
  })

  it('releases the accessories at shutdown, so no timer logs afterwards', async () => {
    bootBuckets = { topaz: { PROTECT01: { serial_number: 'PROTECT01', smoke_status: 0, co_status: 0 } } }
    const cached = cachedThermostat('THERM01')
    await launch([cached], { allowThermostatControl: true })
    observeBurst(ecoTraits('THERM01', 'ON'), 1)
    await turn(cached, false)

    api.emit('shutdown')
    jest.advanceTimersByTime(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

    expect(log.warns).toEqual([])
  })

  it('releases a thermostat that Nest dropped, so no timer logs afterwards', async () => {
    const cached = cachedThermostat('THERM01')
    await launch([cached], { allowThermostatControl: true })
    observeBurst([...ecoTraits('THERM01', 'ON'), ...ecoTraits('THERM02', 'ON')], 1)

    observeBurst(ecoTraits('THERM02', 'ON'), 2)
    await turn(cached, false)
    observeBurst(ecoTraits('THERM02', 'ON'), 3)
    expect(api.unregistered).toEqual([cached])
    log.warns.length = 0
    jest.advanceTimersByTime(THERMOSTAT_WRITE_ECHO_MAX_MS + 1)

    expect(log.warns).toEqual([])
  })

  it('tells a phone that saw No Response when the same value is current again', async () => {
    const cached = cachedThermostat('THERM01')
    const current = cached.getService(api.hap.Service.Thermostat)!
      .getCharacteristic(api.hap.Characteristic.CurrentTemperature)
    current.updateValue(19.5)
    await launch([cached])
    await expect(current.handleGetRequest()).rejects.toBe(NO_RESPONSE)
    const events: unknown[] = []
    current.on('change', ({ reason, newValue }) => {
      if (String(reason) === 'event') {
        events.push(newValue)
      }
    })

    observeBurst(thermostat('THERM01'), 1)

    expect(events).toEqual([19.5])
  })

  describe('a thermostat whose feed is lost', () => {
    it('answers No Response while the outage lasts, and recovers', async () => {
      const cached = cachedThermostat('THERM01')
      await launch([cached], { allowThermostatControl: true })
      observeBurst(ecoTraits('THERM01', 'ON'), 1)
      const current = cached.getService(api.hap.Service.Thermostat)!
        .getCharacteristic(api.hap.Characteristic.CurrentTemperature)
      await expect(current.handleGetRequest()).resolves.toBe(19.5)

      outdated = ['DEVICE_THERM01']
      await expect(current.handleGetRequest()).rejects.toBe(NO_RESPONSE)
      await expect(readOn(cached)).rejects.toBe(NO_RESPONSE)

      outdated = []
      await expect(current.handleGetRequest()).resolves.toBe(19.5)
    })

    it('answers No Response after the sign-in is rejected for good', async () => {
      const cached = cachedThermostat('THERM01')
      const ecoSwitch = cachedEcoSwitch(true)
      await launch([cached, ecoSwitch], { allowThermostatControl: true, exposeGlobalEcoSwitch: true })
      observeBurst(ecoTraits('THERM01', 'ON'), 1)

      options.onFatal(new AuthenticationError())

      const { Characteristic, Service } = api.hap
      await expect(cached.getService(Service.Thermostat)!
        .getCharacteristic(Characteristic.CurrentTemperature).handleGetRequest()).rejects.toBe(NO_RESPONSE)
      await expect(readOn(cached)).rejects.toBe(NO_RESPONSE)
      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
      await expect(turn(cached, false)).rejects.toBe(NO_RESPONSE)
      expect(api.unregistered).toEqual([])
    })
  })

  describe('Protect services while one transport has not answered', () => {
    it('keeps the temperature and humidity sensors when REST answers before Observe', async () => {
      bootBuckets = { topaz: { PROTECT01: { serial_number: 'PROTECT01', smoke_status: 0, co_status: 0 } } }
      const cached = cachedAccessory('PROTECT01', 'protect')
      const temperature = cached.addService(api.hap.Service.TemperatureSensor, 'Temperature')
      const humidity = cached.addService(api.hap.Service.HumiditySensor, 'Humidity')
      await launch([cached], { exposeProtectTemperature: true })

      expect(cached.getService(api.hap.Service.TemperatureSensor)).toBe(temperature)
      expect(cached.getService(api.hap.Service.HumiditySensor)).toBe(humidity)

      options.onTraits(decodeFrame(buildFrame([
        ...protectTraits('DEVICE_PROTECT01'),
        {
          resourceId: 'DEVICE_PROTECT01',
          key: 'temperature',
          typeName: 'nest.trait.sensor.TemperatureTrait',
          value: { temperature: { value: { value: 21 } } },
        },
      ])).traits)
      jest.advanceTimersByTime(COALESCE_MS)
      await expect(temperature.getCharacteristic(api.hap.Characteristic.CurrentTemperature).handleGetRequest())
        .resolves.toBe(21)
    })

    it('keeps the occupancy sensor when the first REST answer is empty', async () => {
      status = { isRestAlarmFeedAvailable: false }
      const cached = cachedAccessory('PROTECT01', 'protect')
      const occupancy = cached.addService(api.hap.Service.OccupancySensor, 'Occupancy')
      await launch([cached])
      observeBurst(decodeFrame(buildFrame(protectTraits('DEVICE_PROTECT01'))).traits, 1)

      expect(cached.getService(api.hap.Service.OccupancySensor)).toBe(occupancy)
      expect(occupancy.getCharacteristic(api.hap.Characteristic.StatusActive).value).toBe(false)
    })
  })

  const ecoTraits = (id: string, ecoEnabled: 'ON' | 'OFF') => decodeFrame(buildFrame([
    ...heatingThermostatTraits(`DEVICE_${id}`),
    {
      resourceId: `DEVICE_${id}`,
      key: 'eco_mode_state',
      typeName: 'nest.trait.hvac.EcoModeStateTrait',
      value: { ecoEnabled },
    },
  ])).traits

  describe('the house Eco switch', () => {
    const isSwitchOn = (accessory: PlatformAccessory): unknown => on(accessory).value

    it('keeps the cached position, unreadable, until Observe has settled', async () => {
      const ecoSwitch = cachedEcoSwitch(true)
      await launch([ecoSwitch], { exposeGlobalEcoSwitch: true })

      expect(isSwitchOn(ecoSwitch)).toBe(true)
      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
    })

    it('keeps the cached position, unreadable, while a thermostat has not reported Eco', async () => {
      const ecoSwitch = cachedEcoSwitch(true)
      await launch([ecoSwitch], { exposeGlobalEcoSwitch: true })

      observeBurst([...ecoTraits('THERM01', 'ON'), ...thermostat('THERM02')], 1)

      expect(isSwitchOn(ecoSwitch)).toBe(true)
      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
    })

    describe('writes', () => {
      const CONTROL = { allowThermostatControl: true, exposeGlobalEcoSwitch: true }

      it('fails when no thermostat has been named yet', async () => {
        const ecoSwitch = cachedEcoSwitch(false)
        await launch([ecoSwitch], CONTROL)

        await expect(turn(ecoSwitch, true)).rejects.toBe(NO_RESPONSE)
        expect(on(ecoSwitch).value).toBe(false)
      })

      it('fails while a known thermostat has not been named yet', async () => {
        const ecoSwitch = cachedEcoSwitch(false)
        await launch([ecoSwitch, cachedThermostat('THERM01'), cachedThermostat('THERM02')], CONTROL)
        options.onObserveSessionStart?.()
        options.onTraits(thermostat('THERM01'))
        jest.advanceTimersByTime(COALESCE_MS)

        await expect(turn(ecoSwitch, true)).rejects.toBe(NO_RESPONSE)

        // Once the list has settled, a leftover from the cache does not block the house.
        jest.advanceTimersByTime(SETTLE_MS)
        await expect(turn(ecoSwitch, true)).resolves.toBeUndefined()
      })

      it('sends nothing from an older command after a newer one', async () => {
        const sent: string[] = []
        const waiting: Array<() => void> = []
        jest.spyOn(transportModule.NestTransport.prototype, 'updateEcoMode')
          .mockImplementation((resourceId, ecoOn) => {
            sent.push(`${resourceId} ${ecoOn ? 'on' : 'off'}`)
            return new Promise<void>((resolve) => { waiting.push(resolve) })
          })
        const ids = ['THERM01', 'THERM02', 'THERM03', 'THERM04', 'THERM05']
        const ecoSwitch = cachedEcoSwitch(false)
        await launch([ecoSwitch], CONTROL)
        observeBurst(ids.flatMap((id) => [...ecoTraits(id, 'OFF')]), 1)
        const single = api.registered.find((accessory) => deviceIds([accessory])[0] === 'THERM04')!

        const settleAll = async (): Promise<void> => {
          for (let round = 0; round < 20; round++) {
            waiting.splice(0).forEach((resolve) => resolve())
            await jest.advanceTimersByTimeAsync(1)
          }
        }
        const house = on(ecoSwitch).handleSetRequest(true).catch((error: unknown) => error)
        await jest.advanceTimersByTimeAsync(1)
        const one = on(single).handleSetRequest(false)
        await jest.advanceTimersByTimeAsync(1)
        await settleAll()

        // The house command has not reached THERM04 when the user sets it Off.
        expect(sent.filter((line) => line.startsWith('DEVICE_THERM04'))).toEqual(['DEVICE_THERM04 off'])
        await expect(one).resolves.toBeUndefined()
        expect(await house).toBe(NO_RESPONSE)

        const older = on(ecoSwitch).handleSetRequest(true).catch((error: unknown) => error)
        await jest.advanceTimersByTimeAsync(1)
        const newer = on(ecoSwitch).handleSetRequest(false)
        await jest.advanceTimersByTimeAsync(1)
        await settleAll()

        for (const id of ids) {
          expect(sent.filter((line) => line.startsWith(`DEVICE_${id}`)).at(-1)).toBe(`DEVICE_${id} off`)
        }
        await expect(newer).resolves.toBeUndefined()
        expect(await older).toBe(NO_RESPONSE)
        expect(on(ecoSwitch).value).toBe(false)
      })
    })

    it('answers No Response while the report of one thermostat is from before an outage', async () => {
      const ecoSwitch = cachedEcoSwitch(false)
      await launch([ecoSwitch], { exposeGlobalEcoSwitch: true })
      observeBurst([...ecoTraits('THERM01', 'ON'), ...ecoTraits('THERM02', 'ON')], 1)
      await expect(readOn(ecoSwitch)).resolves.toBe(true)

      outdated = ['DEVICE_THERM02']

      await expect(readOn(ecoSwitch)).rejects.toBe(NO_RESPONSE)
    })

    describe('and a temperature change', () => {
      const CONTROL = { allowThermostatControl: true, exposeGlobalEcoSwitch: true }
      const ids = ['THERM01', 'THERM02', 'THERM03', 'THERM04']

      /** Launch with four thermostats. The last one is not in the first batch of a house command. */
      async function launchHouse(eco: 'ON' | 'OFF') {
        const sent: string[] = []
        const waiting: Array<() => void> = []
        jest.spyOn(transportModule.NestTransport.prototype, 'updateEcoMode')
          .mockImplementation((resourceId, ecoOn) => {
            sent.push(`${resourceId} eco ${ecoOn ? 'on' : 'off'}`)
            return new Promise<void>((resolve) => { waiting.push(resolve) })
          })
        jest.spyOn(transportModule.NestTransport.prototype, 'updateThermostatSettings')
          .mockImplementation((build) => {
            const write = build()
            sent.push(`${write.resourceId} temperature${write.clearEco ? ' + eco off' : ''}`)
            return Promise.resolve(write)
          })
        const ecoSwitch = cachedEcoSwitch(false)
        await launch([ecoSwitch], CONTROL)
        observeBurst(ids.flatMap((id) => [...ecoTraits(id, id === 'THERM04' ? eco : 'OFF')]), 1)
        const target = api.registered.find((accessory) => deviceIds([accessory])[0] === 'THERM04')!
          .getService(api.hap.Service.Thermostat)!
          .getCharacteristic(api.hap.Characteristic.TargetTemperature)
        const settle = async (): Promise<void> => {
          for (let round = 0; round < 20; round++) {
            waiting.splice(0).forEach((resolve) => resolve())
            await jest.advanceTimersByTimeAsync(1)
          }
        }
        return { sent, target, settle, ecoSwitch }
      }

      it.each(['ON', 'OFF'] as const)('does not undo one that is newer, on a thermostat with Eco %s', async (eco) => {
        const { sent, target, settle, ecoSwitch } = await launchHouse(eco)

        const house = on(ecoSwitch).handleSetRequest(true).catch((error: unknown) => error)
        await jest.advanceTimersByTimeAsync(1)
        const change = target.handleSetRequest(22)
        await jest.advanceTimersByTimeAsync(1)
        await settle()

        await expect(change).resolves.toBeUndefined()
        expect(sent.filter((line) => line.startsWith('DEVICE_THERM04')))
          .toEqual(['DEVICE_THERM04 temperature + eco off'])
        expect(await house).toBe(NO_RESPONSE)
      })

      it('leaves Eco on when one scene asks for both', async () => {
        const { sent, target, settle, ecoSwitch } = await launchHouse('ON')

        const house = on(ecoSwitch).handleSetRequest(true)
        const change = target.handleSetRequest(22)
        await jest.advanceTimersByTimeAsync(1)
        await settle()

        await expect(Promise.all([house, change])).resolves.toBeDefined()
        expect(sent.filter((line) => line.startsWith('DEVICE_THERM04')))
          .toEqual(['DEVICE_THERM04 temperature', 'DEVICE_THERM04 eco on'])
      })
    })

    it('follows Nest once every thermostat has reported Eco', async () => {
      const ecoSwitch = cachedEcoSwitch(true)
      await launch([ecoSwitch], { exposeGlobalEcoSwitch: true })

      observeBurst([...ecoTraits('THERM01', 'ON'), ...ecoTraits('THERM02', 'OFF')], 1)

      expect(isSwitchOn(ecoSwitch)).toBe(false)
    })
  })

  describe('a cached Protect before Nest publishes it', () => {
    it('faults smoke, CO and occupancy from the Homebridge cache', async () => {
      const cached = cachedAccessory('PROTECT01', 'protect')
      const services = [
        cached.addService(api.hap.Service.SmokeSensor, 'Smoke'),
        cached.addService(api.hap.Service.CarbonMonoxideSensor, 'CO'),
        cached.addService(api.hap.Service.OccupancySensor, 'Occupancy'),
      ]
      const { StatusActive, StatusFault } = api.hap.Characteristic
      for (const service of services) {
        service.getCharacteristic(StatusActive).updateValue(true)
      }

      await launch([cached])

      for (const service of services) {
        expect(service.getCharacteristic(StatusActive).value).toBe(false)
        expect(service.getCharacteristic(StatusFault).value).toBe(StatusFault.GENERAL_FAULT)
      }
    })

    it('answers No Response for a clear from before the restart, and keeps an alarm', async () => {
      const { CarbonMonoxideDetected, OccupancyDetected, SmokeDetected } = api.hap.Characteristic
      const cached = cachedAccessory('PROTECT01', 'protect')
      const smoke = cached.addService(api.hap.Service.SmokeSensor, 'Smoke').getCharacteristic(SmokeDetected)
      const carbonMonoxide = cached.addService(api.hap.Service.CarbonMonoxideSensor, 'CO')
        .getCharacteristic(CarbonMonoxideDetected)
      const occupancy = cached.addService(api.hap.Service.OccupancySensor, 'Occupancy')
        .getCharacteristic(OccupancyDetected)
      carbonMonoxide.updateValue(CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
      occupancy.updateValue(OccupancyDetected.OCCUPANCY_DETECTED)

      await launch([cached])

      await expect(smoke.handleGetRequest()).rejects.toBe(NO_RESPONSE)
      await expect(occupancy.handleGetRequest()).rejects.toBe(NO_RESPONSE)
      await expect(carbonMonoxide.handleGetRequest()).resolves.toBe(CarbonMonoxideDetected.CO_LEVELS_ABNORMAL)
    })
  })

  describe('startup logging', () => {
    it('does not log "Platform ready" after a fatal error at startup', async () => {
      jest.spyOn(transportModule.NestTransport.prototype, 'start')
        .mockRejectedValueOnce(new AuthenticationError('rejected'))

      await launch()

      expect(log.errors.join('\n')).toMatch(/rejected/)
      expect(log.infos.join('\n')).not.toContain('Platform ready')
    })

    it('does not announce a background retry when shutdown aborts startup', async () => {
      let rejectStart: (error: Error) => void = () => undefined
      jest.spyOn(transportModule.NestTransport.prototype, 'start')
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
          rejectStart = reject
        }))

      await launch()
      api.emit('shutdown')
      rejectStart(new Error('This operation was aborted'))
      await Promise.resolve()
      await Promise.resolve()

      expect(log.warns.join('\n')).not.toMatch(/retrying in the background/)
    })
  })
})
