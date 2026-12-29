/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview What HomeKit is told through an outage and a recovery.
 *
 * The platform and the transport each decide part of it, so these cases run
 * both, with only the network and the clock replaced. They read and write the
 * way a phone does, through HAP.
 */

import http2 from 'node:http2'
import type { PlatformAccessory } from 'homebridge'
import {
  FEED_LOSS_GRACE_MS,
  NEST_TOKEN_LIFETIME_SEC,
  PLATFORM_NAME,
  SESSION_EXPIRY_MARGIN_MS,
} from '../../src/settings'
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

describe('an outage, as HomeKit sees it', () => {
  let api: FakeHomebridgeApi
  let log: ReturnType<typeof createHomebridgeLogging>
  let observe: ReturnType<typeof createFakeHttp2>
  /** Answers the next long poll. */
  let answerSubscribe: (response: Response) => void
  /** Every thermostat write Nest was sent, oldest first, with how to accept it. */
  let writes: Array<{ accept: () => void }>
  let isGoogleDown: boolean
  let isWriteHeld: boolean

  const json = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 })

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.UTC(2026, 0, 1) })
    api = new FakeHomebridgeApi()
    log = createHomebridgeLogging()
    observe = createFakeHttp2()
    writes = []
    isGoogleDown = false
    isWriteHeld = false
    jest.spyOn(http2, 'connect').mockImplementation(observe.connect as never)
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://accounts.google.com/')) {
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
        return json({ updated_buckets: [SENSOR, PROTECT] })
      }
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
        if (url.includes('BatchUpdateState')) {
          const accept = (): void => resolve(new Response(new Uint8Array(), { status: 200 }))
          writes.push({ accept })
          if (!isWriteHeld) {
            accept()
          }
        } else {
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
  const thermostat = (deviceId: string): TraitFixture[] => heatingThermostatTraits(`DEVICE_${deviceId}`)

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
    const offline = protectTraits('DEVICE_PROTECT01').map((trait) => trait.key === 'liveness'
      ? { ...trait, value: { status: 'LIVENESS_DEVICE_STATUS_UNREACHABLE' } }
      : trait)
    await deliver(offline)
    const { SmokeDetected } = api.hap.Characteristic
    const smoke = characteristic('PROTECT01', api.hap.Service.SmokeSensor, SmokeDetected)
    expect(smoke.value).toBe(SmokeDetected.SMOKE_DETECTED)
    await expect(smoke.handleGetRequest()).resolves.toBe(SmokeDetected.SMOKE_DETECTED)

    answerSubscribe(json({ objects: [{ ...PROTECT, object_revision: 2, value: { ...PROTECT.value, smoke_status: 0 } }] }))
    await jest.advanceTimersByTimeAsync(SETTLED_MS)

    expect(smoke.value).toBe(SmokeDetected.SMOKE_NOT_DETECTED)
    await expect(smoke.handleGetRequest()).rejects.toBe(NO_RESPONSE)
  })

  it('sends Off at once while a temperature change hangs', async () => {
    await launch({ allowThermostatControl: true })
    await deliver(thermostat('THERM01'))
    isWriteHeld = true
    const { TargetHeatingCoolingState } = api.hap.Characteristic
    const mode = characteristic('THERM01', api.hap.Service.Thermostat, TargetHeatingCoolingState)

    const older = target('THERM01').handleSetRequest(23)
    await jest.advanceTimersByTimeAsync(1)
    expect(writes).toHaveLength(1)
    const off = mode.handleSetRequest(TargetHeatingCoolingState.OFF)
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
