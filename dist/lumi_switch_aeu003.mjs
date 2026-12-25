// src/index.ts
import * as lumi3 from "zigbee-herdsman-converters/lib/lumi";
import * as m2 from "zigbee-herdsman-converters/lib/modernExtend";

// src/constants.ts
var MANUFACTURER_CODE = 4447;
var SHUTTER_ENDPOINT_ID = 1;
var WIRELESS_BUTTON_ENDPOINTS = {
  top_wireless_button: 3,
  bottom_wireless_button: 4
};
var LUMI_ATTRIBUTE = {
  multiClick: 646,
  curtainCalibrated: 1026,
  travelTime: 1027,
  curtainPosition: 1055,
  curtainStatus: 1057
};
var CURTAIN_STATUS_LOOKUP = {
  0: "closing",
  1: "opening",
  2: "stopped",
  3: "blocked"
};

// src/extends/attributeProbe.ts
import { logger } from "zigbee-herdsman-converters/lib/logger";
var NS = "zhc:aqara_shutter_h2:probe";
var DEFAULT_ENDPOINTS = [1, 2];
var DEFAULT_RANGES = [
  [512, 527],
  [640, 655],
  [768, 799],
  [1024, 1087],
  [1280, 1311]
];
var ATTRIBUTES_PER_READ = 5;
function range(from, to) {
  return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}
function chunk(items, size) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}
function parseRequest(value) {
  const request = typeof value === "object" && value !== null ? value : {};
  const ranges = request.from !== void 0 && request.to !== void 0 ? [[Number(request.from), Number(request.to)]] : DEFAULT_RANGES;
  return {
    endpoints: Array.isArray(request.endpoints) ? request.endpoints.map(Number) : DEFAULT_ENDPOINTS,
    attributeIds: ranges.flatMap(([from, to]) => range(from, to))
  };
}
function formatKey(key) {
  const id = Number(key);
  return Number.isInteger(id) ? `0x${id.toString(16).padStart(4, "0")}` : key;
}
function formatValue(value) {
  return Buffer.isBuffer(value) ? value.toString("hex") : value;
}
async function probeEndpoint(endpoint, attributeIds) {
  const found = {};
  for (const ids of chunk(attributeIds, ATTRIBUTES_PER_READ)) {
    try {
      const result = await endpoint.read("manuSpecificLumi", ids, { manufacturerCode: MANUFACTURER_CODE });
      for (const [key, value] of Object.entries(result)) {
        found[formatKey(key)] = formatValue(value);
      }
    } catch (error) {
      logger.debug(`Reading ${ids.join(",")} on endpoint ${endpoint.ID} failed: ${error.message}`, NS);
    }
  }
  return found;
}
var probeToZigbee = {
  key: ["probe_lumi_attributes"],
  convertSet: async (entity, key, value, meta) => {
    if (!meta.device) return;
    const request = parseRequest(value);
    logger.info(`Probing ${request.attributeIds.length} attributes on endpoints ${request.endpoints.join(", ")}...`, NS);
    const result = {};
    for (const endpointId of request.endpoints) {
      const endpoint = meta.device.getEndpoint(endpointId);
      if (endpoint) {
        result[endpointId] = await probeEndpoint(endpoint, request.attributeIds);
      }
    }
    logger.info(`Probe result for '${meta.device.ieeeAddr}': ${JSON.stringify(result)}`, NS);
  }
};
function attributeProbe() {
  return { toZigbee: [probeToZigbee], isModernExtend: true };
}

// src/extends/shutterCover.ts
import * as fz from "zigbee-herdsman-converters/converters/fromZigbee";
import * as tz from "zigbee-herdsman-converters/converters/toZigbee";
import * as exposes from "zigbee-herdsman-converters/lib/exposes";
import { logger as logger2 } from "zigbee-herdsman-converters/lib/logger";
import * as lumi from "zigbee-herdsman-converters/lib/lumi";
import * as m from "zigbee-herdsman-converters/lib/modernExtend";

