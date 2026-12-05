/**
 * Settings → Controls: one row per action with its keyboard key and gamepad
 * button. Activate a binding (click, Enter, or A on the pad) and press the
 * new key / button; Esc or Start cancels. Taking an input another action
 * uses swaps the two, so every action always stays bound. Vibration (pad
 * rumble) lives here too, independent of calm mode since it isn't visual.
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
	padGlyph,
	padLabel,
	stickGlyph,
} from "../input/glyphs.ts";
import type { Controls } from "../input/index.ts";
import { h } from "./dom.ts";
import type { Settings } from "./settings.ts";

type Kind = "key" | "pad";

export class ControlsPanel {
	readonly el: HTMLElement;
	/** Bindings or vibration changed (persist and apply). */
	onChange: (key: "bindings" | "vibration") => void = () => {};

	private chips: { action: Action; kind: Kind; el: HTMLButtonElement }[] = [];
	private listening: HTMLButtonElement | null = null;
	private pauseNote = h("div", "row-note");
	private reset = h(
		"button",
		{ class: "chip-btn", type: "button" },
		"Reset to defaults",
	);

	private readonly b: Bindings;

	constructor(
		private readonly s: Settings,
		private readonly controls: Controls,
	) {
		this.b = s.bindings;
		this.el = h(
			"div",
			"binds",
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
		this.el.append(
			h(
				"div",
				"row",
				h(
					"div",
					"row-l",
					h("div", "row-label", "Vibration"),
					h("div", "row-note", "Gamepad rumble, or the phone on touch"),
				),
				h("div", "row-c", this.vibration()),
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

	private vibration(): HTMLElement {
		const b = h(
			"button",
			{
				class: "switch",
				type: "button",
				role: "switch",
				"aria-label": "Vibration",
				"aria-checked": String(this.s.vibration),
			},
			h("span", "knob"),
		);
		b.addEventListener("click", () => {
			this.s.vibration = !this.s.vibration;
			b.setAttribute("aria-checked", String(this.s.vibration));
			this.onChange("vibration");
		});
		return b;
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
