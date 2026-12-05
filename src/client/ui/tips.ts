/**
 * Progressive disclosure: one-line tips that teach one thing at a time during
 * the player's first races. Each is shown once ever (ids persist with the
 * settings), and goes away by itself once it has been done or after a few
 * seconds. Anything the player already does on their own is learned silently.
 */
import type { Device } from "../input/index.ts";
import { h } from "./dom.ts";

export type TipId = "start" | "go" | "drift" | "boost" | "reset" | "item";
export const TIP_IDS: readonly TipId[] = [
	"start",
	"go",
	"drift",
	"boost",
	"reset",
	"item",
];

export interface TipFrame {
	/** Racing phase and the local player is driving (not finished). */
	racing: boolean;
	/** Countdown phase and the local player is driving. */
	countdown: boolean;
	/** Seconds left in the countdown. */
	countdownLeft: number;
	/** Launch result, on the frame it is judged at GO. */
	start: "perfect" | "good" | "stall" | null;
	/** Seconds since GO. */
	sinceGo: number;
	/** Player is holding accelerate. */
	accel: boolean;
	/** Player pressed reset. */
	reset: boolean;
	/** m/s */
	speed: number;
	drift: number;
	driftLevel: number;
	boosting: boolean;
	/** A sharp corner (drift-worthy) is just ahead. */
	sharpAhead: boolean;
	/** Seconds stuck (driving but barely moving forward). */
	stuck: number;
	/** Seconds going the wrong way. */
	wrongWay: number;
	/** Collision speed this frame (m/s). */
	bump: number;
	/** Seconds the player has held a ready item (0 when none). */
	itemHeld: number;
	/** The player used an item this frame. */
	itemUsed: boolean;
	device: Device;
	/** Auto-accelerate is on (keyboard / gamepad). */
	autoAccel: boolean;
	dt: number;
}

const LIFE = 6;
/** Minimum time on screen, even when done straight away (no flicker). */
const MIN_SHOW = 1.1;
/** Quiet gap between two tips. */
const GAP = 2.5;
const DONE_HOLD = 0.75;
/** Below this the kart can't drift (sim DRIFT_MIN_SPEED is 10 m/s). */
const DRIFT_SPEED = 12;

const kbd = (k: string) => h("kbd", "", k);

function content(id: TipId, d: Device): (Node | string)[] {
	switch (id) {
		case "start":
			return [
				"Press ",
				kbd(d === "gamepad" ? "RT" : "↑"),
				" just before GO for a rocket start — too early and you stall",
			];
		case "go":
			return ["Hold ", kbd(d === "gamepad" ? "RT" : "↑"), " to go"];
		case "drift":
			return [
				"Hold ",
				kbd(d === "gamepad" ? "RB" : d === "touch" ? "Drift" : "Space"),
				" while turning to drift",
			];
		case "boost":
			return ["Release to boost — longer drifts charge bigger boosts"];
		case "reset":
			return d === "touch"
				? ["Stuck? You'll be put back on the track in a moment"]
				: ["Press ", kbd(d === "gamepad" ? "Y" : "R"), " to reset"];
		case "item":
			return d === "touch"
				? ["Tap the item to use it — hold Brake as you tap to aim behind"]
				: [
						"Press ",
						kbd(d === "gamepad" ? "X" : "E"),
						" to use your item — hold ",
						kbd(d === "gamepad" ? "LT" : "↓"),
						" too to aim behind",
					];
	}
}

export class Tips {
	readonly el: HTMLDivElement;
	private text: HTMLSpanElement;
	/** Persist: called with the full seen list whenever it grows / resets. */
	onLearn: (seen: string[]) => void = () => {};

	private seen: Set<string>;
	private active: TipId | null = null;
	private age = 0;
	private doneAt = -1;
	private cooldown = 0;
	private clock = 0;
	private prevDrift = 0;
	private prevLevel = 0;
	private prevBump = 0;
	private bumps: number[] = [];
	/** The player has touched the throttle since GO this race. */
	private drove = false;
	private device: Device = "keyboard";

	constructor(seen: readonly string[]) {
		this.seen = new Set(seen);
		this.text = h("span", "tip-t");
		this.el = h(
			"div",
			{ class: "tip", role: "status", "aria-live": "polite" },
			h("span", "tip-i"),
			this.text,
		);
	}

	/** Forget everything shown (settings "Reset tips"). */
	resetSeen(seen: readonly string[] = []): void {
		this.seen = new Set(seen);
	}

	/** New race: drop anything on screen and the edge-detection memory. */
	reset(): void {
		this.hide(true);
		this.cooldown = 0;
		this.prevDrift = 0;
		this.prevLevel = 0;
		this.prevBump = 0;
		this.bumps = [];
		this.drove = false;
	}

