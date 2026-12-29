"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.ECO_MODE_STATE_TYPE_URL = exports.TARGET_TEMPERATURE_SETTINGS_TYPE_URL = void 0;
exports.isSetpointReported = isSetpointReported;
exports.readActiveMode = readActiveMode;
exports.readChange = readChange;
exports.hasSetpoints = hasSetpoints;
exports.applyChange = applyChange;
exports.buildThermostatSetpointWrite = buildThermostatSetpointWrite;
exports.readOutstandingChange = readOutstandingChange;
exports.hasOtherSetpoints = hasOtherSetpoints;
exports.readSentChange = readSentChange;
exports.isChangeReported = isChangeReported;
exports.leaveOutForeign = leaveOutForeign;
exports.isSentChangeConfirmed = isSentChangeConfirmed;
exports.formatThermostatUpdateLog = formatThermostatUpdateLog;
exports.encodeEcoModeBatchUpdate = encodeEcoModeBatchUpdate;
exports.encodeTargetTemperatureBatchUpdate = encodeTargetTemperatureBatchUpdate;
exports.clampSetpoint = clampSetpoint;
const node_crypto_1 = require("node:crypto");
const settings_1 = require("../settings");
const protobuf_1 = require("./protobuf");
/** Fully qualified type URL Nest expects inside google.protobuf.Any. */
exports.TARGET_TEMPERATURE_SETTINGS_TYPE_URL = 'type.nestlabs.com/nest.trait.hvac.TargetTemperatureSettingsTrait';
/** Eco set and clear use the same BatchUpdateState NestMessage as setpoints. */
exports.ECO_MODE_STATE_TYPE_URL = 'type.nestlabs.com/nest.trait.hvac.EcoModeStateTrait';
/**
 * The two bounds as far as Nest has reported them.
 *
 * A cool-mode thermostat reports its single setpoint as the *cool* bound.
 * Taking it for the heat bound would make a request to cool harder read as a
 * request to cross the bounds, and push the setpoint the wrong way.
 */
function readReportedBounds(state) {
    const isCool = state.mode === 'cool';
    return {
        heat: state.targetTemperatureLowC ?? (isCool ? undefined : state.targetTemperatureC),
        cool: state.targetTemperatureHighC ?? (isCool ? state.targetTemperatureC : undefined),
    };
}
/** Whether Nest has reported every setpoint that a mode runs on. */
function isSetpointReported(state, mode) {
    const { heat, cool } = readReportedBounds(state);
    return (mode === 'cool' || heat !== undefined) && (mode === 'heat' || cool !== undefined);
}
/** The mode whose setpoints count. A thermostat that is off keeps those of the mode it goes back to. */
function readActiveMode(state) {
    if (state.mode && state.mode !== 'off') {
        return state.mode;
    }
    // Nest's own record first, then the equipment. Never invent HEAT on a system
    // that was cooling.
    return state.lastHvacMode ?? (state.canCool && !state.canHeat ? 'cool' : 'heat');
}
/** Both bounds, made up where Nest has not reported one. */
function readBounds(state) {
    const { heat = settings_1.DEFAULT_SETPOINT_C, cool } = readReportedBounds(state);
    return { heat, cool: cool ?? heat + settings_1.DEFAULT_SETPOINT_SPAN_C };
}
/**
 * Read what a HomeKit request asks for.
 *
 * Only what the user changed. A write also carries the rest, but someone can
 * change that at the wall before it goes out.
 *
 * @param shown The thermostat as the user sees it, with every earlier change.
 */
