import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {TravelTimeLearner} from "../src/motion/travelTimeLearner";

describe("TravelTimeLearner", () => {
    let learner: TravelTimeLearner;

    beforeEach(() => {
        vi.useFakeTimers();
        learner = new TravelTimeLearner();
    });

    afterEach(() => vi.useRealTimers());

    it("measures a full opening run", () => {
        learner.begin("opening", 0);
        vi.advanceTimersByTime(23_400);
        expect(learner.complete(100)).toEqual({direction: "opening", travelTimeMs: 23_400});
    });

    it("measures a full closing run", () => {
        learner.begin("closing", 100);
        vi.advanceTimersByTime(21_000);
        expect(learner.complete(0)).toEqual({direction: "closing", travelTimeMs: 21_000});
    });

    it("ignores runs that do not start at an end", () => {
        learner.begin("opening", 30);
        vi.advanceTimersByTime(15_000);
        expect(learner.complete(100)).toBeUndefined();
    });

    it("ignores runs that stop before the end", () => {
        learner.begin("opening", 0);
        vi.advanceTimersByTime(10_000);
        expect(learner.complete(45)).toBeUndefined();
        vi.advanceTimersByTime(10_000);
        expect(learner.complete(100)).toBeUndefined();
    });

    it("keeps waiting when the start position is reported again", () => {
        learner.begin("closing", 100);
        vi.advanceTimersByTime(3_000);
        expect(learner.complete(100)).toBeUndefined();
        vi.advanceTimersByTime(17_000);
        expect(learner.complete(0)).toEqual({direction: "closing", travelTimeMs: 20_000});
    });

    it("discards cancelled and implausible runs", () => {
        learner.begin("opening", 0);
        learner.cancel();
        expect(learner.complete(100)).toBeUndefined();

        learner.begin("opening", 0);
        vi.advanceTimersByTime(500);
        expect(learner.complete(100)).toBeUndefined();
    });
});
