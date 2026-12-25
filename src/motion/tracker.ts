import type {MotorState} from "../constants";
import {type Direction, estimatePosition, hasArrived, type Movement, movingCoverState, restingCoverState} from "./estimator";

export type Payload = Record<string, unknown>;
export type Publish = (payload: Payload) => void;

export interface MotionSettings {
    travelTimeOpenMs?: number;
    travelTimeCloseMs?: number;
    updateIntervalMs: number;
}

/** How long to wait for the device to confirm the stop after the estimate reached the target. */
export const ARRIVAL_GRACE_MS = 5_000;
/** Safety stop when the position cannot be estimated and the device never reports a stop. */
export const MAX_RUN_TIME_MS = 180_000;
/** A position report matching the start position this soon after starting is not a stop. */
export const START_ECHO_WINDOW_MS = 2_000;

interface ActiveMotion {
    direction: Direction;
    startedAt: number;
    startPosition?: number;
    movement?: Movement;
}

/**
 * Tracks one shutter's movement and estimates its position from the configured travel time,
 * because the device only reports its position once the motor has stopped.
 */
export class MotionTracker {
    /** Set once the device has been seen reporting its motor status on its own. */
    deviceReportsStatus = false;

    private motion?: ActiveMotion;
    private lastPosition?: number;
    /** Last position sent by the device itself, never an estimate. */
    private lastReportedPosition?: number;
    private publish: Publish = () => {};
    private tickTimer?: NodeJS.Timeout;
    private stopTimer?: NodeJS.Timeout;

    constructor(private readonly onArrival: () => void) {}

    get isMoving(): boolean {
        return this.motion !== undefined;
    }

    get direction(): Direction | undefined {
        return this.motion?.direction;
    }

    /** Starts (or restarts) a movement requested through Zigbee2MQTT. */
    start(direction: Direction, targetPosition: number, knownPosition: number | undefined, settings: MotionSettings, publish: Publish): Payload {
        this.publish = publish;
        const startPosition = this.position ?? knownPosition;
        const travelTimeMs = direction === "opening" ? settings.travelTimeOpenMs : settings.travelTimeCloseMs;
        const startedAt = Date.now();

        this.clearTimers();
        this.motion = {direction, startedAt, startPosition};

        if (startPosition !== undefined && travelTimeMs) {
            this.motion.movement = {direction, startPosition, targetPosition, startedAt, travelTimeMs};
            this.tickTimer = setInterval(() => this.tick(), settings.updateIntervalMs);
            this.tickTimer.unref();
        } else {
            this.scheduleStop(MAX_RUN_TIME_MS);
        }

        return this.movingPayload();
    }

    /** Handles a movement reported by the device, e.g. after a physical button press. */
    startFromDevice(direction: Direction, targetPosition: number, knownPosition: number | undefined, settings: MotionSettings, publish: Publish): Payload {
        if (this.direction === direction) {
            return this.movingPayload();
        }
        return this.start(direction, targetPosition, knownPosition, settings, publish);
    }

    stop(position?: number, motorState: Extract<MotorState, "stopped" | "blocked"> = "stopped"): Payload {
        const finalPosition = position ?? this.position;
        this.clearTimers();
        this.motion = undefined;
        this.lastPosition = finalPosition;

        if (finalPosition === undefined) {
            return {motor_state: motorState};
        }
        return {motor_state: motorState, position: finalPosition, state: restingCoverState(finalPosition)};
    }

    /** Handles a position reported by the device. */
    reportPosition(position: number): Payload | undefined {
        const isOutdated = this.isOutdated(position);
        this.lastReportedPosition = position;
        if (!this.motion) {
            this.lastPosition = position;
            return undefined;
        }
        if (this.deviceReportsStatus && isOutdated) {
            // Keep the estimate; the device reports the real position after "stopped".
            return this.movingPayload();
        }
        if (this.deviceReportsStatus || this.isEchoOfStart(position)) {
            this.rebase(position);
            return this.movingPayload();
        }
        return this.stop(position);
    }

    dispose(): void {
        this.clearTimers();
        this.motion = undefined;
    }

    /** Estimated position while moving, otherwise the last known position. */
    get position(): number | undefined {
        if (this.motion?.movement) {
            return estimatePosition(this.motion.movement, Date.now());
        }
        return this.lastPosition;
    }

    private movingPayload(): Payload {
        if (!this.motion) {
            return {};
        }
        const payload: Payload = {motor_state: this.motion.direction, state: movingCoverState(this.motion.direction)};
        const position = this.position;
        if (this.motion.movement && position !== undefined) {
            payload.position = position;
        }
        return payload;
    }

    private tick(): void {
        const movement = this.motion?.movement;
        if (!movement) {
            return;
        }
        this.publish(this.movingPayload());

        if (hasArrived(movement, Date.now())) {
            clearInterval(this.tickTimer);
            this.tickTimer = undefined;
            this.onArrival();
            this.scheduleStop(ARRIVAL_GRACE_MS);
        }
    }

    private rebase(position: number): void {
        if (!this.motion) {
            return;
        }
        if (this.motion.movement) {
            this.motion.movement = {...this.motion.movement, startPosition: position, startedAt: Date.now()};
        } else {
            this.lastPosition = position;
        }
    }

    /**
     * The device only updates its position once the motor has stopped. A read before that, e.g. the one
     * on arrival, returns the position from before the movement.
     */
    private isOutdated(position: number): boolean {
        return this.motion !== undefined && (position === this.motion.startPosition || position === this.lastReportedPosition);
    }

    private isEchoOfStart(position: number): boolean {
        if (!this.motion) {
            return false;
        }
        return position === this.motion.startPosition && Date.now() - this.motion.startedAt < START_ECHO_WINDOW_MS;
    }

    private scheduleStop(delayMs: number): void {
        this.stopTimer = setTimeout(() => this.publish(this.stop()), delayMs);
        this.stopTimer.unref();
    }

    private clearTimers(): void {
        clearInterval(this.tickTimer);
        clearTimeout(this.stopTimer);
        this.tickTimer = undefined;
        this.stopTimer = undefined;
    }
}