function readChange(shown, patch) {
    const { ecoOn, ...setpoints } = patch;
    if (Object.keys(setpoints).length === 0) {
        return { isEcoActive: ecoOn };
    }
    const { mode, targetTemperatureC: target } = setpoints;
    const active = readActiveMode(mode === undefined || mode === 'off' ? shown : { mode });
    let { targetTemperatureLowC: low, targetTemperatureHighC: high } = setpoints;
    if (target !== undefined && active === 'heat') {
        low = target;
    }
    else if (target !== undefined && active === 'cool') {
        high = target;
    }
    else if (target !== undefined && low === undefined && high === undefined) {
        // One target in range mode moves both bounds. Explicit bounds say more.
        const { heat, cool } = readBounds(shown);
        const span = Math.max(cool - heat, settings_1.MIN_SETPOINT_SPAN_C);
        low = target - span / 2;
        high = target + span / 2;
    }
    // A manual change leaves Eco, like in the Nest app. In Eco, Nest ignores the
    // setpoint, so Eco ends too when Nest has not said whether it is on.
    const isEcoActive = ecoOn ?? (shown.isEcoActive === false ? undefined : false);
    return {
        ...(mode === undefined ? {} : { mode, lastHvacMode: active }),
        ...(low === undefined ? {} : { targetTemperatureLowC: clampSetpoint(low) }),
        ...(high === undefined ? {} : { targetTemperatureHighC: clampSetpoint(high) }),
        ...(low === undefined && high === undefined ? {} : { yields: low === undefined ? 'low' : 'high' }),
        ...(isEcoActive === undefined ? {} : { isEcoActive }),
    };
}
/** Whether a change needs a setpoint write, and not only one of Eco. */
function hasSetpoints(change) {
    return change.mode !== undefined
        || change.targetTemperatureLowC !== undefined
        || change.targetTemperatureHighC !== undefined;
}
/** A state as it will be once a change lands. */
function applyChange(state, change) {
    const { yields: _yields, ...values } = change;
    const { heat, cool } = readReportedBounds(state);
    const next = { ...state, targetTemperatureLowC: heat, targetTemperatureHighC: cool, ...values };
    const active = readActiveMode(next) === 'cool' ? next.targetTemperatureHighC : next.targetTemperatureLowC;
    return { ...next, targetTemperatureC: active ?? state.targetTemperatureC };
}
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
function buildThermostatSetpointWrite(resourceId, state, change) {
    const next = applyChange(state, change);
    const active = readActiveMode(next);
    const known = readBounds(state);
    // Clamp before enforcing the span, not after. Clamping last could undo the
    // repair: a heat bound at the ceiling pushed cool to ceiling + span, which
    // clamped straight back to the ceiling and produced a zero gap — exactly what
    // MIN_SETPOINT_SPAN_C exists to prevent.
    let heat = clampSetpoint(change.targetTemperatureLowC ?? known.heat);
    let cool = clampSetpoint(change.targetTemperatureHighC ?? known.cool);
    if (cool - heat < settings_1.MIN_SETPOINT_SPAN_C) {
        if (active === 'cool' || (active === 'range' && change.yields === 'low')) {
            heat = clampSetpoint(cool - settings_1.MIN_SETPOINT_SPAN_C);
            // The bound that gives way hit a limit, so the other one has to.
            cool = clampSetpoint(Math.max(cool, heat + settings_1.MIN_SETPOINT_SPAN_C));
        }
        else {
            cool = clampSetpoint(heat + settings_1.MIN_SETPOINT_SPAN_C);
            heat = clampSetpoint(Math.min(heat, cool - settings_1.MIN_SETPOINT_SPAN_C));
        }
    }
    return {
        resourceId,
        mode: next.mode ?? active,
        targetTemperatureHeatC: heat,
        targetTemperatureCoolC: cool,
        standbyMode: active,
        clearEco: change.isEcoActive === false,
    };
}
/** Tolerance when comparing a Nest echo to the Celsius value that was sent. */
const SETPOINT_ECHO_TOLERANCE_C = 0.05;
/** The parts of a change that a state does not have yet. Eco is confirmed on its own. */
function readOutstandingChange(state, change) {
    const { heat, cool } = readReportedBounds(state);
    const { mode, lastHvacMode, targetTemperatureLowC: low, targetTemperatureHighC: high } = change;
    return {
        ...(mode === undefined || mode === state.mode ? {} : { mode, lastHvacMode }),
        ...(low === undefined || isNear(heat, low) ? {} : { targetTemperatureLowC: low }),
        ...(high === undefined || isNear(cool, high) ? {} : { targetTemperatureHighC: high }),
    };
}
/** Whether Nest reports another mode or bound than it did. */
function hasOtherSetpoints(state, before) {
    const { heat, cool } = readReportedBounds(before);
    const change = { mode: before.mode, targetTemperatureLowC: heat, targetTemperatureHighC: cool };
    return Object.keys(readOutstandingChange(state, change)).length > 0;
}
/**
 * A change as Nest will report it, with a bound that had to give way for it.
 *
 * The rest of the write is what Nest had reported, and that can change at the
 * wall before Nest reports the write.
 *
 * @param state The state that the write was built on.
 */
