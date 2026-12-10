/**
 * Settings → Controls: one row per action with its keyboard key and gamepad
 * button. Activate a binding (click, Enter, or A on the pad) and press the
 * new key / button; Esc or Start cancels. Taking an input another action
 * uses swaps the two, so every action always stays bound. Vibration (pad
 * rumble) lives here too, independent of calm mode since it isn't visual.
 * Above the bindings: keyboard steering preset and mouse steering.
 */
import {
	ACTION_LABEL,
	ACTIONS,
	type Action,
	type Bindings,
	defaultBindings,
	isDefault,
	PAUSE_KEY,
	PAUSE_PAD,
	rebind,
} from "../input/bindings.ts";
import {
	keyGlyph,
	keyLabel,
	mouseGlyph,
	padGlyph,
	padLabel,
	stickGlyph,
} from "../input/glyphs.ts";
import type { Controls } from "../input/index.ts";
import { boundSwitch, chip, h, Seg, settingRow } from "./dom.ts";
import {
	type KeyboardSteer,
	MOUSE_SENS_MAX,
	MOUSE_SENS_MIN,
	type Settings,
} from "./settings.ts";

type Kind = "key" | "pad";
export type ControlsChange =
	| "bindings"
	| "vibration"
	| "keyboardSteer"
	| "mouseSteer"
	| "mouseSens";

/** Sensitivity slider: 0..100, log scale, 50 = 1×. */
const sensToPos = (m: number) =>
	Math.round(
		(100 * Math.log(m / MOUSE_SENS_MIN)) /
			Math.log(MOUSE_SENS_MAX / MOUSE_SENS_MIN),
	);
const posToSens = (p: number) =>
	MOUSE_SENS_MIN * (MOUSE_SENS_MAX / MOUSE_SENS_MIN) ** (p / 100);

export class ControlsPanel {
	readonly el: HTMLElement;
	/** A control setting changed (persist and apply). */
	onChange: (key: ControlsChange) => void = () => {};

	private chips: { action: Action; kind: Kind; el: HTMLButtonElement }[] = [];
	private listening: HTMLButtonElement | null = null;
	private pauseNote = h("div", "row-note");
	private reset = chip("Reset to defaults");

	private readonly b: Bindings;

	constructor(
		private readonly s: Settings,
		private readonly controls: Controls,
	) {
		this.b = s.bindings;
		this.el = h(
			"div",
			"binds",
			...this.steering(),
			h(
				"div",
				{ class: "bind-head", "aria-hidden": "true" },
				h("span", "", "Keyboard"),
				h("span", "", "Gamepad"),
			),
		);
		this.el.append(
			h(
				"div",
				"row",
				h("div", "row-l", h("div", "row-label", "Steer")),
				h(
					"div",
					{
						class: "row-c bind-pair",
						"aria-label": "Steer: arrows or A D, left stick or d-pad",
					},
					h(
						"span",
						"bind fixed",
						keyGlyph("ArrowLeft"),
						keyGlyph("ArrowRight"),
					),
					h("span", "bind fixed", stickGlyph()),
				),
			),
		);
		for (const action of ACTIONS) {
			const key = this.chip(action, "key");
			const pad = this.chip(action, "pad");
			this.el.append(
				h(
					"div",
					"row",
					h(
						"div",
						"row-l",
						h("div", "row-label", ACTION_LABEL[action]),
						...(action === "pause" ? [this.pauseNote] : []),
					),
					h("div", "row-c bind-pair", key, pad),
				),
			);
		}
		const vibration = boundSwitch(
			() => this.s.vibration,
			(on) => {
				this.s.vibration = on;
			},
			() => this.onChange("vibration"),
		);
		this.el.append(
			settingRow(
				"Vibration",
				vibration.el,
				"Gamepad rumble, or the phone on touch",
			),
			h("div", "row bind-foot", this.reset),
		);
		this.reset.addEventListener("click", () => {
			this.controls.cancelCapture();
			const d = defaultBindings();
			Object.assign(this.b.key, d.key);
			Object.assign(this.b.pad, d.pad);
			this.onChange("bindings");
			this.refresh();
		});
		// Clicking anywhere else gives up on a pending rebind.
		window.addEventListener(
			"pointerdown",
			(e) => {
				const l = this.listening;
				if (l && !l.contains(e.target as Node)) this.controls.cancelCapture();
			},
			{ capture: true },
		);
		this.refresh();
	}

	/** Stop waiting for input (settings closed). */
	cancel(): void {
		this.controls.cancelCapture();
	}

