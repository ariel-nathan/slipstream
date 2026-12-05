/**
 * Mouse steering indicator, bottom centre: where the virtual wheel sits
 * (a mouse has no physical centre). Until Pointer Lock is granted it asks
 * for a click instead.
 */
import { mouseGlyph } from "../input/glyphs.ts";
import { Flag, h, Prop } from "./dom.ts";

export class SteerBar {
	readonly el: HTMLDivElement;
	private on: Flag;
	private waiting: Flag;
	private pos: Prop;

	constructor() {
		const track = h(
			"div",
			"steerbar-track",
			h("i", "steerbar-mid"),
			h("i", "steerbar-fill"),
			h("i", "steerbar-knob"),
		);
		this.el = h(
			"div",
			{ class: "steerbar", "aria-hidden": "true" },
			h(
				"div",
				"steerbar-hint",
				mouseGlyph("left"),
				" Click to steer with mouse",
			),
			track,
		);
		this.on = new Flag(this.el, "on");
		this.waiting = new Flag(this.el, "waiting");
		this.pos = new Prop(this.el, "--v");
	}

	/** `v`: wheel position -1..1; `locked`: Pointer Lock held (else show the hint). */
	update(show: boolean, locked: boolean, v: number): void {
		this.on.set(show);
		if (!show) return;
		this.waiting.set(!locked);
		this.pos.set(v.toFixed(3));
	}
}
