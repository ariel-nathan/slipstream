/**
 * Unified input: keyboard, gamepad (standard mapping) and touch produce one
 * sim Input per frame, plus edge-triggered menu actions for UI navigation.
 */
import { Button, type Input } from "../../sim/index.ts";
import type { KeyboardSteer, TouchSteer } from "../ui/settings.ts";
import {
	type Bindings,
	bindableKey,
	bindablePad,
	defaultBindings,
	GP,
	PAUSE_KEY,
	PAUSE_PAD,
	type Resolved,
	resolve,
} from "./bindings.ts";
import { padFamily, setPadFamily } from "./glyphs.ts";
import { MouseSteer } from "./mouse.ts";
import { keyboardCap, smoothSteer } from "./steer.ts";
import { TouchControls } from "./touch.ts";

export type Device = "keyboard" | "gamepad" | "touch";
export type MenuAction =
	| "up"
	| "down"
	| "left"
	| "right"
	| "confirm"
	| "back"
	| "pause"
	/** Gamepad X / Y / LB / RB in menus (screen-specific shortcuts). */
	| "faceX"
	| "faceY"
	| "shoulderL"
	| "shoulderR";

/** Classic digital steer ramps: seconds to full lock, return and reversal. */
const KB_RAMP = 1 / 0.16;
const KB_RETURN = 1 / 0.1;
const KB_REVERSE = 1 / 0.07;
/**
 * Stick steering: an axial deadzone (only x steers), an outer deadzone so
 * worn or generic sticks still reach full lock (exactly +-127), and a curve
 * that blends linear and quadratic: precise near centre without a dead spot,
 * and still a smooth, continuous range for shaping the drift arc.
 */
const PAD_DEADZONE = 0.12;
const PAD_OUTER = 0.94;
const PAD_LINEAR = 0.45;
const PAD_SMOOTH = 0.03;
/** Analog triggers (LT / RT) count as held above ON and release below OFF. */
const TRIGGER_ON = 0.15;
const TRIGGER_OFF = 0.08;
const RESET_HOLD_MS = 120;
/** A tap on the touch item slot holds Item this long (one sim edge). */
const ITEM_HOLD_MS = 120;
/** A rebind waiting for input gives up after this long. */
const CAPTURE_MS = 8000;

const STEER_LEFT = ["ArrowLeft", "KeyA"];
const STEER_RIGHT = ["ArrowRight", "KeyD"];

const KEY_ACTIONS: Record<string, MenuAction> = {
	ArrowUp: "up",
	ArrowDown: "down",
	ArrowLeft: "left",
	ArrowRight: "right",
	KeyW: "up",
	KeyS: "down",
	KeyA: "left",
	KeyD: "right",
	Enter: "confirm",
	NumpadEnter: "confirm",
	Space: "confirm",
	[PAUSE_KEY]: "pause",
	Backspace: "back",
};

/** Stick x (-1..1) to steer (-1..1): see PAD_DEADZONE. */
export function stickCurve(x: number): number {
	const m = Math.min(
		1,
		Math.max(0, (Math.abs(x) - PAD_DEADZONE) / (PAD_OUTER - PAD_DEADZONE)),
	);
	return Math.sign(x) * (PAD_LINEAR * m + (1 - PAD_LINEAR) * m * m);
}

interface Capture {
	kind: "key" | "pad";
	done: (value: string | number | null) => void;
	until: number;
}

function approach(v: number, target: number, rate: number, dt: number) {
	const d = target - v;
	const step = rate * dt;
	return Math.abs(d) <= step ? target : v + Math.sign(d) * step;
}

function isTextField(t: EventTarget | null): boolean {
	return (
		t instanceof HTMLInputElement && (t.type === "text" || t.type === "search")
	);
}

