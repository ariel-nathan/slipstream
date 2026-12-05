/**
 * Mouse steering (Settings → Controls → Mouse steering). With Pointer Lock
 * on the game canvas, sideways motion turns a virtual wheel v (-1..1) that
 * stays where you leave it: a mouse has no centre spring, so the HUD shows v
 * and a middle click recentres. Left button accelerates, right holds drift.
 *
 * Pointer Lock needs a user gesture: we ask when driving starts (usually a
 * click or key press) and on any left click while unlocked; the HUD says
 * "click to steer" until it's granted. Losing the lock while driving (Esc,
 * alt-tab) pauses the game, like Esc does without the mouse.
 */
import { mouseCurve } from "./steer.ts";

/** CSS px of sideways motion from centre to full lock at sensitivity 1×. */
const FULL_LOCK_PX = 500;
/** Recentre glide after a respawn, 1/s (full lock to centre in 0.125 s). */
const SNAP_RATE = 8;
/**
 * Some browsers also deliver the Esc that ended the lock: ignore Pause this
 * long after a lock loss, so it doesn't pause and resume in one press.
 */
const LOST_GRACE_MS = 400;

const LEFT = 0;
const MIDDLE = 1;
const RIGHT = 2;

export class MouseSteer {
	/** Settings: mouse steering on. */
	enabled = false;
	/** Settings: sensitivity multiplier (0.25..4). */
	sens = 1;
	/** Virtual wheel position, -1..1. */
	v = 0;
	accel = false;
	drift = false;
	/** The lock was lost while driving (pause the game). */
	onLockLost: () => void = () => {};

	private driving = false;
	private snapping = false;
	private lostAt = -1e9;

	constructor(private readonly target: HTMLElement) {
		document.addEventListener("pointerlockchange", () => {
			if (this.locked) {
				// Granted after driving stopped (a menu opened meanwhile).
				if (!this.driving || !this.enabled) document.exitPointerLock();
				return;
			}
			this.accel = false;
			this.drift = false;
			if (this.driving && this.enabled) {
				this.lostAt = performance.now();
				this.onLockLost();
			}
		});
		document.addEventListener("mousemove", (e) => {
			if (!this.locked) return;
			this.v = Math.max(
				-1,
				Math.min(1, this.v + (e.movementX * this.sens) / FULL_LOCK_PX),
			);
			this.snapping = false;
		});
		document.addEventListener("mousedown", (e) => {
			if (!this.locked) {
				if (e.button === LEFT) this.request();
				return;
			}
			e.preventDefault();
			if (e.button === LEFT) this.accel = true;
			else if (e.button === RIGHT) this.drift = true;
			else if (e.button === MIDDLE) this.recentre();
		});
		document.addEventListener("mouseup", (e) => {
			if (e.button === LEFT) this.accel = false;
			else if (e.button === RIGHT) this.drift = false;
		});
		document.addEventListener("contextmenu", (e) => {
			if (this.locked || (this.enabled && this.driving)) e.preventDefault();
		});
	}

	get locked(): boolean {
		return document.pointerLockElement === this.target;
	}

	/** A Pause key now is the Esc that just released the lock. */
	get justLost(): boolean {
		return performance.now() - this.lostAt < LOST_GRACE_MS;
	}

	setEnabled(on: boolean): void {
		this.enabled = on;
		if (!on) this.release();
		this.v = 0;
	}

	setDriving(on: boolean): void {
		this.driving = on;
		if (on) this.request();
		else this.release();
	}

	/** Centre now (middle click; race start and resume). */
	recentre(): void {
		this.v = 0;
		this.snapping = false;
	}

	/** Glide back to centre (after a respawn). */
	snap(): void {
		this.snapping = true;
	}

	/** Steer this frame (0 when off). */
	steer(dt: number): number {
		if (this.snapping) {
			const step = SNAP_RATE * dt;
			this.v = Math.abs(this.v) <= step ? 0 : this.v - Math.sign(this.v) * step;
			if (this.v === 0) this.snapping = false;
		}
		return this.enabled ? mouseCurve(this.v) : 0;
	}

	/** Ask for Pointer Lock; fails quietly without a recent user gesture. */
	request(): void {
		if (!this.enabled || !this.driving || this.locked) return;
		const ask = (raw: boolean) => {
			try {
				// Raw (unaccelerated) motion where supported: the same hand
				// movement always turns the wheel the same amount.
				const p: unknown = this.target.requestPointerLock(
					raw ? { unadjustedMovement: true } : undefined,
				);
				if (p instanceof Promise)
					p.catch((err: unknown) => {
						if (raw && (err as DOMException)?.name === "NotSupportedError")
							ask(false);
					});
			} catch {
				if (raw) ask(false);
			}
		};
		ask(true);
	}

	private release(): void {
		this.accel = false;
		this.drift = false;
		if (this.locked) document.exitPointerLock();
	}
}
