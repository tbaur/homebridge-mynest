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
import { type ReadingSource } from './types/device';
import type { ThermostatSetpointWrite } from './api/thermostat-write';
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
     * Send a mode or setpoint write. The caller has checked that control is on.
     *
     * @param build Makes the write, see {@link NestTransport.updateThermostatSettings}.
     * @param signal Ends it, when a newer write takes its place.
     * @returns The write that Nest accepted.
     */
    applyThermostatWrite(build: () => ThermostatSetpointWrite, signal: AbortSignal): Promise<ThermostatSetpointWrite>;
    /** Set Eco on one thermostat. The same terms as {@link applyThermostatWrite}. */
    applyEcoWrite(deviceId: string, ecoOn: boolean, signal: AbortSignal): Promise<void>;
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
