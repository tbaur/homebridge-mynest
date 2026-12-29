/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Encode Nest BatchUpdateState bodies for thermostat setpoints.
 *
 * Modern Nest thermostats are Observe-only; REST `/v5/put` cannot reach them.
 * Writes go to `TraitBatchApi/BatchUpdateState` as a `nest.rpc.NestMessage`
 * whose `set` entries carry encoded trait bytes. The encode shape was
 * established against a live account with a maintainer-only probe kit that is
 * not part of this repository, so a change here cannot be validated by the unit
 * tests alone. `allowThermostatControl` is off by default for that reason.
 */

import { randomUUID } from 'node:crypto'
import type { HvacMode, ThermostatState } from '../types/device'
import {
  DEFAULT_SETPOINT_C,
  DEFAULT_SETPOINT_SPAN_C,
  MAX_SETPOINT_C,
  MIN_SETPOINT_C,
  MIN_SETPOINT_SPAN_C,
} from '../settings'
import { loadSchemas } from './protobuf'

/** Fully qualified type URL Nest expects inside google.protobuf.Any. */
export const TARGET_TEMPERATURE_SETTINGS_TYPE_URL =
  'type.nestlabs.com/nest.trait.hvac.TargetTemperatureSettingsTrait'

/** Eco set and clear use the same BatchUpdateState NestMessage as setpoints. */
export const ECO_MODE_STATE_TYPE_URL =
  'type.nestlabs.com/nest.trait.hvac.EcoModeStateTrait'

/** One setpoint / mode change ready to encode. */
export interface ThermostatSetpointWrite {
  /** Observe resource id, e.g. `DEVICE_641666…`. */
  readonly resourceId: string
  /** Desired HomeKit-facing mode (`off` clears `active`). */
  readonly mode: HvacMode
  readonly targetTemperatureHeatC: number
  readonly targetTemperatureCoolC: number
  /**
   * Mode Nest keeps in `settings.hvacMode` while the unit is off.
   * Nest never stores OFF there — only `active=0`. May be `range`.
   */
  readonly standbyMode: Exclude<HvacMode, 'off'>
  /**
   * When true, also clear Nest Eco (`eco_mode_state` → OFF) in the same
   * BatchUpdateState. Manual HomeKit changes should leave Eco like the Nest app.
   * Also set when Eco is unknown, because in Eco Nest ignores the setpoint.
   */
  readonly clearEco: boolean
}

/** What a write changes on a thermostat, as the parts of its state that differ. */
export type SentChange = Partial<Pick<
  ThermostatState,
  'mode' | 'lastHvacMode' | 'targetTemperatureLowC' | 'targetTemperatureHighC' | 'isEcoActive'
>>

/** What HomeKit asked to change. Everything left out stays as it is. */
export type SetpointPatch = Partial<{
  mode: HvacMode
  targetTemperatureC: number
  targetTemperatureLowC: number
  targetTemperatureHighC: number
}>

/**
 * The two bounds as far as Nest has reported them.
 *
 * A cool-mode thermostat reports its single setpoint as the *cool* bound.
 * Taking it for the heat bound would make a request to cool harder read as a
 * request to cross the bounds, and push the setpoint the wrong way.
 */
function readReportedBounds(state: ThermostatState): { heat?: number, cool?: number } {
  const isCool = state.mode === 'cool'
  return {
    heat: state.targetTemperatureLowC ?? (isCool ? undefined : state.targetTemperatureC),
    cool: state.targetTemperatureHighC ?? (isCool ? state.targetTemperatureC : undefined),
  }
}

/** Whether Nest has reported every setpoint that a mode runs on. */
export function isSetpointReported(state: ThermostatState, mode: Exclude<HvacMode, 'off'>): boolean {
  const { heat, cool } = readReportedBounds(state)
  return (mode === 'cool' || heat !== undefined) && (mode === 'heat' || cool !== undefined)
}

/**
 * Merge a HomeKit-driven patch onto the last Nest thermostat state.
 *
 * Always produces both heat and cool floats: Nest's trait carries the pair
 * even on heat-only equipment, and omitting one can bounce the other bound.
 *
 * The bound the user actually moved is authoritative. When honouring it would
 * cross the other bound, the *untouched* one yields — sending a value the user
 * did not ask for is worse than moving a bound they were not looking at, and
 * the Home app shows their requested number either way.
 */
