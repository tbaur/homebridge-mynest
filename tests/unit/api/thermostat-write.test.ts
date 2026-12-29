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
  applySentChange,
  buildThermostatSetpointWrite,
  clampSetpoint,
  encodeEcoModeBatchUpdate,
  encodeTargetTemperatureBatchUpdate,
  applyChange,
  formatThermostatUpdateLog,
  isChangeIncluded,
  isSentChangeConfirmed,
  readOutstandingChange,
  readSentChange,
  type ThermostatSetpointWrite,
  isSetpointReported,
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

describe('buildThermostatSetpointWrite', () => {
  it('patches the heat setpoint in heat mode', () => {
    const write = buildThermostatSetpointWrite('DEVICE_ABC', baseState, {
      targetTemperatureC: 22.5,
    })

    expect(write.mode).toBe('heat')
    expect(write.targetTemperatureHeatC).toBe(22.5)
    expect(write.targetTemperatureCoolC).toBeGreaterThanOrEqual(write.targetTemperatureHeatC)
    expect(write.clearEco).toBe(false)
  })

  it('maps off to active=false with a standby mode', () => {
    const write = buildThermostatSetpointWrite('DEVICE_ABC', baseState, { mode: 'off' })
    expect(write.mode).toBe('off')
    expect(write.standbyMode).toBe('heat')
  })

  it('keeps COOL standby when turning off a cool-mode dual system', () => {
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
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
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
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
    const write = buildThermostatSetpointWrite('DEVICE_ABC', merged, {
      targetTemperatureC: 23,
    })
    expect(write.standbyMode).toBe('cool')
  })

  it('clears Eco when Nest reports eco active', () => {
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
      { ...baseState, isEcoActive: true },
      { targetTemperatureC: 22 },
    )
    expect(write.clearEco).toBe(true)
  })

  it('clears Eco when Nest has not said whether it is active', () => {
    // In Eco, Nest ignores the setpoint that this write carries.
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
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
      const write = buildThermostatSetpointWrite('DEVICE_ABC', dualCool, {
        targetTemperatureC: 20,
      })

      expect(write.targetTemperatureCoolC).toBe(20)
      expect(write.targetTemperatureHeatC).toBe(18)
    })

    it('honours the cooling threshold lowered past the heat bound', () => {
      const write = buildThermostatSetpointWrite('DEVICE_ABC', dualCool, {
        targetTemperatureHighC: 20,
      })

      expect(write.targetTemperatureCoolC).toBe(20)
      expect(write.targetTemperatureHeatC).toBe(18)
    })

    it('yields the cool bound when the user raises heat past it', () => {
      const write = buildThermostatSetpointWrite(
        'DEVICE_ABC',
        { ...dualCool, mode: 'heat' },
        { targetTemperatureC: 28 },
      )

      expect(write.targetTemperatureHeatC).toBe(28)
      expect(write.targetTemperatureCoolC).toBe(30)
    })

    it('lowers a REST-only cool setpoint instead of raising it', () => {
      // Legacy REST accounts report a single setpoint and no bounds. Seeding
      // the heat bound from it made "cool harder" move the setpoint upward.
      const write = buildThermostatSetpointWrite(
        'DEVICE_ABC',
        { mode: 'cool', targetTemperatureC: 24 },
        { targetTemperatureC: 22 },
      )

      expect(write.targetTemperatureCoolC).toBe(22)
      expect(write.targetTemperatureHeatC).toBeLessThanOrEqual(22)
    })

    it('clamps a bound above the ceiling instead of sending it', () => {
      const write = buildThermostatSetpointWrite('DEVICE_ABC', baseState, {
        targetTemperatureHighC: 40,
      })

      expect(write.targetTemperatureCoolC).toBe(MAX_SETPOINT_C)
      expect(write.targetTemperatureHeatC).toBeLessThanOrEqual(MAX_SETPOINT_C)
    })

    it('keeps both bounds when a range midpoint is moved', () => {
      const write = buildThermostatSetpointWrite(
        'DEVICE_ABC',
        { ...dualCool, mode: 'range' },
        { targetTemperatureC: 22 },
      )

      expect(write.targetTemperatureHeatC).toBe(19.5)
      expect(write.targetTemperatureCoolC).toBe(24.5)
    })
  })

  describe('a merged patch', () => {
    const rangeState: ThermostatState = { ...baseState, mode: 'range', canCool: true }

    it('keeps explicit range bounds over the single target in range mode', () => {
      const write = buildThermostatSetpointWrite('DEVICE_ABC', rangeState, {
        targetTemperatureC: 23,
        targetTemperatureLowC: 20,
      })

      expect([write.targetTemperatureHeatC, write.targetTemperatureCoolC]).toEqual([20, 26])
    })

    it('applies the single target with a mode change out of range mode', () => {
      const write = buildThermostatSetpointWrite('DEVICE_ABC', rangeState, {
        mode: 'heat',
        targetTemperatureC: 23,
        targetTemperatureLowC: 20,
      })

      expect(write.targetTemperatureHeatC).toBe(23)
    })
  })
})