export class Controls {
	device: Device = "keyboard";
	autoAccel = false;
	/**
	 * Race countdown: automatic throttle (touch, auto-accelerate) stays off so
	 * it doesn't jump the start and stall; an explicit Accel still counts.
	 */
	countdown = false;
	/**
	 * Called for edge-triggered menu/UI actions (`key`: the keyboard key's
	 * code, for keyboard actions).
	 */
	onAction: (a: MenuAction, device: Device, key?: string) => void = () => {};
	onDeviceChange: (d: Device) => void = () => {};
	readonly touch: TouchControls;
	readonly mouse: MouseSteer;

	private driving = false;
	private kbMode: KeyboardSteer = "smooth";
	/** The local kart, fed each frame (setKartState): smooth keys' speed limit. */
	private speedFrac = 0;
	private drifting = false;
	private keys = new Set<string>();
	private kbSteer = 0;
	private padSteer = 0;
	private touchSteer = 0;
	private resetUntil = 0;
	private itemUntil = 0;
	private surgeHeld = false;
	/** Pad buttons held this frame and the last (reused: no per-frame garbage). */
	private held: boolean[] = [];
	private prevPad: boolean[] = [];
	/** Index of the gamepad polled last frame (-1: none). */
	private polledPad = -1;
	private navRepeat = { dir: "", next: 0 };
	private padIndex = -1;
	private padId = "";
	private bound: Resolved = resolve(defaultBindings());
	private capturing: Capture | null = null;
	/** The keyup of a key consumed by a rebind (Space would click the button). */
	private swallowUp = "";
	private readonly out: Input = { steer: 0, buttons: 0 };

	/** `lockTarget`: where mouse steering locks the pointer (the game canvas). */
	constructor(uiRoot: HTMLElement, lockTarget: HTMLElement) {
		this.touch = new TouchControls(uiRoot);
		this.touch.onPause = () => this.onAction("pause", "touch");
		this.mouse = new MouseSteer(lockTarget);

		window.addEventListener("keydown", (e) => {
			if (this.capturing) {
				this.captureKey(e);
				return;
			}
			if (isTextField(e.target)) {
				if (e.code === "Escape" || e.code === "Enter") {
					(e.target as HTMLInputElement).blur();
					e.preventDefault();
				}
				return;
			}
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (e.code === PAUSE_KEY && this.mouse.justLost) return;
			this.setDevice("keyboard");
			this.keys.add(e.code);
			if (this.bound.key.reset.includes(e.code) && !e.repeat)
				this.resetUntil = performance.now() + RESET_HOLD_MS;
			// A bound Pause key pauses while driving; in menus the menu keys win.
			const menu = KEY_ACTIONS[e.code];
			const pauseKey = this.bound.key.pause.includes(e.code);
			const a = pauseKey && (this.driving || !menu) ? "pause" : menu;
			if (a) {
				// Never let arrows/space scroll or double-activate buttons.
				if (e.code !== "Enter" && e.code !== "Space") e.preventDefault();
				if (
					!e.repeat ||
					a === "up" ||
					a === "down" ||
					a === "left" ||
					a === "right"
				)
					this.onAction(a, "keyboard", e.code);
			}
			if (e.code === "Tab") this.setDevice("keyboard");
		});
		window.addEventListener("keyup", (e) => {
			this.keys.delete(e.code);
			if (e.code === this.swallowUp) {
				this.swallowUp = "";
				e.preventDefault();
			}
		});
		window.addEventListener("blur", () => {
			this.keys.clear();
			this.touch.clear();
		});
		window.addEventListener(
			"pointerdown",
			(e) => {
				if (e.pointerType === "touch" || e.pointerType === "pen")
					this.setDevice("touch");
				else if (this.device === "touch") this.setDevice("keyboard");
			},
			{ capture: true },
		);
		window.addEventListener("gamepadconnected", (e) => {
			this.padIndex = e.gamepad.index;
		});
		window.addEventListener("gamepaddisconnected", (e) => {
			if (e.gamepad.index === this.padIndex) this.padIndex = -1;
			// The pad driving the kart is gone (battery, cable): pause rather
			// than let the kart coast on, and forget its held buttons.
			if (e.gamepad.index !== this.polledPad) return;
			this.polledPad = -1;
			this.prevPad.fill(false);
			this.padSteer = 0;
			if (this.driving && this.device === "gamepad")
				this.onAction("pause", "gamepad");
		});
	}

