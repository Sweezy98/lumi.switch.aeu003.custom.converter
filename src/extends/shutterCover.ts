import * as fz from "zigbee-herdsman-converters/converters/fromZigbee";
import * as tz from "zigbee-herdsman-converters/converters/toZigbee";
import * as exposes from "zigbee-herdsman-converters/lib/exposes";
import {logger} from "zigbee-herdsman-converters/lib/logger";
import * as lumi from "zigbee-herdsman-converters/lib/lumi";
import * as m from "zigbee-herdsman-converters/lib/modernExtend";
import type {Fz, KeyValue, ModernExtend, Tz, Zh} from "zigbee-herdsman-converters/lib/types";
import {CURTAIN_STATUS_LOOKUP, LUMI_ATTRIBUTE, MANUFACTURER_CODE, type MotorState, SHUTTER_ENDPOINT_ID} from "../constants";
import {type Direction, directionTowards, endPositionOf} from "../motion/estimator";
import {type MotionSettings, MotionTracker, type Payload, type Publish} from "../motion/tracker";
import {isPlausibleTravelTime, type TravelTimeMeasurement, TravelTimeLearner} from "../motion/travelTimeLearner";

const NS = "zhc:aqara_shutter_h2";
const e = exposes.presets;
const ea = exposes.access;

const MOTOR_STATES: MotorState[] = ["opening", "closing", "stopped", "blocked"];
const DEFAULT_UPDATE_INTERVAL_S = 1;

const DEVICE_TRAVEL_TIME = "device_travel_time";
const LEARNED_TRAVEL_TIME: Record<Direction, string> = {
    opening: "learned_travel_time_open",
    closing: "learned_travel_time_close",
};

interface ShutterMotion {
    tracker: MotionTracker;
    learner: TravelTimeLearner;
}

const motions = new Map<string, ShutterMotion>();

function motionOf(device: Zh.Device): ShutterMotion {
    let motion = motions.get(device.ieeeAddr);
    if (!motion) {
        motion = {tracker: new MotionTracker(() => readLiftPosition(device)), learner: new TravelTimeLearner()};
        motions.set(device.ieeeAddr, motion);
    }
    return motion;
}

function readLiftPosition(device: Zh.Device): void {
    device
        .getEndpoint(SHUTTER_ENDPOINT_ID)
        ?.read("closuresWindowCovering", ["currentPositionLiftPercentage"])
        .catch((error: Error) => logger.warning(`Reading position of '${device.ieeeAddr}' failed: ${error.message}`, NS));
}

function readDeviceTravelTime(device: Zh.Device): void {
    device
        .getEndpoint(SHUTTER_ENDPOINT_ID)
        ?.read("manuSpecificLumi", [LUMI_ATTRIBUTE.travelTime], {manufacturerCode: MANUFACTURER_CODE})
        .catch((error: Error) => logger.warning(`Reading travel time of '${device.ieeeAddr}' failed: ${error.message}`, NS));
}

function secondsToMs(value: unknown): number | undefined {
    return Number(value) > 0 ? Number(value) * 1000 : undefined;
}

function plausibleSecondsToMs(value: unknown): number | undefined {
    const ms = secondsToMs(value);
    return ms !== undefined && isPlausibleTravelTime(ms) ? ms : undefined;
}

/**
 * Travel time per direction: configured option, then the switch's own travel time, then the learned one.
 * A direction without any value falls back to the other direction.
 */
function motionSettings(options: KeyValue, state: KeyValue): MotionSettings {
    const deviceTime = plausibleSecondsToMs(state[DEVICE_TRAVEL_TIME]);
    const open = secondsToMs(options.travel_time_open) ?? deviceTime ?? secondsToMs(state[LEARNED_TRAVEL_TIME.opening]);
    const close = secondsToMs(options.travel_time_close) ?? deviceTime ?? secondsToMs(state[LEARNED_TRAVEL_TIME.closing]);
    return {
        travelTimeOpenMs: open ?? close,
        travelTimeCloseMs: close ?? open,
        updateIntervalMs: secondsToMs(options.position_update_interval) ?? DEFAULT_UPDATE_INTERVAL_S * 1000,
    };
}

function knownPosition(state: KeyValue): number | undefined {
    return typeof state.position === "number" ? state.position : undefined;
}

function toUserMotorState(status: MotorState, options: KeyValue): MotorState {
    if (!options.invert_cover) return status;
    if (status === "opening") return "closing";
    if (status === "closing") return "opening";
    return status;
}

