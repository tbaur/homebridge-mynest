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
/** What HomeKit asked to change in one request. Everything left out stays as it is. */
export type ThermostatPatch = Partial<{
    mode: HvacMode;
    targetTemperatureC: number;
    targetTemperatureLowC: number;
    targetTemperatureHighC: number;
    ecoOn: boolean;
}>;
/**
 * What has to change on a thermostat, as the parts of its state.
 *
 * A HomeKit temperature means another bound in each mode, so it can only be
 * read together with the mode that was shown at that moment. A bound means the
 * same later on. Two changes in a row are therefore one object spread over the
 * other, whatever happened in between.
 */
export type ThermostatChange = Partial<Pick<ThermostatState, 'mode' | 'lastHvacMode' | 'targetTemperatureLowC' | 'targetTemperatureHighC' | 'isEcoActive'>> & {
    /** In range mode, the bound that gives way when the other one comes too close. */
    readonly yields?: 'low' | 'high';
};
/** Whether Nest has reported every setpoint that a mode runs on. */
export declare function isSetpointReported(state: ThermostatState, mode: Exclude<HvacMode, 'off'>): boolean;
/** The mode whose setpoints count. A thermostat that is off keeps those of the mode it goes back to. */
export declare function readActiveMode(state: ThermostatState): Exclude<HvacMode, 'off'>;
/**
 * Read what a HomeKit request asks for.
 *
 * Only what the user changed. A write also carries the rest, but someone can
 * change that at the wall before it goes out.
 *
 * @param shown The thermostat as the user sees it, with every earlier change.
 */
export declare function readChange(shown: ThermostatState, patch: ThermostatPatch): ThermostatChange;
/** Whether a change needs a setpoint write, and not only one of Eco. */
export declare function hasSetpoints(change: ThermostatChange): boolean;
/** A state as it will be once a change lands. */
export declare function applyChange(state: ThermostatState, change: ThermostatChange): ThermostatState;
/**
 * Build the write that makes a change.
 *
 * Always produces both heat and cool floats: Nest's trait carries the pair
 * even on heat-only equipment, and omitting one can bounce the other bound.
 *
 * Nest wants a gap between the two. When it is too small, the bound that the
 * mode runs on stays, because that is the one the user sees and feels. In range
 * mode both count, and the one that the user moved last stays.
 *
 * @param state What the thermostat is set to now.
 */
export declare function buildThermostatSetpointWrite(resourceId: string, state: ThermostatState, change: ThermostatChange): ThermostatSetpointWrite;
/** The parts of a change that a state does not have yet. Eco is confirmed on its own. */
export declare function readOutstandingChange(state: ThermostatState, change: ThermostatChange): ThermostatChange;
/** Whether Nest reports another mode or bound than it did. */
export declare function hasOtherSetpoints(state: ThermostatState, before: ThermostatState): boolean;
/**
 * A change as Nest will report it, with a bound that had to give way for it.
 *
 * The rest of the write is what Nest had reported, and that can change at the
 * wall before Nest reports the write.
 *
 * @param state The state that the write was built on.
 */
export declare function readSentChange(state: ThermostatState, change: ThermostatChange, write: ThermostatSetpointWrite): ThermostatChange;
/** Whether Nest reports all that a change asks for. */
export declare function isChangeReported(state: ThermostatState, change: ThermostatChange): boolean;
/** What a write found, and what Nest reports once it took it. */
export interface RecentWrite {
    readonly change: ThermostatChange;
    readonly atMs: number;
    readonly found: ThermostatState;
    readonly sent: ThermostatState;
}
/** Leave out what somebody else changed: Nest reports a value for it that no write of ours found or sent. */
export declare function leaveOutForeign({ mode, lastHvacMode, targetTemperatureLowC, targetTemperatureHighC, isEcoActive }: ThermostatChange, reported: ThermostatState, recent: readonly RecentWrite[]): ThermostatChange;
/**
 * Whether Nest has reported everything of a change that a mode runs on.
 *
 * Nest does not have to report a bound that the mode does not use.
 *
 * @param outstanding The parts that Nest has not reported yet.
 * @param active The mode whose setpoints count, see {@link readActiveMode}.
 */
export declare function isSentChangeConfirmed(outstanding: ThermostatChange, active: Exclude<HvacMode, 'off'>): boolean;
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
