/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview The Homebridge platform: discovery, state, and the update path.
 *
 * The platform owns the merged view of the home. Both transports hand it raw
 * updates, it folds them into the two state stores, rebuilds the inventory, and
 * pushes the result to accessories. Devices are published from the union of
 * both transports, because on a real account neither one sees the whole house.
 */
import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import type { ResolvedConfig } from './types/config';
import { type ReadingSource, type ThermostatState } from './types/device';
import { type SetpointPatch, type ThermostatSetpointWrite } from './api/thermostat-write';
export declare class MyNestPlatform implements DynamicPlatformPlugin {
    #private;
    readonly Service: typeof Service;
    readonly Characteristic: typeof Characteristic;
    readonly api: API;
    constructor(log: Logging, config: PlatformConfig, api: API);
    get resolvedConfig(): ResolvedConfig;
    /** Homebridge replays cached accessories here before `didFinishLaunching`. */
    configureAccessory(accessory: PlatformAccessory): void;
    /** Whether what a feed has said about a device still describes it. */
    isFeedLive(source: ReadingSource, deviceId: string): boolean;
    /** Whether Nest vouches for every thermostat that the house Eco switch sums up. */
    isHouseEcoLive(): boolean;
    /**
     * Number of the HomeKit request that is being handled.
     *
     * HAP starts every change of one request in the same tick, so the changes of
     * a scene share a number and none of them is newer than the others.
     */
    currentRequest(): number;
    /**
     * Apply a HomeKit-originated thermostat change via Nest BatchUpdateState.
     *
     * No-ops when control is disabled so characteristics can stay writable for
     * HomeKit presentation without guessing at HVAC writes. The accessory logs
     * the user-facing success / ignore line.
     *
     * @param readState The state to change. Read again each time the write goes
     *   out, see {@link NestTransport.updateThermostatSettings}.
     * @param request The HomeKit request the change came with, from
     *   {@link currentRequest}.
     * @returns The write that was sent, or `null` when control is off.
     */
    applyThermostatWrite(deviceId: string, readState: () => ThermostatState, patch: SetpointPatch, request: number): Promise<ThermostatSetpointWrite | null>;
    /**
     * Set Eco on one thermostat via Nest BatchUpdateState.
     *
     * @returns `true` when a Nest write was sent; `false` when control is off.
     */
    applyEcoWrite(deviceId: string, ecoOn: boolean): Promise<boolean>;
    /**
     * Set Eco on every published Nest thermostat.
     *
     * @returns `true` only when every targeted thermostat accepted the write.
     *   `false` when control is off. Any failed write throws, including when some
     *   thermostats already accepted it, and so does having no complete list of
     *   thermostats to write to.
     */
    applyGlobalEcoWrite(ecoOn: boolean): Promise<boolean>;
}
