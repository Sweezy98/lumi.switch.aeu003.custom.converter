import {afterEach, describe, expect, it, vi} from "vitest";
import {prepareDefinition} from "zigbee-herdsman-converters";
import type {Definition, KeyValue, Tz} from "zigbee-herdsman-converters/lib/types";
import {shutterCover} from "../src/extends/shutterCover";
import definitionWithExtend from "../src/index";

const definition: Definition = prepareDefinition(definitionWithExtend);

function fakeEndpoint(id: number) {
    return {
        ID: id,
        deviceIeeeAddress: "0x54ef441000000001",
        command: vi.fn(async () => {}),
        read: vi.fn(async () => ({})),
        write: vi.fn(async () => {}),
    };
}

function fakeDevice() {
    const endpoints = [1, 2, 3, 4, 21].map(fakeEndpoint);
    return {
        ieeeAddr: `0x54ef44100000${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0")}`,
        endpoints,
        getEndpoint: (id: number) => endpoints.find((endpoint) => endpoint.ID === id),
    };
}

type FakeDevice = ReturnType<typeof fakeDevice>;

function enumValuesOf(name: string): string[] {
    const exposes = typeof definition.exposes === "function" ? definition.exposes(fakeDevice() as never, {}) : definition.exposes;
    const expose = exposes.find((candidate) => candidate.name === name);
    return (expose as {values?: string[]} | undefined)?.values ?? [];
}

function receive(device: FakeDevice, cluster: string, type: string, data: KeyValue, endpointId = 1, options: KeyValue = {}, state: KeyValue = {}) {
    const msg = {cluster, type, data, endpoint: device.getEndpoint(endpointId), device, linkquality: 100, groupID: 0, meta: {}};
    const meta = {device, state, deviceExposesChanged: () => {}};
    const publish = vi.fn();
    const result: KeyValue = {};
    for (const converter of definition.fromZigbee) {
        const types = Array.isArray(converter.type) ? converter.type : [converter.type];
        if (converter.cluster === cluster && types.includes(type)) {
            Object.assign(result, converter.convert(definition, msg as never, publish, options, meta as never) ?? {});
        }
    }
    return result;
}

function converterFor(key: string): Tz.Converter {
    const converter = definition.toZigbee.find((candidate) => candidate.key?.includes(key));
    if (!converter) throw new Error(`No converter for '${key}'`);
    return converter;
}

async function send(device: FakeDevice, key: string, value: unknown, options: KeyValue = {}, state: KeyValue = {}) {
    const endpoint = device.getEndpoint(1);
    const publish = vi.fn();
    const meta = {device, state, options, message: {[key]: value}, mapped: definition, endpoint_name: undefined, publish, deviceExposesChanged: () => {}};
    return {result: await converterFor(key).convertSet?.(endpoint as never, key, value, meta as never), endpoint, publish};
}

function startCalibration(readResult: KeyValue) {
    const device = fakeDevice();
    const endpoint = device.getEndpoint(1);
    if (endpoint) endpoint.read = vi.fn(async () => readResult);
    const publish = vi.fn();
    const meta = {device, state: {}, options: {}, message: {}, mapped: definition, endpoint_name: undefined, publish, deviceExposesChanged: () => {}};
    const done = converterFor("automatic_calibration").convertSet?.(endpoint as never, "automatic_calibration", "calibrate", meta as never);
    return {publish, done};
}

afterEach(() => vi.useRealTimers());

describe("exposes", () => {
    it("exposes a motor state that Home Assistant uses for opening/closing", () => {
        expect(enumValuesOf("motor_state")).toEqual(expect.arrayContaining(["opening", "closing", "stopped"]));
    });

    it("exposes all press types of both wireless buttons", () => {
        const actions = enumValuesOf("action");
        for (const press of ["single", "double", "hold", "release"]) {
            expect(actions).toContain(`${press}_top_wireless_button`);
            expect(actions).toContain(`${press}_bottom_wireless_button`);
        }
    });

    it("exposes the motion options", () => {
        const names = (definition.options ?? []).map((option) => option.name);
        expect(names).toEqual(expect.arrayContaining(["travel_time_open", "travel_time_close", "position_update_interval", "invert_cover"]));
    });

    it("exposes calibration and learned travel times", () => {
        expect(enumValuesOf("automatic_calibration")).toEqual(["calibrate"]);
        const exposes = typeof definition.exposes === "function" ? definition.exposes(fakeDevice() as never, {}) : definition.exposes;
        const names = exposes.map((expose) => expose.name);
        expect(names).toEqual(expect.arrayContaining(["learned_travel_time_open", "learned_travel_time_close"]));
    });
});

describe("fromZigbee", () => {
    it("maps the device position without inverting it", () => {
        expect(receive(fakeDevice(), "closuresWindowCovering", "attributeReport", {currentPositionLiftPercentage: 40})).toMatchObject({position: 40, state: "OPEN"});
    });

    it("maps a curtain status report to the motor state", () => {
        const device = fakeDevice();
        expect(receive(device, "manuSpecificLumi", "attributeReport", {1057: 1}, 1, {}, {position: 20})).toMatchObject({motor_state: "opening", state: "OPEN"});
        expect(receive(device, "manuSpecificLumi", "attributeReport", {1057: 2})).toMatchObject({motor_state: "stopped"});
    });

    it("maps wireless button presses", () => {
        const device = fakeDevice();
        expect(receive(device, "genMultistateInput", "attributeReport", {presentValue: 2}, 3).action).toBe("double_top_wireless_button");
        expect(receive(device, "genMultistateInput", "attributeReport", {presentValue: 0}, 4).action).toBe("hold_bottom_wireless_button");
        expect(receive(device, "genMultistateInput", "attributeReport", {presentValue: 255}, 4).action).toBe("release_bottom_wireless_button");
    });

    it("does not turn a read of the last press into an action", () => {
        expect(receive(fakeDevice(), "genMultistateInput", "readResponse", {presentValue: 1}, 3).action).toBeUndefined();
    });
});

