# Aqara Shutter Switch H2 EU – Zigbee2MQTT converter

External converter for the Aqara Shutter Switch H2 EU (`lumi.switch.aeu003`, DS-K02D/DS-K02E) on Zigbee2MQTT 2.x.

It runs only inside Zigbee2MQTT and leaves the switch firmware untouched. Removing it brings back the built-in definition.

## Features

| Feature | Status |
|---|---|
| Home Assistant shows **opening / closing** while the shutter moves | ✅ for movement started from Zigbee2MQTT/HA |
| **Position updates while moving** (estimated from travel time) | ✅ using the switch's own travel time, or one learned from a full run each way |
| Wireless buttons (right side): **single, double, hold, release** | ✅ (double/hold need multi-click mode) |
| No hourly ghost button presses ([#32059](https://github.com/Koenkk/zigbee2mqtt/issues/32059)) | ✅ |
| Movement started with the **physical shutter buttons** shows up as opening/closing | ❓ only if the device reports its motor status, see [Diagnostics](#diagnostics) |
| **Detach shutter buttons** from the relays, multi-press on shutter buttons | ❌ no known device setting yet, see [Diagnostics](#diagnostics) |
| Automatic calibration, limits calibration, reverse direction, calibrated flag, LED indicator, flip indicator, energy, identify, OTA | ✅ |

## Install

1. Copy [dist/lumi_switch_aeu003.mjs](dist/lumi_switch_aeu003.mjs) to the `external_converters/` folder next to Zigbee2MQTT's `configuration.yaml`. With the Home Assistant add-on that is usually `/config/zigbee2mqtt/external_converters/`.
2. Remove any other external converter for `lumi.switch.aeu003` from that folder.
3. Restart Zigbee2MQTT. The log shows `Loaded external converter 'lumi_switch_aeu003.mjs'`. The device is reconfigured automatically. If the button settings don't apply, click *Reconfigure* on the device page.
4. Check the `device_travel_time` sensor. If it shows no value, fully close the shutter, then fully open it once, then fully close it once, from Home Assistant or Zigbee2MQTT. This teaches the converter the travel times (see [Travel times](#travel-times)).

To uninstall, delete the file and restart Zigbee2MQTT.

## How it works

- **Movement state:** Home Assistant only shows a cover as opening or closing if Zigbee2MQTT exposes a `motor_state` (or `moving`) property. A property named `status` is ignored. This converter publishes `motor_state` = `opening` / `closing` / `stopped` / `blocked`. While the cover moves, `state` points towards the target, because Home Assistant otherwise shows a closed shutter that is opening as "closed".
- **Position while moving:** the switch only reports its position after the motor stops. The converter estimates the position from the travel time (see [Travel times](#travel-times)) and publishes it every `position_update_interval` until:
  - the device reports its real position, or
  - the estimate reaches the target. The converter then reads the real position, and stops tracking after 5 s if the device doesn't answer.
- **Wireless buttons:** `presentValue` on endpoints 3/4 maps 1 → `single`, 2 → `double`, 0 → `hold`, 255 → `release`. Periodic reporting is disabled (max interval `0xFFFF`), because otherwise the device replays the last press every hour.

Actions: `single_top_wireless_button`, `double_top_wireless_button`, `hold_top_wireless_button`, `release_top_wireless_button`, plus the same four for `bottom_wireless_button`.

## Travel times

The position estimate needs to know how long the shutter takes to open and to close. For each direction the first available source is used:

1. **Device option** `travel_time_open` / `travel_time_close`, if set.
2. **The switch's own travel time** (`device_travel_time`, Aqara attribute `0x0403`), if the switch has it and the value is between 2 and 300 s. It's read when the device is configured and again after `automatic_calibration`. It applies to both directions.
3. **Learned travel time** (`learned_travel_time_open` / `learned_travel_time_close`).

If a direction has none of these, the other direction's value is used. With no value at all there is no estimate, but opening/closing is still shown.

Whether the switch provides `0x0403`, and in what unit, is not confirmed. Other Aqara curtains use seconds. If `device_travel_time` exists but is clearly off, compare it with the learned values after one full run each way, and tell me. If it turns out to be in another unit, the converter needs a fix. Until then, set the device options to override it.

### Learning

- A run counts when it starts at one end (position 0 or 100) and the switch then reports the opposite end. The time from the command to that report is the travel time for that direction.
- Runs that are stopped or reversed, or that end anywhere other than the opposite end, are ignored. So are runs shorter than 2 s or longer than 300 s.
- The results are published as `learned_travel_time_open` / `learned_travel_time_close` (diagnostic sensors in Home Assistant). Zigbee2MQTT keeps them in its state file across restarts. Every new full run replaces the old value.
- Only runs Zigbee2MQTT can see are measured: ones started from Zigbee2MQTT/HA, or from the physical buttons if the switch reports its motor status (see [Diagnostics](#diagnostics)).

Device options (*Settings (specific)* tab):

| Option | Meaning |
|---|---|
| `travel_time_open` / `travel_time_close` | Optional fixed travel times in seconds. Override everything else; leave empty for automatic. |
| `position_update_interval` | How often the estimate is published while moving (default 1 s). |

## Calibration

- `automatic_calibration` → `calibrate` runs the Aqara calibration routine from zigbee-herdsman-converters. It drives the shutter to both end positions and stores them. It also clears the learned travel times and reads the switch's travel time again.
  - It only runs while the switch reports itself as **not** calibrated (`calibrated` = false). Otherwise Zigbee2MQTT logs `End positions already calibrated. Reset the calibration before proceeding.` and nothing happens.
  - The routine waits for the motor to report moving/stopped and has no timeout. If the shutter never moves, restart Zigbee2MQTT to end it.
- `limits_calibration` (MQTT only, `start` / `end` / `reset`) sets or resets the end positions manually. `reset` makes the switch uncalibrated, which allows `automatic_calibration` to run.

If `device_travel_time` stays empty after calibrating, do one full open and one full close run so the travel times are learned again.

## Diagnostics

Some behaviour can't be confirmed without access to a device. These checks are safe because they only read.

### 1. Does the switch report its motor status?

1. Enable debug logging in Zigbee2MQTT (*Settings → Logging → debug*).
2. Press a **physical** shutter button and let the shutter run for a few seconds.
3. Look in the log for `manuSpecificLumi` messages from endpoint 1 that contain attribute `1057` (`0x0421`).
   - **If they appear:** movement started from the physical buttons already shows up as opening/closing. Check that `1` means opening and `0` means closing; if they are swapped, the mapping in [src/constants.ts](src/constants.ts) needs changing.
   - **If they don't appear:** only movement started from Zigbee2MQTT/HA is tracked. Note any other messages the switch sends while moving (e.g. `haElectricalMeasurement`, attribute `1055`), because they could be used instead.

### 2. Is there a hidden "decoupled" setting for the shutter buttons?

Publish to `zigbee2mqtt/<device name>/set`:

```json
{"probe_lumi_attributes": {}}
```

The converter reads the usual Aqara settings ranges on endpoints 1 and 2. After roughly 30 s it logs a line like `Probe result for '0x…': {"1": {"0x0200": 1, …}, "2": {…}}`. Other Aqara switches use `0x0200` for decoupled mode. If it appears on endpoint 1 or 2, a `decoupled` option can be added.

You can probe a single range, e.g. `{"probe_lumi_attributes": {"endpoints": [2], "from": 512, "to": 527}}`.

## Differences from the community converters

- `status` is replaced by `motor_state`, which Home Assistant understands.
- Travel times are learned automatically instead of being typed in.
- Action names keep the `single_top_wireless_button` style used before Zigbee2MQTT 2.12.1 (newer built-in versions only send `button_3_single`).

## Development

```sh
npm ci
npm run check   # typecheck, tests, build → dist/lumi_switch_aeu003.mjs
```

| Path | Purpose |
|---|---|
| [src/index.ts](src/index.ts) | Device definition |
| [src/constants.ts](src/constants.ts) | Endpoints, attribute IDs, status lookup |
| [src/extends/shutterCover.ts](src/extends/shutterCover.ts) | Cover converters wired to the motion tracker |
| [src/extends/wirelessButtons.ts](src/extends/wirelessButtons.ts) | Button actions and reporting setup |
| [src/extends/attributeProbe.ts](src/extends/attributeProbe.ts) | Read-only attribute probe |
| [src/motion/](src/motion/) | Position estimate, movement tracker and travel time learner (no Zigbee dependencies) |

`zigbee-herdsman-converters` is a dev dependency only, pinned to the version Zigbee2MQTT 2.14.1 ships. At runtime the bundle uses the copy that comes with Zigbee2MQTT. `.npmrc` pins the public npm registry.

## Why not custom firmware?

The OTA image (`0.0.0_1626`, image type `0xCC09`) contains an encrypted payload plus extra blocks that are likely a signature. The switch therefore only accepts images built and signed by Aqara. Custom firmware would need a wired flash, which permanently replaces the Aqara firmware.
