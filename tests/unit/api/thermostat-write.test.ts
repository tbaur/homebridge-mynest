/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Nest BatchUpdateState thermostat encode helpers.
 */

import {
  ECO_MODE_STATE_TYPE_URL,
  TARGET_TEMPERATURE_SETTINGS_TYPE_URL,
  applyChange,
  buildThermostatSetpointWrite,
  clampSetpoint,
  encodeEcoModeBatchUpdate,
  encodeTargetTemperatureBatchUpdate,
  formatThermostatUpdateLog,
  isSentChangeConfirmed,
  isSetpointReported,
  readChange,
  readOutstandingChange,
  readSentSetpoints,
  type ThermostatPatch,
  type ThermostatSetpointWrite,
} from '../../../src/api/thermostat-write'
import { MAX_SETPOINT_C, MIN_SETPOINT_C } from '../../../src/settings'
import { loadSchemas } from '../../../src/api/protobuf'
import { mergeThermostatState } from '../../../src/state/thermostat-state'
import type { ThermostatState } from '../../../src/types/device'

const baseState: ThermostatState = {
  mode: 'heat',
  targetTemperatureC: 21,
  targetTemperatureLowC: 21,
  targetTemperatureHighC: 26,
  canHeat: true,
  canCool: false,
  isEcoActive: false,
}

/** The write that a HomeKit request leads to when nothing else is going on. */
function writeFor(state: ThermostatState, patch: ThermostatPatch): ThermostatSetpointWrite {
  return buildThermostatSetpointWrite('DEVICE_ABC', state, readChange(state, patch))
}

