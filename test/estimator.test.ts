import {describe, expect, it} from "vitest";
import {directionTowards, estimatePosition, hasArrived, type Movement, movingCoverState, restingCoverState} from "../src/motion/estimator";

const opening: Movement = {direction: "opening", startPosition: 20, targetPosition: 100, startedAt: 0, travelTimeMs: 20_000};

describe("estimatePosition", () => {
    it("moves linearly with the travel time", () => {
        expect(estimatePosition(opening, 0)).toBe(20);
        expect(estimatePosition(opening, 5_000)).toBe(45);
        expect(estimatePosition(opening, 10_000)).toBe(70);
    });

    it("never passes the target", () => {
        expect(estimatePosition(opening, 60_000)).toBe(100);
        expect(estimatePosition({...opening, targetPosition: 50}, 60_000)).toBe(50);
    });

    it("moves down when closing", () => {
        const closing: Movement = {direction: "closing", startPosition: 80, targetPosition: 0, startedAt: 0, travelTimeMs: 40_000};
        expect(estimatePosition(closing, 10_000)).toBe(55);
        expect(estimatePosition(closing, 100_000)).toBe(0);
    });

    it("detects arrival", () => {
        expect(hasArrived(opening, 15_000)).toBe(false);
        expect(hasArrived(opening, 16_000)).toBe(true);
    });
});

describe("helpers", () => {
    it("derives the direction", () => {
        expect(directionTowards(10, 60)).toBe("opening");
        expect(directionTowards(60, 10)).toBe("closing");
        expect(directionTowards(60, 60)).toBeUndefined();
    });

    it("derives the cover state", () => {
        expect(restingCoverState(0)).toBe("CLOSE");
        expect(restingCoverState(1)).toBe("OPEN");
        expect(movingCoverState("opening")).toBe("OPEN");
        expect(movingCoverState("closing")).toBe("CLOSE");
    });
});