function readSentChange(state, change, write) {
    const asked = applyChange(state, change);
    return {
        ...change,
        ...readOutstandingChange(asked, {
            targetTemperatureLowC: asked.targetTemperatureLowC === undefined ? undefined : write.targetTemperatureHeatC,
            targetTemperatureHighC: asked.targetTemperatureHighC === undefined ? undefined : write.targetTemperatureCoolC,
        }),
    };
}
function isNear(reported, sent) {
    return reported !== undefined && Math.abs(reported - sent) <= SETPOINT_ECHO_TOLERANCE_C;
}
/** Whether Nest reports all that a change asks for. */
function isChangeReported(state, change) {
    return Object.keys(readOutstandingChange(state, change)).length === 0
        && (change.isEcoActive === undefined || change.isEcoActive === state.isEcoActive);
}
/** Leave out what somebody else changed: Nest reports a value for it that no write of ours found or sent. */
function leaveOutForeign({ mode, lastHvacMode, targetTemperatureLowC, targetTemperatureHighC, isEcoActive }, reported, recent) {
    const { heat, cool } = readReportedBounds(reported);
    const isOurs = (values) => (recent.some(({ found, sent }) => isChangeReported(found, values) || isChangeReported(sent, values)));
    return {
        ...(mode && isOurs({ mode: reported.mode }) ? { mode, lastHvacMode } : {}),
        ...(targetTemperatureLowC && isOurs({ targetTemperatureLowC: heat }) ? { targetTemperatureLowC } : {}),
        ...(targetTemperatureHighC && isOurs({ targetTemperatureHighC: cool }) ? { targetTemperatureHighC } : {}),
        ...(isEcoActive !== undefined && isOurs({ isEcoActive: reported.isEcoActive }) ? { isEcoActive } : {}),
    };
}
/**
 * Whether Nest has reported everything of a change that a mode runs on.
 *
 * Nest does not have to report a bound that the mode does not use.
 *
 * @param outstanding The parts that Nest has not reported yet.
 * @param active The mode whose setpoints count, see {@link readActiveMode}.
 */
function isSentChangeConfirmed(outstanding, active) {
    const isLowReported = outstanding.targetTemperatureLowC === undefined;
    const isHighReported = outstanding.targetTemperatureHighC === undefined;
    return outstanding.mode === undefined
        && (active === 'cool' || isLowReported)
        && (active === 'heat' || isHighReported);
}
/**
 * Homebridge info line for a successful HomeKit-driven Nest write.
 *
 * Mode-aware so heat updates do not dump the unused cool bound Nest still
 * carries in the trait.
 */