	/** Show a tip right away (debug / screenshots); does not mark it seen. */
	force(id: TipId, device: Device = this.device): void {
		this.show(id, device, false);
	}

	update(f: TipFrame): void {
		this.clock += f.dt;
		this.cooldown = Math.max(0, this.cooldown - f.dt);
		this.device = f.device;
		const driftEnded = this.prevDrift !== 0 && f.drift === 0;
		const released =
			this.prevLevel > 0 && f.driftLevel === 0 && f.boosting && driftEnded;
		const fizzled = driftEnded && !released && this.prevLevel === 0;
		if (f.bump > 2 && this.prevBump <= 2) this.bumps.push(this.clock);
		this.bumps = this.bumps.filter((t) => this.clock - t < 5);
		this.prevDrift = f.drift;
		this.prevLevel = f.driftLevel;
		this.prevBump = f.bump;

		// Learned on their own: never teach it.
		const launched = f.start === "perfect" || f.start === "good";
		if (f.racing && f.accel) this.drove = true;
		if (launched && this.active !== "start") this.learn("start");
		if (f.racing) {
			if (f.accel && f.sinceGo < 1.5) this.learn("go");
			if (f.drift !== 0 && this.active !== "drift") this.learn("drift");
			if (released && this.active !== "boost") this.learn("boost");
			if (f.reset && this.active !== "reset") this.learn("reset");
			if (f.itemUsed && this.active !== "item") this.learn("item");
		}

		const a = this.active;
		if (a) {
			this.age += f.dt;
			if (this.doneAt >= 0) {
				// The tick stays a moment, and the tip stays readable at least MIN_SHOW.
				if (this.age - this.doneAt > DONE_HOLD && this.age > MIN_SHOW)
					this.hide();
				return;
			}
			if (a === "start") {
				// Lives through the countdown; a good launch ticks it off.
				if (launched) this.markDone();
				else if (!f.countdown) this.hide();
				return;
			}
			const done =
				(a === "go" && f.accel) ||
				(a === "drift" && f.drift !== 0) ||
				(a === "boost" && released) ||
				(a === "reset" && f.reset) ||
				(a === "item" && f.itemUsed);
			// No longer relevant, but not done by the player: just fade.
			const moot =
				a === "reset" &&
				this.age > 3 &&
				f.stuck === 0 &&
				f.wrongWay === 0 &&
				f.speed > 12;
			if (done) this.markDone();
			else if (this.age > LIFE || !f.racing || (moot && this.age > MIN_SHOW))
				this.hide();
			return;
		}
		const want = (id: TipId) => !this.seen.has(id);
		// Touch has no throttle control at the start, so no rocket starts.
		if (
			f.countdown &&
			want("start") &&
			f.device !== "touch" &&
			f.countdownLeft < 2.8 &&
			f.countdownLeft > 1.2
		) {
			this.show("start", f.device, true);
			return;
		}
		if (!f.racing || this.cooldown > 0) return;

		const pick: TipId | null =
			want("go") &&
			f.device !== "touch" &&
			!f.autoAccel &&
			f.sinceGo > 1.5 &&
			f.sinceGo < 30 &&
			!this.drove
				? "go"
				: want("reset") &&
						f.sinceGo > 4 &&
						((f.stuck > 1.2 && f.accel) ||
							f.wrongWay > 1.5 ||
							(this.bumps.length >= 3 && f.speed < 10))
					? "reset"
					: want("drift") &&
							f.sharpAhead &&
							f.accel &&
							f.speed > DRIFT_SPEED &&
							f.drift === 0
						? "drift"
						: want("boost") && ((f.drift !== 0 && f.driftLevel >= 1) || fizzled)
							? "boost"
							: want("item") && f.itemHeld > 1.5
								? "item"
								: null;
		if (pick) this.show(pick, f.device, true);
	}

	private learn(id: TipId) {
		if (this.seen.has(id)) return;
		this.seen.add(id);
		this.onLearn([...this.seen]);
	}

	private show(id: TipId, device: Device, persist: boolean) {
		if (persist) this.learn(id);
		this.active = id;
		this.age = 0;
		this.doneAt = -1;
		this.text.replaceChildren(...content(id, device));
		this.el.dataset.tip = id;
		this.el.classList.remove("done");
		this.el.classList.remove("on");
		// Restart the entrance transition.
		void this.el.offsetWidth;
		this.el.classList.add("on");
	}

	private markDone() {
		this.doneAt = this.age;
		this.el.classList.add("done");
	}

	private hide(instant = false) {
		if (this.active === null && !instant) return;
		this.active = null;
		this.cooldown = GAP;
		this.el.classList.remove("on");
		if (instant) this.el.classList.remove("done");
	}
}