export function buildThermostatSetpointWrite(
  resourceId: string,
  state: ThermostatState,
  patch: SetpointPatch,
): ThermostatSetpointWrite {
  const mode = patch.mode ?? state.mode ?? 'heat'
  const standbyMode = resolveStandbyMode(state, patch.mode)
  // Which bound a single-setpoint change lands on. When the unit is off, Nest
  // keeps the real mode in `lastHvacMode`, so `off` must resolve through the
  // standby mode or a cool-only thermostat's target would move its heat bound.
  const effective: HvacMode = mode === 'off' ? standbyMode : mode

  const reported = readReportedBounds(state)
  let heat = reported.heat ?? DEFAULT_SETPOINT_C
  let cool = reported.cool ?? heat + DEFAULT_SETPOINT_SPAN_C

  let didSetHeat = false
  let didSetCool = false

  if (patch.targetTemperatureLowC !== undefined) {
    heat = patch.targetTemperatureLowC
    didSetHeat = true
  }
  if (patch.targetTemperatureHighC !== undefined) {
    cool = patch.targetTemperatureHighC
    didSetCool = true
  }
  // A merged patch can carry the single target alongside explicit range
  // bounds. The bounds are the more specific request, so re-centring on the
  // single target would undo them.
  const hasExplicitRange = effective === 'range' && (didSetHeat || didSetCool)
  if (patch.targetTemperatureC !== undefined && !hasExplicitRange) {
    if (effective === 'cool') {
      cool = patch.targetTemperatureC
      didSetCool = true
    } else if (effective === 'range') {
      const span = Math.max(cool - heat, MIN_SETPOINT_SPAN_C)
      heat = patch.targetTemperatureC - span / 2
      cool = patch.targetTemperatureC + span / 2
      didSetHeat = true
      didSetCool = true
    } else {
      heat = patch.targetTemperatureC
      didSetHeat = true
    }
  }

  // Clamp before enforcing the span, not after. Clamping last could undo the
  // repair: a heat bound at the ceiling pushed cool to ceiling + span, which
  // clamped straight back to the ceiling and produced a zero gap — exactly what
  // MIN_SETPOINT_SPAN_C exists to prevent.
  heat = clampSetpoint(heat)
  cool = clampSetpoint(cool)

  if (cool - heat < MIN_SETPOINT_SPAN_C) {
    if (didSetCool && !didSetHeat) {
      heat = clampSetpoint(cool - MIN_SETPOINT_SPAN_C)
      // The untouched bound hit a limit, so the touched one has to give.
      cool = clampSetpoint(Math.max(cool, heat + MIN_SETPOINT_SPAN_C))
    } else {
      cool = clampSetpoint(heat + MIN_SETPOINT_SPAN_C)
      heat = clampSetpoint(Math.min(heat, cool - MIN_SETPOINT_SPAN_C))
    }
  }

  return {
    resourceId,
    mode,
    targetTemperatureHeatC: heat,
    targetTemperatureCoolC: cool,
    standbyMode,
    clearEco: state.isEcoActive !== false,
  }
}

/** Tolerance when comparing a Nest echo to the Celsius value that was sent. */
const SETPOINT_ECHO_TOLERANCE_C = 0.05

/** Everything a write sets, whether or not it changes anything. */
function readSentValues(write: ThermostatSetpointWrite): SentChange {
  return {
    mode: write.mode,
    lastHvacMode: write.standbyMode,
    targetTemperatureLowC: write.targetTemperatureHeatC,
    targetTemperatureHighC: write.targetTemperatureCoolC,
    ...(write.clearEco ? { isEcoActive: false } : {}),
  }
}

/** The parts of a change that a state does not have yet. */
export function readOutstandingChange(state: ThermostatState, change: SentChange): SentChange {
  const { heat, cool } = readReportedBounds(state)
  const { mode, lastHvacMode, targetTemperatureLowC: low, targetTemperatureHighC: high, isEcoActive } = change
  return {
    ...(mode === undefined || mode === state.mode ? {} : { mode, lastHvacMode }),
    ...(low === undefined || isNear(heat, low) ? {} : { targetTemperatureLowC: low }),
    ...(high === undefined || isNear(cool, high) ? {} : { targetTemperatureHighC: high }),
    ...(isEcoActive === undefined || isEcoActive === state.isEcoActive ? {} : { isEcoActive }),
  }
}