	setTouchMode(mode: TouchSteer) {
		this.touch.setMode(mode);
	}

	/** Keyboard and d-pad steering feel (Settings → Controls). */
	setKeyboardSteer(mode: KeyboardSteer) {
		this.kbMode = mode;
	}

	/**
	 * The local kart this frame: forward speed / VMAX and whether it drifts.
	 * `respawned` glides mouse steering back to centre.
	 */
	setKartState(speedFrac: number, drifting: boolean, respawned = false) {
		this.speedFrac = speedFrac;
		this.drifting = drifting;
		if (respawned) this.mouse.snap();
	}

	/** Use these bindings (call again after changing them in place). */
	setBindings(b: Bindings) {
		this.bound = resolve(b);
	}

	/**
	 * Wait for the next key (kind "key") or gamepad button ("pad") to bind.
	 * `done` gets it, or null if cancelled (Esc, Start, timeout, or a newer
	 * capture). Menu actions are suspended meanwhile.
	 */
	capture(kind: "key" | "pad", done: (value: string | number | null) => void) {
		this.cancelCapture();
		this.capturing = { kind, done, until: performance.now() + CAPTURE_MS };
	}

	cancelCapture() {
		this.endCapture(null);
	}

	private endCapture(value: string | number | null) {
		const c = this.capturing;
		if (!c) return;
		this.capturing = null;
		c.done(value);
	}

	private captureKey(e: KeyboardEvent) {
		e.preventDefault();
		e.stopPropagation();
		if (e.repeat) return;
		if (e.code === PAUSE_KEY) this.endCapture(null);
		else if (this.capturing?.kind === "key" && bindableKey(e.code)) {
			this.setDevice("keyboard");
			this.swallowUp = e.code;
			this.endCapture(e.code);
		}
	}

	/** Show on-screen controls (only while driving on a touch device). */
	setDriving(on: boolean) {
		this.driving = on;
		this.touch.setVisible(on && this.device === "touch");
		this.mouse.setDriving(on);
	}

	/** Clear ramps and latched state (e.g. when a race starts). */
	reset() {
		this.kbSteer = 0;
		this.padSteer = 0;
		this.touchSteer = 0;
		this.resetUntil = 0;
		this.itemUntil = 0;
		this.surgeHeld = false;
		this.speedFrac = 0;
		this.drifting = false;
		this.mouse.recentre();
	}

	/** Use the held item (touch: a tap on the HUD item slot). */
	pressItem() {
		this.itemUntil = performance.now() + ITEM_HOLD_MS;
	}

	/** Surge held down (touch: the HUD surge meter is the button). */
	setSurge(held: boolean) {
		this.surgeHeld = held;
	}

	private setDevice(d: Device) {
		if (d === this.device) return;
		this.device = d;
		this.touch.setVisible(this.driving && d === "touch");
		document.documentElement.dataset.device = d;
		this.onDeviceChange(d);
	}

	private down(codes: readonly string[]): boolean {
		for (const c of codes) if (this.keys.has(c)) return true;
		return false;
	}

	/** The gamepad in use (last connected, else the first one present). */
	pad(): Gamepad | null {
		const pads = navigator.getGamepads?.() ?? [];
		const preferred = this.padIndex >= 0 ? pads[this.padIndex] : null;
		if (preferred?.connected) return preferred;
		for (const p of pads) if (p?.connected) return p;
		return null;
	}

	/**
	 * Which buttons are held. Analog triggers use hysteresis, so a resting or
	 * half-pulled trigger never chatters (Drift bound to a trigger included).
	 */
	private padHeld(pad: Gamepad): boolean[] {
		const held = this.held;
		const n = pad.buttons.length;
		held.length = n;
		for (let i = 0; i < n; i++) {
			const bt = pad.buttons[i] as GamepadButton;
			held[i] =
				i === GP.LT || i === GP.RT
					? bt.value > (this.prevPad[i] ? TRIGGER_OFF : TRIGGER_ON) ||
						(bt.pressed && bt.value === 0)
					: bt.pressed;
		}
		return held;
	}