// src/motion/estimator.ts
var OPEN_POSITION = 100;
var CLOSED_POSITION = 0;
function endPositionOf(direction) {
  return direction === "opening" ? OPEN_POSITION : CLOSED_POSITION;
}
function directionTowards(from, to) {
  if (to > from) return "opening";
  if (to < from) return "closing";
  return void 0;
}
function estimatePosition(movement, now) {
  const elapsedMs = Math.max(0, now - movement.startedAt);
  const travelled = elapsedMs / movement.travelTimeMs * (OPEN_POSITION - CLOSED_POSITION);
  const position = movement.direction === "opening" ? Math.min(movement.startPosition + travelled, movement.targetPosition) : Math.max(movement.startPosition - travelled, movement.targetPosition);
  return Math.round(position);
}
function hasArrived(movement, now) {
  return estimatePosition(movement, now) === movement.targetPosition;
}
function restingCoverState(position) {
  return position === CLOSED_POSITION ? "CLOSE" : "OPEN";
}
function movingCoverState(direction) {
  return direction === "opening" ? "OPEN" : "CLOSE";
}

// src/motion/tracker.ts
var ARRIVAL_GRACE_MS = 5e3;
var MAX_RUN_TIME_MS = 18e4;
var START_ECHO_WINDOW_MS = 2e3;
var MotionTracker = class {
  constructor(onArrival) {
    this.onArrival = onArrival;
  }
  onArrival;
  /** Set once the device has been seen reporting its motor status on its own. */
  deviceReportsStatus = false;
  motion;
  lastPosition;
  /** Last position sent by the device itself, never an estimate. */
  lastReportedPosition;
  publish = () => {
  };
  tickTimer;
  stopTimer;
  get isMoving() {
    return this.motion !== void 0;
  }
  get direction() {
    return this.motion?.direction;
  }
  /** Starts (or restarts) a movement requested through Zigbee2MQTT. */
  start(direction, targetPosition, knownPosition2, settings, publish) {
    this.publish = publish;
    const startPosition = this.position ?? knownPosition2;
    const travelTimeMs = direction === "opening" ? settings.travelTimeOpenMs : settings.travelTimeCloseMs;
    const startedAt = Date.now();
    this.clearTimers();
    this.motion = { direction, startedAt, startPosition };
    if (startPosition !== void 0 && travelTimeMs) {
      this.motion.movement = { direction, startPosition, targetPosition, startedAt, travelTimeMs };
      this.tickTimer = setInterval(() => this.tick(), settings.updateIntervalMs);
      this.tickTimer.unref();
    } else {
      this.scheduleStop(MAX_RUN_TIME_MS);
    }
    return this.movingPayload();
  }
  /** Handles a movement reported by the device, e.g. after a physical button press. */
  startFromDevice(direction, targetPosition, knownPosition2, settings, publish) {
    if (this.direction === direction) {
      return this.movingPayload();
    }
    return this.start(direction, targetPosition, knownPosition2, settings, publish);
  }
  stop(position, motorState = "stopped") {
    const finalPosition = position ?? this.position;
    this.clearTimers();
    this.motion = void 0;
    this.lastPosition = finalPosition;
    if (finalPosition === void 0) {
      return { motor_state: motorState };
    }
    return { motor_state: motorState, position: finalPosition, state: restingCoverState(finalPosition) };
  }
  /** Handles a position reported by the device. */
  reportPosition(position) {
    const isOutdated = this.isOutdated(position);
    this.lastReportedPosition = position;
    if (!this.motion) {
      this.lastPosition = position;
      return void 0;
    }
    if (this.deviceReportsStatus && isOutdated) {
      return this.movingPayload();
    }
    if (this.deviceReportsStatus || this.isEchoOfStart(position)) {
      this.rebase(position);
      return this.movingPayload();
    }
    return this.stop(position);
  }
  dispose() {
    this.clearTimers();
    this.motion = void 0;
  }
  /** Estimated position while moving, otherwise the last known position. */
  get position() {
    if (this.motion?.movement) {
      return estimatePosition(this.motion.movement, Date.now());
    }
    return this.lastPosition;
  }
  movingPayload() {
    if (!this.motion) {
      return {};
    }
    const payload2 = { motor_state: this.motion.direction, state: movingCoverState(this.motion.direction) };
    const position = this.position;
    if (this.motion.movement && position !== void 0) {
      payload2.position = position;
    }
    return payload2;
  }
  tick() {
    const movement = this.motion?.movement;
    if (!movement) {
      return;
    }
    this.publish(this.movingPayload());
    if (hasArrived(movement, Date.now())) {
      clearInterval(this.tickTimer);
      this.tickTimer = void 0;
      this.onArrival();
      this.scheduleStop(ARRIVAL_GRACE_MS);
    }
  }
  rebase(position) {
    if (!this.motion) {
      return;
    }
    if (this.motion.movement) {
      this.motion.movement = { ...this.motion.movement, startPosition: position, startedAt: Date.now() };
    } else {
      this.lastPosition = position;
    }
  }
  /**
   * The device only updates its position once the motor has stopped. A read before that, e.g. the one
   * on arrival, returns the position from before the movement.
   */
  isOutdated(position) {
    return this.motion !== void 0 && (position === this.motion.startPosition || position === this.lastReportedPosition);
  }
  isEchoOfStart(position) {
    if (!this.motion) {
      return false;
    }
    return position === this.motion.startPosition && Date.now() - this.motion.startedAt < START_ECHO_WINDOW_MS;
  }
  scheduleStop(delayMs) {
    this.stopTimer = setTimeout(() => this.publish(this.stop()), delayMs);
    this.stopTimer.unref();
  }
  clearTimers() {
    clearInterval(this.tickTimer);
    clearTimeout(this.stopTimer);
    this.tickTimer = void 0;
    this.stopTimer = void 0;
  }
};

