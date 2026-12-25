import {afterEach, beforeEach, describe, expect, it, type Mock, vi} from "vitest";
import {ARRIVAL_GRACE_MS, MAX_RUN_TIME_MS, type MotionSettings, MotionTracker, type Publish} from "../src/motion/tracker";

const settings: MotionSettings = {travelTimeOpenMs: 20_000, travelTimeCloseMs: 20_000, updateIntervalMs: 1_000};

describe("MotionTracker", () => {
    let onArrival: Mock<() => void>;
    let publish: Mock<Publish>;
    let tracker: MotionTracker;

    beforeEach(() => {
        vi.useFakeTimers();
        onArrival = vi.fn<() => void>();
        publish = vi.fn<Publish>();
        tracker = new MotionTracker(onArrival);
    });

    afterEach(() => {
        tracker.dispose();
        vi.useRealTimers();
    });

    it("reports the movement immediately", () => {
        expect(tracker.start("opening", 100, 0, settings, publish)).toEqual({motor_state: "opening", state: "OPEN", position: 0});
    });

    it("publishes the estimated position while moving", () => {
        tracker.start("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(5_000);
        expect(publish).toHaveBeenLastCalledWith({motor_state: "opening", state: "OPEN", position: 25});
    });

    it("asks for the real position on arrival and stops after the grace period", () => {
        tracker.start("closing", 0, 50, settings, publish);
        vi.advanceTimersByTime(10_000);
        expect(onArrival).toHaveBeenCalledOnce();
        expect(tracker.isMoving).toBe(true);

        vi.advanceTimersByTime(ARRIVAL_GRACE_MS);
        expect(tracker.isMoving).toBe(false);
        expect(publish).toHaveBeenLastCalledWith({motor_state: "stopped", position: 0, state: "CLOSE"});
    });

    it("stops at the reported position when the device has no status reports", () => {
        tracker.start("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(8_000);
        expect(tracker.reportPosition(37)).toEqual({motor_state: "stopped", position: 37, state: "OPEN"});
        expect(tracker.isMoving).toBe(false);
    });

    it("ignores an echo of the start position right after starting", () => {
        tracker.start("opening", 100, 30, settings, publish);
        vi.advanceTimersByTime(500);
        expect(tracker.reportPosition(30)).toMatchObject({motor_state: "opening"});
        expect(tracker.isMoving).toBe(true);
    });

    it("only re-bases the estimate when the device reports its status", () => {
        tracker.deviceReportsStatus = true;
        tracker.start("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(5_000);
        expect(tracker.reportPosition(10)).toEqual({motor_state: "opening", state: "OPEN", position: 10});

        vi.advanceTimersByTime(2_000);
        expect(tracker.position).toBe(20);
    });

    it("stops at the estimated position on a stop command", () => {
        tracker.start("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(10_000);
        expect(tracker.stop()).toEqual({motor_state: "stopped", position: 50, state: "OPEN"});
    });

    it("reverses from the current estimate", () => {
        tracker.start("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(10_000);
        expect(tracker.start("closing", 0, 0, settings, publish)).toEqual({motor_state: "closing", state: "CLOSE", position: 50});
    });

    it("keeps a running movement when the device confirms the same direction", () => {
        tracker.start("opening", 60, 0, settings, publish);
        vi.advanceTimersByTime(4_000);
        tracker.startFromDevice("opening", 100, 0, settings, publish);
        vi.advanceTimersByTime(20_000);
        expect(tracker.position).toBe(60);
    });

    it("reports movement without a position when no travel time is set", () => {
        expect(tracker.start("opening", 100, 0, {updateIntervalMs: 1_000}, publish)).toEqual({motor_state: "opening", state: "OPEN"});
        vi.advanceTimersByTime(MAX_RUN_TIME_MS);
        expect(publish).toHaveBeenLastCalledWith({motor_state: "stopped"});
    });

    // Replays a real run: the position read on arrival is answered with the value from before the
    // movement, 0.64 s before the switch reports "stopped" and 1.5 s before it reports the real position.
    it.each([
        {direction: "closing", from: 100, to: 0, state: "CLOSE"},
        {direction: "opening", from: 0, to: 100, state: "OPEN"},
    ] as const)("ignores the outdated position read on arrival while $direction", ({direction, from, to, state}) => {
        const slow: MotionSettings = {travelTimeOpenMs: 39_000, travelTimeCloseMs: 39_000, updateIntervalMs: 1_000};
        tracker.reportPosition(from);
        tracker.deviceReportsStatus = true;
        tracker.start(direction, to, from, slow, publish);
        vi.advanceTimersByTime(39_000);
        expect(onArrival).toHaveBeenCalledOnce();

        vi.advanceTimersByTime(51);
        expect(tracker.reportPosition(from)).toEqual({motor_state: direction, state, position: to});
        vi.advanceTimersByTime(641);
        expect(tracker.stop()).toEqual({motor_state: "stopped", state, position: to});
    });

    it("ignores the outdated position after a reversal", () => {
        tracker.reportPosition(100);
        tracker.deviceReportsStatus = true;
        tracker.start("closing", 0, 100, settings, publish);
        vi.advanceTimersByTime(12_000);
        tracker.start("opening", 80, undefined, settings, publish);
        vi.advanceTimersByTime(8_000);
        expect(tracker.reportPosition(100)).toMatchObject({position: 80});
        expect(tracker.stop()).toMatchObject({position: 80});
    });
});