function learnedPayload(device: Zh.Device, measurement: TravelTimeMeasurement): Payload {
    const seconds = Math.round(measurement.travelTimeMs / 100) / 10;
    logger.info(`Learned ${measurement.direction} travel time of '${device.ieeeAddr}': ${seconds} s`, NS);
    return {[LEARNED_TRAVEL_TIME[measurement.direction]]: seconds};
}

interface MovementRequest {
    direction: Direction;
    targetPosition: number;
    state: KeyValue;
    options: KeyValue;
    publish: Publish;
}

function startMovement({tracker, learner}: ShutterMotion, request: MovementRequest, fromDevice = false): Payload {
    const {direction, targetPosition, state, options, publish} = request;
    const from = tracker.position ?? knownPosition(state);
    if (tracker.direction !== direction) {
        learner.begin(direction, from);
    }
    const settings = motionSettings(options, state);
    return fromDevice
        ? tracker.startFromDevice(direction, targetPosition, from, settings, publish)
        : tracker.start(direction, targetPosition, from, settings, publish);
}

const coverPositionFromZigbee: Fz.Converter<"closuresWindowCovering", undefined, ["attributeReport", "readResponse"]> = {
    ...fz.cover_position_tilt,
    convert: (model, msg, publish, options, meta) => {
        const result = fz.cover_position_tilt.convert(model, msg, publish, options, meta);
        if (!result || result instanceof Promise || typeof result.position !== "number") {
            return result;
        }
        const {tracker, learner} = motionOf(meta.device);
        const measurement = learner.complete(result.position);
        const tracking = tracker.reportPosition(result.position);
        return {...result, ...tracking, ...(measurement && learnedPayload(meta.device, measurement))};
    },
};

const curtainStatusFromZigbee: Fz.Converter<"manuSpecificLumi", undefined, ["attributeReport", "readResponse"]> = {
    cluster: "manuSpecificLumi",
    type: ["attributeReport", "readResponse"],
    convert: (model, msg, publish, options, meta) => {
        const raw = (msg.data as KeyValue)[LUMI_ATTRIBUTE.curtainStatus];
        const status = CURTAIN_STATUS_LOOKUP[raw as number];
        if (status === undefined) {
            return;
        }
        const motion = motionOf(meta.device);
        if (msg.type === "attributeReport") {
            motion.tracker.deviceReportsStatus = true;
        }

        const userStatus = toUserMotorState(status, options);
        if (userStatus === "opening" || userStatus === "closing") {
            const request = {direction: userStatus, targetPosition: endPositionOf(userStatus), state: meta.state, options, publish};
            return startMovement(motion, request, true);
        }
        if (userStatus === "blocked") {
            motion.learner.cancel();
        }
        // On "stopped" the learner keeps waiting for the final position report.
        return motion.tracker.stop(undefined, userStatus);
    },
};

const coverStateToZigbee: Tz.Converter = {
    ...tz.cover_state,
    convertSet: async (entity, key, value, meta) => {
        await tz.cover_state.convertSet?.(entity, key, value, meta);
        if (!meta.device) return;

        const motion = motionOf(meta.device);
        const command = String(value).toLowerCase();
        if (command === "stop") {
            motion.learner.cancel();
            return {state: motion.tracker.stop()};
        }
        const direction: Direction = command === "open" || command === "on" ? "opening" : "closing";
        const request = {direction, targetPosition: endPositionOf(direction), state: meta.state, options: meta.options, publish: meta.publish};
        return {state: startMovement(motion, request)};
    },
};

const coverPositionToZigbee: Tz.Converter = {
    ...tz.cover_position_tilt,
    key: ["position"],
    options: [exposes.options.invert_cover()],
    convertSet: async (entity, key, value, meta) => {
        // The stock converter reports the target as the new position right away; that result is
        // dropped on purpose so the position moves gradually instead of jumping.
        await tz.cover_position_tilt.convertSet?.(entity, key, value, meta);
        if (!meta.device) return;

        const motion = motionOf(meta.device);
        const targetPosition = Number(value);
        const from = motion.tracker.position ?? knownPosition(meta.state);
        const direction = from === undefined ? undefined : directionTowards(from, targetPosition);
        if (!direction) return;

        return {state: startMovement(motion, {direction, targetPosition, state: meta.state, options: meta.options, publish: meta.publish})};
    },
};