	private anyHeld(buttons: readonly number[]): boolean {
		for (const i of buttons) if (this.held[i] === true) return true;
		return false;
	}

	private edge(i: number): boolean {
		return this.held[i] === true && this.prevPad[i] !== true;
	}

	/** Sample every device. Call once per frame; returns a reused object. */
	poll(dt: number): Input {
		const now = performance.now();
		const bound = this.bound;
		let buttons = 0;
		let accelHeld = false;
		let brakeHeld = false;
		let steer = 0;
		if (this.capturing && now > this.capturing.until) this.cancelCapture();

		// Keyboard
		const kl = this.down(STEER_LEFT);
		const kr = this.down(STEER_RIGHT);
		const kTarget = (kr ? 1 : 0) - (kl ? 1 : 0);
		this.kbSteer = this.keyRamp(this.kbSteer, kTarget, dt);
		steer += this.kbSteer;
		if (this.down(bound.key.accel)) accelHeld = true;
		if (this.down(bound.key.brake)) brakeHeld = true;
		if (this.down(bound.key.drift)) buttons |= Button.Drift;
		if (this.down(bound.key.item) || now < this.itemUntil)
			buttons |= Button.Item;
		if (this.down(bound.key.surge) || this.surgeHeld) buttons |= Button.Surge;
		if (this.down(bound.key.reset) || now < this.resetUntil)
			buttons |= Button.Reset;

		// Gamepad
		const pad = this.pad();
		let padAccel = false;
		this.polledPad = pad ? pad.index : -1;
		if (pad) {
			if (pad.id !== this.padId) {
				this.padId = pad.id;
				setPadFamily(padFamily(pad.id));
			}
			const held = this.padHeld(pad);
			const x = pad.axes[0] ?? 0;
			const y = pad.axes[1] ?? 0;
			const dl = held[GP.Left] === true;
			const dr = held[GP.Right] === true;
			if (dl !== dr) {
				// D-pad steers like the keyboard (same ramps).
				this.padSteer = this.keyRamp(this.padSteer, dr ? 1 : -1, dt);
			} else {
				const target = stickCurve(x);
				const k = 1 - Math.exp(-dt / PAD_SMOOTH);
				this.padSteer += (target - this.padSteer) * k;
				if (Math.abs(target - this.padSteer) < 0.004) this.padSteer = target;
			}
			steer += this.padSteer;
			padAccel = this.anyHeld(bound.pad.accel);
			if (padAccel) accelHeld = true;
			if (this.anyHeld(bound.pad.brake)) brakeHeld = true;
			if (this.anyHeld(bound.pad.drift)) buttons |= Button.Drift;
			if (this.anyHeld(bound.pad.item)) buttons |= Button.Item;
			if (this.anyHeld(bound.pad.surge)) buttons |= Button.Surge;
			if (this.anyHeld(bound.pad.reset)) buttons |= Button.Reset;

			let anyActive = Math.abs(x) > 0.4 || Math.abs(y) > 0.5;
			for (const bt of pad.buttons)
				if (bt.pressed || bt.value > 0.3) anyActive = true;
			if (anyActive) this.setDevice("gamepad");
			this.padEdges(held, now, x, y);
			// This frame's buttons become the previous ones (copied, not swapped
			// out: both arrays are reused every frame).
			const prev = this.prevPad;
			prev.length = held.length;
			for (let i = 0; i < held.length; i++) prev[i] = held[i] === true;
		}

		// Touch
		const t = this.touch.state;
		if (this.device === "touch" && this.driving) {
			if (this.touch.mode === "halves")
				this.touchSteer = this.rampDigital(this.touchSteer, t.digital, dt);
			else this.touchSteer = t.steer;
			steer += this.touchSteer;
			if (!this.countdown) accelHeld = true;
			if (t.brake) brakeHeld = true;
			if (t.drift) buttons |= Button.Drift;
		}

		// Mouse (Pointer Lock): steer, left button accelerates, right drifts.
		steer += this.mouse.steer(dt);
		if (this.mouse.accel) accelHeld = true;
		if (this.mouse.drift) buttons |= Button.Drift;

		if (this.autoAccel && this.device !== "touch" && !this.countdown)
			accelHeld = true;
		if (brakeHeld) {
			buttons |= Button.Brake;
			// Explicit brake overrides automatic throttle.
			accelHeld = this.down(bound.key.accel) || padAccel || this.mouse.accel;
		}
		if (accelHeld) buttons |= Button.Accel;

		const s = Math.max(-1, Math.min(1, steer));
		this.out.steer = Math.round(s * 127);
		this.out.buttons = buttons;
		return this.out;
	}