describe('the write for a HomeKit request', () => {
  it('patches the heat setpoint in heat mode', () => {
    const write = writeFor(baseState, {
      targetTemperatureC: 22.5,
    })

    expect(write.mode).toBe('heat')
    expect(write.targetTemperatureHeatC).toBe(22.5)
    expect(write.targetTemperatureCoolC).toBeGreaterThanOrEqual(write.targetTemperatureHeatC)
    expect(write.clearEco).toBe(false)
  })

  it('maps off to active=false with a standby mode', () => {
    const write = writeFor(baseState, { mode: 'off' })
    expect(write.mode).toBe('off')
    expect(write.standbyMode).toBe('heat')
  })

  it('keeps COOL standby when turning off a cool-mode dual system', () => {
    const write = writeFor(
      {
        ...baseState,
        mode: 'cool',
        canHeat: true,
        canCool: true,
        lastHvacMode: 'cool',
        targetTemperatureC: 24,
      },
      { mode: 'off' },
    )
    expect(write.mode).toBe('off')
    expect(write.standbyMode).toBe('cool')
  })

  it('keeps Nest lastHvacMode when already off', () => {
    const write = writeFor(
      {
        ...baseState,
        mode: 'off',
        lastHvacMode: 'cool',
        canHeat: true,
        canCool: true,
      },
      { targetTemperatureC: 23 },
    )
    expect(write.standbyMode).toBe('cool')
  })

  it('keeps COOL standby after merge when already off', () => {
    const merged = mergeThermostatState(
      {
        ...baseState,
        mode: 'off',
        lastHvacMode: 'cool',
        canHeat: true,
        canCool: true,
      },
      undefined,
    )
    const write = writeFor(merged, {
      targetTemperatureC: 23,
    })
    expect(write.standbyMode).toBe('cool')
  })

  it('clears Eco when Nest reports eco active', () => {
    const write = writeFor(
      { ...baseState, isEcoActive: true },
      { targetTemperatureC: 22 },
    )
    expect(write.clearEco).toBe(true)
  })

  it('clears Eco when Nest has not said whether it is active', () => {
    // In Eco, Nest ignores the setpoint that this write carries.
    const write = writeFor(
      { ...baseState, isEcoActive: undefined },
      { targetTemperatureC: 22 },
    )
    expect(write.clearEco).toBe(true)
  })

  // The deadband must never rewrite the bound the user actually moved. Nest's
  // trait always carries both setpoints, so a cool-mode thermostat still holds
  // a heating bound; lowering the cool target below it used to be silently
  // replaced by `heat + 2` and the furnace was told the wrong number.
  describe('setpoint deadband', () => {
    const dualCool: ThermostatState = {
      mode: 'cool',
      targetTemperatureC: 26,
      targetTemperatureLowC: 21,
      targetTemperatureHighC: 26,
      canHeat: true,
      canCool: true,
    }

    it('honours a cool setpoint lowered past the heat bound', () => {
      const write = writeFor(dualCool, {
        targetTemperatureC: 20,
      })

      expect(write.targetTemperatureCoolC).toBe(20)
      expect(write.targetTemperatureHeatC).toBe(18)
    })

    it('honours the cooling threshold lowered past the heat bound', () => {
      const write = writeFor(dualCool, {
        targetTemperatureHighC: 20,
      })

      expect(write.targetTemperatureCoolC).toBe(20)
      expect(write.targetTemperatureHeatC).toBe(18)
    })

    it('yields the cool bound when the user raises heat past it', () => {
      const write = writeFor(
        { ...dualCool, mode: 'heat' },
        { targetTemperatureC: 28 },
      )

      expect(write.targetTemperatureHeatC).toBe(28)
      expect(write.targetTemperatureCoolC).toBe(30)
    })

    it('lowers a REST-only cool setpoint instead of raising it', () => {
      // Legacy REST accounts report a single setpoint and no bounds. Seeding
      // the heat bound from it made "cool harder" move the setpoint upward.
      const write = writeFor(
        { mode: 'cool', targetTemperatureC: 24 },
        { targetTemperatureC: 22 },
      )

      expect(write.targetTemperatureCoolC).toBe(22)
      expect(write.targetTemperatureHeatC).toBeLessThanOrEqual(22)
    })

    it('clamps a bound above the ceiling instead of sending it', () => {
      const write = writeFor(baseState, {
        targetTemperatureHighC: 40,
      })

      expect(write.targetTemperatureCoolC).toBe(MAX_SETPOINT_C)
      expect(write.targetTemperatureHeatC).toBeLessThanOrEqual(MAX_SETPOINT_C)
    })

    it('keeps both bounds when a range midpoint is moved', () => {
      const write = writeFor(
        { ...dualCool, mode: 'range' },
        { targetTemperatureC: 22 },
      )

      expect(write.targetTemperatureHeatC).toBe(19.5)
      expect(write.targetTemperatureCoolC).toBe(24.5)
    })
  })

  it('keeps the setpoint of the mode in use when nobody moved one', () => {
    // Too close together for Nest, as REST reports them for a cooling system.
    const cooling: ThermostatState = {
      ...baseState, mode: 'cool', canCool: true, targetTemperatureC: 20, targetTemperatureLowC: 20, targetTemperatureHighC: 20,
    }

    expect(writeFor(cooling, { mode: 'off' })).toMatchObject({
      standbyMode: 'cool', targetTemperatureCoolC: 20, targetTemperatureHeatC: 18,
    })
    expect(writeFor({ ...cooling, mode: 'heat' }, { mode: 'off' })).toMatchObject({
      standbyMode: 'heat', targetTemperatureHeatC: 20, targetTemperatureCoolC: 22,
    })
  })

  describe('a merged patch', () => {
    const rangeState: ThermostatState = { ...baseState, mode: 'range', canCool: true }

    it('keeps explicit range bounds over the single target in range mode', () => {
      const write = writeFor(rangeState, {
        targetTemperatureC: 23,
        targetTemperatureLowC: 20,
      })

      expect([write.targetTemperatureHeatC, write.targetTemperatureCoolC]).toEqual([20, 26])
    })

    it('applies the single target with a mode change out of range mode', () => {
      const write = writeFor(rangeState, {
        mode: 'heat',
        targetTemperatureC: 23,
        targetTemperatureLowC: 20,
      })

      expect(write.targetTemperatureHeatC).toBe(23)
    })
  })
})