/** Whether Nest reports another mode or bound than it did. */
export function hasOtherSetpoints(state: ThermostatState, before: ThermostatState): boolean {
  const { heat, cool } = readReportedBounds(before)
  const change = { mode: before.mode, targetTemperatureLowC: heat, targetTemperatureHighC: cool }
  return Object.keys(readOutstandingChange(state, change)).length > 0
}

/**
 * What a write changes on the state that it was built from.
 *
 * A write always carries the mode and both bounds. Only the ones that it
 * changes are the user's. The rest is what Nest had reported, and someone can
 * change that at the wall before Nest reports the write.
 */
export function readSentChange(state: ThermostatState, write: ThermostatSetpointWrite): SentChange {
  return readOutstandingChange(state, readSentValues(write))
}

/**
 * Nest state as it will be once a sent change lands.
 *
 * Nest echoes a write through Observe some time after BatchUpdateState
 * returns. A second HomeKit change in between must build on the first one,
 * or it re-sends the old mode or bound and undoes it.
 */
export function applySentChange(state: ThermostatState, change: SentChange): ThermostatState {
  const next = { ...state, ...change }
  const active = next.mode === 'off' ? resolveStandbyMode(next, undefined) : next.mode
  const { heat, cool } = readReportedBounds(next)
  return { ...next, targetTemperatureC: (active === 'cool' ? cool : heat) ?? state.targetTemperatureC }
}

/**
 * State as it will be once a HomeKit change lands.
 *
 * Eco stays as it is, so that a write built on the result still clears it if
 * this change never reaches Nest.
 */
export function applyChange(state: ThermostatState, patch: SetpointPatch): ThermostatState {
  const write = buildThermostatSetpointWrite('', state, patch)
  return { ...applySentChange(state, readSentValues(write)), isEcoActive: state.isEcoActive }
}

/** Whether a state still has what a change asked for, so that making it again alters nothing. */
export function isChangeIncluded(state: ThermostatState, patch: SetpointPatch): boolean {
  const { mode, targetTemperatureHeatC, targetTemperatureCoolC } = buildThermostatSetpointWrite('', state, patch)
  return mode === state.mode
    && isNear(state.targetTemperatureLowC, targetTemperatureHeatC)
    && isNear(state.targetTemperatureHighC, targetTemperatureCoolC)
}

function isNear(reported: number | undefined, sent: number): boolean {
  return reported !== undefined && Math.abs(reported - sent) <= SETPOINT_ECHO_TOLERANCE_C
}

/**
 * Whether Nest has reported everything of a change that its mode runs on.
 *
 * Nest does not have to report a bound that the mode does not use.
 *
 * @param outstanding The parts that Nest has not reported yet.
 */
export function isSentChangeConfirmed(outstanding: SentChange, mode: HvacMode): boolean {
  if (outstanding.mode !== undefined) {
    return false
  }
  const isLowReported = outstanding.targetTemperatureLowC === undefined
  const isHighReported = outstanding.targetTemperatureHighC === undefined
  switch (mode) {
    case 'off':
      return true
    case 'heat':
      return isLowReported
    case 'cool':
      return isHighReported
    case 'range':
      return isLowReported && isHighReported
    default: {
      const exhaustive: never = mode
      return exhaustive
    }
  }
}

/**
 * Homebridge info line for a successful HomeKit-driven Nest write.
 *
 * Mode-aware so heat updates do not dump the unused cool bound Nest still
 * carries in the trait.
 */
export function formatThermostatUpdateLog(write: ThermostatSetpointWrite): string {
  const heat = `${write.targetTemperatureHeatC.toFixed(1)}\u00B0C`
  const cool = `${write.targetTemperatureCoolC.toFixed(1)}\u00B0C`

  switch (write.mode) {
    case 'off':
      return 'set Off'
    case 'heat':
      return `set Heat ${heat}`
    case 'cool':
      return `set Cool ${cool}`
    case 'range':
      return `set Heat/Cool ${write.targetTemperatureHeatC.toFixed(1)}\u2013${write.targetTemperatureCoolC.toFixed(1)}\u00B0C`
    default: {
      const exhaustive: never = write.mode
      return exhaustive
    }
  }
}

