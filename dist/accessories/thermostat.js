"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.ThermostatAccessory = void 0;
const thermostat_queue_1 = require("../api/thermostat-queue");
const thermostat_write_1 = require("../api/thermostat-write");
const settings_1 = require("../settings");
const classify_1 = require("../state/classify");
const sanitizers_1 = require("../utils/sanitizers");
const base_1 = require("./base");
/** Midpoint of the two setpoints, used for HomeKit's single target in range mode. */
function midpoint(low, high) {
    if (low === undefined || high === undefined) {
        return undefined;
    }
    return (low + high) / 2;
}
/**
 * A Nest setpoint on the grid this accessory publishes.
 *
 * HAP quantizes and clamps whatever it is handed against the characteristic's
 * props, so pushing Nest's raw Celsius leaves HomeKit holding a number the
 * plugin never computed. A thermostat set to Fahrenheit makes that the normal
 * case rather than an edge one: it stores 72 °F as 22.222 °C, and every push
 * lands a quarter degree from what the Nest app shows. Doing the arithmetic
 * here keeps `onGet`, plugin state, and HomeKit's cache on one number.
 *
 * Quantize first and anchor the grid at {@link MIN_SETPOINT_C}, because that is
 * what HAP does with `minStep` and `minValue`.
 */
function toPublishedSetpoint(celsius) {
    const steps = Math.round((celsius - settings_1.MIN_SETPOINT_C) / settings_1.SETPOINT_STEP_C);
    return (0, thermostat_write_1.clampSetpoint)(steps * settings_1.SETPOINT_STEP_C + settings_1.MIN_SETPOINT_C);
}
/** Thermostat control is off in the settings, so nothing malfunctioned. */
class ControlOffError extends Error {
    constructor() {
        super('thermostat control is off, change ignored');
    }
}
class ThermostatAccessory extends base_1.NestAccessory {
    #service;
    #ecoService = null;
    /** Last Eco boolean Nest sent. Keeps a HomeKit read off `null`. */
    #lastEco = undefined;
    /** The HomeKit request that is being read. Closes at the end of this tick. */
    #openRequest = null;
    #queue = new thermostat_queue_1.ThermostatQueue({
        send: (change, retries, isRepeat) => this.#send(change, retries, isRepeat ? 1 : undefined),
        onAnswered: (change, result, isRepeat) => this.#noteAnswered(change, result, isRepeat),
        readRepeatable: (change) => this.#readRepeatable(change),
        hasLanded: (change) => this.#hasLanded(change),
    });
    /** Every write that Nest can still report. */
    #recent = [];
    /** The phone that made the last change. */
    #phone;
    #answeredAtMs = 0;
    /** Two phones changed this thermostat at the same time, and not all of them know the outcome. */
    #isContested = false;
    #unconfirmedChange = null;
    /** Last Eco position Nest accepted but has not echoed through Observe yet. */
    #unconfirmedEco = null;
    /**
     * Runs when Nest has not echoed a change in time, by what the log calls it.
     *
     * The age check only runs when Nest sends another report. If Observe goes
     * quiet right after a write, nothing else would take the value back.
     */
    #echoTimers = new Map();
    constructor(platform, accessory, device, log) {
        super(platform, accessory, device, log);
        this.bindCharacteristics();
        this.binder.refresh();
    }
    bindCharacteristics() {
        const { Characteristic, Service: HapService } = this.platform;
        this.#service = this.resolveService(HapService.Thermostat);
        this.#service.setCharacteristic(Characteristic.Name, this.identity.name);
        this.accessory
            .setPrimaryService?.(this.#service);
        // Required Thermostat characteristics must never return null from onGet —
        // Home then hides the room tile. A failed read does not do that.
        // HAP's CurrentTemperature default is 0, which is a legal room temperature.
        // Until Nest has sent a reading, that default is not one. A cached value
        // other than 0 is from before the restart: it is kept, but not readable.
        this.#bindRequired(Characteristic.CurrentTemperature, (state) => state.currentTemperatureC, 20, { untouchedDefault: 0 });
        this.#bindRequired(Characteristic.CurrentHeatingCoolingState, (state) => this.#currentHeatingCoolingState(state), Characteristic.CurrentHeatingCoolingState.OFF);
        // OFF, not HEAT: the fallback is used before Nest reports a mode, and it
        // must be a member of every set #supportedTargetStates() can return. A
        // cool-only unit publishes [OFF, COOL], and HAP rejects (and warns about) a
        // value outside validValues.
        this.#bindRequired(Characteristic.TargetHeatingCoolingState, (state) => this.#targetHeatingCoolingState(state), Characteristic.TargetHeatingCoolingState.OFF, {
            write: async (value, phone) => {
                await this.#write({ mode: this.#modeFromHomeKit(value) }, phone);
            },
        });
        this.#bindSetpoint(Characteristic.TargetTemperature, (state) => this.#targetTemperature(state), {
            write: async (value, phone) => {
                if (typeof value !== 'number') {
                    return;
                }
                await this.#write({ targetTemperatureC: value }, phone);
            },
        });
        this.#bindSetpoint(Characteristic.HeatingThresholdTemperature, (state) => state.targetTemperatureLowC, {
            isUnused: () => this.#isSingleSetpointMode(),
            write: async (value, phone) => {
                if (typeof value !== 'number') {
                    return;
                }
                await this.#write({ targetTemperatureLowC: value }, phone);
            },
        });
        this.#bindSetpoint(Characteristic.CoolingThresholdTemperature, (state) => state.targetTemperatureHighC, {
            isUnused: () => this.#isSingleSetpointMode(),
            write: async (value, phone) => {
                if (typeof value !== 'number') {
                    return;
                }
                await this.#write({ targetTemperatureHighC: value }, phone);
            },
        });
        // Temperature values are always Celsius. The display-unit characteristic
        // follows the Nest screen.
        this.#bindRequired(Characteristic.TemperatureDisplayUnits, (state) => state.displayUnit === 'F'
            ? Characteristic.TemperatureDisplayUnits.FAHRENHEIT
            : Characteristic.TemperatureDisplayUnits.CELSIUS, Characteristic.TemperatureDisplayUnits.CELSIUS);
        this.#applyCharacteristicProps();
        this.#bindHumidity();
        this.#bindEcoSwitch();
    }
    onServicesMayChange() {
        this.#applyCharacteristicProps();
        this.#bindHumidity();
        this.#bindEcoSwitch();
    }
    /**
     * Refresh mode/setpoint props when Nest capabilities arrive after first publish.
     *
     * The opening Observe snapshot often omits equipment capabilities; applying
     * props only at construction would freeze HEAT/COOL/AUTO forever.
     */
    #applyCharacteristicProps() {
        const { Characteristic } = this.platform;
        // A reading is not a setpoint. Constraining it to the setpoint range would
        // clamp an unheated room's sub-zero reading up to the floor (and log a HAP
        // warning on every push), and the setpoint's half-degree step would round
        // away precision the sensor actually has.
        this.#service.getCharacteristic(Characteristic.CurrentTemperature).setProps({
            minValue: settings_1.MIN_REPORTED_TEMPERATURE_C,
            maxValue: settings_1.MAX_REPORTED_TEMPERATURE_C,
            minStep: settings_1.REPORTED_TEMPERATURE_STEP_C,
        });
        this.#service.getCharacteristic(Characteristic.TargetHeatingCoolingState).setProps({
            validValues: this.#supportedTargetStates(),
        });
        // Setpoint ranges are owned by #bindSetpoint, which applies them at bind
        // time; repeating them here would be a second place to keep in step.
        this.#service.getCharacteristic(Characteristic.TemperatureDisplayUnits).setProps({
            perms: this.#readOnlyPerms(),
        });
    }
    /**
     * Make a change that came from HomeKit's own controls for this thermostat.
     *
     * A refused write and a failed one are different events and must not look
     * alike. Refused means `allowThermostatControl` is off: nothing malfunctioned,
     * so HomeKit is told the change is not allowed now. Failed means the change
     * did not reach Nest, and is a communication failure.
     *
     * Both have to throw. HAP stores the value of an `onSet` that resolves and
     * sends it to every other phone, and a scene or automation counts it as done.
     * Safe here only because every characteristic is bound with an `onGet` handler
     * and the deferred refresh pushes a value a tick later: HAP resets the error
     * status on both paths, so it cannot settle into a sticky "No Response".
     */
    async #write(patch, phone) {
        try {
            await this.change(patch, { phone });
        }
        catch (error) {
            throw this.#toHapError(error);
        }
    }
    /**
     * `HapStatusError` rather than the Nest error: rethrowing that would put a
     * stack trace in the Homebridge log through HAP's unhandled-error path, and
     * Nest's message is already logged without the token in it.
     */
    #toHapError(error) {
        const { HAPStatus, HapStatusError } = this.platform.api.hap;
        return new HapStatusError(error instanceof ControlOffError
            ? HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE
            : HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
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
    change(patch, { pace, phone } = {}) {
        const isOverlap = this.#isBusy() || Date.now() - this.#answeredAtMs < settings_1.LATE_EVENT_MS;
        this.#isContested ||= isOverlap && phone !== this.#phone;
        this.#phone = phone;
        return new Promise((resolve, reject) => {
            if (!this.#openRequest) {
                this.#openRequest = { patch: {}, requests: [], pace };
                setImmediate(() => this.#closeRequest());
            }
            const open = this.#openRequest;
            open.patch = { ...open.patch, ...patch };
            open.pace &&= pace;
            open.requests.push({
                ecoOn: patch.ecoOn,
                settle: (failure) => failure ? reject(failure) : resolve(),
            });
        });
    }
    /** Pass the request on, unless it must not be sent. */
    #closeRequest() {
        const open = this.#openRequest;
        this.#openRequest = null;
        if (!open) {
            return;
        }
        if (!this.config.allowThermostatControl) {
            this.#refuse(open.requests, new ControlOffError());
            return;
        }
        let { patch, requests } = open;
        // What the user sees, with every change that is still on its way.
        const shown = (0, thermostat_write_1.applyChange)(this.#writeBaseState(), this.#queue.pending);
        const refusal = this.#findRefusal(shown, patch);
        if (refusal !== undefined) {
            this.#refuse(requests.filter(({ ecoOn }) => ecoOn === undefined), new Error(`update failed: ${refusal}`));
            // Eco needs neither the mode nor the setpoints.
            requests = requests.filter(({ ecoOn }) => ecoOn !== undefined);
            patch = { ecoOn: patch.ecoOn };
        }
        if (requests.length > 0) {
            this.#queue.add({
                change: (0, thermostat_write_1.readChange)(shown, patch),
                requests,
                pace: open.pace,
            });
        }
    }
    /**
     * Why a request must not be sent now, or `undefined` when it can be.
     *
     * Nest takes the mode and the setpoints in one write, so a change of one
     * sends what is known of the other. An old mode could start a system that
     * someone has switched off, and an old or made-up setpoint would overwrite
     * the real one. Off is always sent, because leaving the heat on is worse.
     */
    #findRefusal(shown, patch) {
        const { ecoOn: _eco, mode, ...temperatures } = patch;
        if (mode === 'off' || (mode === undefined && Object.keys(temperatures).length === 0)) {
            return undefined;
        }
        if (mode === undefined) {
            return this.#isCurrent() && shown.mode !== undefined
                ? undefined
                : 'the current mode is not known, so the temperature was not sent';
        }
        return this.#isCurrent() && (0, thermostat_write_1.isSetpointReported)(this.state, mode)
            ? undefined
            : 'the current setpoints are not known, so the mode was not sent';
    }
    /** Tell HomeKit that a request was not sent, and show Nest's values again. */
    #refuse(requests, reason) {
        this.log.warn(`${this.identity.name}: ${reason.message}`);
        requests.forEach((request) => request.settle(reason));
        this.#refreshSoon();
    }
    #isBusy() {
        return Object.keys(this.#queue.pending).length > 0;
    }
    /** Make one request to Nest, for the setpoints or for Eco. */
    async #send(change, retries, maxAttempts) {
        this.#forgetSettledWrites();
        let sent = change;
        // Built again for every attempt, from what Nest reports by then. Someone can
        // have changed the rest at the wall.
        const build = () => {
            const base = this.#writeBaseState();
            const write = (0, thermostat_write_1.buildThermostatSetpointWrite)((0, classify_1.toResourceId)(this.deviceId), base, change);
            sent = (0, thermostat_write_1.readSentChange)(base, change, write);
            this.#recent.push({ change, atMs: Date.now(), found: this.state, sent: (0, thermostat_write_1.applyChange)(base, sent) });
            return write;
        };
        try {
            if ((0, thermostat_write_1.hasSetpoints)(change)) {
                const write = await this.platform.applyThermostatWrite(build, retries, maxAttempts);
                this.log.info(`${this.identity.name}: ${(0, thermostat_write_1.formatThermostatUpdateLog)(write)}`);
            }
            else {
                build();
                await this.platform.applyEcoWrite(this.deviceId, change.isEcoActive === true, retries, maxAttempts);
            }
            return sent;
        }
        catch (error) {
            this.log.debug(`${this.identity.name}: write failed: ${(0, sanitizers_1.sanitizeError)(error)}`);
            return error instanceof Error ? error : new Error(String(error));
        }
    }
    /**
     * What Nest's report says about the write on its way.
     *
     * A report that shows for the first time all that the write asks for proves
     * that Nest took it. A mode that nobody here asked for is somebody else's.
     *
     * @returns `true` when Nest took the write, and an error when it must not be
     *   sent again. An "off" is never given up.
     */
    #judge(change) {
        if (this.#isProven(change)) {
            return true;
        }
        const isOverruled = change.mode !== undefined && change.mode !== 'off' && this.state.mode !== undefined
            && (0, thermostat_write_1.leaveOutForeign)(change, this.state, this.#recent).mode === undefined;
        return isOverruled && new Error('the mode was changed somewhere else meanwhile');
    }
    /** Whether Nest reports exactly what an overtaken write sent. `undefined` once that is too old to land. */
    #hasLanded(change) {
        const sent = this.#recent.find((write) => write.change === change)?.sent;
        return sent && this.#isProven(change, (0, thermostat_write_1.hasSetpoints)(change) ? { ...sent, isEcoActive: change.isEcoActive } : change);
    }
    /** Whether only this write explains what Nest reports: it was not so before, and no other write of ours sent it. */
    #isProven(change, values = change) {
        return (0, thermostat_write_1.isChangeReported)(this.state, values) && !this.#recent.some((write) => ((0, thermostat_write_1.isChangeReported)(write.found, values) || (write.change !== change && (0, thermostat_write_1.isChangeReported)(write.sent, values))));
    }
    /**
     * What nobody else has changed since. It never switches on what Nest reports
     * as off, because somebody can have done that at the wall.
     */
    #readRepeatable(change) {
        const ours = (0, thermostat_write_1.leaveOutForeign)(change, this.state, this.#recent);
        const isSwitchedOn = (0, thermostat_write_1.hasSetpoints)(ours) && this.state.mode === 'off'
            && (0, thermostat_write_1.applyChange)(this.#writeBaseState(), ours).mode !== 'off';
        const { isEcoActive } = ours;
        return !isSwitchedOn ? ours : isEcoActive === undefined ? {} : { isEcoActive };
    }
    /**
     * A write is over, and HomeKit has its answer.
     *
     * HAP now holds the value of each request that was done. One can decide what
     * another shows, as a mode does for the target temperature, so all are shown
     * again. That also clears the error of a request that failed. It waits for the
     * last write, or a slider that is still being dragged would jump back.
     *
     * HAP tells a phone what another one set only after that phone's own answer.
     * With two at once, the last one is left with the older value, so both get the
     * outcome.
     *
     * @param result What Nest took, if that is the newest, or why it failed.
     */
    #noteAnswered(change, result, isRepeat) {
        if (result instanceof Error && (0, thermostat_write_1.hasSetpoints)(change)) {
            this.log.warn(`${this.identity.name}: update failed: ${(0, sanitizers_1.sanitizeError)(result)}`);
        }
        else if (result && !(result instanceof Error)) {
            this.#noteTaken(result, isRepeat);
        }
        this.#answeredAtMs = Date.now();
        if (!this.#isBusy()) {
            this.#refreshSoon(this.#isContested);
            this.#isContested = false;
        }
    }
    /**
     * Show what Nest took until Nest reports it.
     *
     * Nest can report a repeat already, from the first time. Then the report of the
     * write that undid it can still come in between, but not for long.
     */
    #noteTaken(sent, isRepeat) {
        const { isEcoActive, ...setpoints } = sent;
        // With Eco unknown, "Eco off" is a precaution that Nest may never echo. Only
        // Observe carries Eco, so without it nothing would ever confirm it.
        const isEcoKnown = this.#writeBaseState().isEcoActive !== undefined || !(0, thermostat_write_1.hasSetpoints)(sent);
        if ((0, thermostat_write_1.hasSetpoints)(sent)) {
            const older = this.#unconfirmedChange;
            const change = { ...older?.change, ...setpoints };
            const isEarly = isRepeat && (0, thermostat_write_1.isChangeReported)(this.state, change);
            const maxMs = isEarly ? settings_1.LATE_REPORT_MS : settings_1.THERMOSTAT_WRITE_ECHO_MAX_MS;
            this.#unconfirmedChange = {
                change,
                active: (0, thermostat_write_1.readActiveMode)((0, thermostat_write_1.applyChange)(this.state, change)),
                expiresAtMs: Date.now() + maxMs,
                stale: older || isEarly ? older?.stale ?? this.state : null,
            };
            this.#startEchoTimer('change', maxMs, () => {
                const isReported = this.#isReported(this.#unconfirmedChange);
                this.#unconfirmedChange = null;
                return isReported;
            });
        }
        if (isEcoActive !== undefined && isEcoKnown && this.identity.sources.observe) {
            this.#awaitEcoEcho(isEcoActive, isRepeat);
        }
        this.#forgetSettledWrites();
    }
    update(device) {
        super.update(device);
        // Checked on every report, not only at the next write: a report after the
        // echo can be a change made in the Nest app, and it must not be masked.
        this.#forgetSettledWrites();
        this.#queue.noteReport((change) => this.#judge(change));
    }
    /**
     * Nest state with what was accepted, but not reported yet, applied.
     *
     * Only what the user changed. A write carries the mode along with a
     * temperature, and someone can switch the thermostat off at the wall before
     * Nest reports that temperature.
     *
     * HomeKit is shown this too. Nest can echo an earlier write after a later
     * one was accepted, and showing that echo bounces the Home app slider.
     */
    #writeBaseState() {
        this.#forgetSettledWrites();
        const unconfirmed = this.#unconfirmedChange;
        const state = unconfirmed ? (0, thermostat_write_1.applyChange)(this.state, unconfirmed.change) : this.state;
        return this.#unconfirmedEco ? { ...state, isEcoActive: this.#unconfirmedEco.ecoOn } : state;
    }
    #forgetSettledWrites() {
        this.#recent = this.#recent.filter(({ atMs }) => Date.now() - atMs <= settings_1.THERMOSTAT_WRITE_ECHO_MAX_MS);
        const sent = this.#unconfirmedChange;
        if (sent?.stale && (0, thermostat_write_1.hasOtherSetpoints)(this.state, sent.stale)) {
            this.#unconfirmedChange = { ...sent, stale: null };
        }
        if (sent && this.#unconfirmedChange?.stale === null && this.#isReported(sent)) {
            this.#unconfirmedChange = null;
            this.#stopEchoTimer('change');
        }
        else if (sent && Date.now() > sent.expiresAtMs) {
            this.#unconfirmedChange = null;
        }
        const eco = this.#unconfirmedEco;
        if (eco && eco.stale !== null && this.state.isEcoActive !== eco.stale) {
            this.#unconfirmedEco = { ...eco, stale: null };
        }
        if (eco && this.#unconfirmedEco?.stale === null && eco.ecoOn === this.state.isEcoActive) {
            this.#unconfirmedEco = null;
            this.#stopEchoTimer('Eco change');
        }
        else if (eco && Date.now() > eco.expiresAtMs) {
            this.#unconfirmedEco = null;
        }
    }
    /** Whether Nest reports what a change asked for. */
    #isReported(sent) {
        return sent !== null && (0, thermostat_write_1.isSentChangeConfirmed)((0, thermostat_write_1.readOutstandingChange)(this.state, sent.change), sent.active);
    }
    /**
     * Show the current values again once HomeKit has its answer.
     *
     * HAP stores the value, or the error status, *after* `onSet` is over, so a
     * synchronous `refresh()` could not correct it. Defer one tick.
     */
    #refreshSoon(isForced = false) {
        setImmediate(() => {
            this.binder.refresh(isForced);
        });
    }
    /** Humidity often arrives after the first Observe snapshot; bind when present. */
    #bindHumidity() {
        if (this.state.currentHumidity === undefined) {
            return;
        }
        this.binder.bind(this.#service, this.platform.Characteristic.CurrentRelativeHumidity, () => this.state.currentHumidity, { isCurrent: () => this.#isCurrent(), unavailable: this.noResponse });
    }
    /**
     * Nest Eco as a Switch — HomeKit's thermostat mode list has no Eco slot.
     *
     * Same pattern as classic homebridge-nest. Writes require
     * `allowThermostatControl`; the switch stays writable either way so Home
     * does not mark the accessory No Response.
     *
     * Only Observe carries Eco, so a thermostat that it has not reported gets no
     * switch. One that is in HomeKit already stays, with its automations.
     */
    #bindEcoSwitch() {
        const { Characteristic, Service: HapService } = this.platform;
        if (!this.#ecoService) {
            const byId = this.accessory.getServiceById?.(HapService.Switch, 'eco');
            const existing = byId ?? this.accessory.getService(HapService.Switch);
            if (!existing && !this.identity.sources.observe) {
                return;
            }
            this.#ecoService = existing ?? this.accessory.addService(HapService.Switch, 'Eco Mode', 'eco');
            this.#ecoService.setCharacteristic(Characteristic.Name, 'Eco Mode');
        }
        this.binder.bind(this.#ecoService, Characteristic.On, () => {
            if (this.state.isEcoActive !== undefined) {
                this.#lastEco = this.state.isEcoActive;
            }
            return this.#writeBaseState().isEcoActive ?? this.#lastEco;
        }, {
            // Until Nest reports Eco, the stored position is HAP's default or one
            // from before the restart. REST never reports it, so the position is
            // old while Observe is down, also when REST vouches for the rest.
            isCurrent: () => this.isReadingCurrent('observe'),
            unavailable: this.noResponse,
            write: async (value, phone) => {
                await this.#writeEco(value === true || value === 1, phone);
            },
        });
    }
    /** The same as {@link #write}, with its own log lines. */
    async #writeEco(ecoOn, phone) {
        try {
            await this.change({ ecoOn }, { phone });
        }
        catch (error) {
            if (!(error instanceof ControlOffError)) {
                this.log.warn(`${this.identity.name}: Eco update failed: ${(0, sanitizers_1.sanitizeError)(error)}`);
            }
            this.#refreshSoon();
            throw this.#toHapError(error);
        }
        this.log.info(`${this.identity.name}: Eco ${ecoOn ? 'on' : 'off'}`);
    }
    #awaitEcoEcho(ecoOn, isRepeat) {
        const older = this.#unconfirmedEco;
        const isEarly = isRepeat && ecoOn === this.state.isEcoActive;
        const maxMs = isEarly ? settings_1.LATE_REPORT_MS : settings_1.THERMOSTAT_WRITE_ECHO_MAX_MS;
        this.#unconfirmedEco = {
            ecoOn,
            expiresAtMs: Date.now() + maxMs,
            stale: older || isEarly ? older?.stale ?? this.state.isEcoActive : null,
        };
        this.#startEchoTimer('Eco change', maxMs, () => {
            const isSame = this.#unconfirmedEco?.ecoOn === this.state.isEcoActive;
            this.#unconfirmedEco = null;
            return isSame;
        });
        this.#forgetSettledWrites();
    }
    /**
     * Take back what HomeKit shows if Nest has not echoed the change in time.
     *
     * @param forget Drops the change. Returns whether Nest reports it after all.
     */
    #startEchoTimer(change, maxMs, forget) {
        this.#stopEchoTimer(change);
        const timer = setTimeout(() => {
            this.#echoTimers.delete(change);
            if (!forget()) {
                this.log.warn(`${this.identity.name}: ${change} not confirmed in ${maxMs / 1000}s, showing Nest state`);
            }
            this.binder.refresh();
        }, maxMs);
        // Homebridge owns the process lifetime; this must not hold Node open.
        timer.unref?.();
        this.#echoTimers.set(change, timer);
    }
    #stopEchoTimer(change) {
        clearTimeout(this.#echoTimers.get(change));
        this.#echoTimers.delete(change);
    }
    dispose() {
        this.#queue.stop();
        for (const change of [...this.#echoTimers.keys()]) {
            this.#stopEchoTimer(change);
        }
    }
    /** Whether these readings describe the thermostat now. */
    #isCurrent() {
        return this.isReadingCurrent(this.state.readingSource);
    }
    /**
     * Bind a required characteristic that must never answer `onGet` with null.
     *
     * Prefer Nest's value, then the last one Nest sent since startup. Before Nest
     * has sent one, a read answers "No Response": what HAP holds then is its own
     * default, the fallback, or a value from before the restart. A sent change is
     * shown while it waits for Nest to confirm it, but it is not a reading.
     */
    #bindRequired(type, read, fallback, options = {}) {
        let hasReading = false;
        const isReported = () => (hasReading ||= read(this.state) !== undefined);
        const readShown = () => read(this.#writeBaseState());
        const characteristic = this.binder.bind(this.#service, type, () => readShown() ?? this.#service.getCharacteristic(type).value ?? fallback, {
            isCurrent: () => (isReported() || readShown() !== undefined) && this.#isCurrent(),
            unavailable: this.noResponse,
            ...(options.write ? { write: options.write } : {}),
        });
        const current = characteristic.value;
        const isUntouched = options.untouchedDefault !== undefined && current === options.untouchedDefault;
        if (current === null || current === undefined || isUntouched) {
            characteristic.updateValue(fallback);
        }
    }
    /**
     * Publish one setpoint characteristic within the range Nest accepts.
     *
     * HAP validates the characteristic's current value against new props, and a
     * setpoint that has not been reported yet still holds HAP's own default of
     * 0 °C — below Nest's floor. Worse: HomeKit polls `onGet`, and returning
     * `null` for Apple temperature characteristics logs a warning on every poll
     * (Cooling Threshold on heat-only units was the noisy case). So the reader
     * always returns an in-range number: Nest's value when known, otherwise the
     * last HAP value or Nest's floor. Before Nest has sent a value, that number is
     * a placeholder and a read answers "No Response", unless the setpoint is one
     * the current mode does not use.
     */
    #bindSetpoint(type, read, options = {}) {
        let hasReading = false;
        const isReported = () => (hasReading ||= read(this.state) !== undefined);
        const characteristic = this.binder.bind(this.#service, type, () => {
            const value = read(this.#writeBaseState());
            if (value !== undefined) {
                return toPublishedSetpoint(value);
            }
            const current = this.#service.getCharacteristic(type).value;
            return typeof current === 'number'
                && Number.isFinite(current)
                && current >= settings_1.MIN_SETPOINT_C
                && current <= settings_1.MAX_SETPOINT_C
                ? current
                : settings_1.MIN_SETPOINT_C;
        }, {
            isCurrent: () => (isReported() || options.isUnused?.() === true) && this.#isCurrent(),
            unavailable: this.noResponse,
            ...(options.write ? { write: options.write } : {}),
        });
        // Correct both bounds; only the floor used to be. `setProps` clamps a
        // cached value into the range itself, but it reports doing so, and Heating
        // Threshold arrives holding HAP's default of 0 °C on every fresh
        // thermostat, so pre-correcting is what keeps that off the log.
        //
        // Push only when the clamp actually moves the value. `updateValue` runs
        // before the props below and is validated against the ones still in force,
        // whose Heating Threshold ceiling is 25 °C, so re-sending an already-legal
        // 30 °C would push it down to 25 instead of leaving it alone.
        const cached = characteristic.value;
        if (typeof cached === 'number') {
            const clamped = (0, thermostat_write_1.clampSetpoint)(cached);
            if (clamped !== cached) {
                characteristic.updateValue(clamped);
            }
        }
        characteristic.setProps({
            minValue: settings_1.MIN_SETPOINT_C,
            maxValue: settings_1.MAX_SETPOINT_C,
            minStep: settings_1.SETPOINT_STEP_C,
        });
    }
    /** Permissions for a control this plugin does not act on (display units). */
    #readOnlyPerms() {
        const { Perms: perms } = this.platform.api.hap;
        return [perms.PAIRED_READ, perms.NOTIFY];
    }
    /** Which modes this thermostat's equipment can actually deliver. */
    #supportedTargetStates() {
        const { Characteristic } = this.platform;
        const states = [Characteristic.TargetHeatingCoolingState.OFF];
        // Until Nest reports capabilities, offer the full set rather than freezing
        // on OFF-only (proto3 defaults look like canHeat=false / canCool=false).
        const capabilitiesKnown = this.state.canHeat !== undefined || this.state.canCool !== undefined;
        if (!capabilitiesKnown) {
            return [
                Characteristic.TargetHeatingCoolingState.OFF,
                Characteristic.TargetHeatingCoolingState.HEAT,
                Characteristic.TargetHeatingCoolingState.COOL,
                Characteristic.TargetHeatingCoolingState.AUTO,
            ];
        }
        if (this.state.canHeat) {
            states.push(Characteristic.TargetHeatingCoolingState.HEAT);
        }
        if (this.state.canCool) {
            states.push(Characteristic.TargetHeatingCoolingState.COOL);
        }
        if (this.state.canHeat && this.state.canCool) {
            states.push(Characteristic.TargetHeatingCoolingState.AUTO);
        }
        // Degenerate all-false (empty capabilities message) — keep a usable set.
        return states.length > 1
            ? states
            : [
                Characteristic.TargetHeatingCoolingState.OFF,
                Characteristic.TargetHeatingCoolingState.HEAT,
                Characteristic.TargetHeatingCoolingState.COOL,
                Characteristic.TargetHeatingCoolingState.AUTO,
            ];
    }
    #currentHeatingCoolingState({ activity }) {
        const { Characteristic } = this.platform;
        const byActivity = {
            idle: Characteristic.CurrentHeatingCoolingState.OFF,
            heating: Characteristic.CurrentHeatingCoolingState.HEAT,
            cooling: Characteristic.CurrentHeatingCoolingState.COOL,
        };
        return activity === undefined ? undefined : byActivity[activity];
    }
    #targetHeatingCoolingState({ mode }) {
        const { Characteristic } = this.platform;
        const byMode = {
            off: Characteristic.TargetHeatingCoolingState.OFF,
            heat: Characteristic.TargetHeatingCoolingState.HEAT,
            cool: Characteristic.TargetHeatingCoolingState.COOL,
            range: Characteristic.TargetHeatingCoolingState.AUTO,
        };
        return mode === undefined ? undefined : byMode[mode];
    }
    #modeFromHomeKit(value) {
        const { Characteristic } = this.platform;
        switch (value) {
            case Characteristic.TargetHeatingCoolingState.OFF:
                return 'off';
            case Characteristic.TargetHeatingCoolingState.COOL:
                return 'cool';
            case Characteristic.TargetHeatingCoolingState.AUTO:
                return 'range';
            case Characteristic.TargetHeatingCoolingState.HEAT:
                return 'heat';
            default:
                // HAP validates against validValues before calling onSet, but
                // #supportedTargetStates mutates that set as capabilities arrive. Off is
                // the safe landing for a value delivered inside that window; heat was
                // the most consequential of the four.
                return 'off';
        }
    }
    /** Whether Nest has reported a mode, and one that does not use the range bounds. */
    #isSingleSetpointMode() {
        const { mode } = this.#writeBaseState();
        return mode !== undefined && mode !== 'range';
    }
    /**
     * The single setpoint HomeKit asks for.
     *
     * In range mode there are two, and the Home app drives them through the
     * threshold characteristics instead; the midpoint is reported here so the
     * required characteristic still holds something meaningful.
     */
    #targetTemperature(state) {
        if (state.mode === 'range') {
            return midpoint(state.targetTemperatureLowC, state.targetTemperatureHighC);
        }
        return state.targetTemperatureC;
    }
    describeState() {
        const parts = [];
        if (this.state.currentTemperatureC !== undefined) {
            parts.push(`${this.state.currentTemperatureC.toFixed(1)}\u00B0C`);
        }
        const target = this.#writeBaseState();
        if (target.mode !== undefined) {
            parts.push(`Mode ${target.mode}`);
        }
        if (this.state.activity !== undefined && this.state.activity !== 'idle') {
            const activity = this.state.activity;
            parts.push(activity.charAt(0).toUpperCase() + activity.slice(1));
        }
        if (target.mode === 'range') {
            const { targetTemperatureLowC: low, targetTemperatureHighC: high } = target;
            if (low !== undefined && high !== undefined) {
                parts.push(`Target ${low.toFixed(1)}\u2013${high.toFixed(1)}\u00B0C`);
            }
        }
        else if (target.targetTemperatureC !== undefined) {
            parts.push(`Target ${target.targetTemperatureC.toFixed(1)}\u00B0C`);
        }
        if (target.isEcoActive) {
            parts.push('Eco');
        }
        return parts.length > 0 ? parts.join(', ') : 'No readings yet';
    }
}
exports.ThermostatAccessory = ThermostatAccessory;
