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
import type { HvacMode, ThermostatState } from '../types/device';
/** Fully qualified type URL Nest expects inside google.protobuf.Any. */
export declare const TARGET_TEMPERATURE_SETTINGS_TYPE_URL = "type.nestlabs.com/nest.trait.hvac.TargetTemperatureSettingsTrait";
/** Eco set and clear use the same BatchUpdateState NestMessage as setpoints. */
export declare const ECO_MODE_STATE_TYPE_URL = "type.nestlabs.com/nest.trait.hvac.EcoModeStateTrait";
/** One setpoint / mode change ready to encode. */
export interface ThermostatSetpointWrite {
    /** Observe resource id, e.g. `DEVICE_641666…`. */
    readonly resourceId: string;
    /** Desired HomeKit-facing mode (`off` clears `active`). */
    readonly mode: HvacMode;
    readonly targetTemperatureHeatC: number;
    readonly targetTemperatureCoolC: number;
    /**
     * Mode Nest keeps in `settings.hvacMode` while the unit is off.
     * Nest never stores OFF there — only `active=0`. May be `range`.
     */
    readonly standbyMode: Exclude<HvacMode, 'off'>;
    /**
     * When true, also clear Nest Eco (`eco_mode_state` → OFF) in the same
     * BatchUpdateState. Manual HomeKit changes should leave Eco like the Nest app.
     * Also set when Eco is unknown, because in Eco Nest ignores the setpoint.
     */
    readonly clearEco: boolean;
}
/** What a write changes on a thermostat, as the parts of its state that differ. */
export type SentChange = Partial<Pick<ThermostatState, 'mode' | 'lastHvacMode' | 'targetTemperatureLowC' | 'targetTemperatureHighC' | 'isEcoActive'>>;
/** What HomeKit asked to change. Everything left out stays as it is. */
export type SetpointPatch = Partial<{
    mode: HvacMode;
    targetTemperatureC: number;
    targetTemperatureLowC: number;
    targetTemperatureHighC: number;
}>;
/** Whether Nest has reported every setpoint that a mode runs on. */
export declare function isSetpointReported(state: ThermostatState, mode: Exclude<HvacMode, 'off'>): boolean;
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
export declare function buildThermostatSetpointWrite(resourceId: string, state: ThermostatState, patch: SetpointPatch): ThermostatSetpointWrite;
/** The parts of a change that a state does not have yet. */
export declare function readOutstandingChange(state: ThermostatState, change: SentChange): SentChange;
/** Whether Nest reports another mode or bound than it did. */
export declare function hasOtherSetpoints(state: ThermostatState, before: ThermostatState): boolean;
/**
 * What a write changes on the state that it was built from.
 *
 * A write always carries the mode and both bounds. Only the ones that it
 * changes are the user's. The rest is what Nest had reported, and someone can
 * change that at the wall before Nest reports the write.
 */
export declare function readSentChange(state: ThermostatState, write: ThermostatSetpointWrite): SentChange;
/**
 * Nest state as it will be once a sent change lands.
 *
 * Nest echoes a write through Observe some time after BatchUpdateState
 * returns. A second HomeKit change in between must build on the first one,
 * or it re-sends the old mode or bound and undoes it.
 */
export declare function applySentChange(state: ThermostatState, change: SentChange): ThermostatState;
/**
 * State as it will be once a HomeKit change lands.
 *
 * Eco stays as it is, so that a write built on the result still clears it if
 * this change never reaches Nest.
 */
export declare function applyChange(state: ThermostatState, patch: SetpointPatch): ThermostatState;
/** Whether a state still has what a change asked for, so that making it again alters nothing. */
export declare function isChangeIncluded(state: ThermostatState, patch: SetpointPatch): boolean;
/**
 * Whether Nest has reported everything of a change that its mode runs on.
 *
 * Nest does not have to report a bound that the mode does not use.
 *
 * @param outstanding The parts that Nest has not reported yet.
 */
export declare function isSentChangeConfirmed(outstanding: SentChange, mode: HvacMode): boolean;
/**
 * Homebridge info line for a successful HomeKit-driven Nest write.
 *
 * Mode-aware so heat updates do not dump the unused cool bound Nest still
 * carries in the trait.
 */
export declare function formatThermostatUpdateLog(write: ThermostatSetpointWrite): string;
/** Encode Eco on/off for TraitBatchApi/BatchUpdateState (no setpoint change). */
export declare function encodeEcoModeBatchUpdate(resourceId: string, ecoOn: boolean): Buffer;
/** Encode a NestMessage suitable for TraitBatchApi/BatchUpdateState. */
export declare function encodeTargetTemperatureBatchUpdate(write: ThermostatSetpointWrite): Buffer;
/**
 * Confine a Celsius setpoint to the range Nest accepts.
 *
 * Exported because the accessory's publish path needs the same bounds: the
 * range HomeKit is told about and the range a write is clamped to must come
 * from one place, or a value the plugin publishes can be one it would refuse
 * to send back.
 */
export declare function clampSetpoint(celsius: number): number;