describe('readChange', () => {
  const heating: ThermostatState = { ...baseState, canCool: true }
  const cooling: ThermostatState = { ...heating, mode: 'cool', targetTemperatureC: 26 }

  it('takes a temperature for the mode that it came with', () => {
    const scene = readChange(heating, { targetTemperatureC: 24, mode: 'cool' })

    expect(scene).toMatchObject({ mode: 'cool', targetTemperatureHighC: 24 })
    expect(scene.targetTemperatureLowC).toBeUndefined()
    expect(readChange(heating, { targetTemperatureC: 24 })).toMatchObject({ targetTemperatureLowC: 24 })
    expect(readChange(cooling, { targetTemperatureC: 24, mode: 'off' })).toMatchObject({
      mode: 'off', lastHvacMode: 'cool', targetTemperatureHighC: 24,
    })
  })

  it('means the same later on, whatever the mode is by then', () => {
    const change = readChange(heating, { targetTemperatureC: 24 })

    expect(buildThermostatSetpointWrite('DEVICE_ABC', cooling, change)).toMatchObject({
      mode: 'cool', targetTemperatureHeatC: 24, targetTemperatureCoolC: 26,
    })
  })

  it('leaves Eco alone when it is off, and ends it otherwise', () => {
    expect(readChange(heating, { targetTemperatureC: 24 }).isEcoActive).toBeUndefined()
    expect(readChange({ ...heating, isEcoActive: true }, { mode: 'off' }).isEcoActive).toBe(false)
    expect(readChange({ ...heating, isEcoActive: undefined }, { mode: 'off' }).isEcoActive).toBe(false)
  })

  it('keeps an Eco that was asked for in the same request', () => {
    expect(readChange(heating, { targetTemperatureC: 24, ecoOn: true }).isEcoActive).toBe(true)
    expect(readChange(heating, { ecoOn: false })).toEqual({ isEcoActive: false })
  })

  it.each([
    ['low', { targetTemperatureLowC: 25 }, { targetTemperatureHighC: 24 }, 22, 24],
    ['high', { targetTemperatureHighC: 20 }, { targetTemperatureLowC: 23 }, 23, 25],
  ] as const)('lets the %s bound give way when the other one was moved last', (_label, first, second, heat, cool) => {
    const range: ThermostatState = { ...heating, mode: 'range' }
    const older = readChange(range, first)
    const change = { ...older, ...readChange(applyChange(range, older), second) }

    expect(buildThermostatSetpointWrite('DEVICE_ABC', range, change)).toMatchObject({
      targetTemperatureHeatC: heat, targetTemperatureCoolC: cool,
    })
  })
})