describe("toZigbee", () => {
    it("reports opening right after an open command", async () => {
        const {result, endpoint} = await send(fakeDevice(), "state", "OPEN", {travel_time_open: 20}, {position: 0});
        expect(endpoint?.command).toHaveBeenCalledWith("closuresWindowCovering", "upOpen", {}, expect.anything());
        expect(result).toEqual({state: {motor_state: "opening", state: "OPEN", position: 0}});
    });

    it("does not jump to the target position", async () => {
        const {result} = await send(fakeDevice(), "position", 70, {travel_time_open: 20}, {position: 10});
        expect(result).toEqual({state: {motor_state: "opening", state: "OPEN", position: 10}});
    });

    it("moves the estimate towards the target and stops when the device reports", async () => {
        vi.useFakeTimers();
        const device = fakeDevice();
        await send(device, "position", 70, {travel_time_open: 20}, {position: 10});
        vi.advanceTimersByTime(6_000);
        expect(receive(device, "closuresWindowCovering", "attributeReport", {currentPositionLiftPercentage: 41})).toMatchObject({
            motor_state: "stopped",
            position: 41,
        });
    });

    it("uses a learned travel time when no option is set", async () => {
        const {result} = await send(fakeDevice(), "state", "CLOSE", {}, {position: 100, learned_travel_time_close: 25});
        expect(result).toEqual({state: {motor_state: "closing", state: "CLOSE", position: 100}});
    });
});

describe("travel time learning", () => {
    it("learns the travel time of a full run started from Zigbee2MQTT", async () => {
        vi.useFakeTimers();
        const device = fakeDevice();
        await send(device, "state", "OPEN", {}, {position: 0});
        vi.advanceTimersByTime(23_400);
        expect(receive(device, "closuresWindowCovering", "attributeReport", {currentPositionLiftPercentage: 100})).toMatchObject({
            motor_state: "stopped",
            position: 100,
            learned_travel_time_open: 23.4,
        });
    });

    it("does not learn from a run that was stopped", async () => {
        vi.useFakeTimers();
        const device = fakeDevice();
        await send(device, "state", "CLOSE", {}, {position: 100});
        vi.advanceTimersByTime(5_000);
        await send(device, "state", "STOP");
        expect(receive(device, "closuresWindowCovering", "attributeReport", {currentPositionLiftPercentage: 0})).not.toHaveProperty("learned_travel_time_close");
    });

    it("resets learned travel times when calibration runs", async () => {
        vi.useFakeTimers();
        const {publish} = startCalibration({curtainCalibrated: 0});
        await vi.advanceTimersByTimeAsync(0);
        expect(publish).toHaveBeenCalledWith({device_travel_time: null, learned_travel_time_open: null, learned_travel_time_close: null});
    });

    it("keeps learned travel times when the switch is already calibrated", async () => {
        const {publish, done} = startCalibration({curtainCalibrated: 1});
        await done;
        expect(publish).not.toHaveBeenCalled();
    });
});

describe("travel time source", () => {
    async function positionAfter(ms: number, options: KeyValue, state: KeyValue) {
        vi.useFakeTimers();
        const {publish} = await send(fakeDevice(), "state", "OPEN", options, {position: 0, ...state});
        vi.advanceTimersByTime(ms);
        return publish.mock.lastCall?.[0]?.position;
    }

    it("prefers the switch's travel time over the learned one", async () => {
        expect(await positionAfter(5_000, {}, {device_travel_time: 20, learned_travel_time_open: 40})).toBe(25);
    });

    it("falls back to the learned travel time when the switch's value is missing or implausible", async () => {
        expect(await positionAfter(5_000, {}, {learned_travel_time_open: 40})).toBe(13);
        expect(await positionAfter(5_000, {}, {device_travel_time: 1, learned_travel_time_open: 40})).toBe(13);
    });

    it("lets the option override the switch's travel time", async () => {
        expect(await positionAfter(5_000, {travel_time_open: 10}, {device_travel_time: 20})).toBe(50);
    });

    it("publishes the switch's travel time from attribute 0x0403", () => {
        expect(receive(fakeDevice(), "manuSpecificLumi", "readResponse", {1027: 24})).toMatchObject({device_travel_time: 24});
    });

    it("reads the switch's travel time during configure", async () => {
        const device = fakeDevice();
        // The travel time read is the last configure step of the cover extend.
        const readTravelTime = shutterCover()[0].configure?.at(-1);
        await readTravelTime?.(device as never, fakeEndpoint(1) as never, definition);
        expect(device.getEndpoint(1)?.read).toHaveBeenCalledWith("manuSpecificLumi", [0x0403], {manufacturerCode: 0x115f});
    });
});