// src/motion/travelTimeLearner.ts
var MIN_TRAVEL_TIME_MS = 2e3;
var MAX_TRAVEL_TIME_MS = 3e5;
function isPlausibleTravelTime(travelTimeMs) {
  return travelTimeMs >= MIN_TRAVEL_TIME_MS && travelTimeMs <= MAX_TRAVEL_TIME_MS;
}
function oppositeOf(direction) {
  return direction === "opening" ? "closing" : "opening";
}
var TravelTimeLearner = class {
  run;
  begin(direction, startPosition) {
    const startsAtEnd = startPosition === endPositionOf(oppositeOf(direction));
    this.run = startsAtEnd ? { direction, startPosition, startedAt: Date.now() } : void 0;
  }
  cancel() {
    this.run = void 0;
  }
  /** Handles a reported position; returns a measurement when it completes a full run. */
  complete(position) {
    const run = this.run;
    if (!run || position === run.startPosition) {
      return void 0;
    }
    this.run = void 0;
    const travelTimeMs = Date.now() - run.startedAt;
    if (position !== endPositionOf(run.direction) || !isPlausibleTravelTime(travelTimeMs)) {
      return void 0;
    }
    return { direction: run.direction, travelTimeMs };
  }
};

// src/extends/shutterCover.ts
var NS2 = "zhc:aqara_shutter_h2";
var e = exposes.presets;
var ea = exposes.access;
var MOTOR_STATES = ["opening", "closing", "stopped", "blocked"];
var DEFAULT_UPDATE_INTERVAL_S = 1;
var DEVICE_TRAVEL_TIME = "device_travel_time";
var LEARNED_TRAVEL_TIME = {
  opening: "learned_travel_time_open",
  closing: "learned_travel_time_close"
};
var motions = /* @__PURE__ */ new Map();
function motionOf(device) {
  let motion = motions.get(device.ieeeAddr);
  if (!motion) {
    motion = { tracker: new MotionTracker(() => readLiftPosition(device)), learner: new TravelTimeLearner() };
    motions.set(device.ieeeAddr, motion);
  }
  return motion;
}
function readLiftPosition(device) {
  device.getEndpoint(SHUTTER_ENDPOINT_ID)?.read("closuresWindowCovering", ["currentPositionLiftPercentage"]).catch((error) => logger2.warning(`Reading position of '${device.ieeeAddr}' failed: ${error.message}`, NS2));
}
function readDeviceTravelTime(device) {
  device.getEndpoint(SHUTTER_ENDPOINT_ID)?.read("manuSpecificLumi", [LUMI_ATTRIBUTE.travelTime], { manufacturerCode: MANUFACTURER_CODE }).catch((error) => logger2.warning(`Reading travel time of '${device.ieeeAddr}' failed: ${error.message}`, NS2));
}
function secondsToMs(value) {
  return Number(value) > 0 ? Number(value) * 1e3 : void 0;
}
function plausibleSecondsToMs(value) {
  const ms = secondsToMs(value);
  return ms !== void 0 && isPlausibleTravelTime(ms) ? ms : void 0;
}
function motionSettings(options2, state) {
  const deviceTime = plausibleSecondsToMs(state[DEVICE_TRAVEL_TIME]);
  const open = secondsToMs(options2.travel_time_open) ?? deviceTime ?? secondsToMs(state[LEARNED_TRAVEL_TIME.opening]);
  const close = secondsToMs(options2.travel_time_close) ?? deviceTime ?? secondsToMs(state[LEARNED_TRAVEL_TIME.closing]);
  return {
    travelTimeOpenMs: open ?? close,
    travelTimeCloseMs: close ?? open,
    updateIntervalMs: secondsToMs(options2.position_update_interval) ?? DEFAULT_UPDATE_INTERVAL_S * 1e3
  };
}
function knownPosition(state) {
  return typeof state.position === "number" ? state.position : void 0;
}
function toUserMotorState(status, options2) {
  if (!options2.invert_cover) return status;
  if (status === "opening") return "closing";
  if (status === "closing") return "opening";
  return status;
}
function learnedPayload(device, measurement) {
  const seconds = Math.round(measurement.travelTimeMs / 100) / 10;
  logger2.info(`Learned ${measurement.direction} travel time of '${device.ieeeAddr}': ${seconds} s`, NS2);
  return { [LEARNED_TRAVEL_TIME[measurement.direction]]: seconds };
}
function startMovement({ tracker, learner }, request, fromDevice = false) {
  const { direction, targetPosition, state, options: options2, publish } = request;
  const from = tracker.position ?? knownPosition(state);
  if (tracker.direction !== direction) {
    learner.begin(direction, from);
  }
  const settings = motionSettings(options2, state);
  return fromDevice ? tracker.startFromDevice(direction, targetPosition, from, settings, publish) : tracker.start(direction, targetPosition, from, settings, publish);
}
var coverPositionFromZigbee = {
  ...fz.cover_position_tilt,
  convert: (model, msg, publish, options2, meta) => {
    const result = fz.cover_position_tilt.convert(model, msg, publish, options2, meta);
    if (!result || result instanceof Promise || typeof result.position !== "number") {
      return result;
    }
    const { tracker, learner } = motionOf(meta.device);
    const measurement = learner.complete(result.position);
    const tracking = tracker.reportPosition(result.position);
    return { ...result, ...tracking, ...measurement && learnedPayload(meta.device, measurement) };
  }
};
var curtainStatusFromZigbee = {
  cluster: "manuSpecificLumi",
  type: ["attributeReport", "readResponse"],
  convert: (model, msg, publish, options2, meta) => {
    const raw = msg.data[LUMI_ATTRIBUTE.curtainStatus];
    const status = CURTAIN_STATUS_LOOKUP[raw];
    if (status === void 0) {
      return;
    }
    const motion = motionOf(meta.device);
    if (msg.type === "attributeReport") {
      motion.tracker.deviceReportsStatus = true;
    }
    const userStatus = toUserMotorState(status, options2);
    if (userStatus === "opening" || userStatus === "closing") {
      const request = { direction: userStatus, targetPosition: endPositionOf(userStatus), state: meta.state, options: options2, publish };
      return startMovement(motion, request, true);
    }
    if (userStatus === "blocked") {
      motion.learner.cancel();
    }
    return motion.tracker.stop(void 0, userStatus);
  }
};
var coverStateToZigbee = {
  ...tz.cover_state,
  convertSet: async (entity, key, value, meta) => {
    await tz.cover_state.convertSet?.(entity, key, value, meta);
    if (!meta.device) return;
    const motion = motionOf(meta.device);
    const command = String(value).toLowerCase();
    if (command === "stop") {
      motion.learner.cancel();
      return { state: motion.tracker.stop() };
    }
    const direction = command === "open" || command === "on" ? "opening" : "closing";
    const request = { direction, targetPosition: endPositionOf(direction), state: meta.state, options: meta.options, publish: meta.publish };
    return { state: startMovement(motion, request) };
  }
};
var coverPositionToZigbee = {
  ...tz.cover_position_tilt,
  key: ["position"],
  options: [exposes.options.invert_cover()],
  convertSet: async (entity, key, value, meta) => {
    await tz.cover_position_tilt.convertSet?.(entity, key, value, meta);
    if (!meta.device) return;
    const motion = motionOf(meta.device);
    const targetPosition = Number(value);
    const from = motion.tracker.position ?? knownPosition(meta.state);
    const direction = from === void 0 ? void 0 : directionTowards(from, targetPosition);
    if (!direction) return;
    return { state: startMovement(motion, { direction, targetPosition, state: meta.state, options: meta.options, publish: meta.publish }) };
  }
};
var automaticCalibration = lumi.toZigbee.lumi_curtain_automatic_calibration_ZNCLDJ01LM;
async function isCalibrated(device) {
  const result = await device.getEndpoint(SHUTTER_ENDPOINT_ID)?.read("manuSpecificLumi", [LUMI_ATTRIBUTE.curtainCalibrated], { manufacturerCode: MANUFACTURER_CODE });
  return !!(result?.curtainCalibrated ?? result?.[LUMI_ATTRIBUTE.curtainCalibrated]);
}
var automaticCalibrationToZigbee = {
  ...automaticCalibration,
  convertSet: async (entity, key, value, meta) => {
    const device = meta.device;
    const willCalibrate = device !== void 0 && !await isCalibrated(device);
    if (willCalibrate) {
      motionOf(device).learner.cancel();
      meta.publish({ [DEVICE_TRAVEL_TIME]: null, [LEARNED_TRAVEL_TIME.opening]: null, [LEARNED_TRAVEL_TIME.closing]: null });
    }
    const result = await automaticCalibration.convertSet(entity, key, value, meta);
    if (willCalibrate) {
      readDeviceTravelTime(device);
    }
    return result;
  }
};
var learnedTravelTimeExposes = Object.entries(LEARNED_TRAVEL_TIME).map(
  ([direction, property]) => e.numeric(property, ea.STATE).withUnit("s").withCategory("diagnostic").withDescription(`Travel time measured on the last full ${direction === "opening" ? "opening (0 \u2192 100)" : "closing (100 \u2192 0)"} run`)
);
var motionOptions = [
  e.numeric("travel_time_open", ea.SET).withValueMin(0).withValueMax(600).withValueStep(0.1).withUnit("s").withDescription("Fixed opening travel time; overrides the switch's and the learned value (empty or 0 = automatic)."),
  e.numeric("travel_time_close", ea.SET).withValueMin(0).withValueMax(600).withValueStep(0.1).withUnit("s").withDescription("Fixed closing travel time; overrides the switch's and the learned value (empty or 0 = automatic)."),
  e.numeric("position_update_interval", ea.SET).withValueMin(0.5).withValueMax(10).withValueStep(0.5).withUnit("s").withDescription(`How often the estimated position is published while moving (default ${DEFAULT_UPDATE_INTERVAL_S} s).`)
];
function shutterCover() {
  const base = m.windowCovering({ controls: ["lift"], coverInverted: true, configureReporting: true });
  const deviceTravelTime = lumi.modernExtend.lumiCurtainTraverseTime({
    name: DEVICE_TRAVEL_TIME,
    description: "Travel time stored in the switch, if it provides one"
  });
  const cover = {
    ...base,
    configure: [...base.configure ?? [], (device) => readDeviceTravelTime(device)],
    fromZigbee: [coverPositionFromZigbee, curtainStatusFromZigbee],
    toZigbee: [coverStateToZigbee, coverPositionToZigbee, automaticCalibrationToZigbee, lumi.toZigbee.lumi_curtain_limits_calibration],
    exposes: [
      ...base.exposes ?? [],
      e.enum("motor_state", ea.STATE, MOTOR_STATES).withDescription("Current movement of the shutter motor"),
      ...learnedTravelTimeExposes,
      e.enum("automatic_calibration", ea.SET, ["calibrate"]).withDescription("Calibrates the end positions like the Aqara app does (only while not calibrated). Learned travel times are reset.")
    ],
    options: motionOptions,
    onEvent: [
      (event) => {
        if (event.type === "stop") {
          motions.get(event.data.ieeeAddr)?.tracker.dispose();
          motions.delete(event.data.ieeeAddr);
        }
      }
    ],
    isModernExtend: true
  };
  return [cover, deviceTravelTime];
}