describe('what a sent write changes', () => {
  const heating: ThermostatState = { ...baseState, canCool: true }
  const sentFor = (state: ThermostatState, patch: ThermostatPatch) => {
    const change = readChange(state, patch)
    return readSentSetpoints(state, change, buildThermostatSetpointWrite('DEVICE_ABC', state, change))
  }

  it('is only what the user asked for, and the bound that gave way', () => {
    expect(sentFor(heating, { targetTemperatureC: 22 })).toMatchObject({ targetTemperatureLowC: 22 })
    expect(sentFor(heating, { targetTemperatureC: 22 }).targetTemperatureHighC).toBeUndefined()
    expect(sentFor(heating, { targetTemperatureC: 25 })).toMatchObject({ targetTemperatureLowC: 25, targetTemperatureHighC: 27 })
    expect(sentFor({ ...heating, isEcoActive: true }, { mode: 'off' })).toEqual({ mode: 'off', lastHvacMode: 'heat' })
  })

  it('leaves out the numbers that were made up for a setpoint Nest never reported', () => {
    expect(sentFor({ mode: 'heat' }, { mode: 'off' })).toEqual({ mode: 'off', lastHvacMode: 'heat' })
  })

  it('leaves a mode alone that was changed at the wall', () => {
    expect(applyChange({ ...heating, mode: 'off' }, sentFor(heating, { targetTemperatureC: 22 }))).toMatchObject({
      mode: 'off', targetTemperatureC: 22, targetTemperatureLowC: 22, targetTemperatureHighC: 26,
    })
  })

  it('shows the setpoint of the new mode, or of the mode that an Off goes back to', () => {
    const cooling = applyChange(heating, sentFor(heating, { mode: 'cool' }))

    expect(cooling).toMatchObject({ mode: 'cool', targetTemperatureC: 26 })
    expect(applyChange(cooling, sentFor(cooling, { mode: 'off' }))).toMatchObject({ mode: 'off', targetTemperatureC: 26 })
  })

  it.each([
    ['another mode', { mode: 'cool' }, 'heat', false],
    ['the heat bound, but not the unused one', { targetTemperatureLowC: 20.96, targetTemperatureHighC: undefined }, 'heat', true],
    ['a different heat bound', { targetTemperatureLowC: 21.5 }, 'heat', false],
    ['the single heat target', { targetTemperatureC: 21, targetTemperatureLowC: undefined }, 'heat', true],
    ['the cool bound, but not the unused one', { targetTemperatureLowC: 18 }, 'cool', true],
    ['both range bounds', {}, 'range', true],
    ['one range bound', { targetTemperatureHighC: 25 }, 'range', false],
  ] as const)('is confirmed or not once Nest reports %s', (_label, reported, active, isConfirmed) => {
    const change = { mode: 'heat', targetTemperatureLowC: 21, targetTemperatureHighC: 26 } as const
    const outstanding = readOutstandingChange({ ...heating, ...reported }, change)

    expect(isSentChangeConfirmed(outstanding, active)).toBe(isConfirmed)
  })
})

describe('clampSetpoint', () => {
  it('confines a setpoint to the range the accessory publishes', () => {
    expect(clampSetpoint(50)).toBe(MAX_SETPOINT_C)
    expect(clampSetpoint(-10)).toBe(MIN_SETPOINT_C)
    expect(clampSetpoint(21.5)).toBe(21.5)
  })

  it('brings Nest\'s own 90 °F ceiling onto the published ceiling', () => {
    // 32.222 °C is Nest's hottest setpoint, and HomeKit can never ask for it:
    // HAP quantizes onto the half-degree grid, so the slider's top position is
    // 32.0 either way. Clamping to the same 32 keeps the write path and the
    // publish path agreeing on what the top of the range means.
    expect(clampSetpoint(32.222)).toBe(MAX_SETPOINT_C)
  })
})

