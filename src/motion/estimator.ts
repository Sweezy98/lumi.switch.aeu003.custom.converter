// Positions follow the Zigbee2MQTT convention: 0 = closed, 100 = open.

export type Direction = "opening" | "closing";

export const OPEN_POSITION = 100;
export const CLOSED_POSITION = 0;

export interface Movement {
    direction: Direction;
    startPosition: number;
    targetPosition: number;
    startedAt: number;
    travelTimeMs: number;
}

export function endPositionOf(direction: Direction): number {
    return direction === "opening" ? OPEN_POSITION : CLOSED_POSITION;
}

export function directionTowards(from: number, to: number): Direction | undefined {
    if (to > from) return "opening";
    if (to < from) return "closing";
    return undefined;
}

export function estimatePosition(movement: Movement, now: number): number {
    const elapsedMs = Math.max(0, now - movement.startedAt);
    const travelled = (elapsedMs / movement.travelTimeMs) * (OPEN_POSITION - CLOSED_POSITION);

    const position =
        movement.direction === "opening"
            ? Math.min(movement.startPosition + travelled, movement.targetPosition)
            : Math.max(movement.startPosition - travelled, movement.targetPosition);

    return Math.round(position);
}

export function hasArrived(movement: Movement, now: number): boolean {
    return estimatePosition(movement, now) === movement.targetPosition;
}

/** Cover `state` for a resting cover, matching the stock fromZigbee converter. */
export function restingCoverState(position: number): "OPEN" | "CLOSE" {
    return position === CLOSED_POSITION ? "CLOSE" : "OPEN";
}

/**
 * Cover `state` while moving. Home Assistant's discovery template reports a cover at
 * position 0 with state CLOSE as "closed" even while it is opening (and vice versa),
 * so the state must point towards the movement target.
 */
export function movingCoverState(direction: Direction): "OPEN" | "CLOSE" {
    return direction === "opening" ? "OPEN" : "CLOSE";
}
