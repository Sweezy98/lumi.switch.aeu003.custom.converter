import {logger} from "zigbee-herdsman-converters/lib/logger";
import type {KeyValue, ModernExtend, Tz, Zh} from "zigbee-herdsman-converters/lib/types";
import {MANUFACTURER_CODE} from "../constants";

const NS = "zhc:aqara_shutter_h2:probe";

const DEFAULT_ENDPOINTS = [1, 2];
// Ranges in which Aqara keeps switch and curtain settings on other devices.
const DEFAULT_RANGES: [number, number][] = [
    [0x0200, 0x020f],
    [0x0280, 0x028f],
    [0x0300, 0x031f],
    [0x0400, 0x043f],
    [0x0500, 0x051f],
];
const ATTRIBUTES_PER_READ = 5;

interface ProbeRequest {
    endpoints: number[];
    attributeIds: number[];
}

function range(from: number, to: number): number[] {
    return Array.from({length: to - from + 1}, (_, index) => from + index);
}

function chunk<T>(items: T[], size: number): T[][] {
    return Array.from({length: Math.ceil(items.length / size)}, (_, index) => items.slice(index * size, (index + 1) * size));
}

function parseRequest(value: unknown): ProbeRequest {
    const request = typeof value === "object" && value !== null ? (value as KeyValue) : {};
    const ranges: [number, number][] = request.from !== undefined && request.to !== undefined ? [[Number(request.from), Number(request.to)]] : DEFAULT_RANGES;
    return {
        endpoints: Array.isArray(request.endpoints) ? request.endpoints.map(Number) : DEFAULT_ENDPOINTS,
        attributeIds: ranges.flatMap(([from, to]) => range(from, to)),
    };
}

function formatKey(key: string): string {
    const id = Number(key);
    return Number.isInteger(id) ? `0x${id.toString(16).padStart(4, "0")}` : key;
}

function formatValue(value: unknown): unknown {
    return Buffer.isBuffer(value) ? value.toString("hex") : value;
}

async function probeEndpoint(endpoint: Zh.Endpoint, attributeIds: number[]): Promise<KeyValue> {
    const found: KeyValue = {};
    for (const ids of chunk(attributeIds, ATTRIBUTES_PER_READ)) {
        try {
            const result = await endpoint.read("manuSpecificLumi", ids, {manufacturerCode: MANUFACTURER_CODE});
            for (const [key, value] of Object.entries(result)) {
                found[formatKey(key)] = formatValue(value);
            }
        } catch (error) {
            logger.debug(`Reading ${ids.join(",")} on endpoint ${endpoint.ID} failed: ${(error as Error).message}`, NS);
        }
    }
    return found;
}

const probeToZigbee: Tz.Converter = {
    key: ["probe_lumi_attributes"],
    convertSet: async (entity, key, value, meta) => {
        if (!meta.device) return;
        const request = parseRequest(value);
        logger.info(`Probing ${request.attributeIds.length} attributes on endpoints ${request.endpoints.join(", ")}...`, NS);

        const result: KeyValue = {};
        for (const endpointId of request.endpoints) {
            const endpoint = meta.device.getEndpoint(endpointId);
            if (endpoint) {
                result[endpointId] = await probeEndpoint(endpoint, request.attributeIds);
            }
        }
        logger.info(`Probe result for '${meta.device.ieeeAddr}': ${JSON.stringify(result)}`, NS);
    },
};

/**
 * Diagnostic, read-only: lists which Aqara-specific attributes the device supports.
 * Used to discover settings (e.g. a decoupled mode) that are not documented.
 */
export function attributeProbe(): ModernExtend {
    return {toZigbee: [probeToZigbee], isModernExtend: true};
}
