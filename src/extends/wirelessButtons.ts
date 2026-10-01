import * as exposes from "zigbee-herdsman-converters/lib/exposes";
import * as lumi from "zigbee-herdsman-converters/lib/lumi";
import * as reporting from "zigbee-herdsman-converters/lib/reporting";
import type {Configure, Fz, ModernExtend} from "zigbee-herdsman-converters/lib/types";
import {LUMI_ATTRIBUTE, MANUFACTURER_CODE, WIRELESS_BUTTON_ENDPOINTS, type WirelessButtonName} from "../constants";

const e = exposes.presets;

const PRESS_LOOKUP: Record<number, string> = {
    0: "hold",
    1: "single",
    2: "double",
    255: "release",
};

// 0xFFFF disables periodic reporting. Presses are still sent by the device, but it no longer
// replays the last press every hour (https://github.com/Koenkk/zigbee2mqtt/issues/32059).
const NO_PERIODIC_REPORTS = 0xffff;

const buttonNames = Object.keys(WIRELESS_BUTTON_ENDPOINTS) as WirelessButtonName[];

export const ACTIONS = Object.values(PRESS_LOOKUP).flatMap((press) => buttonNames.map((button) => `${press}_${button}`));

function buttonNameOf(endpointId: number): WirelessButtonName | undefined {
    return buttonNames.find((name) => WIRELESS_BUTTON_ENDPOINTS[name] === endpointId);
}

export const pressFromZigbee: Fz.Converter<"genMultistateInput", undefined, ["attributeReport"]> = {
    cluster: "genMultistateInput",
    // Only reports: reading `presentValue` returns the last press and must not trigger an action.
    type: ["attributeReport"],
    convert: (model, msg) => {
        const button = buttonNameOf(msg.endpoint.ID);
        const press = PRESS_LOOKUP[msg.data.presentValue as number];
        if (!button || !press) return;
        return {action: `${press}_${button}`};
    },
};

const configureButtons: Configure = async (device, coordinatorEndpoint) => {
    for (const button of buttonNames) {
        const endpoint = device.getEndpoint(WIRELESS_BUTTON_ENDPOINTS[button]);
        if (!endpoint) continue;
        await reporting.bind(endpoint, coordinatorEndpoint, ["manuSpecificLumi", "genMultistateInput"]);
        await endpoint.configureReporting("genMultistateInput", reporting.payload("presentValue", 0, NO_PERIODIC_REPORTS, 1));
        await endpoint.read("manuSpecificLumi", [LUMI_ATTRIBUTE.multiClick], {manufacturerCode: MANUFACTURER_CODE});
    }
};

/** The two extra buttons on the right: single, double, hold and release (double/hold need multi-click mode). */
export function wirelessButtons(): ModernExtend[] {
    const actions: ModernExtend = {
        fromZigbee: [pressFromZigbee],
        exposes: [e.action(ACTIONS)],
        configure: [configureButtons],
        isModernExtend: true,
    };
    const multiClick = buttonNames.map((button) =>
        lumi.modernExtend.lumiMultiClick({
            description: `Multi-click mode for the ${button.replaceAll("_", " ")} (enables double and hold)`,
            endpointName: button,
        }),
    );
    return [actions, ...multiClick];
}
