/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview What HomeKit is told through an outage and a recovery, and what
 * Nest is sent when several changes overlap.
 *
 * The platform and the transport each decide part of it, so these cases run
 * both, with only the network and the clock replaced. They read and write the
 * way a phone does, through HAP.
 */

import http2 from 'node:http2'
import type { PlatformAccessory } from 'homebridge'
import {
  BATCH_UPDATE_TIMEOUT_MS,
  FEED_LOSS_GRACE_MS,
  GLOBAL_ECO_DEVICE_ID,
  NEST_TOKEN_LIFETIME_SEC,
  PLATFORM_NAME,
  SESSION_EXPIRY_MARGIN_MS,
} from '../../src/settings'
import { loadSchemas } from '../../src/api/protobuf'
import { MyNestPlatform } from '../../src/platform'
import { createFakeHttp2 } from '../helpers/http2'
import { createHomebridgeLogging, FakeHomebridgeApi } from '../helpers/homebridge'
import { TEST_SIGN_IN } from '../helpers/sign-in'
import {
  buildFrame,
  heatingThermostatTraits,
  protectTraits,
  temperatureSensorTraits,
  type TraitFixture,
} from '../helpers/observe-fixtures'

/** HAPStatus.SERVICE_COMMUNICATION_FAILURE, which the Home app shows as "No Response". */
const NO_RESPONSE = -70402
const HOUR_MS = 60 * 60_000
/** Past the reconnect delay, the snapshot settling and the update window. */
const SETTLED_MS = 10_000

const SENSOR = {
  object_key: 'kryptonite.SENSOR01',
  object_revision: 1,
  object_timestamp: 1,
  value: { serial_number: 'SENSOR01', battery_level: 80, current_temperature: 21 },
}
const PROTECT = {
  object_key: 'topaz.PROTECT01',
  object_revision: 1,
  object_timestamp: 1,
  value: { serial_number: 'PROTECT01', smoke_status: 1, co_status: 0, line_power_present: true },
}

/** What a BatchUpdateState body asks for, such as `eco OFF, HEAT 22`. */
function describeWrite(body: unknown): string {
  const root = loadSchemas()
  const message = root.lookupType('nest.rpc.NestMessage').decode(body as Buffer) as unknown as {
    set: Array<{ object: { key: string }, property: { value: Buffer } }>
  }
  return message.set.map(({ object, property }) => {
    if (object.key === 'eco_mode_state') {
      const type = root.lookupType('nest.trait.hvac.EcoModeStateTrait')
      return `eco ${String(type.toObject(type.decode(property.value), { enums: String }).ecoEnabled)}`
    }
    const type = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait')
    const { active, settings } = type.toObject(type.decode(property.value), { enums: String }) as {
      active?: { value?: number }
      settings: { hvacMode: string, targetTemperatureHeat: { value: number } }
    }
    return `${active?.value ? settings.hvacMode : 'OFF'} ${settings.targetTemperatureHeat.value}`
  }).join(', ')
}