	/** Keyboard and d-pad: the chosen preset (Classic is rampDigital). */
	private keyRamp(v: number, target: number, dt: number): number {
		if (this.kbMode === "classic") return this.rampDigital(v, target, dt);
		return smoothSteer(
			v,
			target,
			dt,
			keyboardCap(this.speedFrac, this.drifting),
		);
	}

	private rampDigital(v: number, target: number, dt: number): number {
		if (target === 0) return approach(v, 0, KB_RETURN, dt);
		if (v !== 0 && Math.sign(v) !== target)
			return approach(v, target, KB_REVERSE, dt);
		return approach(v, target, KB_RAMP, dt);
	}

	/** Menu actions from buttons pressed this frame (`held` vs prevPad). */
	private padEdges(held: boolean[], now: number, x: number, y: number) {
		const c = this.capturing;
		if (c) {
			// Rebinding: the next fresh button is the answer; Start cancels.
			this.navRepeat.dir = "";
			for (let i = 0; i < held.length; i++) {
				if (!this.edge(i)) continue;
				if (i === PAUSE_PAD) this.endCapture(null);
				else if (c.kind === "pad" && bindablePad(i)) this.endCapture(i);
				else continue;
				return;
			}
			return;
		}
		const bound = this.bound;
		if (this.edge(GP.A)) this.onAction("confirm", "gamepad");
		if (this.edge(GP.B)) this.onAction("back", "gamepad");
		if (!this.driving) {
			if (this.edge(GP.X)) this.onAction("faceX", "gamepad");
			if (this.edge(GP.Y)) this.onAction("faceY", "gamepad");
			if (this.edge(GP.LB)) this.onAction("shoulderL", "gamepad");
			if (this.edge(GP.RB)) this.onAction("shoulderR", "gamepad");
		}
		// Start always pauses; a bound Pause button too (in menus, A / B win).
		let pauseEdge = this.edge(PAUSE_PAD);
		for (const i of bound.pad.pause)
			if (this.edge(i) && (this.driving || (i !== GP.A && i !== GP.B)))
				pauseEdge = true;
		if (pauseEdge) this.onAction("pause", "gamepad");
		for (const i of bound.pad.reset)
			if (this.edge(i)) this.resetUntil = now + RESET_HOLD_MS;

		// Directional navigation with key-repeat from dpad or left stick.
		let dir = "";
		if (held[GP.Up] || y < -0.6) dir = "up";
		else if (held[GP.Down] || y > 0.6) dir = "down";
		else if (held[GP.Left] || x < -0.6) dir = "left";
		else if (held[GP.Right] || x > 0.6) dir = "right";
		if (!dir) {
			this.navRepeat.dir = "";
			return;
		}
		if (dir !== this.navRepeat.dir) {
			this.navRepeat.dir = dir;
			this.navRepeat.next = now + 380;
			this.onAction(dir as MenuAction, "gamepad");
		} else if (now >= this.navRepeat.next) {
			this.navRepeat.next = now + 110;
			this.onAction(dir as MenuAction, "gamepad");
		}
	}
}
