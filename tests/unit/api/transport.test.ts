/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Running both transports for the life of the plugin.
 *
 * The two loops are deliberately independent: a home where one transport is
 * broken should keep updating through the one that works, rather than going
 * dark. The other thing worth pinning down is that a rejected token stops the
 * loops instead of being retried every few seconds forever.
 */

import { CircuitBreaker, CircuitState } from '../../../src/api/circuit-breaker'
import { NestTransport } from '../../../src/api/transport'
import {
  FEED_LOSS_GRACE_MS,
  FORBIDDEN_FATAL_THRESHOLD,
  FRAME_DECODE_WINDOW,
  OBSERVE_IDLE_TIMEOUT_MS,
  REDISCOVERY_INTERVAL_MS,
  REST_ALARM_FEED_STALE_MS,
  REST_RESPONSE_STALE_MS,
  NEST_TOKEN_LIFETIME_SEC,
  SESSION_EXPIRY_MARGIN_MS,
  SESSION_REJECT_GRACE_MS,
  SESSION_RENEWAL_RETRY_MS,
  SIGN_IN_REFUSED_BASE_MS,
  WRITE_HEAD_START_MS,
  resolveEndpoints,
} from '../../../src/settings'
import { AuthenticationError, RateLimitError } from '../../../src/errors'
import type { FetchLike } from '../../../src/api/http'
import type { BucketMap } from '../../../src/types/nest'
import { loadSchemas, type TraitUpdate } from '../../../src/api/protobuf'
import { createFakeHttp2 } from '../../helpers/http2'
import { createRecordingLogger } from '../../helpers/logger'
import { createTokenSource } from '../../helpers/sign-in'
import { buildFrame, heatingThermostatTraits } from '../../helpers/observe-fixtures'

jest.mock('../../../src/utils/retry', () => {
  const actual = jest.requireActual<typeof import('../../../src/utils/retry')>(
    '../../../src/utils/retry',
  )
  // Yield to the event loop so open-breaker / 403 spin loops cannot starve
  // timers that stop the transport under test.
  return {
    ...actual,
    sleep: jest.fn(() => new Promise<void>((resolve) => setImmediate(resolve))),
  }
})

const endpoints = resolveEndpoints(false)

const SESSION_BODY = {
  access_token: 'session-token',
  userid: '5551234',
  urls: { transport_url: 'https://czfe123.transport.home.nest.com' },
}

const TOPAZ = {
  object_key: 'topaz.ABC123',
  object_revision: 1,
  object_timestamp: 1,
  value: { smoke_status: 0 },
}

/** A fetch that answers each Nest endpoint by URL, with the subscribe hanging. */
function createNestFetch(options: {
  sessionStatus?: number
  appLaunchStatus?: number
  /** When set, `/v5/subscribe` returns this status instead of parking. */
  subscribeStatus?: number
} = {}) {
  const calls: string[] = []

  const fetch = (async (url: unknown, init: RequestInit = {}) => {
    const target = String(url)
    calls.push(target)

    if (target.includes('/session')) {
      return new Response(JSON.stringify(SESSION_BODY), { status: options.sessionStatus ?? 200 })
    }
    if (target.includes('app_launch')) {
      return new Response(
        JSON.stringify({ updated_buckets: [TOPAZ] }),
        { status: options.appLaunchStatus ?? 200 },
      )
    }

    if (target.includes('/v5/subscribe') && options.subscribeStatus !== undefined) {
      return new Response('forbidden', { status: options.subscribeStatus })
    }

    // The subscribe long-poll parks until the client gives up, which is what it
    // does against a quiet house.
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      })
    })
  }) as unknown as FetchLike

  return { fetch, calls }
}

/**
 * Poll a condition instead of sleeping a fixed span.
 *
 * The `sleep` mock resolves via `setImmediate`, so a loop whose request fails
 * instantly can starve a `setTimeout`. Yielding through a timer each round
 * keeps the timers phase reachable.
 */
