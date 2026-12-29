/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Nest thermostat as a HomeKit Thermostat service.
 *
 * Mode and setpoints write through Nest `BatchUpdateState` when
 * `allowThermostatControl` is enabled. Target characteristics keep write
 * permissions either way — stripping them makes the Home app show
 * "No Response" and hide room tiles.
 */
import type { PlatformAccessory } from 'homebridge';
import { type WritePace } from '../api/thermostat-queue';
import { type ThermostatPatch } from '../api/thermostat-write';
import type { NestDevice, ThermostatState } from '../types/device';
import type { Logger } from '../utils/logger';
import type { MyNestPlatform } from '../platform';
import { NestAccessory } from './base';
export declare class ThermostatAccessory extends NestAccessory<ThermostatState> {
    #private;
    constructor(platform: MyNestPlatform, accessory: PlatformAccessory, device: Extract<NestDevice, {
        identity: {
            kind: 'thermostat';
        };
    }>, log: Logger);
    protected bindCharacteristics(): void;
    protected onServicesMayChange(): void;
    /**
     * Change the thermostat. Resolves once Nest took it.
     *
     * HomeKit sends a scene's mode, setpoints and Eco as separate `onSet` calls in
     * the same tick. Read together here, they become one change: a temperature is
     * for the mode that it came with, and an Eco that it came with stays on.
     *
     * What overlaps with another change is up to {@link ThermostatQueue}.
     *
     * @param pace For a command to the whole house. A request that also holds a
     *   change of this thermostat alone does not have to keep it.
     */
    change(patch: ThermostatPatch, { pace, phone }?: {
        pace?: WritePace;
        phone?: unknown;
    }): Promise<void>;
    update(device: NestDevice): void;
    dispose(): void;
    protected describeState(): string;
}