	/** Re-render every glyph (bindings, pad family or keyboard layout changed). */
	refresh(): void {
		for (const c of this.chips) {
			if (c.el === this.listening) continue;
			const label =
				c.kind === "key"
					? keyLabel(this.b.key[c.action])
					: padLabel(this.b.pad[c.action]);
			c.el.replaceChildren(
				c.kind === "key"
					? keyGlyph(this.b.key[c.action])
					: padGlyph(this.b.pad[c.action]),
			);
			c.el.setAttribute(
				"aria-label",
				`${ACTION_LABEL[c.action]}, ${c.kind === "key" ? "key" : "gamepad button"} ${label}. Press to change.`,
			);
		}
		this.pauseNote.replaceChildren(
			keyGlyph(PAUSE_KEY),
			" and ",
			padGlyph(PAUSE_PAD),
			" always pause",
		);
		this.reset.disabled = isDefault(this.b);
	}

	/** Keyboard steering preset, mouse steering and its sensitivity. */
	private steering(): HTMLElement[] {
		const opts: [KeyboardSteer, string][] = [
			["smooth", "Smooth"],
			["classic", "Classic"],
		];
		const seg: Seg<KeyboardSteer> = new Seg(undefined, opts, (v) => {
			this.s.keyboardSteer = v;
			seg.set(v);
			this.onChange("keyboardSteer");
		});
		seg.set(this.s.keyboardSteer);
		const pos = sensToPos(this.s.mouseSens);
		const out = h("span", "slider-v wide", "");
		const input = h("input", {
			type: "range",
			min: 0,
			max: 100,
			step: 1,
			value: pos,
			"aria-label": "Mouse sensitivity",
		});
		const sync = () => {
			input.style.setProperty("--v", `${input.value}%`);
			const m = posToSens(Number(input.value));
			out.textContent = `${m.toFixed(m < 1 ? 2 : 1)}×`;
		};
		sync();
		input.addEventListener("input", () => {
			this.s.mouseSens = posToSens(Number(input.value));
			sync();
			this.onChange("mouseSens");
		});
		const sensRow = settingRow(
			"Mouse sensitivity",
			h("div", "slider", input, out),
		);
		sensRow.hidden = !this.s.mouseSteer;
		const sw = boundSwitch(
			() => this.s.mouseSteer,
			(on) => {
				this.s.mouseSteer = on;
				sensRow.hidden = !on;
			},
			() => this.onChange("mouseSteer"),
		);

		return [
			settingRow(
				"Keyboard steering",
				seg.el,
				"Keys and d-pad. Smooth: gentle taps, less lock at speed.",
			),
			settingRow("Mouse steering", sw.el, [
				mouseGlyph("move"),
				" steer · ",
				mouseGlyph("left"),
				" go · ",
				mouseGlyph("right"),
				" drift · ",
				mouseGlyph("middle"),
				" centre",
			]),
			sensRow,
		];
	}

	private chip(action: Action, kind: Kind): HTMLButtonElement {
		const el = h("button", { class: "bind", type: "button" });
		el.dataset.kind = kind;
		el.addEventListener("click", () => {
			if (this.listening === el) this.controls.cancelCapture();
			else this.listen(el, action, kind);
		});
		this.chips.push({ action, kind, el });
		return el;
	}

	private listen(el: HTMLButtonElement, action: Action, kind: Kind) {
		this.controls.capture(kind, (v) => {
			this.listening = null;
			el.classList.remove("listening");
			if (v !== null) {
				const before = { ...this.b[kind] };
				rebind(this.b, kind, action, v);
				this.onChange("bindings");
				// Flash what changed: this binding and any it swapped with.
				for (const c of this.chips)
					if (
						c.kind === kind &&
						(c.el === el || before[c.action] !== this.b[kind][c.action])
					)
						flash(c.el);
			}
			this.refresh();
		});
		// After capture(): it cancels (and restores) any earlier listening chip.
		this.listening = el;
		el.classList.add("listening");
		el.replaceChildren(
			h(
				"span",
				"bind-wait",
				kind === "key" ? "Press a key…" : "Press a button…",
			),
		);
		el.setAttribute(
			"aria-label",
			`${ACTION_LABEL[action]}: press the new ${kind === "key" ? "key" : "gamepad button"}, or Escape to cancel`,
		);
	}
}

function flash(el: HTMLElement) {
	el.classList.remove("flash");
	void el.offsetWidth;
	el.classList.add("flash");
}
