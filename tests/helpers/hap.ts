/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview A HomeKit harness built on the real HAP implementation.
 *
 * Accessory tests run against genuine `hap-nodejs` services and characteristics
 * rather than stubs. That matters for this plugin in particular: the bug it
 * exists to avoid is one where `updateValue` appears to work but pushes a stale
 * cached value, and only the real implementation has the cache that made that
 * possible.
 *
 * The `homebridge` package itself is never imported. It pulls in a Matter
 * runtime at load time, and the plugin only depends on its types, which are
 * erased at compile time.
 */

import { Accessory, Characteristic, Service, uuid } from '@homebridge/hap-nodejs'
import type { API, PlatformAccessory } from 'homebridge'
import type { MyNestPlatform } from '../../src/platform'
import type { ResolvedConfig } from '../../src/types/config'
import { TEST_COOKIES, TEST_ISSUE_TOKEN } from './sign-in'

/**
 * HAP declares `Perms` and `HAPStatus` as `const enum`s, which TypeScript
 * refuses to treat as values even though the module exports real objects at
 * runtime. Reaching for the runtime exports keeps the permission strings and
 * status codes out of this file.
 *
 * `HapStatusError` is a plain class, but it is taken from the same place so the
 * stub's `api.hap` carries exactly what Homebridge would hand a plugin.
 */
const actualHap = jest.requireActual('@homebridge/hap-nodejs') as {
  Perms: Record<string, string>
  HAPStatus: Record<string, number>
  HapStatusError: new (status: number) => Error
}

/** A `PlatformAccessory` good enough for the accessory classes under test. */
export function createAccessory(displayName: string, id = displayName): PlatformAccessory {
  const accessory = new Accessory(displayName, uuid.generate(id)) as unknown as PlatformAccessory
  accessory.context = {}
  return accessory
}

export function createResolvedConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    name: 'MyNest',
    issueToken: TEST_ISSUE_TOKEN,
    cookies: TEST_COOKIES,
    fieldTest: false,
    allowThermostatControl: false,
    exposeGlobalEcoSwitch: false,
    exposeProtectOccupancy: true,
    exposeProtectTemperature: true,
    ignoredDeviceIds: new Set<string>(),
    diagnosticsInterval: 0,
    structuredLogs: false,
    pagerdutySignals: false,
    debug: false,
    ...overrides,
  }
}

/**
 * A platform stand-in exposing only what the accessories read from it.
 *
 * Constructing the real platform would start the transports; the accessories
 * only need the HAP namespaces and the resolved config.
 */
export function createPlatformStub(config: Partial<ResolvedConfig> = {}): MyNestPlatform {
  const api = {
    hap: {
      Service,
      Characteristic,
      uuid,
      Perms: actualHap.Perms,
      HAPStatus: actualHap.HAPStatus,
      HapStatusError: actualHap.HapStatusError,
    },
  } as unknown as API

  return {
    api,
    Service,
    Characteristic,
    resolvedConfig: createResolvedConfig(config),
    isFeedLive: jest.fn(() => true),
    isHouseEcoLive: jest.fn(() => true),
    currentRequest: jest.fn(() => 1),
    applyThermostatWrite: jest.fn(async () => null),
    applyEcoWrite: jest.fn(async () => false),
    applyGlobalEcoWrite: jest.fn(async () => false),
  } as unknown as MyNestPlatform
}

/**
 * Read a characteristic's cached value, which is what HomeKit would show.
 *
 * The HAP types name each characteristic as its own class, so the parameters
 * are widened here rather than at every call site.
 */
export function readValue(
  accessory: PlatformAccessory,
  serviceType: unknown,
  characteristicType: unknown,
): unknown {
  const service = accessory.getService(serviceType as never)
  return service?.getCharacteristic(characteristicType as never).value
}

/** Whether the accessory publishes a given service at all. */
export function hasService(accessory: PlatformAccessory, serviceType: unknown): boolean {
  return accessory.getService(serviceType as never) !== undefined
}

export { Accessory, Characteristic, Service, uuid }
