/**
 * Unified input: keyboard, gamepad (standard mapping) and touch produce one
 * sim Input per frame, plus edge-triggered menu actions for UI navigation.
 */
import { Button, type Input } from "../../sim/index.ts";
import type { TouchSteer } from "../ui/settings.ts";
import { TouchControls } from "./touch.ts";

export type Device = "keyboard" | "gamepad" | "touch";
export type MenuAction =
	| "up"
	| "down"
	| "left"
	| "right"
	| "confirm"
	| "back"
	| "pause";

/** Keyboard digital steer ramps: seconds to full lock, return and reversal. */
const KB_RAMP = 1 / 0.16;
const KB_RETURN = 1 / 0.1;
const KB_REVERSE = 1 / 0.07;
const PAD_DEADZONE = 0.14;
const PAD_CURVE = 1.6;
const PAD_SMOOTH = 0.035;
const TRIGGER_ON = 0.15;
const RESET_HOLD_MS = 120;
/** A tap on the touch item slot holds Item this long (one sim edge). */
const ITEM_HOLD_MS = 120;

const STEER_LEFT = ["ArrowLeft", "KeyA"];
const STEER_RIGHT = ["ArrowRight", "KeyD"];
const ACCEL = ["ArrowUp", "KeyW"];
const BRAKE = ["ArrowDown", "KeyS"];
const DRIFT = ["Space", "ShiftLeft", "ShiftRight"];
const ITEM = ["KeyE", "KeyX"];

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
	Escape: "pause",
	Backspace: "back",
	KeyP: "pause",
};