// src/extends/wirelessButtons.ts
import * as exposes2 from "zigbee-herdsman-converters/lib/exposes";
import * as lumi2 from "zigbee-herdsman-converters/lib/lumi";
import * as reporting from "zigbee-herdsman-converters/lib/reporting";
var e2 = exposes2.presets;
var PRESS_LOOKUP = {
  0: "hold",
  1: "single",
  2: "double",
  255: "release"
};
var NO_PERIODIC_REPORTS = 65535;
var buttonNames = Object.keys(WIRELESS_BUTTON_ENDPOINTS);
var ACTIONS = Object.values(PRESS_LOOKUP).flatMap((press) => buttonNames.map((button) => `${press}_${button}`));
function buttonNameOf(endpointId) {
  return buttonNames.find((name) => WIRELESS_BUTTON_ENDPOINTS[name] === endpointId);
}
var pressFromZigbee = {
  cluster: "genMultistateInput",
  // Only reports: reading `presentValue` returns the last press and must not trigger an action.
  type: ["attributeReport"],
  convert: (model, msg) => {
    const button = buttonNameOf(msg.endpoint.ID);
    const press = PRESS_LOOKUP[msg.data.presentValue];
    if (!button || !press) return;
    return { action: `${press}_${button}` };
  }
};
var configureButtons = async (device, coordinatorEndpoint) => {
  for (const button of buttonNames) {
    const endpoint = device.getEndpoint(WIRELESS_BUTTON_ENDPOINTS[button]);
    if (!endpoint) continue;
    await reporting.bind(endpoint, coordinatorEndpoint, ["manuSpecificLumi", "genMultistateInput"]);
    await endpoint.configureReporting("genMultistateInput", reporting.payload("presentValue", 0, NO_PERIODIC_REPORTS, 1));
    await endpoint.read("manuSpecificLumi", [LUMI_ATTRIBUTE.multiClick], { manufacturerCode: MANUFACTURER_CODE });
  }
};
function wirelessButtons() {
  const actions = {
    fromZigbee: [pressFromZigbee],
    exposes: [e2.action(ACTIONS)],
    configure: [configureButtons],
    isModernExtend: true
  };
  const multiClick = buttonNames.map(
    (button) => lumi2.modernExtend.lumiMultiClick({
      description: `Multi-click mode for the ${button.replaceAll("_", " ")} (enables double and hold)`,
      endpointName: button
    })
  );
  return [actions, ...multiClick];
}