function formatThermostatUpdateLog(write) {
    const heat = `${write.targetTemperatureHeatC.toFixed(1)}\u00B0C`;
    const cool = `${write.targetTemperatureCoolC.toFixed(1)}\u00B0C`;
    switch (write.mode) {
        case 'off':
            return 'set Off';
        case 'heat':
            return `set Heat ${heat}`;
        case 'cool':
            return `set Cool ${cool}`;
        case 'range':
            return `set Heat/Cool ${write.targetTemperatureHeatC.toFixed(1)}\u2013${write.targetTemperatureCoolC.toFixed(1)}\u00B0C`;
        default: {
            const exhaustive = write.mode;
            return exhaustive;
        }
    }
}
/** Encode Eco on/off for TraitBatchApi/BatchUpdateState (no setpoint change). */
function encodeEcoModeBatchUpdate(resourceId, ecoOn) {
    const NestMessage = (0, protobuf_1.loadSchemas)().lookupType('nest.rpc.NestMessage');
    return Buffer.from(NestMessage.encode(NestMessage.fromObject({
        set: [buildEcoModeSetEntry(resourceId, ecoOn)],
    })).finish());
}
/** Encode a NestMessage suitable for TraitBatchApi/BatchUpdateState. */
function encodeTargetTemperatureBatchUpdate(write) {
    const root = (0, protobuf_1.loadSchemas)();
    const setpointTrait = root.lookupType('nest.trait.hvac.TargetTemperatureSettingsTrait');
    const NestMessage = root.lookupType('nest.rpc.NestMessage');
    const isOff = write.mode === 'off';
    const hvacMode = (isOff ? write.standbyMode : write.mode).toUpperCase();
    const nowSec = Math.floor(Date.now() / 1000);
    const updateInfo = {
        updateSource: 'DEVICE',
        updatedBy: { value: write.resourceId },
        timestamp: { value: nowSec },
    };
    const setpointObject = {
        settings: {
            hvacMode,
            targetTemperatureHeat: { value: write.targetTemperatureHeatC },
            targetTemperatureCool: { value: write.targetTemperatureCoolC },
            updateInfo,
            originalUpdateInfo: { updatedBy: {}, timestamp: {} },
        },
        active: { value: isOff ? 0 : 1 },
    };
    /** @type {Array<{ object: object, property: object }>} */
    const set = [];
    // Clear Eco first so a manual Home change is not overridden by Eco hold.
    if (write.clearEco) {
        set.push(buildEcoModeSetEntry(write.resourceId, false));
    }
    set.push({
        object: {
            id: write.resourceId,
            key: 'target_temperature_settings',
            uuid: (0, node_crypto_1.randomUUID)(),
        },
        property: {
            type_url: exports.TARGET_TEMPERATURE_SETTINGS_TYPE_URL,
            value: setpointTrait.encode(setpointTrait.fromObject(setpointObject)).finish(),
        },
    });
    return Buffer.from(NestMessage.encode(NestMessage.fromObject({ set })).finish());
}
/** One `NestMessage.set` entry that toggles Eco for a device. */
function buildEcoModeSetEntry(resourceId, ecoOn) {
    const ecoTrait = (0, protobuf_1.loadSchemas)().lookupType('nest.trait.hvac.EcoModeStateTrait');
    const nowSec = Math.floor(Date.now() / 1000);
    const ecoBytes = ecoTrait.encode(ecoTrait.fromObject({
        ecoEnabled: ecoOn ? 'ON' : 'OFF',
        ecoModeChangeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        updateInfo: {
            updateSource: 'DEVICE',
            updatedBy: { value: resourceId },
            timestamp: { value: nowSec },
        },
    })).finish();
    return {
        object: {
            id: resourceId,
            key: 'eco_mode_state',
            uuid: (0, node_crypto_1.randomUUID)(),
        },
        property: {
            type_url: exports.ECO_MODE_STATE_TYPE_URL,
            value: ecoBytes,
        },
    };
}
/**
 * Confine a Celsius setpoint to the range Nest accepts.
 *
 * Exported because the accessory's publish path needs the same bounds: the
 * range HomeKit is told about and the range a write is clamped to must come
 * from one place, or a value the plugin publishes can be one it would refuse
 * to send back.
 */
function clampSetpoint(celsius) {
    return Math.min(settings_1.MAX_SETPOINT_C, Math.max(settings_1.MIN_SETPOINT_C, celsius));
}