async function waitUntil(condition: () => boolean, attempts = 200): Promise<void> {
  for (let i = 0; i < attempts && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function createTransport(overrides: Partial<ConstructorParameters<typeof NestTransport>[0]> = {}) {
  const http2 = createFakeHttp2()
  const log = createRecordingLogger()
  const { fetch, calls } = createNestFetch()

  const traits: TraitUpdate[] = []
  const buckets: BucketMap[] = []
  const fatals: Error[] = []

  const transport = new NestTransport({
    auth: createTokenSource(),
    endpoints,
    log,
    fetchImpl: fetch,
    connect: http2.connect,
    onTraits: (batch) => traits.push(...batch),
    onBuckets: (map) => buckets.push(map),
    onFatal: (error) => fatals.push(error),
    ...overrides,
  })

  return { transport, http2, log, calls, traits, buckets, fatals }
}

describe('NestTransport', () => {
  it('shares one session open across concurrent callers', async () => {
    // Four call sites can race for a session: both run loops, app_launch, and
    // every write. Each caller that arrived during an in-flight open used to
    // start its own, so a five-thermostat global Eco press against a stale
    // session became fifteen authentication requests.
    const base = createNestFetch()
    let sessionCalls = 0
    const fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('/session')) {
        sessionCalls++
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      if (target.includes('BatchUpdateState')) {
        return new Response(new Uint8Array(), { status: 200 })
      }
      return base.fetch(target, init)
    }) as unknown as FetchLike

    const { transport } = createTransport({ fetchImpl: fetch })
    await transport.start()

    const opensAfterStart = sessionCalls

    await Promise.all(Array.from({ length: 5 }, (_, index) =>
      transport.updateEcoMode(`DEVICE_ABC${index}`, true)))

    // The session from start() is still fresh, so none of the five should have
    // re-opened it — and even if one had, the other four would share it.
    expect(sessionCalls).toBe(opensAfterStart)

    transport.stop()
  })

  it('does not re-open the session for an ordinary network failure', async () => {
    // Forcing a refresh on every retryable error turned one failed request into
    // four (the open itself retries), did it on both loops at once during any
    // shared outage, and answered an HTTP 429 by issuing more requests. A DNS
    // blip says nothing about whether the session is still valid.
    //
    // The transport is stopped from inside the fetch once enough subscribe
    // attempts have been observed: a 500 returns instantly, so letting the loop
    // run against a wall-clock timeout would spin.
    let sessionCalls = 0
    let subscribeCalls = 0
    let stop = (): void => undefined

    const fetch = (async (url: unknown) => {
      const target = String(url)
      if (target.includes('/session')) {
        sessionCalls++
        return new Response(JSON.stringify(SESSION_BODY), { status: 200 })
      }
      if (target.includes('app_launch')) {
        return new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
      }
      subscribeCalls++
      if (subscribeCalls >= 4) {
        stop()
      }
      return new Response('upstream boom', { status: 500 })
    }) as unknown as FetchLike

    const { transport } = createTransport({ fetchImpl: fetch })
    stop = () => transport.stop()

    await transport.start()
    const opensAfterStart = sessionCalls

    await waitUntil(() => subscribeCalls >= 4)
    transport.stop()

    expect(subscribeCalls).toBeGreaterThanOrEqual(4)
    expect(sessionCalls).toBe(opensAfterStart)
  })

  it('treats a 401 on subscribe as fatal rather than retrying it forever', async () => {
    // 401 is the one shape that actually implicates the session, so unlike an
    // ordinary network failure it must not be retried indefinitely.
    let subscribeCalls = 0
    let stop = (): void => undefined

    const fetch = (async (url: unknown) => {
      const target = String(url)
      if (target.includes('/session')) {
        return new Response(JSON.stringify(SESSION_BODY), { status: 200 })
      }
      if (target.includes('app_launch')) {
        return new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
      }
      subscribeCalls++
      if (subscribeCalls >= 2) {
        stop()
      }
      return new Response('nope', { status: 401 })
    }) as unknown as FetchLike

    const { transport, fatals } = createTransport({ fetchImpl: fetch })
    stop = () => transport.stop()

    await transport.start()
    await waitUntil(() => fatals.length > 0 || subscribeCalls >= 2)
    transport.stop()

    // 401 is AuthenticationError, which is fatal rather than retried forever.
    expect(fatals.length).toBeGreaterThan(0)
  })

  it('warns when Nest frames stop decoding altogether', async () => {
    // A pinned web-app version against an unversioned API means a Nest schema
    // change is the likeliest way this breaks, and its signature is every frame
    // decoding to nothing while the frame counter climbs and health stays green.
    const { transport, log, http2 } = createTransport()
    await transport.start()
    const connection = await http2.session()

    // Correctly framed but not a StreamBody: a length-prefixed run of 0xff.
    const garbage = Buffer.concat([
      Buffer.from([0x00, 0x05]),
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]),
    ])
    for (let i = 0; i < FRAME_DECODE_WINDOW + 5; i++) {
      connection.push(garbage)
    }
    transport.stop()

    expect(log.warns.join('\n')).toContain('updates unreadable')
    expect(log.warns.join('\n')).toContain('unreadable')
  })

  it('merges and publishes buckets when subscribe reports a change', async () => {
    // The happy path of the REST loop: a subscribe that actually returns data,
    // rather than parking until the client gives up.
    const changed = {
      object_key: 'topaz.ABC123',
      object_revision: 2,
      object_timestamp: 2,
      value: { smoke_status: 1 },
    }
    let subscribeCalls = 0
    let stop = (): void => undefined

    const fetch = (async (url: unknown) => {
      const target = String(url)
      if (target.includes('/session')) {
        return new Response(JSON.stringify(SESSION_BODY), { status: 200 })
      }
      if (target.includes('app_launch')) {
        return new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
      }
      subscribeCalls++
      if (subscribeCalls >= 2) {
        stop()
      }
      return new Response(JSON.stringify({ objects: [changed] }), { status: 200 })
    }) as unknown as FetchLike

    const { transport, buckets } = createTransport({ fetchImpl: fetch })
    stop = () => transport.stop()

    await transport.start()
    await waitUntil(() => buckets.length >= 2)
    transport.stop()

    // The revision the subscribe returned replaced the app_launch one.
    const latest = buckets[buckets.length - 1]!
    expect((latest.topaz as Record<string, { smoke_status?: number }>).ABC123.smoke_status).toBe(1)
    expect(transport.status.restCycles).toBeGreaterThan(0)
  })

  it('reports deltas and ages on the periodic status line', async () => {
    const { transport, log } = createTransport({ statusHeartbeatMs: 5 })
    await transport.start()

    await waitUntil(() => log.infos.some((line) => line.includes('Status:')))
    transport.stop()

    const line = log.infos.find((entry) => entry.includes('Status:'))!
    // Deltas rather than cumulative totals, plus the ages and states an
    // operator would otherwise have to diff across two lines to recover.
    expect(line).toMatch(/Observe \+\d+ \(last/)
    expect(line).toMatch(/REST \+\d+ \(last/)
    expect(line).toMatch(/ago\)/)
    expect(line).toMatch(/alarm feed (live|STALE)/)
  })

  it('keeps warning while a connected Observe stream stays silent', async () => {
    // The startup warning is one-shot, so a stream healthy at 60s and dead at
    // hour five produced nothing at all — despite Observe being the only source
    // of thermostat state. Rather than waiting out the ten-minute deadline, the
    // clock is advanced once a frame has landed.
    const realNow = Date.now
    const { transport, log, http2 } = createTransport({ observeSilenceCheckMs: 5 })

    try {
      await transport.start()
      const connection = await http2.session()
      connection.push(buildFrame(heatingThermostatTraits()))
      await waitUntil(() => transport.status.observeFrames > 0)

      let offset = 0
      jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
      offset = OBSERVE_IDLE_TIMEOUT_MS + 60_000

      await waitUntil(() => log.warns.some((line) => line.includes('no frames for')))

      expect(log.warns.join('\n')).toMatch(/Observe: no data for \d+s/)
    } finally {
      jest.restoreAllMocks()
      transport.stop()
    }
  })

  it('does not treat a timed-out subscribe as proof Nest is reachable', async () => {
    // A blackholed route and a quiet house both produce a full-length client
    // timeout, so elapsed time cannot separate them. Counting silence as a
    // successful cycle refreshed the Protect alarm-feed clock and reset the
    // breaker, leaving smoke/CO tiles on a live frozen all-clear while
    // diagnostics reported healthy.
    const { transport } = createTransport()
    await transport.start()

    // start() ran app_launch, which is a real response.
    expect(transport.status.isRestAlarmFeedAvailable).toBe(true)

    const realNow = Date.now
    let offset = 0
    jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    try {
      // Push past the window in which a response is still recent enough to
      // vouch for the feed, without any new response arriving.
      offset = REST_RESPONSE_STALE_MS + 60_000
      expect(transport.status.isRestAlarmFeedAvailable).toBe(false)
    } finally {
      jest.restoreAllMocks()
      transport.stop()
    }
  })

  it('re-probes a transport that exhausted its HTTP 403 budget', async () => {
    // Three 403s land inside ~15s, and this codebase's own position is that a
    // 403 is most likely a WAF blip — which is sustained for minutes. Never
    // re-probing froze every thermostat (Observe) or faulted every Protect
    // (REST) until someone restarted Homebridge.
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport, log } = createTransport({ fetchImpl: fetch })
    await transport.start()

    await waitUntil(() => transport.status.restState === 'forbidden_dead')
    expect(transport.status.restState).toBe('forbidden_dead')
    expect(log.errors.join('\n')).toMatch(/blocked by Nest \(HTTP 403\)/)
    expect(log.errors.join('\n')).toMatch(/retrying in \d+ min/)

    transport.stop()
  })

  it('brings a 403-dead transport back when the cooldown elapses', async () => {
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport, log } = createTransport({
      fetchImpl: fetch,
      forbiddenReprobeMs: 5,
    })
    await transport.start()

    await waitUntil(() => transport.status.restState === 'forbidden_dead')
    // The cooldown fires and the loop restarts rather than staying dead for the
    // lifetime of the process.
    await waitUntil(() => log.infos.some((line) => line.includes('Re-probing REST')))

    expect(log.infos.join('\n')).toMatch(/REST: retrying after HTTP 403 cooldown/)
    transport.stop()
  })

  it('brings a 403-dead Observe stream back when the cooldown elapses', async () => {
    // Observe is the only source of thermostat state on modern accounts, so
    // leaving it dead for the process lifetime froze every thermostat.
    const { transport, http2, log } = createTransport({ forbiddenReprobeMs: 5 })
    await transport.start()

    for (let attempt = 0; attempt < FORBIDDEN_FATAL_THRESHOLD; attempt++) {
      const connection = await http2.session()
      connection.respond(403)
      await waitUntil(() => log.warns.some((line) => line.includes(`(${attempt + 1}/`)))
    }

    await waitUntil(() => log.infos.some((line) => line.includes('Re-probing Observe')))
    expect(log.infos.join('\n')).toMatch(/Observe: retrying after HTTP 403 cooldown/)

    transport.stop()
  })

  it('reports decode degradation through status so health can see it', async () => {
    const { transport, http2, log } = createTransport()
    await transport.start()
    const connection = await http2.session()

    expect(transport.status.isDecodeDegraded).toBe(false)

    const garbage = Buffer.concat([
      Buffer.from([0x00, 0x05]),
      Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]),
    ])
    for (let i = 0; i < FRAME_DECODE_WINDOW + 5; i++) {
      connection.push(garbage)
    }

    // A one-shot log line scrolls away; the flag is what reaches the health
    // rollup, which is the only thing that keeps reporting the condition.
    expect(transport.status.isDecodeDegraded).toBe(true)
    expect(log.warns.join('\n')).toContain('updates unreadable')

    // Recovery is announced and clears the flag.
    for (let i = 0; i < FRAME_DECODE_WINDOW + 5; i++) {
      connection.push(buildFrame(heatingThermostatTraits()))
    }
    expect(transport.status.isDecodeDegraded).toBe(false)
    expect(log.infos.join('\n')).toContain('readable again')

    transport.stop()
  })

  it('POSTs BatchUpdateState when updating thermostat settings', async () => {
    const batchCalls: string[] = []
    const base = createNestFetch()
    const fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('BatchUpdateState')) {
        batchCalls.push(target)
        return new Response(new Uint8Array(), { status: 200 })
      }
      return base.fetch(target, init)
    }) as unknown as FetchLike

    const { transport, log } = createTransport({ fetchImpl: fetch })
    await transport.start()

    await transport.updateThermostatSettings(() => ({
      resourceId: 'DEVICE_ABC',
      mode: 'heat',
      targetTemperatureHeatC: 22,
      targetTemperatureCoolC: 27,
      standbyMode: 'heat',
      clearEco: false,
    }), false)

    expect(batchCalls).toHaveLength(1)
    expect(batchCalls[0]).toContain('/nestlabs.gateway.v1.TraitBatchApi/BatchUpdateState')
    expect(log.infos.join('\n')).not.toMatch(/set Heat/)

    transport.stop()
  })

  it('rethrows when BatchUpdateState fails (accessory logs once)', async () => {
    const base = createNestFetch()
    const fetch = (async (url: unknown, init?: RequestInit) => {
      const target = String(url)
      if (target.includes('BatchUpdateState')) {
        return new Response('no', { status: 503 })
      }
      return base.fetch(target, init)
    }) as unknown as FetchLike

    const { transport, log } = createTransport({ fetchImpl: fetch })
    await transport.start()

    await expect(transport.updateThermostatSettings(() => ({
      resourceId: 'DEVICE_ABC',
      mode: 'heat',
      targetTemperatureHeatC: 22,
      targetTemperatureCoolC: 27,
      standbyMode: 'heat',
      clearEco: false,
    }), false)).rejects.toThrow(/503/)

    expect(log.warns.join('\n')).not.toMatch(/BatchUpdateState failed/)
    transport.stop()
  })

  it('opens a session and enumerates the account before returning', async () => {
    const { transport, calls, buckets } = createTransport()

    await transport.start()
    transport.stop()

    expect(calls[0]).toContain('/session')
    expect(calls[1]).toContain('app_launch')
    expect(buckets[0]).toEqual({ topaz: { ABC123: { smoke_status: 0 } } })
  })

  it('does not wait for the Observe snapshot before publishing REST devices', async () => {
    // Blocking on the slower transport would delay every REST-visible device.
    const { transport, buckets } = createTransport()

    await transport.start()

    expect(buckets).toHaveLength(1)
    transport.stop()
  })

  it('reports traits from the Observe stream', async () => {
    const { transport, http2, traits } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.push(buildFrame(heatingThermostatTraits('DEVICE_THERM01')))

    await Promise.resolve()

    expect(traits.length).toBeGreaterThan(0)
    expect(traits.every((trait) => trait.resourceId === 'DEVICE_THERM01')).toBe(true)
    transport.stop()
  })

  it('counts what each loop has done', async () => {
    const { transport, http2 } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.push(buildFrame(heatingThermostatTraits()))
    await Promise.resolve()

    expect(transport.status).toMatchObject({ hasSession: true, observeFrames: 1, knownObjects: 1 })
    transport.stop()
  })

  it('stops both loops on shutdown', async () => {
    const { transport, http2 } = createTransport()
    await transport.start()
    const connection = await http2.session()

    transport.stop()
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(connection.isClosed).toBe(true)
    expect(transport.status.hasSession).toBe(false)
  })

  it('surfaces a rejected token from startup rather than retrying it', async () => {
    const { fetch } = createNestFetch({ sessionStatus: 401 })
    const { transport } = createTransport({ fetchImpl: fetch })

    await expect(transport.start()).rejects.toThrow(AuthenticationError)
  })

  it('reconnects after the Observe stream drops', async () => {
    const { transport, http2 } = createTransport()
    await transport.start()

    const first = await http2.session()
    first.end()

    // The reconnect delay is the plugin's shortest, so a brief wait covers it.
    await new Promise((resolve) => setTimeout(resolve, 20))
    transport.stop()

    // A clean end must not be punished with a growing backoff, or Nest's
    // routine stream recycling would cost minutes of stale readings.
    expect(http2.origins.length).toBeGreaterThanOrEqual(1)
  })

  it('keeps REST going when Observe fails outright', async () => {
    const { transport, http2, buckets } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.failStream('gateway unavailable')
    await new Promise((resolve) => setTimeout(resolve, 20))

    // REST already reported, and nothing about the Observe failure undoes it.
    expect(buckets).toHaveLength(1)
    transport.stop()
  })

  it('logs a Nest HTTP/2 stream reset at debug', async () => {
    const { transport, http2, log } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.push(buildFrame(heatingThermostatTraits('DEVICE_THERM01')))
    connection.failStream('Stream closed with error code NGHTTP2_INTERNAL_ERROR')
    await waitUntil(() => http2.origins.length >= 2)
    transport.stop()

    // Visible warnings stay reserved for a stream that is actually down.
    // This reset already reconnected, so the nghttp2 code is debug detail.
    expect(log.warns.join('\n')).not.toMatch(/Observe: failed/)
    expect(log.debugs.join('\n')).toMatch(/Observe stream ended \(reset\).*NGHTTP2_INTERNAL_ERROR/)
  })

  it('treats an Observe stream transport error as recoverable, not fatal', async () => {
    const { transport, http2, fatals, log } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.failStream('gateway unavailable')
    await new Promise((resolve) => setTimeout(resolve, 20))
    transport.stop()

    // The first failure of a streak warns: logging these at debug meant a
    // persistently broken transport was invisible with the default config.
    expect(log.warns.join('\n')).toContain('Observe stream failed')
    expect(fatals).toHaveLength(0)
  })

  it('reports a fatal failure when Observe returns HTTP 401', async () => {
    const { transport, http2, fatals } = createTransport()
    await transport.start()

    const connection = await http2.session()
    connection.respond(401)
    await new Promise((resolve) => setTimeout(resolve, 20))
    transport.stop()

    expect(fatals.length).toBeGreaterThanOrEqual(1)
    expect(fatals[0]?.message).toMatch(/sign-in|HTTP 401/i)
  })

  it('stops the Observe loop after repeated HTTP 403 without killing a healthy REST path', async () => {
    const { transport, http2, fatals, log } = createTransport()
    await transport.start()

    for (let attempt = 0; attempt < FORBIDDEN_FATAL_THRESHOLD; attempt++) {
      const connection = await http2.session()
      connection.respond(403)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }

    transport.stop()

    // One transport giving up must not fatal — REST may still be updating Protects.
    expect(fatals).toHaveLength(0)
    expect(log.warns.join('\n')).toContain('HTTP 403')
    expect(log.errors.join('\n')).toMatch(/blocked by Nest/)
  })

  it('does not fatal when REST alone returns repeated HTTP 403 while Observe is healthy', async () => {
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport, http2, fatals, log } = createTransport({ fetchImpl: fetch })
    await transport.start()

    const connection = await http2.session()
    connection.push(buildFrame(heatingThermostatTraits('DEVICE_THERM01')))
    await Promise.resolve()

    // sleep() is mocked to resolve immediately, so the subscribe loop burns
    // through its 403 budget without waiting on Nest.
    await new Promise((resolve) => setTimeout(resolve, 50))
    transport.stop()

    expect(fatals).toHaveLength(0)
    expect(log.warns.join('\n')).toContain('REST: HTTP 403')
    expect(log.errors.join('\n')).toMatch(/blocked by Nest/)
  })

  it('does not fatal when both REST and Observe exhaust their HTTP 403 budgets', async () => {
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport, http2, fatals, log } = createTransport({ fetchImpl: fetch })
    await transport.start()

    for (let attempt = 0; attempt < FORBIDDEN_FATAL_THRESHOLD; attempt++) {
      const connection = await http2.session()
      connection.respond(403)
      await new Promise((resolve) => setTimeout(resolve, 30))
    }

    await new Promise((resolve) => setTimeout(resolve, 50))
    transport.stop()

    expect(fatals).toHaveLength(0)
    expect(log.errors.join('\n')).toMatch(/blocked by Nest \(HTTP 403\)/)
    expect(log.errors.join('\n')).not.toMatch(/Copy a new Issue Token URL/)
    expect(log.warns.join('\n')).toContain('HTTP 403')
  })

  it('opens the REST circuit breaker on sustained subscribe failures and fails fast', async () => {
    const opens: Array<'rest' | 'observe'> = []
    const restBreaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30_000 })
    const { fetch } = createNestFetch({ subscribeStatus: 503 })
    const { transport, log } = createTransport({
      fetchImpl: fetch,
      restCircuitBreaker: restBreaker,
      onCircuitOpen: (transportName) => {
        opens.push(transportName)
        // Stop immediately: an open breaker + mocked sleep would otherwise
        // spin the subscribe loop forever under test.
        transport.stop()
      },
    })

    await transport.start()
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(opens).toContain('rest')
    expect(restBreaker.state).toBe(CircuitState.OPEN)
    expect(log.warns.join('\n')).toMatch(/REST: paused after repeated failures/)
  })

  it('does not trip the REST breaker on HTTP 403 subscribe failures', async () => {
    const restBreaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30_000 })
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport } = createTransport({
      fetchImpl: fetch,
      restCircuitBreaker: restBreaker,
    })

    await transport.start()
    await new Promise((resolve) => setTimeout(resolve, 50))
    transport.stop()

    expect(restBreaker.state).toBe(CircuitState.CLOSED)
    expect(restBreaker.getStatus().failures).toBe(0)
  })

  it('exposes closed breakers on a healthy start', async () => {
    const { transport } = createTransport()
    await transport.start()

    expect(transport.status.circuitBreaker).toMatchObject({
      rest: { state: CircuitState.CLOSED, isOpen: false },
      observe: { state: CircuitState.CLOSED, isOpen: false },
    })
    expect(transport.status.isRestAlarmFeedAvailable).toBe(true)
    transport.stop()
  })

  it('marks the REST alarm feed unavailable when the REST breaker opens', async () => {
    const feedChanges: boolean[] = []
    const restBreaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 30_000 })
    const { fetch } = createNestFetch({ subscribeStatus: 503 })
    const { transport, log } = createTransport({
      fetchImpl: fetch,
      restCircuitBreaker: restBreaker,
      onRestAlarmFeedChange: (available) => feedChanges.push(available),
      onCircuitOpen: () => transport.stop(),
    })

    await transport.start()
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(restBreaker.state).toBe(CircuitState.OPEN)
    expect(transport.status.isRestAlarmFeedAvailable).toBe(false)
    expect(feedChanges).toContain(false)
    expect(log.warns.join('\n')).toMatch(/Protect alarm feed unavailable/)
  })

  it('marks the REST alarm feed unavailable after REST gives up on HTTP 403', async () => {
    const { fetch } = createNestFetch({ subscribeStatus: 403 })
    const { transport, http2 } = createTransport({ fetchImpl: fetch })
    await transport.start()

    const connection = await http2.session()
    connection.push(buildFrame(heatingThermostatTraits('DEVICE_THERM01')))
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(transport.status.restState).toBe('forbidden_dead')
    expect(transport.status.isRestAlarmFeedAvailable).toBe(false)
    transport.stop()
  })

  it('notifies when the REST alarm feed goes stale by age during backoff', async () => {
    // Age-based stale must emit even while the subscribe loop is sleeping —
    // waiting for the next loop iteration leaves StatusActive stuck at live.
    const sleep = jest.requireMock('../../../src/utils/retry') as {
      sleep: jest.Mock
    }
    sleep.sleep.mockImplementation(
      (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    )

    jest.useFakeTimers()
    const feedChanges: boolean[] = []
    // High threshold so the breaker stays closed; only age should flip the feed.
    const restBreaker = new CircuitBreaker({ failureThreshold: 100, resetTimeoutMs: 60_000 })
    const { fetch } = createNestFetch({ subscribeStatus: 503 })
    const { transport } = createTransport({
      fetchImpl: fetch,
      restCircuitBreaker: restBreaker,
      onRestAlarmFeedChange: (available) => feedChanges.push(available),
    })

    try {
      const startPromise = transport.start()
      await jest.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(transport.status.isRestAlarmFeedAvailable).toBe(true)

      await jest.advanceTimersByTimeAsync(REST_ALARM_FEED_STALE_MS + 1)

      expect(transport.status.isRestAlarmFeedAvailable).toBe(false)
      expect(feedChanges).toContain(false)
      expect(restBreaker.state).toBe(CircuitState.CLOSED)

      transport.stop()
      await jest.advanceTimersByTimeAsync(0)
      await startPromise.catch(() => undefined)
    } finally {
      jest.useRealTimers()
      sleep.sleep.mockImplementation(
        () => new Promise<void>((resolve) => setImmediate(resolve)),
      )
    }
  })

  it('does not treat a truncated app_launch as a Protect alarm refresh', async () => {
    const sleep = jest.requireMock('../../../src/utils/retry') as {
      sleep: jest.Mock
    }
    sleep.sleep.mockImplementation(
      (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    )

    jest.useFakeTimers()
    const random = jest.spyOn(Math, 'random').mockReturnValue(0)
    let launches = 0
    const fetch = (async (url: unknown, init: RequestInit = {}) => {
      const target = String(url)
      if (target.includes('/session')) {
        return new Response(JSON.stringify(SESSION_BODY), { status: 200 })
      }
      if (target.includes('app_launch')) {
        launches++
        const ids = launches === 1 ? ['A', 'B', 'C'] : ['A']
        return new Response(JSON.stringify({
          updated_buckets: ids.map((id) => ({
            object_key: `topaz.${id}`,
            object_revision: 1,
            object_timestamp: 1,
            value: { smoke_status: 0 },
          })),
        }), { status: 200 })
      }
      // Client timeout: Nest never answers the long-poll. That still refreshes
      // the success clock, which is why a short app_launch must not refresh
      // the response clock.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    }) as unknown as FetchLike

    const { transport, log } = createTransport({ fetchImpl: fetch })

    try {
      const startPromise = transport.start()
      await jest.advanceTimersByTimeAsync(0)
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(0)

      expect(transport.status.isRestAlarmFeedAvailable).toBe(true)

      await jest.advanceTimersByTimeAsync(REST_RESPONSE_STALE_MS + 60_000)

      expect(launches).toBeGreaterThan(1)
      expect(log.warns.join('\n')).toMatch(/REST: incomplete device list/)
      expect(transport.status.isRestAlarmFeedAvailable).toBe(false)

      transport.stop()
      await jest.advanceTimersByTimeAsync(0)
      await startPromise.catch(() => undefined)
    } finally {
      random.mockRestore()
      jest.useRealTimers()
      sleep.sleep.mockImplementation(
        () => new Promise<void>((resolve) => setImmediate(resolve)),
      )
    }
  })
})

describe('NestTransport loop recovery', () => {
  const retryMock = jest.requireMock('../../../src/utils/retry') as { sleep: jest.Mock }

  /** A fetch with per-endpoint handlers; unhandled subscribes park until aborted. */
  function routedFetch(routes: {
    session?: () => Response
    appLaunch?: (call: number) => Response | Promise<Response>
    subscribe?: (call: number) => Response | Promise<Response> | undefined
  }) {
    const counts = { session: 0, appLaunch: 0, subscribe: 0 }
    const fetch = (async (url: unknown, init: RequestInit = {}) => {
      const target = String(url)
      if (target.includes('/session')) {
        counts.session++
        return routes.session?.() ?? new Response(JSON.stringify(SESSION_BODY), { status: 200 })
      }
      if (target.includes('app_launch')) {
        counts.appLaunch++
        return routes.appLaunch?.(counts.appLaunch)
          ?? new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
      }
      counts.subscribe++
      const answer = routes.subscribe?.(counts.subscribe)
      if (answer) {
        return answer
      }
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    }) as unknown as FetchLike
    return { fetch, counts }
  }

  /** Shift `Date.now()` forward without fake timers. */
  function shiftableClock() {
    const realNow = Date.now.bind(Date)
    let offsetMs = 0
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs)
    return {
      advance: (ms: number) => { offsetMs += ms },
      restore: () => spy.mockRestore(),
    }
  }

  beforeEach(() => {
    // `resetMocks` clears the module mock before each test; a `sleep` that
    // returns undefined lets an answering subscribe loop spin on microtasks.
    retryMock.sleep.mockImplementation(() => new Promise<void>((resolve) => setImmediate(resolve)))
  })

  it('keeps both loops when a later session answer is not usable, without opening one on every cycle', async () => {
    // An already-expired token makes every loop call re-open the session.
    const { fetch, counts } = routedFetch({
      session: () => new Response(JSON.stringify(
        counts.session <= 2
          ? SESSION_BODY
          : { userid: '5551234', urls: SESSION_BODY.urls },
      ), { status: 200 }),
    })
    const clock = shiftableClock()
    const { transport, fatals, log } = createTransport({
      fetchImpl: fetch,
      auth: createTokenSource({ lifetimeMs: -1_000 }),
    })

    try {
      await transport.start()
      await waitUntil(() => log.errors.length > 0)
      const opens = counts.session
      await waitUntil(() => counts.session > opens, 20)
      expect(counts.session).toBe(opens)
      expect(transport.status).toMatchObject({ observeState: 'sign_in_refused', restState: 'sign_in_refused' })

      clock.advance(SIGN_IN_REFUSED_BASE_MS)
      await waitUntil(() => counts.session > opens)

      expect(counts.session).toBe(opens + 1)
      expect(fatals).toEqual([])
      expect(log.errors).toEqual([expect.stringMatching(/is missing access_token.*The plugin keeps trying/)])
    } finally {
      transport.stop()
      clock.restore()
    }
  })

  it('signs in again before the Nest token expires', async () => {
    const clock = shiftableClock()
    const auth = createTokenSource()
    const { transport, http2, fatals } = createTransport({ auth })

    await transport.start()
    expect(auth.minted).toHaveLength(1)

    clock.advance(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS + 60_000)
    const connection = await http2.session()
    connection.failStream('stream reset')
    await waitUntil(() => auth.minted.length >= 2)
    transport.stop()
    clock.restore()

    expect(auth.minted.length).toBeGreaterThanOrEqual(2)
    expect(fatals).toHaveLength(0)
  })

  it('keeps using a session until its token nears expiry', async () => {
    const auth = createTokenSource()
    const { transport, http2 } = createTransport({ auth })

    await transport.start()
    const connection = await http2.session()
    connection.failStream('stream reset')
    await waitUntil(() => http2.origins.length >= 2)
    transport.stop()

    expect(auth.minted).toHaveLength(1)
  })

  it('keeps running when Nest refuses a session that a renewal already replaced', async () => {
    const clock = shiftableClock()
    let answerFirstSubscribe: (response: Response) => void = () => undefined
    const { fetch, counts } = routedFetch({
      subscribe: (call) => call === 1
        ? new Promise<Response>((resolve) => { answerFirstSubscribe = resolve })
        : undefined,
    })
    const auth = createTokenSource()
    const { transport, http2, fatals } = createTransport({ fetchImpl: fetch, auth })

    await transport.start()
    await waitUntil(() => counts.subscribe >= 1)
    clock.advance(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS + 60_000)
    const connection = await http2.session()
    connection.failStream('stream reset')
    await waitUntil(() => auth.minted.length >= 2)
    answerFirstSubscribe(new Response('{}', { status: 401 }))
    await waitUntil(() => counts.subscribe >= 2)
    transport.stop()
    clock.restore()

    expect(fatals).toHaveLength(0)
    expect(auth.minted).toHaveLength(2)
  })

  it('uses a token issued with less than the renewal margin left instead of signing in on every cycle', async () => {
    const auth = createTokenSource({ lifetimeMs: SESSION_EXPIRY_MARGIN_MS / 2 })
    const { transport, http2 } = createTransport({ auth })

    await transport.start()
    const connection = await http2.session()
    connection.failStream('stream reset')
    await waitUntil(() => http2.origins.length >= 2)
    transport.stop()

    expect(auth.minted).toHaveLength(1)
  })

  it('signs in again instead of stopping when Nest refuses a session in use for a while', async () => {
    const clock = shiftableClock()
    const auth = createTokenSource()
    const { transport, http2, fatals } = createTransport({ auth })

    await transport.start()
    clock.advance(SESSION_REJECT_GRACE_MS + 1_000)
    const connection = await http2.session()
    connection.respond(401)
    await waitUntil(() => auth.minted.length >= 2)
    transport.stop()
    clock.restore()

    expect(auth.minted).toHaveLength(2)
    expect(fatals).toHaveLength(0)
  })

  it('stops when Google rejects the sign-in during a renewal', async () => {
    const clock = shiftableClock()
    let isRevoked = false
    const working = createTokenSource()
    const auth = {
      mintToken: async () => {
        if (isRevoked) {
          throw new AuthenticationError(undefined, { status: 401 })
        }
        return working.mintToken()
      },
    }
    const { transport, http2, fatals } = createTransport({ auth })

    await transport.start()
    isRevoked = true
    clock.advance(NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS + 60_000)
    const connection = await http2.session()
    connection.failStream('stream reset')
    await waitUntil(() => fatals.length > 0)
    transport.stop()
    clock.restore()

    expect(fatals[0]).toBeInstanceOf(AuthenticationError)
  })

  describe('when a renewal fails while the token still works', () => {
    const RENEWAL_DUE_MS = NEST_TOKEN_LIFETIME_SEC * 1_000 - SESSION_EXPIRY_MARGIN_MS + 1_000

    /** A sign-in that works once and then fails without rejecting the account. */
    function failingRenewal() {
      const working = createTokenSource()
      const attempts = { count: 0, isDown: false }
      return {
        attempts,
        auth: {
          mintToken: async () => {
            if (attempts.isDown) {
              attempts.count++
              throw new RateLimitError('sign-in is busy', { retryAfterMs: 1 })
            }
            return working.mintToken()
          },
        },
      }
    }

    it('keeps polling REST with the current session, without a sign-in on every cycle', async () => {
      const clock = shiftableClock()
      const { auth, attempts } = failingRenewal()
      const { fetch, counts } = routedFetch({
        subscribe: () => new Response(JSON.stringify({ objects: [] }), { status: 200 }),
      })
      const { transport, log } = createTransport({ auth, fetchImpl: fetch })

      try {
        await transport.start()
        attempts.isDown = true
        clock.advance(RENEWAL_DUE_MS)
        await waitUntil(() => log.warns.some((line) => line.includes('Could not renew')))
        const before = counts.subscribe
        await waitUntil(() => counts.subscribe >= before + 5)

        expect(counts.subscribe).toBeGreaterThanOrEqual(before + 5)
        const perRenewal = attempts.count
        expect(log.warns.join('\n')).toMatch(/Could not renew the Nest session, using the current one/)
        expect(log.warns.join('\n')).not.toMatch(/failed 1x in a row/)

        clock.advance(SESSION_RENEWAL_RETRY_MS)
        await waitUntil(() => attempts.count > perRenewal)
        expect(attempts.count).toBeGreaterThan(perRenewal)
      } finally {
        transport.stop()
        clock.restore()
      }
    })

    it('stops using the session once its token has expired', async () => {
      const clock = shiftableClock()
      const { auth, attempts } = failingRenewal()
      const { transport, log } = createTransport({ auth })

      try {
        await transport.start()
        attempts.isDown = true
        clock.advance(NEST_TOKEN_LIFETIME_SEC * 1_000 + 1_000)

        await expect(transport.updateEcoMode('DEVICE_0001', false)).rejects.toThrow(/sign-in is busy/)
        expect(log.warns.join('\n')).not.toMatch(/using the current one/)
      } finally {
        transport.stop()
        clock.restore()
      }
    })

    it('sends a thermostat write at once', async () => {
      const clock = shiftableClock()
      const { auth, attempts } = failingRenewal()
      const { fetch: base } = routedFetch({})
      const fetch = (async (url: unknown, init: RequestInit = {}) => String(url).includes('BatchUpdateState')
        ? new Response(new Uint8Array(), { status: 200 })
        : base(String(url), init)) as unknown as FetchLike
      const { transport } = createTransport({ auth, fetchImpl: fetch })

      try {
        await transport.start()
        attempts.isDown = true
        clock.advance(RENEWAL_DUE_MS)

        await expect(transport.updateEcoMode('DEVICE_0001', false)).resolves.toBeUndefined()
        expect(attempts.count).toBe(0)
      } finally {
        transport.stop()
        clock.restore()
      }
    })
  })

  it('keeps the base reconnect delay after productive Observe sessions that reset', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(1)
    retryMock.sleep.mockClear()
    const { transport, http2 } = createTransport()

    await transport.start()
    for (let session = 1; session <= 3; session++) {
      await waitUntil(() => http2.origins.length === session)
      const connection = await http2.session()
      connection.push(buildFrame(heatingThermostatTraits('DEVICE_0001')))
      connection.failStream('stream reset')
      await waitUntil(() => retryMock.sleep.mock.calls.length === session)
    }
    transport.stop()

    expect(retryMock.sleep.mock.calls.map(([ms]) => ms as number)).toEqual([5_000, 5_000, 5_000])
  })

  it('counts Observe readings as current through a short drop, and not after a long one', async () => {
    const clock = shiftableClock()
    const { transport, http2 } = createTransport()

    try {
      await transport.start()
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(false)

      const connection = await http2.session()
      connection.push(buildFrame(heatingThermostatTraits('DEVICE_0001')))
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(true)

      connection.failStream('stream reset')
      await waitUntil(() => http2.origins.length === 2)
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(true)

      clock.advance(FEED_LOSS_GRACE_MS + 60_000)
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(false)

      const second = await http2.session()
      second.push(buildFrame(heatingThermostatTraits('DEVICE_0001')))
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(true)

      transport.stop()
      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(false)
    } finally {
      transport.stop()
      clock.restore()
    }
  })

  describe('when readings of a device run out', () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: 0 })
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    /** Name one device, then end the stream that named it. */
    async function loseDevice() {
      const onReadingCurrencyChange = jest.fn()
      const { transport, http2 } = createTransport({ onReadingCurrencyChange })
      await transport.start()
      const connection = await http2.session()
      connection.push(buildFrame(heatingThermostatTraits('DEVICE_0001')))
      expect(onReadingCurrencyChange).toHaveBeenCalledTimes(1)
      connection.push(buildFrame(heatingThermostatTraits('DEVICE_0001')))
      expect(onReadingCurrencyChange).toHaveBeenCalledTimes(1)
      connection.failStream('stream reset')
      await jest.advanceTimersByTimeAsync(FEED_LOSS_GRACE_MS - 1_000)
      expect(onReadingCurrencyChange).toHaveBeenCalledTimes(1)
      return { transport, onReadingCurrencyChange }
    }

    it('tells the platform at that moment, because nothing else causes a sync', async () => {
      const { transport, onReadingCurrencyChange } = await loseDevice()

      await jest.advanceTimersByTimeAsync(1_001)

      expect(transport.isObserveCurrent('DEVICE_0001')).toBe(false)
      expect(onReadingCurrencyChange).toHaveBeenCalledTimes(2)
      transport.stop()
    })

    it('stays silent once it is stopped', async () => {
      const { transport, onReadingCurrencyChange } = await loseDevice()

      transport.stop()
      await jest.advanceTimersByTimeAsync(FEED_LOSS_GRACE_MS)

      expect(onReadingCurrencyChange).toHaveBeenCalledTimes(1)
    })
  })

  it('counts REST readings as current until Nest has not answered for a long time', async () => {
    const clock = shiftableClock()
    const { transport } = createTransport()

    try {
      await transport.start()
      expect(transport.status.isRestDataCurrent).toBe(true)

      clock.advance(REST_RESPONSE_STALE_MS)
      expect(transport.status.isRestDataCurrent).toBe(true)

      clock.advance(FEED_LOSS_GRACE_MS + 1_000)
      expect(transport.status.isRestDataCurrent).toBe(false)
    } finally {
      transport.stop()
      clock.restore()
    }
  })

  describe('two writes to the same thermostat', () => {
    /** Every Eco value and setpoint a BatchUpdateState body carries. */
    function readWrite(body: unknown): string {
      const root = loadSchemas()
      const message = root.lookupType('nest.rpc.NestMessage').decode(body as Buffer) as unknown as {
        set: Array<{ object: { key: string }, property: { value: Buffer } }>
      }
      return message.set.map((entry) => {
        if (entry.object.key !== 'eco_mode_state') {
          return entry.object.key
        }
        const type = root.lookupType('nest.trait.hvac.EcoModeStateTrait')
        return `eco ${String(type.toObject(type.decode(entry.property.value), { enums: String }).ecoEnabled)}`
      }).join(' + ')
    }

    /** A fetch whose first write fails, or hangs until it is aborted. */
    function writeFetch(first: 'fails' | 'hangs') {
      const { fetch: base } = routedFetch({})
      const attempts: string[] = []
      const accepted: string[] = []
      const fetch = (async (url: unknown, init: RequestInit = {}) => {
        if (!String(url).includes('BatchUpdateState')) {
          return base(String(url), init)
        }
        const write = readWrite(init.body)
        attempts.push(write)
        if (attempts.length > 1) {
          accepted.push(write)
          return new Response(new Uint8Array(), { status: 200 })
        }
        if (first === 'fails') {
          throw new TypeError('fetch failed')
        }
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          })
        })
      }) as unknown as FetchLike
      return { fetch, attempts, accepted }
    }

    it('drops the retry of an older Eco write, so it cannot undo the newer one', async () => {
      let endBackoff = (): void => undefined
      const { fetch, attempts, accepted } = writeFetch('fails')
      const { transport } = createTransport({ fetchImpl: fetch })
      await transport.start()
      retryMock.sleep.mockImplementation((_ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
        endBackoff = resolve
        signal?.addEventListener('abort', () => resolve())
      }))

      const older = transport.updateEcoMode('DEVICE_0001', true)
      const olderOutcome = older.then(() => 'sent', (error: unknown) => String(error))
      await waitUntil(() => attempts.length === 1)
      await waitUntil(() => false, 5)
      const endOlderBackoff = endBackoff
      const newer = transport.updateEcoMode('DEVICE_0001', false)
      // The newer one gives the older one a head start, which passes in vain.
      endBackoff()
      await newer
      endOlderBackoff()

      expect(await olderOutcome).toMatch(/replaced by a newer change/)
      expect(accepted).toEqual(['eco OFF'])
      transport.stop()
    })

    it('does not hold a newer Eco write behind an older one that hangs', async () => {
      const { fetch, attempts, accepted } = writeFetch('hangs')
      const { transport } = createTransport({ fetchImpl: fetch })
      await transport.start()

      const older = transport.updateEcoMode('DEVICE_0001', true)
      const olderOutcome = older.then(() => 'sent', (error: unknown) => String(error))
      await waitUntil(() => attempts.length === 1)
      await transport.updateEcoMode('DEVICE_0001', false)

      expect(accepted).toEqual(['eco OFF'])
      expect(await olderOutcome).toMatch(/replaced by a newer change/)
      transport.stop()
    })

    it('drops an older Eco write when a temperature change also clears Eco', async () => {
      const { fetch, attempts, accepted } = writeFetch('hangs')
      const { transport } = createTransport({ fetchImpl: fetch })
      await transport.start()

      const older = transport.updateEcoMode('DEVICE_0001', true)
      const olderOutcome = older.then(() => 'sent', (error: unknown) => String(error))
      await waitUntil(() => attempts.length === 1)
      await transport.updateThermostatSettings(() => ({
        resourceId: 'DEVICE_0001',
        mode: 'heat',
        targetTemperatureHeatC: 22,
        targetTemperatureCoolC: 27,
        standbyMode: 'heat',
        clearEco: true,
      }), false)
      transport.stop()

      expect(accepted).toEqual(['eco OFF + target_temperature_settings'])
      expect(await olderOutcome).toMatch(/replaced by a newer change/)
    })

    describe('when both are on their way at the same time', () => {
      const heat = (heatC: number, mode: 'heat' | 'off' = 'heat') => () => ({
        resourceId: 'DEVICE_0001',
        mode,
        targetTemperatureHeatC: heatC,
        targetTemperatureCoolC: 27,
        standbyMode: 'heat' as const,
        clearEco: true,
      })

      /** Writes wait until the test accepts them, and a head start until the test ends it. */
      async function startHeld() {
        const { fetch: base } = routedFetch({})
        const open: Array<{ accept: () => void, isEnded: () => boolean }> = []
        const fetch = (async (url: unknown, init: RequestInit = {}) => {
          if (!String(url).includes('BatchUpdateState')) {
            return base(String(url), init)
          }
          return new Promise<Response>((resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
            open.push({
              accept: () => resolve(new Response(new Uint8Array(), { status: 200 })),
              isEnded: () => init.signal?.aborted === true,
            })
          })
        }) as unknown as FetchLike
        const { transport } = createTransport({ fetchImpl: fetch })
        await transport.start()
        const headStarts: Array<() => void> = []
        retryMock.sleep.mockImplementation((ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
          if (ms === WRITE_HEAD_START_MS) {
            headStarts.push(resolve)
          }
          signal?.addEventListener('abort', () => resolve())
        }))
        const settle = (): Promise<void> => waitUntil(() => false, 5)
        await settle()
        return { transport, open, headStarts, settle }
      }

      it('lets the older one finish first', async () => {
        const { transport, open, settle } = await startHeld()

        const older = transport.updateThermostatSettings(heat(22), false)
        const newer = transport.updateThermostatSettings(heat(23), false)
        await settle()
        expect(open).toHaveLength(1)
        open[0]?.accept()
        await older
        await settle()
        expect(open).toHaveLength(2)
        open[1]?.accept()

        await expect(newer).resolves.toMatchObject({ targetTemperatureHeatC: 23 })
        transport.stop()
      })

      it('takes the place of an older one that hangs', async () => {
        const { transport, open, headStarts, settle } = await startHeld()

        const older = transport.updateThermostatSettings(heat(22), false).catch(String)
        const newer = transport.updateThermostatSettings(heat(23), false)
        await settle()
        headStarts[0]?.()
        await settle()
        open[1]?.accept()

        await expect(newer).resolves.toBeDefined()
        expect(await older).toMatch(/replaced by a newer change/)
        transport.stop()
      })

      it('does not wait with an Off', async () => {
        const { transport, open, settle } = await startHeld()

        const older = transport.updateThermostatSettings(heat(22), false).catch(String)
        const waiting = transport.updateThermostatSettings(heat(23), false).catch(String)
        const off = transport.updateThermostatSettings(heat(23, 'off'), true)
        await settle()
        expect(open).toHaveLength(2)
        open[1]?.accept()

        await expect(off).resolves.toMatchObject({ mode: 'off' })
        expect(await older).toMatch(/replaced by a newer change/)
        expect(await waiting).toMatch(/replaced by a newer change/)
        transport.stop()
      })

      it('never ends an Off for an Eco change, however long it takes', async () => {
        const { transport, open, headStarts, settle } = await startHeld()

        const off = transport.updateThermostatSettings(heat(22, 'off'), true)
        const eco = transport.updateEcoMode('DEVICE_0001', true)
        await settle()
        expect(headStarts).toHaveLength(0)
        expect(open).toHaveLength(1)
        expect(open[0]?.isEnded()).toBe(false)
        open[0]?.accept()
        await expect(off).resolves.toMatchObject({ mode: 'off' })
        await settle()
        open[1]?.accept()

        await expect(eco).resolves.toBeUndefined()
        transport.stop()
      })
    })

    it('leaves writes to another thermostat, to another setting, or of the same value alone', async () => {
      const { fetch: base } = routedFetch({})
      let release = (): void => undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      const fetch = (async (url: unknown, init: RequestInit = {}) => {
        if (!String(url).includes('BatchUpdateState')) {
          return base(String(url), init)
        }
        await gate
        if (init.signal?.aborted) {
          throw new Error('aborted')
        }
        return new Response(new Uint8Array(), { status: 200 })
      }) as unknown as FetchLike
      const { transport } = createTransport({ fetchImpl: fetch })
      await transport.start()

      const writes = [
        transport.updateEcoMode('DEVICE_0001', true),
        transport.updateEcoMode('DEVICE_0002', true),
        transport.updateThermostatSettings(() => ({
          resourceId: 'DEVICE_0001',
          mode: 'heat',
          targetTemperatureHeatC: 22,
          targetTemperatureCoolC: 27,
          standbyMode: 'heat',
          clearEco: false,
        }), false),
        // A scene that turns Eco off and sets a temperature says "Eco off" twice.
        transport.updateEcoMode('DEVICE_0003', false),
        transport.updateThermostatSettings(() => ({
          resourceId: 'DEVICE_0003',
          mode: 'heat',
          targetTemperatureHeatC: 22,
          targetTemperatureCoolC: 27,
          standbyMode: 'heat',
          clearEco: true,
        }), false),
      ]
      await waitUntil(() => false, 5)
      release()

      await expect(Promise.all(writes)).resolves.toHaveLength(5)
      transport.stop()
    })
  })

  it.each([
    ['answers HTTP 400', false],
    ['has its circuit breaker open', true],
  ])('keeps subscribing while a rediscovery app_launch %s', async (_label, isBreakerOpen) => {
    const clock = shiftableClock()
    const appLaunchBreaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 60_000 })
    const { fetch, counts } = routedFetch({
      appLaunch: (call) => call === 1
        ? new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
        : new Response('bad request', { status: 400 }),
      subscribe: (call) => {
        if (call === 1) {
          clock.advance(REDISCOVERY_INTERVAL_MS)
          if (isBreakerOpen) {
            appLaunchBreaker.recordFailure()
          }
        }
        return new Response(JSON.stringify({ objects: [] }), { status: 200 })
      },
    })
    const { transport } = createTransport({ fetchImpl: fetch, appLaunchCircuitBreaker: appLaunchBreaker })

    try {
      await transport.start()
      await waitUntil(() => counts.subscribe >= 5)
      const status = transport.status
      transport.stop()

      expect(counts.subscribe).toBeGreaterThanOrEqual(5)
      expect(counts.appLaunch).toBe(isBreakerOpen ? 1 : 2)
      expect(status.circuitBreaker.rest.state).toBe(CircuitState.CLOSED)
      expect(status.isRestAlarmFeedAvailable).toBe(true)
    } finally {
      clock.restore()
    }
  })

  it('does not report an alarm-feed outage when shutdown aborts a rediscovery app_launch', async () => {
    const clock = shiftableClock()
    let isRediscoveryInFlight = false
    const { fetch } = routedFetch({
      appLaunch: (call) => {
        if (call === 1) {
          return new Response(JSON.stringify({ updated_buckets: [TOPAZ] }), { status: 200 })
        }
        isRediscoveryInFlight = true
        return new Promise<Response>(() => undefined)
      },
      subscribe: (call) => {
        if (call === 1) {
          clock.advance(REDISCOVERY_INTERVAL_MS)
        }
        return new Response(JSON.stringify({ objects: [] }), { status: 200 })
      },
    })
    const { transport, log } = createTransport({ fetchImpl: fetch })

    try {
      await transport.start()
      await waitUntil(() => isRediscoveryInFlight)
      expect(transport.status.isRestAlarmFeedAvailable).toBe(true)
      transport.stop()
      await waitUntil(() => false, 5)

      expect(log.warns.join('\n')).not.toMatch(/REST alarm feed unavailable/)
    } finally {
      clock.restore()
    }
  })
})