/** Encode Eco on/off for TraitBatchApi/BatchUpdateState (no setpoint change). */
export function encodeEcoModeBatchUpdate(resourceId: string, ecoOn: boolean): Buffer {
  const NestMessage = loadSchemas().lookupType('nest.rpc.NestMessage')
  return Buffer.from(
    NestMessage.encode(NestMessage.fromObject({
      set: [buildEcoModeSetEntry(resourceId, ecoOn)],
    })).finish(),
  )
}

/** Encode a NestMessage suitable for TraitBatchApi/BatchUpdateState. */
export function encodeTargetTemperatureBatchUpdate(write: ThermostatSetpointWrite): Buffer {
  const root = loadSchemas()
  const setpointTrait = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait')
  const NestMessage = root.lookupType('nest.rpc.NestMessage')

  const isOff = write.mode === 'off'
  const hvacMode = (isOff ? write.standbyMode : write.mode).toUpperCase()
  const nowSec = Math.floor(Date.now() / 1000)
  const updateInfo = {
    updateSource: 'DEVICE',
    updatedBy: { value: write.resourceId },
    timestamp: { value: nowSec },
  }

  const setpointObject = {
    settings: {
      hvacMode,
      targetTemperatureHeat: { value: write.targetTemperatureHeatC },
      targetTemperatureCool: { value: write.targetTemperatureCoolC },
      updateInfo,
      originalUpdateInfo: { updatedBy: {}, timestamp: {} },
    },
    active: { value: isOff ? 0 : 1 },
  }

  /** @type {Array<{ object: object, property: object }>} */
  const set: Array<{ object: object, property: object }> = []

  // Clear Eco first so a manual Home change is not overridden by Eco hold.
  if (write.clearEco) {
    set.push(buildEcoModeSetEntry(write.resourceId, false))
  }

  set.push({
    object: {
      id: write.resourceId,
      key: 'target_temperature_settings',
      uuid: randomUUID(),
    },
    property: {
      type_url: TARGET_TEMPERATURE_SETTINGS_TYPE_URL,
      value: setpointTrait.encode(setpointTrait.fromObject(setpointObject)).finish(),
    },
  })

  return Buffer.from(
    NestMessage.encode(NestMessage.fromObject({ set })).finish(),
  )
}

/** One `NestMessage.set` entry that toggles Eco for a device. */
function buildEcoModeSetEntry(resourceId: string, ecoOn: boolean): {
  object: object
  property: object
} {
  const ecoTrait = loadSchemas().lookupType('nest.trait.hvac.EcoModeStateTrait')
  const nowSec = Math.floor(Date.now() / 1000)
  const ecoBytes = ecoTrait.encode(ecoTrait.fromObject({
    ecoEnabled: ecoOn ? 'ON' : 'OFF',
    ecoModeChangeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
    updateInfo: {
      updateSource: 'DEVICE',
      updatedBy: { value: resourceId },
      timestamp: { value: nowSec },
    },
  })).finish()

  return {
    object: {
      id: resourceId,
      key: 'eco_mode_state',
      uuid: randomUUID(),
    },
    property: {
      type_url: ECO_MODE_STATE_TYPE_URL,
      value: ecoBytes,
    },
  }
}

/**
 * Mode Nest retains in `settings.hvacMode` while `active=0`.
 *
 * Prefer the mode we are leaving, then Nest's last reported hvacMode, then
 * equipment capability. Never invent HEAT on a cool-standby dual system.
 */
function resolveStandbyMode(
  state: ThermostatState,
  patchMode: HvacMode | undefined,
): Exclude<HvacMode, 'off'> {
  if (patchMode === 'off' && state.mode && state.mode !== 'off') {
    return state.mode
  }
  if (state.lastHvacMode) {
    return state.lastHvacMode
  }
  if (state.mode && state.mode !== 'off') {
    return state.mode
  }
  return state.canCool && !state.canHeat ? 'cool' : 'heat'
}

/**
 * Confine a Celsius setpoint to the range Nest accepts.
 *
 * Exported because the accessory's publish path needs the same bounds: the
 * range HomeKit is told about and the range a write is clamped to must come
 * from one place, or a value the plugin publishes can be one it would refuse
 * to send back.
 */
export function clampSetpoint(celsius: number): number {
  return Math.min(MAX_SETPOINT_C, Math.max(MIN_SETPOINT_C, celsius))
}