/** Standard gamepad button indices. */
const GP = {
	A: 0,
	B: 1,
	X: 2,
	Y: 3,
	LB: 4,
	RB: 5,
	LT: 6,
	RT: 7,
	Back: 8,
	Start: 9,
	Up: 12,
	Down: 13,
	Left: 14,
	Right: 15,
} as const;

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
	/** Called for edge-triggered menu/UI actions. */
	onAction: (a: MenuAction, device: Device) => void = () => {};
	onDeviceChange: (d: Device) => void = () => {};
	readonly touch: TouchControls;

	private driving = false;
	private keys = new Set<string>();
	private kbSteer = 0;
	private padSteer = 0;
	private touchSteer = 0;
	private resetUntil = 0;
	private itemUntil = 0;
	private prevPad: boolean[] = [];
	private navRepeat = { dir: "", next: 0 };
	private padIndex = -1;
	private readonly out: Input = { steer: 0, buttons: 0 };

	constructor(uiRoot: HTMLElement) {
		this.touch = new TouchControls(uiRoot);
		this.touch.onPause = () => this.onAction("pause", "touch");

		window.addEventListener("keydown", (e) => {
			if (isTextField(e.target)) {
				if (e.code === "Escape" || e.code === "Enter") {
					(e.target as HTMLInputElement).blur();
					e.preventDefault();
				}
				return;
			}
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			this.setDevice("keyboard");
			this.keys.add(e.code);
			if (e.code === "KeyR" && !e.repeat)
				this.resetUntil = performance.now() + RESET_HOLD_MS;
			const a = KEY_ACTIONS[e.code];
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
					this.onAction(a, "keyboard");
			}
			if (e.code === "Tab") this.setDevice("keyboard");
		});
		window.addEventListener("keyup", (e) => this.keys.delete(e.code));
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
		});
	}

	setTouchMode(mode: TouchSteer) {
		this.touch.setMode(mode);
	}

	/** Show on-screen controls (only while driving on a touch device). */
	setDriving(on: boolean) {
		this.driving = on;
		this.touch.setVisible(on && this.device === "touch");
	}

	/** Clear ramps and latched state (e.g. when a race starts). */
	reset() {
		this.kbSteer = 0;
		this.padSteer = 0;
		this.touchSteer = 0;
		this.resetUntil = 0;
		this.itemUntil = 0;
	}

	/** Use the held item (touch: a tap on the HUD item slot). */
	pressItem() {
		this.itemUntil = performance.now() + ITEM_HOLD_MS;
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

	private gamepad(): Gamepad | null {
		const pads = navigator.getGamepads?.() ?? [];
		const preferred = this.padIndex >= 0 ? pads[this.padIndex] : null;
		if (preferred?.connected) return preferred;
		for (const p of pads) if (p?.connected) return p;
		return null;
	}

	/** Sample every device. Call once per frame; returns a reused object. */
	poll(dt: number): Input {
		const now = performance.now();
		let buttons = 0;
		let accelHeld = false;
		let brakeHeld = false;
		let steer = 0;

		// Keyboard
		const kl = this.down(STEER_LEFT);
		const kr = this.down(STEER_RIGHT);
		const kTarget = (kr ? 1 : 0) - (kl ? 1 : 0);
		this.kbSteer = this.rampDigital(this.kbSteer, kTarget, dt);
		steer += this.kbSteer;
		if (this.down(ACCEL)) accelHeld = true;
		if (this.down(BRAKE)) brakeHeld = true;
		if (this.down(DRIFT)) buttons |= Button.Drift;
		if (this.down(ITEM)) buttons |= Button.Item;

		// Gamepad
		const pad = this.gamepad();
		if (pad) {
			const b = (i: number) => pad.buttons[i]?.pressed === true;
			const v = (i: number) => pad.buttons[i]?.value ?? 0;
			const x = pad.axes[0] ?? 0;
			const y = pad.axes[1] ?? 0;
			const mag = Math.max(
				0,
				(Math.abs(x) - PAD_DEADZONE) / (1 - PAD_DEADZONE),
			);
			let target = Math.sign(x) * Math.min(1, mag) ** PAD_CURVE;
			if (b(GP.Left)) target = -1;
			if (b(GP.Right)) target = 1;
			const k = 1 - Math.exp(-dt / PAD_SMOOTH);
			this.padSteer += (target - this.padSteer) * k;
			if (Math.abs(this.padSteer) < 0.002) this.padSteer = 0;
			steer += this.padSteer;
			const accel = v(GP.RT) > TRIGGER_ON || b(GP.A);
			const brake = v(GP.LT) > TRIGGER_ON || b(GP.B);
			if (accel) accelHeld = true;
			if (brake) brakeHeld = true;
			if (b(GP.RB)) buttons |= Button.Drift;
			if (b(GP.X) || b(GP.LB)) buttons |= Button.Item;
			if (b(GP.Y)) buttons |= Button.Reset;

			const anyActive =
				mag > 0.3 ||
				Math.abs(y) > 0.5 ||
				pad.buttons.some((bt) => bt.pressed || bt.value > 0.3);
			if (anyActive) this.setDevice("gamepad");
			this.padEdges(pad, now, x, y);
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

		if (this.autoAccel && this.device !== "touch" && !this.countdown)
			accelHeld = true;
		if (brakeHeld) {
			buttons |= Button.Brake;
			// Explicit brake overrides automatic throttle.
			const explicitAccel =
				this.down(ACCEL) ||
				(pad !== null &&
					((pad.buttons[GP.RT]?.value ?? 0) > TRIGGER_ON ||
						pad.buttons[GP.A]?.pressed === true));
			accelHeld = explicitAccel;
		}
		if (accelHeld) buttons |= Button.Accel;
		if (this.keys.has("KeyR") || now < this.resetUntil) buttons |= Button.Reset;
		if (now < this.itemUntil) buttons |= Button.Item;

		const s = Math.max(-1, Math.min(1, steer));
		this.out.steer = Math.round(s * 127);
		this.out.buttons = buttons;
		return this.out;
	}

	private rampDigital(v: number, target: number, dt: number): number {
		if (target === 0) return approach(v, 0, KB_RETURN, dt);
		if (v !== 0 && Math.sign(v) !== target)
			return approach(v, target, KB_REVERSE, dt);
		return approach(v, target, KB_RAMP, dt);
	}

	private padEdges(pad: Gamepad, now: number, x: number, y: number) {
		const pressed = pad.buttons.map((b) => b.pressed);
		const edge = (i: number) => pressed[i] === true && this.prevPad[i] !== true;
		if (edge(GP.A)) this.onAction("confirm", "gamepad");
		if (edge(GP.B)) this.onAction("back", "gamepad");
		if (edge(GP.Start) || edge(GP.Back)) this.onAction("pause", "gamepad");
		if (edge(GP.Y)) this.resetUntil = now + RESET_HOLD_MS;
		this.prevPad = pressed;

		// Directional navigation with key-repeat from dpad or left stick.
		let dir = "";
		if (pressed[GP.Up] || y < -0.6) dir = "up";
		else if (pressed[GP.Down] || y > 0.6) dir = "down";
		else if (pressed[GP.Left] || x < -0.6) dir = "left";
		else if (pressed[GP.Right] || x > 0.6) dir = "right";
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