describe('what a sent write changes', () => {
  const write = (values: Partial<ThermostatSetpointWrite>): ThermostatSetpointWrite => ({
    resourceId: 'DEVICE_ABC',
    mode: 'heat',
    targetTemperatureHeatC: 21,
    targetTemperatureCoolC: 26,
    standbyMode: 'heat',
    clearEco: false,
    ...values,
  })
  const state = { ...baseState, mode: 'heat' as const, targetTemperatureLowC: 21, targetTemperatureHighC: 26 }

  it('is only what differs from the state that it was built from', () => {
    expect(readSentChange(state, write({ targetTemperatureHeatC: 22 }))).toEqual({ targetTemperatureLowC: 22 })
    expect(readSentChange(state, write({ mode: 'off' }))).toEqual({ mode: 'off', lastHvacMode: 'heat' })
    expect(readSentChange({ ...state, isEcoActive: true }, write({ clearEco: true }))).toEqual({ isEcoActive: false })
    expect(readSentChange(state, write({}))).toEqual({})
  })

  it('leaves a mode alone that was changed at the wall', () => {
    const change = readSentChange(state, write({ targetTemperatureHeatC: 22 }))

    expect(applySentChange({ ...state, mode: 'off' }, change)).toMatchObject({
      mode: 'off', targetTemperatureC: 22, targetTemperatureLowC: 22, targetTemperatureHighC: 26,
    })
  })

  it('shows the setpoint of the new mode, or of the mode that an Off goes back to', () => {
    const cool = write({ mode: 'cool', standbyMode: 'cool', targetTemperatureCoolC: 24 })
    const cooling = applySentChange(state, readSentChange(state, cool))
    const off = write({ ...cool, mode: 'off' })

    expect(cooling).toMatchObject({ mode: 'cool', targetTemperatureC: 24 })
    expect(applySentChange(cooling, readSentChange(cooling, off))).toMatchObject({ mode: 'off', targetTemperatureC: 24 })
  })

  it.each([
    ['another mode', { mode: 'cool' }, write({}), false],
    ['off', { mode: 'off', targetTemperatureLowC: 18 }, write({ mode: 'off' }), true],
    ['the heat bound, but not the unused one', { targetTemperatureLowC: 20.96, targetTemperatureHighC: undefined }, write({}), true],
    ['a different heat bound', { targetTemperatureLowC: 21.5 }, write({}), false],
    ['the single heat target', { targetTemperatureC: 21, targetTemperatureLowC: undefined }, write({}), true],
    ['the cool bound', { mode: 'cool' }, write({ mode: 'cool' }), true],
    ['the single cool target', { mode: 'cool', targetTemperatureC: 26, targetTemperatureHighC: undefined }, write({ mode: 'cool' }), true],
    ['both range bounds', { mode: 'range' }, write({ mode: 'range' }), true],
    ['one range bound', { mode: 'range', targetTemperatureHighC: 25 }, write({ mode: 'range' }), false],
  ] as const)('is confirmed or not once Nest reports %s', (_label, reported, sent, isConfirmed) => {
    const outstanding = readOutstandingChange({ ...state, ...reported }, {
      mode: sent.mode,
      targetTemperatureLowC: sent.targetTemperatureHeatC,
      targetTemperatureHighC: sent.targetTemperatureCoolC,
    })

    expect(isSentChangeConfirmed(outstanding, sent.mode)).toBe(isConfirmed)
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
    const write = buildThermostatSetpointWrite('DEVICE_ABC', baseState, {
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
    const write = buildThermostatSetpointWrite('DEVICE_ABC', baseState, { mode: 'off' })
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
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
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
    const write = buildThermostatSetpointWrite(
      'DEVICE_ABC',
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

describe('isChangeIncluded', () => {
  const range: ThermostatState = {
    ...baseState, mode: 'range', canCool: true, targetTemperatureLowC: 18.3, targetTemperatureHighC: 25.6,
  }

  it.each([
    ['a mode, after a new setpoint', baseState, { mode: 'heat' }, { targetTemperatureC: 23 }, true],
    ['a setpoint, after Off', baseState, { targetTemperatureC: 23 }, { mode: 'off' }, true],
    ['a mode, after Off', baseState, { mode: 'heat' }, { mode: 'off' }, false],
    ['a setpoint, after another one', baseState, { targetTemperatureC: 23 }, { targetTemperatureC: 24 }, false],
    ['a bound, after the other one', range, { targetTemperatureLowC: 20 }, { targetTemperatureHighC: 27 }, true],
    ['a bound, after a move of the whole range', range, { targetTemperatureLowC: 20 }, { targetTemperatureC: 26 }, false],
    ['a move of the whole range, after Off', range, { targetTemperatureC: 22.2 }, { mode: 'off' }, true],
  ] as const)('judges %s', (_label, state, older, newer, expected) => {
    expect(isChangeIncluded(applyChange(applyChange(state, older), newer), older)).toBe(expected)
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
