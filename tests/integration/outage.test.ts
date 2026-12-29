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
  LATE_REPORT_MS,
  NEST_TOKEN_LIFETIME_SEC,
  PLATFORM_NAME,
  SESSION_EXPIRY_MARGIN_MS,
  THERMOSTAT_WRITE_ECHO_MAX_MS,
  WRITE_HANG_MS,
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

const SESSION = {
  access_token: 'session-token',
  userid: '5551234',
  urls: { transport_url: 'https://czfe123.transport.home.nest.com' },
}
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

/** What a BatchUpdateState body asks for, such as `eco OFF, HEAT 22`. Off comes with the setpoint it keeps. */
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
      settings: { hvacMode: string, targetTemperatureHeat: { value: number }, targetTemperatureCool: { value: number } }
    }
    const setpoint = settings.hvacMode === 'COOL' ? settings.targetTemperatureCool : settings.targetTemperatureHeat
    return `${active?.value ? settings.hvacMode : 'OFF'} ${setpoint.value}`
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
  let writes: Array<{ sent: string, accept: () => void, refuse: (status?: number) => void }>
  /** The HTTP status Google answers a sign-in with. */
  let googleStatus: number
  let isGoogleSilent: boolean
  let signIns: number
  /** What Nest answers `/session` with. */
  let session: Record<string, unknown>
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
    googleStatus = 200
    isGoogleSilent = false
    signIns = 0
    session = SESSION
    isWriteHeld = false
    jest.spyOn(http2, 'connect').mockImplementation(observe.connect as never)
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://accounts.google.com/') && !isGoogleSilent) {
        signIns++
        return googleStatus === 200 ? json({ access_token: 'google-token' }) : new Response('', { status: googleStatus })
      }
      if (url.includes('issue_jwt')) {
        return json({ jwt: 'nest-token' })
      }
      if (url.includes('/session')) {
        return json(session)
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
          const refuse = (status = 500): void => resolve(new Response('', { status }))
          writes.push({ sent: describeWrite(init?.body), accept, refuse })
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
  /** A thermostat that heats and cools, set to 21 °C and 26 °C. */
  const dualSystem = (deviceId: string, hvacMode = 'HEAT'): TraitFixture[] => thermostat(deviceId).map((trait) => {
    if (trait.key === 'hvac_equipment_capabilities') {
      return { ...trait, value: { canHeat: 1, canCool: 1 } }
    }
    return trait.key === 'target_temperature_settings'
      ? { ...trait, value: { active: { value: 1 }, settings: { hvacMode, targetTemperatureHeat: { value: 21 }, targetTemperatureCool: { value: 26 } } } }
      : trait
  })
  /** What Nest reports once the heat is set to a temperature. */
  const heatingTo = (deviceId: string, celsius: number): TraitFixture[] => [{
    resourceId: `DEVICE_${deviceId}`,
    key: 'target_temperature_settings',
    typeName: 'nest.trait.hvac.TargetTemperatureSettingsTrait',
    value: { active: { value: 1 }, settings: { hvacMode: 'HEAT', targetTemperatureHeat: { value: celsius } } },
  }]
  /** What Nest reports once an "off" keeps that temperature. */
  const offAt = (deviceId: string, celsius: number): TraitFixture[] => heatingTo(deviceId, celsius)
    .map((trait) => ({ ...trait, value: { ...trait.value, active: {} } }))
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
  async function request(
    change: { handleSetRequest: (value: never, phone: never) => Promise<unknown> },
    value: unknown,
    phone?: object,
  ) {
    const result = { outcome: 'waiting' as unknown }
    change.handleSetRequest(value as never, phone as never)
      .then(() => { result.outcome = 'done' }, (status: unknown) => { result.outcome = status })
    await jest.advanceTimersByTimeAsync(1)
    return result
  }

  /** Nest accepts the write with this index. */
  async function accept(index: number): Promise<void> {
    writes.at(index)?.accept()
    await jest.advanceTimersByTimeAsync(1)
  }
  const acceptLast = (): Promise<void> => accept(-1)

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

    expect(writes.map((write) => write.sent)).toEqual(['eco OFF, OFF 20', 'eco OFF, HEAT 20'])
  })

  describe.each([
    ['Google answers HTTP 403', /^Google refused the sign-in for now \(HTTP 403\)/, () => { googleStatus = 403 }],
    ['a session answer has no user ID', /^The Nest session response is missing userid/, () => { session = { ...SESSION, userid: undefined } }],
  ])('while %s', (_label, problem, refuse) => {
    const allow = (): void => {
      googleStatus = 200
      session = SESSION
    }

    it('keeps trying at startup, less and less often, and starts once it works', async () => {
      refuse()
      await launch()
      await jest.advanceTimersByTimeAsync(3 * HOUR_MS)

      expect(log.errors).toEqual([expect.stringMatching(problem)])
      expect(log.errors[0]).toMatch(/The plugin keeps trying, at most an hour apart/)
      expect(log.warns.filter((line) => line.includes('retrying in'))).toEqual([])
      expect(signIns).toBeGreaterThan(5)
      expect(signIns).toBeLessThan(15)

      allow()
      await jest.advanceTimersByTimeAsync(HOUR_MS)
      expect(log.infos).toContain('Connected to Nest')
    })

    it('uses its session to the end, then shows No Response, and comes back by itself', async () => {
      await launch()
      await deliver(thermostat('THERM01'))
      refuse()
      await jest.advanceTimersByTimeAsync(NEST_TOKEN_LIFETIME_SEC * 1_000 - 2 * SETTLED_MS)
      await deliver(thermostat('THERM01'))
      await expect(temperature('THERM01').handleGetRequest()).resolves.toBe(19.5)

      await loseObserve(3 * HOUR_MS)
      await expect(temperature('THERM01').handleGetRequest()).rejects.toBe(NO_RESPONSE)
      expect(log.errors).toEqual([expect.stringMatching(problem)])

      allow()
      await jest.advanceTimersByTimeAsync(HOUR_MS)
      expect(log.infos).toContain('Sign-in works again')
      await restoreObserve()
      await deliver(thermostat('THERM01'))
      await expect(temperature('THERM01').handleGetRequest()).resolves.toBe(19.5)
    })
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

    it('sends a slider that is dragged quickly in two writes, without an error', async () => {
      const results = []
      for (const step of [21.5, 22, 22.5, 23]) {
        results.push(await request(target('THERM01'), step))
      }
      expect(sent()).toEqual(['HEAT 21.5'])
      // Nest takes its time, but it answers.
      await jest.advanceTimersByTimeAsync(3_000)
      await acceptLast()
      await jest.advanceTimersByTimeAsync(3_000)
      await acceptLast()

      expect(sent()).toEqual(['HEAT 21.5', 'HEAT 23'])
      expect(results.map((result) => result.outcome)).toEqual(['done', 'done', 'done', 'done'])
      expect(target('THERM01').value).toBe(23)
    })

    it('puts a newer change in the place of one that hangs, and answers both', async () => {
      const older = await request(target('THERM01'), 22)
      const newer = await request(target('THERM01'), 23)
      await jest.advanceTimersByTimeAsync(SETTLED_MS)
      expect(sent()).toEqual(['HEAT 22', 'HEAT 23'])
      expect([older.outcome, newer.outcome]).toEqual(['waiting', 'waiting'])
      await acceptLast()

      expect([older.outcome, newer.outcome]).toEqual(['done', 'done'])
      expect(target('THERM01').value).toBe(23)
    })

    describe('on a system that heats and cools', () => {
      beforeEach(() => deliver(dualSystem('THERM01')))

      /** A scene that sets both in one HomeKit request, with the temperature first. */
      async function scene(temperatureC: number, hvacMode: number) {
        return Promise.all([request(target('THERM01'), temperatureC), request(mode('THERM01'), hvacMode)])
      }

      it.each([
        ['Nest answers', true],
        ['hangs', false],
      ])('keeps the heating setpoint when a scene to cool, which %s, is taken back', async (_label, isAnswered) => {
        const { COOL, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
        await scene(25, COOL)
        const back = await request(mode('THERM01'), HEAT)
        if (isAnswered) {
          await acceptLast()
        }
        await jest.advanceTimersByTimeAsync(SETTLED_MS)
        await acceptLast()

        expect(sent()).toEqual(['COOL 25', 'HEAT 21'])
        expect(back.outcome).toBe('done')
      })

      it('keeps both setpoints when Off ends a scene that is on its way', async () => {
        const { COOL, HEAT, OFF } = api.hap.Characteristic.TargetHeatingCoolingState
        await scene(25, COOL)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await request(mode('THERM01'), HEAT)
        await acceptLast()
        await request(mode('THERM01'), COOL)

        expect(sent()).toEqual(['COOL 25', 'OFF 25', 'HEAT 21', 'COOL 25'])
      })
    })

    it('keeps a temperature that was set while the thermostat was off', async () => {
      await deliver(switchedOff('THERM01'))
      await request(target('THERM01'), 24)
      await acceptLast()
      // Nest has not reported it yet.
      await expect(target('THERM01').handleGetRequest()).resolves.toBe(24)
      await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.HEAT)

      expect(sent()).toEqual(['OFF 24', 'HEAT 24'])
    })

    describe('and a newer change overtakes one that is slow at Nest', () => {
      const OFF = 0
      const HEAT = 1

      /** Nest reports something, and little time passes. */
      async function report(traits: TraitFixture[]): Promise<void> {
        const connection = await observe.session()
        connection.push(buildFrame(traits))
        await jest.advanceTimersByTimeAsync(1_000)
      }

      it('sends the newer one once more as soon as Nest takes the older one after it', async () => {
        await request(target('THERM01'), 23)
        const off = await request(mode('THERM01'), OFF)
        await acceptLast()
        await deliver(switchedOff('THERM01'))
        expect(off.outcome).toBe('done')
        expect(sent()).toEqual(['HEAT 23', 'OFF 23'])

        // The heat is back on now.
        await accept(0)
        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        await acceptLast()
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)
        expect(sent()).toHaveLength(3)
      })

      it('includes what followed since', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await request(eco('THERM01'), true)
        await acceptLast()
        await accept(0)

        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'eco ON', 'OFF 23', 'eco ON'])
      })

      it('sends nothing more when Nest never takes the older one', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
      })

      it('sends the newer one once more when Nest answers the older one first, but can have taken it last', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await accept(0)
        expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
        await acceptLast()
        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        await acceptLast()

        expect(sent()).toHaveLength(3)
      })

      it('sends nothing more when a report had shown the older one before the newer one went out', async () => {
        const change = await request(target('THERM01'), 23)
        await report(heatingTo('THERM01', 23))
        expect(change.outcome).toBe('done')
        await request(target('THERM01'), 24)
        await accept(0)
        await acceptLast()

        expect(sent()).toEqual(['HEAT 23', 'HEAT 24'])
      })

      it('still sends it once more when Nest has just refused the session', async () => {
        // A new session that Nest refuses is not renewed.
        await jest.advanceTimersByTimeAsync(HOUR_MS / 2)
        await deliver(thermostat('THERM01'), thermostat('THERM02'))
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await request(target('THERM02'), 22)
        writes.at(-1)?.refuse(401)
        await jest.advanceTimersByTimeAsync(1)
        await accept(0)
        await jest.advanceTimersByTimeAsync(SETTLED_MS)

        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'eco OFF, HEAT 22', 'OFF 23'])
      })

      it('is done when a report shows that Nest took it, although the newer one failed', async () => {
        const change = await request(target('THERM01'), 23)
        const off = await request(mode('THERM01'), OFF)
        await deliver(heatingTo('THERM01', 23))
        writes.at(-1)?.refuse()
        await jest.advanceTimersByTimeAsync(1)

        expect([change.outcome, off.outcome]).toEqual(['done', NO_RESPONSE])
      })

      it('keeps showing the newer one while the report of the older one is still to come', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await deliver(offAt('THERM01', 23))
        await accept(0)
        await acceptLast()
        await report(heatingTo('THERM01', 23))

        await expect(mode('THERM01').handleGetRequest()).resolves.toBe(OFF)
        await request(target('THERM01'), 24)
        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23', 'OFF 24'])
      })

      it('does the same for Eco', async () => {
        await deliver(ecoTrait('THERM01', 'OFF'))
        await request(eco('THERM01'), true)
        await acceptLast()
        await deliver(ecoTrait('THERM01', 'ON'))
        await request(eco('THERM01'), false)
        await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
        await request(eco('THERM01'), true)
        await acceptLast()
        await accept(1)
        await acceptLast()
        expect(sent()).toEqual(['eco ON', 'eco OFF', 'eco ON', 'eco ON'])
        await report(ecoTrait('THERM01', 'OFF'))

        await expect(eco('THERM01').handleGetRequest()).resolves.toBe(true)
      })

      it('shows a change at the wall that comes after all of that', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await deliver(offAt('THERM01', 23))
        await accept(0)
        await acceptLast()
        // Nest never reports the older one, because the newer one followed so soon.
        await jest.advanceTimersByTimeAsync(LATE_REPORT_MS)
        await report(heatingTo('THERM01', 23))

        await expect(mode('THERM01').handleGetRequest()).resolves.toBe(HEAT)
        await request(target('THERM01'), 24)
        expect(sent().at(-1)).toBe('HEAT 24')
      })

      it('gives a repeat one attempt, so that it cannot undo what somebody does at the wall later', async () => {
        await request(target('THERM01'), 22)
        await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
        await request(target('THERM01'), 23)
        await acceptLast()
        await accept(0)
        await jest.advanceTimersByTimeAsync(3 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 22', 'HEAT 23', 'HEAT 23'])
      })

      it('does not retry the repeat of an Off either, because somebody can have turned the heat on since', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await deliver(switchedOff('THERM01'))
        await accept(0)
        await deliver(heatingTo('THERM01', 23))
        await jest.advanceTimersByTimeAsync(3 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
      })

      it('does not take the report of an earlier Off for that of its repeat', async () => {
        await request(target('THERM01'), 23)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        await accept(0)
        const connection = await observe.session()
        connection.push(buildFrame(switchedOff('THERM01')))
        await jest.advanceTimersByTimeAsync(1_000)
        await request(mode('THERM01'), HEAT)

        // Heat waits. The repeat can still land, and would switch it off again.
        expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        await acceptLast()
        expect(sent()).toHaveLength(4)
      })

      it('leaves out of a repeat what somebody has set at the wall', async () => {
        await request(target('THERM01'), 22)
        await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
        await request(target('THERM01'), 23)
        await acceptLast()
        await deliver(heatingTo('THERM01', 23))
        await deliver(heatingTo('THERM01', 18))
        await accept(0)

        expect(sent()).toEqual(['HEAT 22', 'HEAT 23'])
      })

      it('never switches the heat on with a repeat while Nest reports Off', async () => {
        await deliver(switchedOff('THERM01'))
        await request(target('THERM01'), 22)
        await jest.advanceTimersByTimeAsync(WRITE_HANG_MS)
        await request(mode('THERM01'), HEAT)
        await acceptLast()
        await deliver(switchedOff('THERM01'))
        await accept(0)

        expect(sent()).toEqual(['OFF 22', 'HEAT 22'])
      })

      it('does not take a report of what was there before for the older one', async () => {
        await request(target('THERM01'), 21)
        await request(mode('THERM01'), OFF)
        await acceptLast()
        // Only the room got warmer. Nest has not reported the Off yet.
        await deliver(thermostat('THERM01').flatMap((trait) => trait.key === 'backplate_temperature'
          ? [{ ...trait, value: { temperature: { value: { value: 20 } } } }]
          : []))
        expect(sent()).toEqual(['HEAT 21', 'OFF 21'])

        // It lands only now.
        await accept(0)
        expect(sent()).toEqual(['HEAT 21', 'OFF 21', 'OFF 21'])
      })

      describe('and the answer to the older one is missing', () => {
        /** The Off has overtaken a temperature change, and Nest has taken and reported it. */
        beforeEach(async () => {
          await request(target('THERM01'), 23)
          await request(mode('THERM01'), OFF)
          await acceptLast()
          await deliver(switchedOff('THERM01'))
          expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
        })

        it.each([
          ['can still come', 0],
          ['got lost', BATCH_UPDATE_TIMEOUT_MS],
        ])('sends the Off once more when Nest reports the older one, whose answer %s', async (_label, waitMs) => {
          await jest.advanceTimersByTimeAsync(waitMs)
          await deliver(heatingTo('THERM01', 23))

          expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        })

        it('keeps the heat on when somebody sets another temperature at the wall', async () => {
          await deliver(heatingTo('THERM01', 25))
          await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

          expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
        })

        it('sends nothing more when the answer comes after the report', async () => {
          await deliver(heatingTo('THERM01', 23))
          await acceptLast()
          await deliver(switchedOff('THERM01'))
          await accept(0)

          expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        })

        it('sends nothing more when somebody turns it on again after that', async () => {
          await deliver(heatingTo('THERM01', 23))
          await acceptLast()
          await deliver(switchedOff('THERM01'))
          await deliver(heatingTo('THERM01', 23))

          expect(sent()).toEqual(['HEAT 23', 'OFF 23', 'OFF 23'])
        })

        it('sends nothing more when Nest refused the older one', async () => {
          writes[0]?.refuse()
          await deliver(heatingTo('THERM01', 23))

          expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
        })

        it('keeps the heat on that somebody turns on when the older one can no longer land', async () => {
          await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS)
          await deliver(heatingTo('THERM01', 23))

          expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
        })
      })

      it('answers each change as soon as Nest takes it', async () => {
        const change = await request(target('THERM01'), 23)
        const off = await request(mode('THERM01'), OFF)
        await accept(0)

        expect([change.outcome, off.outcome]).toEqual(['done', 'waiting'])
      })

      it('is done once Nest reports it, although Nest has not answered', async () => {
        await request(target('THERM01'), 23)
        const off = await request(mode('THERM01'), OFF)
        await deliver(offAt('THERM01', 23))
        expect(off.outcome).toBe('done')

        // Somebody turns it on at the wall.
        await deliver(heatingTo('THERM01', 25))
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)
        expect(sent()).toEqual(['HEAT 23', 'OFF 23'])
      })
    })

    describe('and only one half of a scene hangs', () => {
      const HEAT = 1

      it('answers the half that Nest took', async () => {
        const [change, on] = await Promise.all([request(target('THERM01'), 23), request(eco('THERM01'), true)])
        expect(sent()).toEqual(['HEAT 23', 'eco ON'])
        await accept(0)

        expect([change?.outcome, on?.outcome]).toEqual(['done', 'waiting'])
      })

      it('does not send that half again with the next change', async () => {
        await deliver(switchedOff('THERM01'))
        await Promise.all([request(mode('THERM01'), HEAT), request(eco('THERM01'), true)])
        await accept(0)
        await deliver(thermostat('THERM01'))
        // Somebody switches it off at the wall.
        await deliver(switchedOff('THERM01'))
        await request(eco('THERM01'), false)

        expect(sent()).toEqual(['HEAT 21', 'eco ON', 'eco OFF'])
      })
    })

    describe('and somebody changes the mode at the wall meanwhile', () => {
      const HEAT = 1

      it('does not take a temperature for done that Nest never got', async () => {
        await deliver(dualSystem('THERM01'))
        const change = await request(target('THERM01'), 23)
        await deliver(dualSystem('THERM01', 'COOL'))

        expect(change.outcome).toBe('waiting')
      })

      it('gives up a mode that waits too, because it is older', async () => {
        await deliver(dualSystem('THERM01', 'COOL'))
        const taps = [await request(mode('THERM01'), HEAT), await request(mode('THERM01'), HEAT)]
        await deliver(switchedOff('THERM01'))
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 21'])
        expect(taps.map((tap) => tap.outcome)).toEqual([NO_RESPONSE, NO_RESPONSE])
      })
    })

    it('logs a change also when the report of it comes before the answer', async () => {
      await request(target('THERM01'), 23)
      await deliver(heatingTo('THERM01', 23))
      await acceptLast()

      expect(log.infos.filter((line) => line.includes('set Heat 23.0'))).toHaveLength(1)
    })

    it('does not start an Off over when it is asked for again', async () => {
      const first = await request(mode('THERM01'), 0)
      await jest.advanceTimersByTimeAsync(WRITE_HANG_MS - 1_000)
      const second = await request(mode('THERM01'), 0)
      expect(sent()).toEqual(['OFF 21'])
      await acceptLast()
      await acceptLast()

      expect([first.outcome, second.outcome]).toEqual(['done', 'done'])
    })

    it('ends Eco with a temperature that comes right after Eco was switched off and on', async () => {
      await deliver(ecoTrait('THERM01', 'ON'))
      await request(eco('THERM01'), false)
      await acceptLast()
      await request(eco('THERM01'), true)
      await acceptLast()
      // The report of the first change, a moment after the second one was taken.
      await deliver(ecoTrait('THERM01', 'OFF'))
      await expect(eco('THERM01').handleGetRequest()).resolves.toBe(true)

      await request(target('THERM01'), 22)
      expect(sent()).toEqual(['eco OFF', 'eco ON', 'eco OFF, HEAT 22'])
    })

    it.each([
      ['Eco', 1, ['done', NO_RESPONSE]],
      ['the temperature', 0, [NO_RESPONSE, 'done']],
    ])('answers the rest of a scene as done when Nest refuses only %s', async (_label, refused, expected) => {
      const results = await Promise.all([request(target('THERM01'), 23), request(eco('THERM01'), true)])
      expect(sent()).toEqual(['HEAT 23', 'eco ON'])
      writes.forEach((write, index) => index === refused ? write.refuse() : write.accept())
      await jest.advanceTimersByTimeAsync(1)

      expect(results.map((result) => result.outcome)).toEqual(expected)
    })

    it('switches Eco in six rooms before HomeKit gives up, also when Nest is slow', async () => {
      const others = ['THERM02', 'THERM03', 'THERM04', 'THERM05', 'THERM06']
      await deliver(...others.flatMap((id) => [thermostat(id), ecoTrait(id, 'OFF')]))
      const house = await request(eco(GLOBAL_ECO_DEVICE_ID), true)
      for (let answered = 0, seconds = 0; seconds < 8; seconds += 4) {
        await jest.advanceTimersByTimeAsync(4_000)
        const open = writes.slice(answered)
        answered = writes.length
        open.forEach((write) => write.accept())
      }
      await jest.advanceTimersByTimeAsync(1)

      expect(house.outcome).toBe('done')
    })

    describe('and two phones set the temperature', () => {
      const events = (): unknown[] => {
        const values: unknown[] = []
        target('THERM01').on('change' as never, ((change: { reason: string, newValue: unknown }) => {
          if (change.reason === 'event') {
            values.push(change.newValue)
          }
        }) as never)
        return values
      }

      it('tells both what it is now, because HAP leaves the last one with the older value', async () => {
        const told = events()
        await request(target('THERM01'), 22, { phone: 1 })
        await request(target('THERM01'), 23, { phone: 2 })
        await acceptLast()
        expect(told).toEqual([])
        await acceptLast()

        expect(told).toEqual([23])
      })

      it('says nothing extra to a single phone, whose slider would jump back', async () => {
        const told = events()
        const phone = { phone: 1 }
        for (const celsius of [21.5, 22, 22.5]) {
          await request(target('THERM01'), celsius, phone)
          await acceptLast()
        }

        expect(sent()).toHaveLength(3)
        expect(told).toEqual([])
      })
    })

    describe('and a mode change hangs', () => {
      const HEAT = 1

      it('is done once Nest reports it, and is not sent again after an Off at the wall', async () => {
        await deliver(switchedOff('THERM01'))
        const heat = await request(mode('THERM01'), HEAT)
        await deliver(thermostat('THERM01'))
        expect(heat.outcome).toBe('done')
        await deliver(switchedOff('THERM01'))
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 21'])
      })

      it('is given up when somebody switches the thermostat off before it landed', async () => {
        const heat = await request(mode('THERM01'), HEAT)
        await deliver(switchedOff('THERM01'))
        expect(heat.outcome).toBe(NO_RESPONSE)
        await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['HEAT 21'])
      })

      it('is not taken for done by the late report of an older change', async () => {
        await deliver(switchedOff('THERM01'))
        for (const value of [HEAT, 0]) {
          await request(mode('THERM01'), value)
          await acceptLast()
        }
        const heat = await request(mode('THERM01'), HEAT)
        await deliver(thermostat('THERM01'))
        expect(heat.outcome).toBe('waiting')

        await jest.advanceTimersByTimeAsync(BATCH_UPDATE_TIMEOUT_MS)
        expect(sent()).toEqual(['HEAT 21', 'OFF 21', 'HEAT 21', 'HEAT 21'])
      })

      it('is sent again when nothing says that it landed, and an Off always is', async () => {
        const off = await request(mode('THERM01'), 0)
        await deliver(thermostat('THERM01').filter((trait) => trait.key === 'backplate_temperature'))
        expect(off.outcome).toBe('waiting')
        await jest.advanceTimersByTimeAsync(BATCH_UPDATE_TIMEOUT_MS)

        expect(sent()).toEqual(['OFF 21', 'OFF 21'])
      })
    })

    it('does not repeat a change that hung once the same change was made again', async () => {
      const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
      await deliver(switchedOff('THERM01'))
      const first = await request(mode('THERM01'), HEAT)
      await jest.advanceTimersByTimeAsync(5_000)
      const second = await request(mode('THERM01'), HEAT)
      await acceptLast()
      expect([first.outcome, second.outcome]).toEqual(['done', 'done'])
      await deliver(thermostat('THERM01'))

      // Somebody switches it off at the wall. The first request is still open.
      await deliver(switchedOff('THERM01'))
      await jest.advanceTimersByTimeAsync(2 * BATCH_UPDATE_TIMEOUT_MS)

      expect(sent()).toEqual(['HEAT 21', 'HEAT 21'])
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(OFF)
    })

    it('does not keep the other rooms waiting for Eco while one thermostat hangs', async () => {
      const others = ['THERM02', 'THERM03', 'THERM04', 'THERM05']
      await deliver(...others.flatMap((id) => [thermostat(id), ecoTrait(id, 'OFF')]), ecoTrait('THERM01', 'ON'))
      await request(target('THERM01'), 22)
      const house = await request(eco(GLOBAL_ECO_DEVICE_ID), true)
      // Three at a time.
      expect(sent()).toEqual(['eco OFF, HEAT 22', 'eco ON', 'eco ON', 'eco ON'])
      writes[1]?.accept()
      writes[2]?.accept()
      await acceptLast()
      expect(sent()).toEqual(['eco OFF, HEAT 22', 'eco ON', 'eco ON', 'eco ON', 'eco ON'])
      await acceptLast()

      await jest.advanceTimersByTimeAsync(SETTLED_MS)
      writes.forEach((write) => write.accept())
      await jest.advanceTimersByTimeAsync(1)
      expect(house.outcome).toBe('done')
      // And once more, because Nest answered the one that hung in between.
      expect(sent().slice(5)).toEqual(['HEAT 22', 'eco ON', 'HEAT 22', 'eco ON'])
    })

    describe('on a thermostat that only REST reports', () => {
      beforeEach(async () => {
        const shared = { target_temperature_type: 'cool', target_temperature: 20, target_temperature_low: 20, target_temperature_high: 24, can_heat: true, can_cool: true }
        buckets = [
          ...buckets,
          { object_key: 'shared.THERM05', object_revision: 1, object_timestamp: 1, value: shared },
          { object_key: 'device.THERM05', object_revision: 1, object_timestamp: 1, value: { serial_number: 'THERM05' } },
        ]
        answerSubscribe(json({ objects: buckets }))
        await jest.advanceTimersByTimeAsync(SETTLED_MS)
      })

      it('keeps the cooling setpoint when it is switched off', async () => {
        await request(mode('THERM05'), api.hap.Characteristic.TargetHeatingCoolingState.OFF)

        expect(sent()).toEqual(['eco OFF, OFF 20'])
      })

      it('does not wait for a report of Eco, which REST never gives', async () => {
        isWriteHeld = false
        const house = await request(eco(GLOBAL_ECO_DEVICE_ID), true)
        await deliver(ecoTrait('THERM01', 'ON'))
        await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS)

        expect(sent()).toEqual(['eco ON', 'eco ON'])
        expect(house.outcome).toBe('done')
        expect(log.warns.filter((line) => line.includes('not confirmed'))).toEqual([])
      })
    })

    it('does not lose an Off when Eco is switched on right after it', async () => {
      await deliver(ecoTrait('THERM01', 'ON'))
      const off = await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.OFF)
      const on = await request(eco('THERM01'), true)
      expect(sent()).toEqual(['eco OFF, OFF 21'])
      await acceptLast()
      await acceptLast()

      expect(sent()).toEqual(['eco OFF, OFF 21', 'eco ON'])
      expect([off.outcome, on.outcome]).toEqual(['done', 'done'])
    })

    it('sends an Off that hangs again together with the Eco that was switched on after it', async () => {
      await deliver(ecoTrait('THERM01', 'ON'))
      const off = await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.OFF)
      const on = await request(eco('THERM01'), true)
      await jest.advanceTimersByTimeAsync(SETTLED_MS)
      writes.forEach((write) => write.accept())
      await jest.advanceTimersByTimeAsync(1)

      expect([off.outcome, on.outcome]).toEqual(['done', 'done'])
      // And once more, because Nest answered the one that hung in between.
      expect(sent()).toEqual(['eco OFF, OFF 21', 'OFF 21', 'eco ON', 'OFF 21', 'eco ON'])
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

    it('shows Off, and keeps it, when Nest took a change just before somebody switched it off', async () => {
      const change = await request(target('THERM01'), 22)
      await acceptLast()
      expect(change.outcome).toBe('done')
      // Nest reports the Off before it has reported the temperature.
      await deliver(switchedOff('THERM01'))
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(0)
      await expect(target('THERM01').handleGetRequest()).resolves.toBe(22)

      await request(target('THERM01'), 23)
      await acceptLast()

      expect(sent()).toEqual(['HEAT 22', 'OFF 23'])
      expect(mode('THERM01').value).toBe(0)
    })

    it('keeps a mode that was switched and switched straight back, whatever Nest reports late', async () => {
      const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
      await request(mode('THERM01'), OFF)
      await acceptLast()
      await request(mode('THERM01'), HEAT)
      await acceptLast()
      // The report of the first change, a moment after the second one was taken.
      await deliver(switchedOff('THERM01'))
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(HEAT)

      await request(target('THERM01'), 22)
      await acceptLast()
      expect(sent()).toEqual(['OFF 21', 'HEAT 21', 'HEAT 22'])

      // Once Nest has reported the last change, a later Off is somebody else's.
      await deliver(thermostat('THERM01').map((trait) => trait.key === 'target_temperature_settings'
        ? { ...trait, value: { ...trait.value, settings: { hvacMode: 'HEAT', targetTemperatureHeat: { value: 22 } } } }
        : trait))
      await deliver(switchedOff('THERM01'))
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(OFF)
    })

    it('keeps the newer mode when it waited for the older one', async () => {
      const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
      await request(mode('THERM01'), OFF)
      await request(mode('THERM01'), HEAT)
      await acceptLast()
      await acceptLast()
      await request(target('THERM01'), 22)

      expect(sent()).toEqual(['OFF 21', 'HEAT 21', 'HEAT 22'])
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(HEAT)
    })

    it('keeps the newer mode when Nest reports the older one while it is on its way', async () => {
      const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
      await request(mode('THERM01'), OFF)
      await acceptLast()
      await request(mode('THERM01'), HEAT)
      const connection = await observe.session()
      connection.push(buildFrame(switchedOff('THERM01')))
      await jest.advanceTimersByTimeAsync(1_000)
      await acceptLast()

      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(HEAT)
      await request(target('THERM01'), 22)
      expect(sent()).toEqual(['OFF 21', 'HEAT 21', 'HEAT 22'])
    })

    it('does not warn when Nest reports only the last of two changes that cancel out', async () => {
      const { OFF, HEAT } = api.hap.Characteristic.TargetHeatingCoolingState
      await request(mode('THERM01'), OFF)
      await acceptLast()
      await request(mode('THERM01'), HEAT)
      await acceptLast()
      await jest.advanceTimersByTimeAsync(THERMOSTAT_WRITE_ECHO_MAX_MS + SETTLED_MS)

      expect(log.warns.filter((line) => line.includes('not confirmed'))).toEqual([])
      await expect(mode('THERM01').handleGetRequest()).resolves.toBe(HEAT)
    })

    it('keeps a mode that Nest took until Nest reports it, also after another change', async () => {
      await deliver(switchedOff('THERM01'))
      await request(mode('THERM01'), api.hap.Characteristic.TargetHeatingCoolingState.HEAT)
      await acceptLast()
      await request(target('THERM01'), 22)
      await acceptLast()
      await request(target('THERM01'), 23)

      expect(sent()).toEqual(['HEAT 21', 'HEAT 22', 'HEAT 23'])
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
    googleStatus = 503
    await jest.advanceTimersByTimeAsync(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS)
    await deliver(thermostat('THERM01'))

    const change = target('THERM01').handleSetRequest(22)
    await jest.advanceTimersByTimeAsync(1)

    expect(writes).toHaveLength(1)
    await expect(change).resolves.toBeUndefined()
  })
})
