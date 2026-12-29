"use strict";
/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Nest Protect as smoke, CO, and optional occupancy sensors.
 *
 * The occupancy sensor here is the part worth reading carefully. A Protect has
 * a PIR sensor, but neither Nest API publishes motion events: a 12.5-hour
 * capture of both transports on an occupied house recorded zero motion events
 * and zero occupancy changes. What is available is `auto_away`, Nest's own
 * verdict that nobody has been seen for roughly ten minutes, and omitted for
 * a battery-powered Protect. Unknown power does not hide a boolean `auto_away`.
 *
 * So this accessory publishes occupancy only where that verdict exists. It
 * logs when that sensor is added or removed, and does not repeat the reason
 * on later startups once the service is already gone. Presenting a
 * ten-minute presence signal as motion would be the easy thing to do and
 * would make every automation built on it wrong.
 *
 * Smoke and CO come from REST `topaz` only. Observe streams safety traits, but
 * no public schema maps them and every captured sample reads all-clear, so
 * those fields are not read. Every Protect still publishes both sensors. A
 * missing number faults the sensor and does not write a clear. When REST later
 * goes stale, tiles stay published (so HomeKit rooms and automations survive)
 * but are marked inactive and faulted. A "clear" that nobody can vouch for any
 * more answers "No Response", and an alarm stays an alarm until Nest reports a
 * clear over a live feed. See `docs/PROTOCOL.md`.
 */