// src/index.ts
var {
  addManuSpecificLumiCluster,
  lumiZigbeeOTA,
  lumiCurtainReverse,
  lumiCurtainCalibrated,
  lumiCurtainPosition,
  lumiLedIndicator,
  lumiFlipIndicatorLight
} = lumi3.modernExtend;
var definition = {
  zigbeeModel: ["lumi.switch.aeu003"],
  model: "DS-K02D/DS-K02E",
  vendor: "Aqara",
  description: "Shutter Switch H2 EU (custom converter)",
  // Zigbee2MQTT reconfigures the device whenever this changes; must differ from the built-in definition.
  version: "0.0.102",
  meta: {
    overrideHaDiscoveryPayload: (payload2) => {
      if (payload2.position_topic && payload2.set_position_topic) {
        payload2.device_class = "shutter";
      }
    }
  },
  extend: [
    addManuSpecificLumiCluster(),
    lumiZigbeeOTA(),
    m2.deviceEndpoints({
      endpoints: WIRELESS_BUTTON_ENDPOINTS,
      multiEndpointSkip: ["energy", "position", "state", "tilt", "motor_state"]
    }),
    ...shutterCover(),
    ...wirelessButtons(),
    m2.electricityMeter({ cluster: "metering", power: false, energy: { divisor: 1e3 } }),
    lumiCurtainReverse(),
    lumiCurtainCalibrated(),
    lumiCurtainPosition(),
    lumiLedIndicator(),
    lumiFlipIndicatorLight(),
    m2.identify(),
    attributeProbe()
  ]
};
var index_default = definition;
export {
  index_default as default
};
