import {type Direction, endPositionOf} from "./estimator";

export const MIN_TRAVEL_TIME_MS = 2_000;
export const MAX_TRAVEL_TIME_MS = 300_000;

export function isPlausibleTravelTime(travelTimeMs: number): boolean {
    return travelTimeMs >= MIN_TRAVEL_TIME_MS && travelTimeMs <= MAX_TRAVEL_TIME_MS;
}

export interface TravelTimeMeasurement {
    direction: Direction;
    travelTimeMs: number;
}

interface Run {
    direction: Direction;
    startPosition: number;
    startedAt: number;
}

function oppositeOf(direction: Direction): Direction {
    return direction === "opening" ? "closing" : "opening";
}

/** Measures the travel time of runs that go from one end position to the other. */
export class TravelTimeLearner {
    private run?: Run;

    begin(direction: Direction, startPosition: number | undefined): void {
        const startsAtEnd = startPosition === endPositionOf(oppositeOf(direction));
        this.run = startsAtEnd ? {direction, startPosition, startedAt: Date.now()} : undefined;
    }

    cancel(): void {
        this.run = undefined;
    }

    /** Handles a reported position; returns a measurement when it completes a full run. */
    complete(position: number): TravelTimeMeasurement | undefined {
        const run = this.run;
        // The start position may be reported again while the motor is still running.
        if (!run || position === run.startPosition) {
            return undefined;
        }
        this.run = undefined;

        const travelTimeMs = Date.now() - run.startedAt;
        if (position !== endPositionOf(run.direction) || !isPlausibleTravelTime(travelTimeMs)) {
            return undefined;
        }
        return {direction: run.direction, travelTimeMs};
    }
}
