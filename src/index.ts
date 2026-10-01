import * as lumi from "zigbee-herdsman-converters/lib/lumi";
import * as m from "zigbee-herdsman-converters/lib/modernExtend";
import type {DefinitionWithExtend} from "zigbee-herdsman-converters/lib/types";
import {WIRELESS_BUTTON_ENDPOINTS} from "./constants";
import {attributeProbe} from "./extends/attributeProbe";
import {shutterCover} from "./extends/shutterCover";
import {wirelessButtons} from "./extends/wirelessButtons";

const {
    addManuSpecificLumiCluster,
    lumiZigbeeOTA,
    lumiCurtainReverse,
    lumiCurtainCalibrated,
    lumiCurtainPosition,
    lumiLedIndicator,
    lumiFlipIndicatorLight,
} = lumi.modernExtend;

const definition: DefinitionWithExtend = {
    zigbeeModel: ["lumi.switch.aeu003"],
    model: "DS-K02D/DS-K02E",
    vendor: "Aqara",
    description: "Shutter Switch H2 EU (custom converter)",
    // Zigbee2MQTT reconfigures the device whenever this changes; must differ from the built-in definition.
    version: "0.0.102",
    meta: {
        overrideHaDiscoveryPayload: (payload) => {
            if (payload.position_topic && payload.set_position_topic) {
                payload.device_class = "shutter";
            }
        },
    },
    extend: [
        addManuSpecificLumiCluster(),
        lumiZigbeeOTA(),
        m.deviceEndpoints({
            endpoints: WIRELESS_BUTTON_ENDPOINTS,
            multiEndpointSkip: ["energy", "position", "state", "tilt", "motor_state"],
        }),
        ...shutterCover(),
        ...wirelessButtons(),
        m.electricityMeter({cluster: "metering", power: false, energy: {divisor: 1000}}),
        lumiCurtainReverse(),
        lumiCurtainCalibrated(),
        lumiCurtainPosition(),
        lumiLedIndicator(),
        lumiFlipIndicatorLight(),
        m.identify(),
        attributeProbe(),
    ],
};

export default definition;
