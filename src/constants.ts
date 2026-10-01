export const MANUFACTURER_CODE = 0x115f;

export const SHUTTER_ENDPOINT_ID = 1;

export const WIRELESS_BUTTON_ENDPOINTS = {
    top_wireless_button: 3,
    bottom_wireless_button: 4,
} as const;

export type WirelessButtonName = keyof typeof WIRELESS_BUTTON_ENDPOINTS;

// manuSpecificLumi (0xFCC0) attributes
export const LUMI_ATTRIBUTE = {
    multiClick: 0x0286,
    curtainCalibrated: 0x0402,
    travelTime: 0x0403,
    curtainPosition: 0x041f,
    curtainStatus: 0x0421,
} as const;

// Values of LUMI_ATTRIBUTE.curtainStatus, as used by other Aqara curtain devices.
export const CURTAIN_STATUS_LOOKUP: Record<number, MotorState> = {
    0: "closing",
    1: "opening",
    2: "stopped",
    3: "blocked",
};

export type MotorState = "opening" | "closing" | "stopped" | "blocked";