var _a;
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProtectAccessory = void 0;
const settings_1 = require("../settings");
const protect_state_1 = require("../state/protect-state");
const base_1 = require("./base");
class ProtectAccessory extends base_1.NestAccessory {
    /** Once per process — the hint is the same for every Protect. */
    static #didLogOccupancyHint = false;
    #smokeService = null;
    #coService = null;
    #didLogMissingAlarms = false;
    #didLogAlarmFeedStale = false;
    /** Last stale-occupancy sentence, so a repeating outage logs once per process. */
    #occupancyOmission = null;
    /** @internal Clears the process-wide occupancy hint flag (tests only). */
    static resetOccupancyHintForTests() {
        _a.#didLogOccupancyHint = false;
    }
    constructor(platform, accessory, device, log) {
        super(platform, accessory, device, log);
        this.bindCharacteristics();
        this.binder.refresh();
    }
    bindCharacteristics() {
        this.#ensureAlarmServices();
        this.#ensureBatteryService();
        this.#bindOccupancy();
        this.#bindTemperature();
    }
    onServicesMayChange() {
        this.#ensureAlarmServices();
        this.#ensureBatteryService();
        this.#bindOccupancy();
        this.#bindTemperature();
    }
    /**
     * Publish smoke and CO for every Protect.
     *
     * HAP defaults SmokeDetected to "not detected". A missing number therefore
     * must not be written or read as a clear: a read fails, and the sensor is
     * marked inactive and faulted. Services stay through REST outages so rooms
     * and automations keep their targets.
     *
     * Each sensor is gated on its own reading. Nest returns different topaz
     * subsets per firmware, and a bucket carrying `smoke_status` without
     * `co_status` must not show a live CO clear.
     */
    #ensureAlarmServices() {
        const { Characteristic, Service: HapService } = this.platform;
        const hasSmoke = this.state.smoke !== undefined;
        const hasCarbonMonoxide = this.state.carbonMonoxide !== undefined;
        this.#smokeService = this.resolveService(HapService.SmokeSensor);
        this.#smokeService.setCharacteristic(Characteristic.Name, `${this.identity.name} Smoke`);
        this.#bindAlarmLevel(this.#smokeService, Characteristic.SmokeDetected, () => this.state.smoke, {
            clear: Characteristic.SmokeDetected.SMOKE_NOT_DETECTED,
            detected: Characteristic.SmokeDetected.SMOKE_DETECTED,
        });
        this.#bindAlarmHealth(this.#smokeService, () => this.#isLevelLive(this.state.smoke));
        this.#coService = this.resolveService(HapService.CarbonMonoxideSensor);
        this.#coService.setCharacteristic(Characteristic.Name, `${this.identity.name} CO`);
        this.#bindAlarmLevel(this.#coService, Characteristic.CarbonMonoxideDetected, () => this.state.carbonMonoxide, {
            clear: Characteristic.CarbonMonoxideDetected.CO_LEVELS_NORMAL,
            detected: Characteristic.CarbonMonoxideDetected.CO_LEVELS_ABNORMAL,
        });
        this.#bindAlarmHealth(this.#coService, () => this.#isLevelLive(this.state.carbonMonoxide));
        // Battery lives on the alarm tiles. Those tiles always exist.
        this.removeService(HapService.Battery);
        if (!hasSmoke && !hasCarbonMonoxide && this.state.isAlarmFeedStale !== true) {
            if (!this.#didLogMissingAlarms) {
                this.#didLogMissingAlarms = true;
                this.log.info(`${this.identity.name}: no smoke/CO reading yet`);
            }
        }
        else {
            this.#didLogMissingAlarms = false;
        }
        if (this.state.isAlarmFeedStale) {
            if (!this.#didLogAlarmFeedStale) {
                this.#didLogAlarmFeedStale = true;
                // The transport logs the house-wide outage once at warn.
                this.log.debug(`${this.identity.name}: smoke/CO marked inactive`);
            }
        }
        else if (this.#didLogAlarmFeedStale) {
            this.#didLogAlarmFeedStale = false;
            this.log.debug(`${this.identity.name}: smoke/CO live again`);
        }
    }
    /**
     * Bind the alarm itself, mapping Nest's three-level scale onto HomeKit's two.
     *
     * Nest's middle level is a "heads up" — enough smoke to mention, not enough
     * to sound the alarm. It is reported as detected anyway. On a life-safety
     * device, an alert the user did not need is a far better failure than a real
     * one HomeKit stayed quiet about.
     *
     * A clear is answered only while it is current. The Home app and automations
     * can ignore the inactive and fault marks, and an old clear then passes for a
     * house that somebody checked. A detected alarm is answered however old it
     * is: a failed read would hide it, and in the accessory list HAP replaces a
     * failed read with its default, which is a clear.
     *
     * Only a clear that Nest reports over a live feed ends an alarm. It does so
     * for an offline Protect too, or HomeKit would show smoke for as long as the
     * Protect stays away. The tile stays inactive and faulted.
     */
    #bindAlarmLevel(service, type, readLevel, values) {
        const characteristic = service.getCharacteristic(type);
        const isRaised = () => characteristic.value === values.detected;
        const read = () => {
            const level = readLevel();
            if (level !== undefined && level !== 'ok') {
                return values.detected;
            }
            if (isRaised() && !(level === 'ok' && this.isReadingCurrent('rest'))) {
                return values.detected;
            }
            return level === undefined ? undefined : values.clear;
        };
        this.binder.bind(service, type, read, {
            isCurrent: () => isRaised() || read() === values.detected || this.#isSourceCurrent('rest'),
            unavailable: this.noResponse,
        });
    }
    /**
     * A clear is live only while Nest has supplied a number, the REST feed is
     * fresh, Nest still reports the Protect, and Observe has not reported it
     * offline. A fresh warning or emergency stays live when Observe reports the
     * Protect offline.
     */
    #isLevelLive(level) {
        if (level === undefined || this.state.isAlarmFeedStale === true || this.isUnreported) {
            return false;
        }
        if (level === 'warning' || level === 'emergency') {
            return true;
        }
        return this.state.isOnline !== false;
    }
    /** Battery plus liveness, for one alarm tile. */
    #bindAlarmHealth(service, isLive) {
        const { Characteristic } = this.platform;
        if (this.state.isBatteryLow === true || this.state.isBatteryLow === false) {
            this.binder.bind(service, Characteristic.StatusLowBattery, () => this.#toLowBatteryValue());
        }
        this.binder.bind(service, Characteristic.StatusActive, () => isLive());
        this.binder.bind(service, Characteristic.StatusFault, () => isLive()
            ? Characteristic.StatusFault.NO_FAULT
            : Characteristic.StatusFault.GENERAL_FAULT);
    }
    /** Used by the occupancy tile. Smoke and CO use `#bindAlarmHealth`. */
    #bindLiveness(service) {
        const { Characteristic } = this.platform;
        this.binder.bind(service, Characteristic.StatusActive, () => this.#isAlarmReadingLive());
        this.binder.bind(service, Characteristic.StatusFault, () => this.#isAlarmReadingLive()
            ? Characteristic.StatusFault.NO_FAULT
            : Characteristic.StatusFault.GENERAL_FAULT);
    }
    /**
     * Occupancy is live only while Nest still reports the Protect, Observe has
     * not reported it offline, and the REST feed is fresh.
     */
    #isAlarmReadingLive() {
        return this.state.isOnline !== false
            && this.state.occupancySource === 'auto_away'
            && this.state.isAlarmFeedStale !== true
            && !this.isUnreported;
    }
    /**
     * Battery is reported on the smoke and CO tiles.
     *
     * Those tiles always exist, so a second Battery service would show the same
     * pack twice.
     */
    #ensureBatteryService() {
        this.removeService(this.platform.Service.Battery);
    }
    /**
     * Whether this Protect should publish an occupancy service right now.
     *
     * The setting, a real Nest verdict, and a last verdict held through a REST
     * outage all have to agree. A disabled setting leaves the service off even
     * when Nest still has `auto_away`. A sensor from before a restart stays while
     * REST has not listed the house, because that is no verdict either way.
     */
    #isOccupancyPublished() {
        const { isOccupied, occupancySource } = this.state;
        if (!this.config.exposeProtectOccupancy) {
            return false;
        }
        if (isOccupied === undefined) {
            return occupancySource === 'unavailable_rest_stale'
                && this.accessory.getService(this.platform.Service.OccupancySensor) !== undefined;
        }
        return occupancySource === 'auto_away' || occupancySource === 'unavailable_rest_stale';
    }
    /**
     * Publish occupancy only where Nest actually reports it.
     *
     * A device with no verdict gets no sensor at all rather than one stuck at
     * "not occupied", which would look like a working sensor reporting an empty
     * house forever. The log records the add or the removal. A later startup
     * that finds the service already in that state stays quiet.
     */
    #bindOccupancy() {
        const { Characteristic, Service: HapService } = this.platform;
        const existing = this.accessory.getService(HapService.OccupancySensor);
        // Keep the service through REST outages when we still have a last verdict
        // (`unavailable_rest_stale` + isOccupied) so automations are not torn down.
        if (!this.#isOccupancyPublished()) {
            if (existing) {
                this.removeService(HapService.OccupancySensor);
                const reason = this.config.exposeProtectOccupancy
                    ? (0, protect_state_1.describeOccupancySource)(this.state.occupancySource)
                    : 'turned off in settings';
                this.log.info(`${this.identity.name}: removed occupancy sensor (${reason})`);
            }
            this.#occupancyOmission = null;
            return;
        }
        if (!existing) {
            this.log.info(`${this.identity.name}: added occupancy sensor`);
            if (!_a.#didLogOccupancyHint) {
                _a.#didLogOccupancyHint = true;
                this.log.info(`Protect occupancy uses Nest auto-away (about ${settings_1.PROTECT_OCCUPANCY_HOLD_OFF_SEC / 60} min), not motion`);
            }
        }
        if (this.state.occupancySource === 'unavailable_rest_stale') {
            const reason = (0, protect_state_1.describeOccupancySource)(this.state.occupancySource);
            if (this.#occupancyOmission !== reason) {
                this.#occupancyOmission = reason;
                this.log.info(`${this.identity.name}: ${reason}`);
            }
        }
        else {
            this.#occupancyOmission = null;
        }
        const service = this.resolveService(HapService.OccupancySensor);
        service.setCharacteristic(Characteristic.Name, `${this.identity.name} Occupancy`);
        this.binder.bind(service, Characteristic.OccupancyDetected, () => this.state.isOccupied === undefined
            ? undefined
            : this.state.isOccupied
                ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
                : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED, { isCurrent: () => this.#isSourceCurrent('rest'), unavailable: this.noResponse });
        this.#bindLiveness(service);
    }
    /**
     * Publish the Protect's own temperature and humidity readings.
     *
     * Humidity gets its own service rather than riding along on the temperature
     * one: HomeKit defines the two separately, and adding the characteristic
     * where it does not belong makes HAP log a warning for every Protect in the
     * house at every startup.
     *
     * A missing reading adds no service and removes none. REST answers before
     * Observe at every startup, so a Protect has no humidity at first, and
     * removing the sensor then would drop its room and automations.
     */
    #bindTemperature() {
        const { Characteristic, Service: HapService } = this.platform;
        if (this.config.exposeProtectTemperature === false) {
            this.removeService(HapService.TemperatureSensor);
            this.removeService(HapService.HumiditySensor);
            return;
        }
        if (this.config.exposeProtectTemperature === undefined) {
            return;
        }
        if (this.state.temperatureC !== undefined) {
            const service = this.resolveService(HapService.TemperatureSensor);
            service.setCharacteristic(Characteristic.Name, `${this.identity.name} Temperature`);
            this.binder.bind(service, Characteristic.CurrentTemperature, () => this.state.temperatureC, {
                isCurrent: () => this.#isSourceCurrent(this.state.temperatureSource),
                unavailable: this.noResponse,
            });
        }
        if (this.state.humidity !== undefined) {
            const humidity = this.resolveService(HapService.HumiditySensor);
            humidity.setCharacteristic(Characteristic.Name, `${this.identity.name} Humidity`);
            this.binder.bind(humidity, Characteristic.CurrentRelativeHumidity, () => this.state.humidity, {
                isCurrent: () => this.#isSourceCurrent('observe'),
                unavailable: this.noResponse,
            });
        }
    }
    /** Whether Nest can reach this Protect and the feed behind a reading is up. */
    #isSourceCurrent(source) {
        return this.state.isOnline !== false && this.isReadingCurrent(source);
    }
    #toLowBatteryValue() {
        return this.toLowBatteryValue(this.state.isBatteryLow);
    }
    describeState() {
        const parts = [];
        parts.push(`Smoke ${this.state.smoke ?? 'unknown'}`);
        parts.push(`CO ${this.state.carbonMonoxide ?? 'unknown'}`);
        if (this.state.isOnline === false) {
            parts.push('Offline');
        }
        if (this.state.isBatteryLow) {
            parts.push('Battery low');
        }
        if (this.#isOccupancyPublished() && this.state.isOccupied !== undefined) {
            parts.push(this.state.isOccupied ? 'Occupied' : 'Unoccupied');
        }
        return parts.join(', ');
    }
}
exports.ProtectAccessory = ProtectAccessory;
_a = ProtectAccessory;