describe('encodeTargetTemperatureBatchUpdate', () => {
  it('produces a NestMessage with the target temperature trait', () => {
    const write = writeFor(baseState, {
      targetTemperatureC: 22,
    })
    const bytes = encodeTargetTemperatureBatchUpdate(write)
    expect(bytes.byteLength).toBeGreaterThan(20)

    const root = loadSchemas()
    const NestMessage = root.lookupType('nest.rpc.NestMessage')
    const decoded = NestMessage.toObject(NestMessage.decode(bytes), {
      enums: String,
      bytes: Buffer,
    }) as {
      set?: Array<{
        object?: { id?: string, key?: string }
        property?: { type_url?: string, typeUrl?: string, value?: Buffer }
      }>
    }

    expect(decoded.set).toHaveLength(1)
    expect(decoded.set?.[0]?.object?.id).toBe('DEVICE_ABC')
    expect(decoded.set?.[0]?.object?.key).toBe('target_temperature_settings')
    const typeUrl = decoded.set?.[0]?.property?.type_url ?? decoded.set?.[0]?.property?.typeUrl
    expect(typeUrl).toBe(TARGET_TEMPERATURE_SETTINGS_TYPE_URL)

    const traitBytes = decoded.set?.[0]?.property?.value
    expect(traitBytes).toBeDefined()
    const raw = Buffer.isBuffer(traitBytes)
      ? traitBytes
      : Buffer.from(traitBytes as unknown as Uint8Array)
    const trait = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait')
    const traitObj = trait.toObject(trait.decode(raw), {
      enums: String,
      longs: Number,
    }) as {
      settings?: { hvacMode?: string, targetTemperatureHeat?: { value?: number } }
      active?: { value?: number }
    }

    expect(traitObj.settings?.hvacMode).toBe('HEAT')
    expect(traitObj.settings?.targetTemperatureHeat?.value).toBeCloseTo(22, 1)
    expect(traitObj.active?.value).toBe(1)
  })

  it('encodes off as active 0 while keeping a standby HVAC mode', () => {
    const write = writeFor(baseState, { mode: 'off' })
    const bytes = encodeTargetTemperatureBatchUpdate(write)
    const root = loadSchemas()
    const NestMessage = root.lookupType('nest.rpc.NestMessage')
    const decoded = NestMessage.toObject(NestMessage.decode(bytes), {
      bytes: Buffer,
    }) as { set?: Array<{ property?: { value?: Buffer } }> }
    const trait = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait')
    const traitBytes = decoded.set?.[0]?.property?.value
    expect(traitBytes).toBeDefined()
    const traitObj = trait.toObject(trait.decode(traitBytes!), {
      enums: String,
      longs: Number,
    }) as { settings?: { hvacMode?: string }, active?: { value?: number } }

    expect(traitObj.active?.value).toBe(0)
    expect(traitObj.settings?.hvacMode).toBe('HEAT')
  })

  it('encodes cool→off as active 0 with hvacMode COOL', () => {
    const write = writeFor(
      {
        ...baseState,
        mode: 'cool',
        canHeat: true,
        canCool: true,
        lastHvacMode: 'cool',
      },
      { mode: 'off' },
    )
    const bytes = encodeTargetTemperatureBatchUpdate(write)
    const root = loadSchemas()
    const NestMessage = root.lookupType('nest.rpc.NestMessage')
    const decoded = NestMessage.toObject(NestMessage.decode(bytes), {
      bytes: Buffer,
      enums: String,
    }) as { set?: Array<{ property?: { value?: Buffer } }> }
    const trait = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait')
    const traitObj = trait.toObject(trait.decode(decoded.set![0].property!.value!), {
      enums: String,
      longs: Number,
    }) as { settings?: { hvacMode?: string }, active?: { value?: number } }

    expect(traitObj.active?.value).toBe(0)
    expect(traitObj.settings?.hvacMode).toBe('COOL')
  })

  it('prepends eco_mode_state OFF when clearEco is set', () => {
    const write = writeFor(
      { ...baseState, isEcoActive: true },
      { targetTemperatureC: 22 },
    )
    const bytes = encodeTargetTemperatureBatchUpdate(write)
    const root = loadSchemas()
    const NestMessage = root.lookupType('nest.rpc.NestMessage')
    const decoded = NestMessage.toObject(NestMessage.decode(bytes), {
      enums: String,
      bytes: Buffer,
    }) as {
      set?: Array<{
        object?: { key?: string }
        property?: { type_url?: string, typeUrl?: string, value?: Buffer }
      }>
    }

    expect(decoded.set).toHaveLength(2)
    expect(decoded.set?.[0]?.object?.key).toBe('eco_mode_state')
    const ecoType = decoded.set?.[0]?.property?.type_url ?? decoded.set?.[0]?.property?.typeUrl
    expect(ecoType).toBe(ECO_MODE_STATE_TYPE_URL)

    const ecoBytes = decoded.set?.[0]?.property?.value
    expect(ecoBytes).toBeDefined()
    const ecoTrait = root.lookupType('nest.trait.hvac.EcoModeStateTrait')
    const ecoObj = ecoTrait.toObject(ecoTrait.decode(ecoBytes!), {
      enums: String,
    }) as { ecoEnabled?: string }
    expect(ecoObj.ecoEnabled).toBe('OFF')

    expect(decoded.set?.[1]?.object?.key).toBe('target_temperature_settings')
  })
})