describe('an outage, as HomeKit sees it', () => {
  let api: FakeHomebridgeApi
  let log: ReturnType<typeof createHomebridgeLogging>
  let observe: ReturnType<typeof createFakeHttp2>
  /** Answers the next long poll. */
  let answerSubscribe: (response: Response) => void
  let longPolls: number
  /** What REST lists. */
  let buckets: unknown[]
  /** Every thermostat write Nest was sent, oldest first, with how to accept it. */
  let writes: Array<{ sent: string, accept: () => void }>
  let isGoogleDown: boolean
  let isGoogleSilent: boolean
  let isWriteHeld: boolean

  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 })

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) })
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    observe = createFakeHttp2()
    writes = []
    longPolls = 0
    buckets = [SENSOR, PROTECT]
    isGoogleDown = false
    isGoogleSilent = false
    isWriteHeld = false
    jest.spyOn(http2, 'connect').mockImplementation(observe.connect as never)
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://accounts.google.com/') && !isGoogleSilent) {
        return isGoogleDown ? new Response('', { status: 503 }) : json({ access_token: 'google-token' })
      }
      if (url.includes('issue_jwt')) {
        return json({ jwt: 'nest-token' })
      }
      if (url.includes('/session')) {
        return json({
          access_token: 'session-token',
          userid: '5551234',
          urls: { transport_url: 'https://czfe123.transport.home.nest.com' },
        })
      }
      if (url.includes('app_launch')) {
        return json({ updated_buckets: buckets })
      }
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
        if (url.includes('BatchUpdateState')) {
          const accept = (): void => resolve(new Response(new Uint8Array(), { status: 200 }))
          writes.push({ sent: describeWrite(init?.body), accept })
          if (!isWriteHeld) {
            accept()
          }
        } else if (url.includes('subscribe')) {
          longPolls++
          answerSubscribe = resolve
        }
      })
    })
  })

  afterEach(async () => {
    api.emit('shutdown')
    await jest.advanceTimersByTimeAsync(SETTLED_MS)
    jest.useRealTimers()
  })

  async function launch(config: Record<string, unknown> = {}): Promise<void> {
    new MyNestPlatform(log, { platform: PLATFORM_NAME, ...TEST_SIGN_IN, ...config }, api.asApi())
    api.emit('didFinishLaunching')
    await jest.advanceTimersByTimeAsync(SETTLED_MS)
  }

  /** Nest names these devices on the stream that is open now. */
  async function deliver(...traits: TraitFixture[][]): Promise<void> {
    const connection = await observe.session()
    connection.push(buildFrame(traits.flat()))
    await jest.advanceTimersByTimeAsync(SETTLED_MS)
  }

  /** End the open stream and refuse every new one for a while. */
  async function loseObserve(forMs: number): Promise<void> {
    const connection = await observe.session()
    jest.mocked(http2.connect).mockImplementation(() => { throw new Error('connection refused') })
    connection.failStream()
    await jest.advanceTimersByTimeAsync(forMs)
  }

  async function restoreObserve(): Promise<void> {
    const opened = observe.origins.length
    jest.mocked(http2.connect).mockImplementation(observe.connect as never)
    // The wait between two attempts is at most five minutes.
    for (let step = 0; step < 60 && observe.origins.length === opened; step++) {
      await jest.advanceTimersByTimeAsync(SETTLED_MS)
    }
  }

  const accessory = (deviceId: string): PlatformAccessory => api.registered
    .find((candidate) => (candidate.context as { deviceId: string }).deviceId === deviceId)!

  function characteristic(deviceId: string, service: unknown, type: unknown) {
    return accessory(deviceId).getService(service as never)!.getCharacteristic(type as never)
  }

  const temperature = (deviceId: string) => characteristic(
    deviceId, api.hap.Service.Thermostat, api.hap.Characteristic.CurrentTemperature,
  )
  const target = (deviceId: string) => characteristic(
    deviceId, api.hap.Service.Thermostat, api.hap.Characteristic.TargetTemperature,
  )
  const mode = (deviceId: string) => characteristic(
    deviceId, api.hap.Service.Thermostat, api.hap.Characteristic.TargetHeatingCoolingState,
  )
  const eco = (deviceId: string) => characteristic(deviceId, api.hap.Service.Switch, api.hap.Characteristic.On)
  const thermostat = (deviceId: string): TraitFixture[] => heatingThermostatTraits(`DEVICE_${deviceId}`)
  const switchedOff = (deviceId: string): TraitFixture[] => thermostat(deviceId)
    .filter((trait) => trait.key === 'target_temperature_settings')
    .map((trait) => ({ ...trait, value: { ...trait.value, active: {} } }))
  const ecoTrait = (deviceId: string, ecoEnabled: 'ON' | 'OFF'): TraitFixture[] => [{
    resourceId: `DEVICE_${deviceId}`,
    key: 'eco_mode_state',
    typeName: 'nest.trait.hvac.EcoModeStateTrait',
    value: { ecoEnabled },
  }]
  const offlineProtect = (deviceId: string): TraitFixture[] => protectTraits(`DEVICE_${deviceId}`)
    .map((trait) => trait.key === 'liveness'
      ? { ...trait, value: { status: 'LIVENESS_DEVICE_STATUS_UNREACHABLE' } }
      : trait)

  /** Change something in a HomeKit request of its own. */
  async function request(change: { handleSetRequest: (value: never) => Promise<unknown> }, value: unknown) {
    const result = { outcome: 'waiting' as unknown }
    change.handleSetRequest(value as never)
      .then(() => { result.outcome = 'done' }, (status: unknown) => { result.outcome = status })
    await jest.advanceTimersByTimeAsync(1)
    return result
  }

  /** Nest accepts the newest write. */
  async function acceptLast(): Promise<void> {
    writes.at(-1)?.accept()
    await jest.advanceTimersByTimeAsync(1)
  }

  it('keeps a device that the reconnect did not name on No Response, and sends it no old mode', async () => {
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'), thermostat('THERM02'), thermostat('THERM03'))
    await loseObserve(3 * HOUR_MS)
    await expect(temperature('THERM01').handleGetRequest()).rejects.toBe(NO_RESPONSE)

    await restoreObserve()
    await deliver(thermostat('THERM01'))

    await expect(temperature('THERM01').handleGetRequest()).resolves.toBe(19.5)
    await expect(temperature('THERM02').handleGetRequest()).rejects.toBe(NO_RESPONSE)
    const change = target('THERM02').handleSetRequest(24).catch((error: unknown) => error)
    await jest.advanceTimersByTimeAsync(1)
    expect(await change).toBe(NO_RESPONSE)
    expect(writes).toHaveLength(0)

    await deliver(thermostat('THERM02'))
    await expect(temperature('THERM02').handleGetRequest()).resolves.toBe(19.5)
  })

  it('stays quiet while Nest recycles the stream', async () => {
    await launch()
    await deliver(thermostat('THERM01'), thermostat('THERM02'))
    const connection = await observe.session()
    connection.end()
    await jest.advanceTimersByTimeAsync(SETTLED_MS)
    await deliver(thermostat('THERM01'))

    // The new stream has not named this one yet.
    await expect(temperature('THERM02').handleGetRequest()).resolves.toBe(19.5)
    await jest.advanceTimersByTimeAsync(FEED_LOSS_GRACE_MS)
    await expect(temperature('THERM02').handleGetRequest()).rejects.toBe(NO_RESPONSE)
    await expect(temperature('THERM01').handleGetRequest()).resolves.toBe(19.5)
  })

  it('reads a sensor that both feeds report from REST when Observe has been gone too long', async () => {
    await launch()
    await deliver(temperatureSensorTraits('DEVICE_SENSOR01'))
    const current = characteristic(
      'SENSOR01', api.hap.Service.TemperatureSensor, api.hap.Characteristic.CurrentTemperature,
    )
    await expect(current.handleGetRequest()).resolves.toBeCloseTo(18.3, 1)

    const lost = loseObserve(FEED_LOSS_GRACE_MS + SETTLED_MS)
    // Nest answers the long poll with nothing new, so REST itself causes no sync.
    await jest.advanceTimersByTimeAsync(1)
    answerSubscribe(json({ objects: [] }))
    await lost

    await expect(current.handleGetRequest()).resolves.toBe(21)
  })

  it('ends a smoke alarm that REST clears after the Protect went offline', async () => {
    await launch()
    await deliver(offlineProtect('PROTECT01'))
    const { SmokeDetected } = api.hap.Characteristic
    const smoke = characteristic('PROTECT01', api.hap.Service.SmokeSensor, SmokeDetected)
    expect(smoke.value).toBe(SmokeDetected.SMOKE_DETECTED)
    await expect(smoke.handleGetRequest()).resolves.toBe(SmokeDetected.SMOKE_DETECTED)

    answerSubscribe(json({ objects: [{ ...PROTECT, object_revision: 2, value: { ...PROTECT.value, smoke_status: 0 } }] }))
    await jest.advanceTimersByTimeAsync(SETTLED_MS)

    expect(smoke.value).toBe(SmokeDetected.SMOKE_NOT_DETECTED)
    await expect(smoke.handleGetRequest()).rejects.toBe(NO_RESPONSE)
  })

  it('keeps an offline Protect on No Response while only Observe is down', async () => {
    // REST still lists the last clear of a Protect that lost its power.
    buckets = [{ ...PROTECT, value: { ...PROTECT.value, smoke_status: 0 } }]
    await launch()
    await deliver(offlineProtect('PROTECT01'))
    const { SmokeDetected, StatusActive } = api.hap.Characteristic
    const smoke = characteristic('PROTECT01', api.hap.Service.SmokeSensor, SmokeDetected)
    await expect(smoke.handleGetRequest()).rejects.toBe(NO_RESPONSE)

    await loseObserve(FEED_LOSS_GRACE_MS + SETTLED_MS)

    await expect(smoke.handleGetRequest()).rejects.toBe(NO_RESPONSE)
    expect(characteristic('PROTECT01', api.hap.Service.SmokeSensor, StatusActive).value).toBe(false)
  })

  it('does not take the mode for current when a reconnect sends only a temperature', async () => {
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'), thermostat('THERM02'), thermostat('THERM03'))
    await loseObserve(3 * HOUR_MS)
    await restoreObserve()

    await deliver(thermostat('THERM01').filter((trait) => trait.key === 'backplate_temperature'))
    await expect(mode('THERM01').handleGetRequest()).rejects.toBe(NO_RESPONSE)
    expect((await request(target('THERM01'), 22)).outcome).toBe(NO_RESPONSE)
    expect(writes).toHaveLength(0)

    await deliver(switchedOff('THERM01'))
    await expect(mode('THERM01').handleGetRequest()).resolves.toBe(0)
  })

  it('sends the setpoint that REST reports for the mode in use, not the range bound', async () => {
    buckets = [{
      object_key: 'shared.THERM01',
      object_revision: 1,
      object_timestamp: 1,
      value: {
        target_temperature_type: 'heat',
        target_temperature: 20,
        target_temperature_low: 16,
        target_temperature_high: 26,
        can_heat: true,
        can_cool: false,
      },
    }]
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'))
    await loseObserve(FEED_LOSS_GRACE_MS + SETTLED_MS)
    await expect(target('THERM01').handleGetRequest()).resolves.toBe(20)

    const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
    expect((await request(mode('THERM01'), OFF)).outcome).toBe('done')
    expect((await request(mode('THERM01'), HEAT)).outcome).toBe('done')

    expect(writes.map((write) => write.sent)).toEqual(['eco OFF, OFF 20', 'HEAT 20'])
  })

  it('keeps the alarm long poll open while a sign-in renewal hangs', async () => {
    await launch()
    isGoogleSilent = true
    await jest.advanceTimersByTimeAsync(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS)
    const before = longPolls

    answerSubscribe(json({ objects: [] }))
    await jest.advanceTimersByTimeAsync(SETTLED_MS)

    expect(longPolls).toBe(before + 1)
  })

  describe('when changes overlap', () => {
    beforeEach(async () => {
      await launch({ allowThermostatControl: true, exposeGlobalEcoSwitch: true })
      await deliver(thermostat('THERM01'), ecoTrait('THERM01', 'OFF'))
      isWriteHeld = true
    })

    const sent = (): string[] => writes.map((write) => write.sent)

    it('lets quick changes land one after another, without an error', async () => {
      const results = [
        await request(target('THERM01'), 21.5),
        await request(target('THERM01'), 22),
        await request(target('THERM01'), 22.5),
      ]
      expect(sent()).toEqual(['HEAT 21.5'])
      await acceptLast()
      await acceptLast()
      await acceptLast()

      expect(sent()).toEqual(['HEAT 21.5', 'HEAT 22', 'HEAT 22.5'])
      expect(results.map((result) => result.outcome)).toEqual(['done', 'done', 'done'])
      expect(target('THERM01').value).toBe(22.5)
    })

    it('replaces an older change that hangs, and says that it failed', async () => {
      const older = await request(target('THERM01'), 22)
      const newer = await request(target('THERM01'), 23)
      await jest.advanceTimersByTimeAsync(SETTLED_MS)
      expect(sent()).toEqual(['HEAT 22', 'HEAT 23'])
      await acceptLast()

      expect([older.outcome, newer.outcome]).toEqual([NO_RESPONSE, 'done'])
    })

    it('does not lose an Off when Eco is switched on right after it', async () => {
      await deliver(ecoTrait('THERM01', 'ON'))
      const off = await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.OFF)
      const on = await request(eco('THERM01'), true)
      await jest.advanceTimersByTimeAsync(SETTLED_MS)
      expect(sent()).toEqual(['eco OFF, OFF 21'])
      await acceptLast()
      await acceptLast()

      expect(sent()).toEqual(['eco OFF, OFF 21', 'eco ON'])
      expect([off.outcome, on.outcome]).toEqual(['done', 'done'])
    })

    it('ends Eco with the Off when the change that should have ended it hangs', async () => {
      // Nest has not reported the Eco from the house switch yet.
      const on = await request(eco(GLOBAL_ECO_DEVICE_ID), true)
      await acceptLast()
      await request(target('THERM01'), 22)
      const off = await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.OFF)
      await acceptLast()

      expect(sent()).toEqual(['eco ON', 'eco OFF, HEAT 22', 'eco OFF, OFF 22'])
      expect([on.outcome, off.outcome]).toEqual(['done', 'done'])
    })

    it('does not switch a thermostat on again that was switched off at the wall', async () => {
      await request(target('THERM01'), 22)
      await deliver(switchedOff('THERM01'))
      await request(target('THERM01'), 23)
      await jest.advanceTimersByTimeAsync(SETTLED_MS)

      // The second change, and its retry once Nest has not answered in time.
      expect(sent()).toEqual(['HEAT 22', 'OFF 23'])
      await jest.advanceTimersByTimeAsync(BATCH_UPDATE_TIMEOUT_MS)
      expect(sent()).toEqual(['HEAT 22', 'OFF 23', 'OFF 23'])
    })

    it('does not switch it on again with the retry of a change either', async () => {
      await request(target('THERM01'), 22)
      await deliver(switchedOff('THERM01'))
      await jest.advanceTimersByTimeAsync(BATCH_UPDATE_TIMEOUT_MS)

      expect(sent()).toEqual(['HEAT 22', 'OFF 22'])
    })
  })

  it('sends Off at once while a temperature change hangs', async () => {
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'))
    isWriteHeld = true
    const { TargetHeatingCoolingState } = api.hap.Characteristic

    const older = target('THERM01').handleSetRequest(23)
    await jest.advanceTimersByTimeAsync(1)
    expect(writes).toHaveLength(1)
    const off = mode('THERM01').handleSetRequest(TargetHeatingCoolingState.OFF)
    await jest.advanceTimersByTimeAsync(1)

    expect(writes).toHaveLength(2)
    writes[1]?.accept()
    await jest.advanceTimersByTimeAsync(1)
    await expect(Promise.all([older, off])).resolves.toBeDefined()
  })

  it('still sends a change while Google cannot renew a token that works', async () => {
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'))
    isGoogleDown = true
    await jest.advanceTimersByTimeAsync(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS)
    await deliver(thermostat('THERM01'))

    const change = target('THERM01').handleSetRequest(22)
    await jest.advanceTimersByTimeAsync(1)

    expect(writes).toHaveLength(1)
    await expect(change).resolves.toBeUndefined()
  })
})