const automaticCalibration = lumi.toZigbee.lumi_curtain_automatic_calibration_ZNCLDJ01LM;

async function isCalibrated(device: Zh.Device): Promise<boolean> {
    const result: KeyValue | undefined = await device
        .getEndpoint(SHUTTER_ENDPOINT_ID)
        ?.read("manuSpecificLumi", [LUMI_ATTRIBUTE.curtainCalibrated], {manufacturerCode: MANUFACTURER_CODE});
    // Keyed by name when the custom Lumi cluster is registered, otherwise by ID.
    return !!(result?.curtainCalibrated ?? result?.[LUMI_ATTRIBUTE.curtainCalibrated]);
}

const automaticCalibrationToZigbee: Tz.Converter = {
    ...automaticCalibration,
    convertSet: async (entity, key, value, meta) => {
        // The stock routine only runs on an uncalibrated switch. New end positions change the
        // travel times, so they are read and learned again.
        const device = meta.device;
        const willCalibrate = device !== undefined && !(await isCalibrated(device));
        if (willCalibrate) {
            motionOf(device).learner.cancel();
            meta.publish({[DEVICE_TRAVEL_TIME]: null, [LEARNED_TRAVEL_TIME.opening]: null, [LEARNED_TRAVEL_TIME.closing]: null});
        }
        const result = await automaticCalibration.convertSet(entity, key, value, meta);
        if (willCalibrate) {
            readDeviceTravelTime(device);
        }
        return result;
    },
};

const learnedTravelTimeExposes = (Object.entries(LEARNED_TRAVEL_TIME) as [Direction, string][]).map(([direction, property]) =>
    e
        .numeric(property, ea.STATE)
        .withUnit("s")
        .withCategory("diagnostic")
        .withDescription(`Travel time measured on the last full ${direction === "opening" ? "opening (0 → 100)" : "closing (100 → 0)"} run`),
);

const motionOptions = [
    e
        .numeric("travel_time_open", ea.SET)
        .withValueMin(0)
        .withValueMax(600)
        .withValueStep(0.1)
        .withUnit("s")
        .withDescription("Fixed opening travel time; overrides the switch's and the learned value (empty or 0 = automatic)."),
    e
        .numeric("travel_time_close", ea.SET)
        .withValueMin(0)
        .withValueMax(600)
        .withValueStep(0.1)
        .withUnit("s")
        .withDescription("Fixed closing travel time; overrides the switch's and the learned value (empty or 0 = automatic)."),
    e
        .numeric("position_update_interval", ea.SET)
        .withValueMin(0.5)
        .withValueMax(10)
        .withValueStep(0.5)
        .withUnit("s")
        .withDescription(`How often the estimated position is published while moving (default ${DEFAULT_UPDATE_INTERVAL_S} s).`),
];

/**
 * Cover with movement state, an estimated position while the motor runs and automatic travel times.
 * Replaces the converters of the stock window covering extend with tracking wrappers.
 */
export function shutterCover(): ModernExtend[] {
    const base = m.windowCovering({controls: ["lift"], coverInverted: true, configureReporting: true});
    const deviceTravelTime = lumi.modernExtend.lumiCurtainTraverseTime({
        name: DEVICE_TRAVEL_TIME,
        description: "Travel time stored in the switch, if it provides one",
    });

    const cover: ModernExtend = {
        ...base,
        configure: [...(base.configure ?? []), (device) => readDeviceTravelTime(device)],
        fromZigbee: [coverPositionFromZigbee, curtainStatusFromZigbee],
        toZigbee: [coverStateToZigbee, coverPositionToZigbee, automaticCalibrationToZigbee, lumi.toZigbee.lumi_curtain_limits_calibration],
        exposes: [
            ...(base.exposes ?? []),
            e.enum("motor_state", ea.STATE, MOTOR_STATES).withDescription("Current movement of the shutter motor"),
            ...learnedTravelTimeExposes,
            e
                .enum("automatic_calibration", ea.SET, ["calibrate"])
                .withDescription("Calibrates the end positions like the Aqara app does (only while not calibrated). Learned travel times are reset."),
        ],
        options: motionOptions,
        onEvent: [
            (event) => {
                if (event.type === "stop") {
                    motions.get(event.data.ieeeAddr)?.tracker.dispose();
                    motions.delete(event.data.ieeeAddr);
                }
            },
        ],
        isModernExtend: true,
    };
    return [cover, deviceTravelTime];
}
