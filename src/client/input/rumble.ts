/**
 * Gamepad rumble through the Gamepad haptics API ("dual-rumble"), feature
 * detected and fail-silent. Every effect is a short one-shot pulse: a weaker
 * effect never cuts off a stronger one still playing, and nothing loops.
 */

const MAX_MS = 400;
const BUMP_GAP_MS = 500;

export class Rumble {
	enabled = true;
	private busyUntil = 0;
	private busyLevel = 0;
	private lastBump = -Infinity;

	/**
	 * `pad` returns the gamepad the player is using, or null. `touch` says
	 * the player is on the touch screen: the phone's own vibration motor
	 * stands in (navigator.vibrate; Android, not iOS Safari).
	 */
	constructor(
		private readonly pad: () => Gamepad | null,
		private readonly touch: () => boolean = () => false,
	) {}

	/** Magnitudes 0..1: strong = low-frequency motor, weak = high-frequency. */
	play(strong: number, weak: number, ms: number): void {
		if (!this.enabled) return;
		const now = performance.now();
		const level = Math.max(strong, weak);
		if (now < this.busyUntil && level < this.busyLevel) return;
		const duration = Math.min(MAX_MS, Math.max(16, ms));
		const pad = this.pad();
		if (!pad) {
			if (this.touch() && this.vibrate(level, duration)) {
				this.busyUntil = now + duration;
				this.busyLevel = level;
			}
			return;
		}
		try {
			const act = pad.vibrationActuator as GamepadHapticActuator | undefined;
			if (act && typeof act.playEffect === "function") {
				act
					.playEffect("dual-rumble", {
						startDelay: 0,
						duration,
						strongMagnitude: clamp01(strong),
						weakMagnitude: clamp01(weak),
					})
					.catch(() => {});
			} else {
				// Older Firefox: GamepadHapticActuator.pulse(value, ms).
				const legacy = (
					pad as Gamepad & {
						hapticActuators?: {
							pulse?: (v: number, ms: number) => Promise<boolean>;
						}[];
					}
				).hapticActuators?.[0];
				legacy?.pulse?.(clamp01(level), duration)?.catch(() => {});
			}
		} catch {
			return;
		}
		this.busyUntil = now + duration;
		this.busyLevel = level;
	}

	/**
	 * A phone motor has one strength: a pulse whose length follows the
	 * effect's strength, kept short (a long buzz feels like a notification).
	 */
	private vibrate(level: number, duration: number): boolean {
		if (!canVibrate()) return false;
		try {
			return navigator.vibrate(
				Math.round(Math.min(duration, 12 + 70 * clamp01(level))),
			);
		} catch {
			return false;
		}
	}

	/** Stop anything playing (pause, blur). */
	stop(): void {
		this.busyUntil = 0;
		if (this.touch() && canVibrate())
			try {
				navigator.vibrate(0);
			} catch {
				// Not allowed (no user activation yet): nothing is playing then.
			}
		try {
			const act = this.pad()?.vibrationActuator as
				| GamepadHapticActuator
				| undefined;
			act?.reset?.()?.catch(() => {});
		} catch {
			// Not supported: the pulse is short anyway.
		}
	}

	/** A drift tier was reached (1..3): a tiny tick on the light motor. */
	tier(level: number): void {
		this.play(0, 0.18 + 0.08 * level, 36 + 8 * level);
	}

	/** Drift released into a boost, tier 1..3. */
	boost(level: number): void {
		const t = (Math.min(3, Math.max(1, level)) - 1) / 2;
		this.play(0.2 + 0.5 * t, 0.4 + 0.35 * t, 90 + 90 * t);
	}

	/** A collision at `speed` m/s (from the hard-bump threshold up). */
	bump(speed: number, hard: number): void {
		const now = performance.now();
		if (now - this.lastBump < BUMP_GAP_MS) return;
		this.lastBump = now;
		const t = clamp01((speed - hard) / 10);
		this.play(0.35 + 0.55 * t, 0.15 + 0.3 * t, 70 + 90 * t);
	}

	/** Jumped the start: the engine bogs down. */
	stall(): void {
		this.play(0.55, 0.05, 260);
	}

	/** Rocket start. */
	perfectStart(): void {
		this.play(0.25, 0.6, 140);
	}

	finish(place: number): void {
		const podium = place <= 3;
		this.play(podium ? 0.55 : 0.3, podium ? 0.7 : 0.45, podium ? 320 : 200);
	}

	/** Feedback when the setting is switched on. */
	test(): void {
		this.play(0.3, 0.5, 120);
	}
}

function clamp01(v: number): number {
	return Math.min(1, Math.max(0, v));
}

/**
 * Chrome refuses vibrate() (and logs an error) until the page has had a tap;
 * a race can start from the keyboard, or straight from a ?debug link.
 */
function canVibrate(): boolean {
	return (
		typeof navigator.vibrate === "function" &&
		navigator.userActivation?.hasBeenActive !== false
	);
}