describe('isSetpointReported', () => {
  it('asks only for the setpoints that the mode runs on', () => {
    const heatOnly: ThermostatState = { mode: 'off', targetTemperatureC: 21, targetTemperatureLowC: 21 }
    expect(isSetpointReported(heatOnly, 'heat')).toBe(true)
    expect(isSetpointReported(heatOnly, 'cool')).toBe(false)
    expect(isSetpointReported(heatOnly, 'range')).toBe(false)

    expect(isSetpointReported({ mode: 'cool', targetTemperatureC: 24 }, 'cool')).toBe(true)
    expect(isSetpointReported({ mode: 'cool', targetTemperatureC: 24 }, 'heat')).toBe(false)
    expect(isSetpointReported(baseState, 'range')).toBe(true)
  })
})

describe('encodeEcoModeBatchUpdate', () => {
  it('encodes Eco ON and OFF without a setpoint trait', () => {
    const root = loadSchemas()
    const NestMessage = root.lookupType('nest.rpc.NestMessage')
    const ecoTrait = root.lookupType('nest.trait.hvac.EcoModeStateTrait')

    for (const [ecoOn, expected] of [[true, 'ON'], [false, 'OFF']] as const) {
      const decoded = NestMessage.toObject(
        NestMessage.decode(encodeEcoModeBatchUpdate('DEVICE_ABC', ecoOn)),
        { enums: String, longs: Number, bytes: Buffer },
      ) as {
        set?: Array<{
          object?: { key?: string }
          property?: { type_url?: string, typeUrl?: string, value?: Buffer }
        }>
      }

      expect(decoded.set).toHaveLength(1)
      expect(decoded.set?.[0]?.object?.key).toBe('eco_mode_state')
      const ecoObj = ecoTrait.toObject(
        ecoTrait.decode(decoded.set![0]!.property!.value!),
        { enums: String },
      ) as { ecoEnabled?: string }
      expect(ecoObj.ecoEnabled).toBe(expected)
    }
  })
})

describe('formatThermostatUpdateLog', () => {
  it('formats mode-aware HomeKit update lines', () => {
    expect(formatThermostatUpdateLog({
      resourceId: 'DEVICE_ABC',
      mode: 'heat',
      targetTemperatureHeatC: 16,
      targetTemperatureCoolC: 27.1,
      standbyMode: 'heat',
      clearEco: false,
    })).toBe('set Heat 16.0°C')

    expect(formatThermostatUpdateLog({
      resourceId: 'DEVICE_ABC',
      mode: 'cool',
      targetTemperatureHeatC: 16,
      targetTemperatureCoolC: 24,
      standbyMode: 'cool',
      clearEco: false,
    })).toBe('set Cool 24.0°C')

    expect(formatThermostatUpdateLog({
      resourceId: 'DEVICE_ABC',
      mode: 'range',
      targetTemperatureHeatC: 16,
      targetTemperatureCoolC: 27.1,
      standbyMode: 'range',
      clearEco: false,
    })).toBe('set Heat/Cool 16.0–27.1°C')

    expect(formatThermostatUpdateLog({
      resourceId: 'DEVICE_ABC',
      mode: 'off',
      targetTemperatureHeatC: 16,
      targetTemperatureCoolC: 27.1,
      standbyMode: 'heat',
      clearEco: false,
    })).toBe('set Off')
  })
})
