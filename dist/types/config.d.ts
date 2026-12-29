/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Platform configuration, as written by the user and as resolved.
 */
/** The platform block exactly as it appears in the Homebridge config file. */
export interface MyNestPlatformConfig {
    platform: string;
    name?: string;
    /**
     * The `issueToken` request URL from a browser signed in to the Google
     * account, as described in docs/AUTH.md.
     */
    issueToken?: unknown;
    /** The `Cookie` header sent with that sign-in, for the same account. */
    cookies?: unknown;
    /** Talk to Nest's field-test environment instead of production. */
    fieldTest?: unknown;
    /**
     * Allow HomeKit to change thermostat setpoints and modes via Nest
     * BatchUpdateState. Off by default (opt-in) so upgrades do not start driving
     * HVAC until the operator enables control. Target characteristics stay
     * writable for Home presentation either way.
     */
    allowThermostatControl?: unknown;
    /**
     * Publish a house-wide Switch that turns Eco on/off for every thermostat.
     * Requires `allowThermostatControl` for writes. Off by default.
     */
    exposeGlobalEcoSwitch?: unknown;
    /** Publish an occupancy sensor for each Nest Protect that reports one. */
    exposeProtectOccupancy?: unknown;
    /** Publish the temperature and humidity a Nest Protect measures. */
    exposeProtectTemperature?: unknown;
    /** Nest device IDs or serial numbers to leave out of HomeKit entirely. */
    ignoredDeviceIds?: unknown;
    /**
     * Seconds between opt-in health heartbeats in the Homebridge log.
     *
     * `0` (default) disables them. A non-zero value below 30 is raised to 30;
     * the maximum is 86400 (24h).
     */
    diagnosticsInterval?: unknown;
    /**
     * When diagnostics are enabled, also emit a machine-readable JSON line
     * alongside each human-readable health report.
     */
    structuredLogs?: unknown;
    /** Write alert conditions to homebridge-pagerduty's signal store. Off by default. */
    pagerdutySignals?: unknown;
    /** Emit verbose diagnostics, including per-trait Observe updates. */
    debug?: unknown;
}
/** Configuration after validation, with every value present and in range. */
export interface ResolvedConfig {
    /**
     * Instance name, normalised to `PLATFORM_NAME` (`settings.ts`) when unset.
     *
     * Homebridge itself applies this to log lines and to the child-bridge name;
     * the plugin only resolves it so the value it reports is the one in effect.
     */
    name: string;
    issueToken: string;
    cookies: string;
    fieldTest: boolean;
    allowThermostatControl: boolean;
    /** `undefined` when the setting is neither true nor false. Nothing is removed then. */
    exposeGlobalEcoSwitch: boolean | undefined;
    exposeProtectOccupancy: boolean;
    /** `undefined` when the setting is neither true nor false. Nothing is removed then. */
    exposeProtectTemperature: boolean | undefined;
    /** Matched against both the Observe resource id and the REST serial number. */
    ignoredDeviceIds: ReadonlySet<string>;
    /** Seconds between health heartbeats; `0` disables. */
    diagnosticsInterval: number;
    structuredLogs: boolean;
    pagerdutySignals: boolean;
    debug: boolean;
}
/** Outcome of validating user configuration. */
export interface ConfigValidationResult {
    config: ResolvedConfig;
    /** Non-fatal problems worth telling the user about. */
    warnings: string[];
}
