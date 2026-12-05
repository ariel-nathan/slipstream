/**
 * Garage: kart and driver looks (cosmetic only). Every option is a radio
 * group or a slider, so mouse, touch, keyboard and gamepad all work through
 * the usual menu navigation (ui/nav.ts). The kart itself is drawn by the
 * renderer as a turntable in the space the panel leaves free (showroom.ts).
 */
import {
	LOOKS_RANGES,
	type Looks,
	looksCode,
	PAINTS,
	TRAILS,
	VISORS,
} from "../../net/looks.ts";
import type { Device } from "../input/index.ts";
import { randomLooks } from "../looks.ts";
import { h } from "./dom.ts";
import { Screen, setMenuHint } from "./screens.ts";

const PAINT_NAMES = [
	"Red",
	"Orange",
	"Yellow",
	"Lime",
	"Green",
	"Teal",
	"Sky",
	"Blue",
	"Violet",
	"Magenta",
	"Pink",
	"Cream",
	"Graphite",
	"Navy",
	"Crimson",
	"Mint",
];
const VISOR_NAMES = ["Midnight", "Smoke", "Gold", "Ice", "Rose", "Emerald"];
const TRAIL_NAMES = ["Paint", "Cyan", "Amber", "Magenta", "Lime", "White"];

type StyleKey =
	| "body"
	| "wheel"
	| "helmet"
	| "driver"
	| "decal"
	| "finish"
	| "accentFinish"
	| "pattern";
const FINISHES = ["Matte", "Gloss", "Metallic", "Pearl"];
const STYLES: Record<StyleKey, string[]> = {
	body: ["Classic", "Bubble", "Wedge", "Buggy"],
	wheel: ["Classic", "Disc", "Spoke", "Chunky"],
	helmet: ["Classic", "Crest", "Bubble", "Ears", "Screen"],
	driver: ["Standard", "Chunky", "Scarf"],
	decal: ["None", "Stripes", "Slashes", "Chevrons"],
	finish: FINISHES,
	accentFinish: FINISHES,
	pattern: ["Solid", "Split", "Fade", "Stripe"],
};

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

export class GarageScreen extends Screen {
	readonly done = h(
		"button",
		{ class: "btn btn-primary", type: "button", "data-primary": true },
		h("span", "btn-label", "Done"),
	);
	readonly random = h(
		"button",
		{ class: "btn", type: "button" },
		h("span", "btn-label", "Randomise"),
	);
	readonly copy = h(
		"button",
		{
			class: "btn",
			type: "button",
			title: "Copy a link that gives anyone this kart",
		},
		h("span", "btn-label", "Share"),
	);
	readonly hint = h("div", "menu-hint");
	readonly panel: HTMLElement;
	/** Called after every change (the looks object is updated in place). */
	onChange: (l: Looks) => void = () => {};
	/** Drag / shoulder buttons turn the turntable by this many radians. */
	onSpin: (rad: number) => void = () => {};
	private syncs: (() => void)[] = [];

	constructor(private looks: Looks) {
		super("garage", "garage");
		const rows = h("div", "rows g-rows");
		const section = (t: string) => rows.append(h("div", "section", t));
		const row = (label: string, control: HTMLElement) => {
			if (control.getAttribute("role") === "radiogroup")
				control.setAttribute("aria-label", label);
			rows.append(h("div", "row g-row", h("div", "row-label", label), control));
		};
		const paints = PAINTS.map((p) => hex(p));

		section("Kart");
		row("Body", this.chips("body"));
		row("Paint", this.swatches("paint", paints, PAINT_NAMES));
		row("Finish", this.chips("finish"));
		row("Pattern", this.chips("pattern"));
		row("Pattern paint", this.swatches("paint2", paints, PAINT_NAMES));
		row("Accent", this.swatches("accent", paints, PAINT_NAMES));
		row("Accent finish", this.chips("accentFinish"));
		row("Wheels", this.chips("wheel"));
		row("Decal", this.chips("decal"));
		row("Number", this.number());
		section("Driver");
		row("Build", this.chips("driver"));
		row("Helmet", this.chips("helmet"));
		row("Helmet paint", this.swatches("helmetPaint", paints, PAINT_NAMES));
		row(
			"Visor",
			this.swatches(
				"visor",
				VISORS.map((v) => hex(v)),
				VISOR_NAMES,
			),
		);
		row(
			"Boost trail",
			this.swatches(
				"trail",
				TRAILS.map((t) => (t < 0 ? "" : hex(t))),
				TRAIL_NAMES,
			),
		);

		this.panel = h(
			"div",
			"panel g-panel glass",
			h(
				"div",
				"g-head",
				h("h2", "panel-title", "Garage"),
				h("span", "g-note", "Looks only · no effect on driving"),
			),
			rows,
			h("div", "panel-foot", this.hint, this.copy, this.random, this.done),
		);
		this.el.append(h("div", "g-scrim"), this.panel);

		this.copy.addEventListener("click", () => {
			const url = new URL(location.href);
			url.search = "";
			url.hash = "";
			url.searchParams.set("k", looksCode(this.looks));
			const label = this.copy.firstElementChild as HTMLElement;
			const say = (t: string) => {
				label.textContent = t;
				setTimeout(() => {
					label.textContent = "Share";
				}, 1600);
			};
			navigator.clipboard?.writeText(url.href).then(
				() => say("Copied!"),
				() => say("Can't copy"),
			) ?? say("Can't copy");
		});
		this.random.addEventListener("click", () => {
			Object.assign(this.looks, randomLooks());
			this.changed();
		});
		// Drag anywhere outside the panel to turn the kart.
		let dragX: number | null = null;
		this.el.addEventListener("pointerdown", (e) => {
			if (this.panel.contains(e.target as Node)) return;
			dragX = e.clientX;
			this.el.setPointerCapture(e.pointerId);
		});
		this.el.addEventListener("pointermove", (e) => {
			if (dragX === null) return;
			this.onSpin((e.clientX - dragX) * 0.012);
			dragX = e.clientX;
		});
		const end = () => {
			dragX = null;
		};
		this.el.addEventListener("pointerup", end);
		this.el.addEventListener("pointercancel", end);
		for (const sync of this.syncs) sync();
	}

	/** Show `l` (e.g. after loading); edits go straight into it. */
	set(l: Looks): void {
		this.looks = l;
		for (const s of this.syncs) s();
	}

	setDevice(d: Device): void {
		setMenuHint(this.hint, d, "back");
	}

	override focusPrimary(): void {
		const g = this.el.querySelector<HTMLElement>(".g-rows [role=radiogroup]");
		g?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({
			preventScroll: true,
		});
	}

	/** The part of the viewport the panel leaves free (CSS px). */
	freeRect(): { x: number; y: number; w: number; h: number } {
		const r = this.panel.getBoundingClientRect();
		const vw = innerWidth;
		const vh = innerHeight;
		// Side panel: the kart goes to its right. Bottom sheet: above it.
		if (r.top > vh * 0.25) return { x: 0, y: 0, w: vw, h: Math.max(1, r.top) };
		return { x: r.right, y: 0, w: Math.max(1, vw - r.right), h: vh };
	}

	private changed() {
		for (const s of this.syncs) s();
		this.onChange(this.looks);
	}

	private group(
		key: keyof Looks,
		cls: string,
		items: HTMLButtonElement[],
	): HTMLElement {
		const g = h("div", { class: cls, role: "radiogroup", "data-key": key });
		items.forEach((b, i) => {
			b.type = "button";
			b.setAttribute("role", "radio");
			b.addEventListener("click", () => {
				if (this.looks[key] === i) return;
				this.looks[key] = i;
				this.changed();
			});
			g.append(b);
		});
		this.syncs.push(() =>
			items.forEach((b, i) => {
				b.setAttribute("aria-checked", String(this.looks[key] === i));
			}),
		);
		return g;
	}

	private chips(key: StyleKey): HTMLElement {
		return this.group(
			key,
			"seg g-seg",
			STYLES[key].map((label) => h("button", "", label)),
		);
	}

	private swatches(
		key: keyof Looks,
		colors: string[],
		names: string[],
	): HTMLElement {
		return this.group(
			key,
			"g-swatches",
			colors.map((c, i) =>
				h("button", {
					class: c ? "g-sw" : "g-sw g-auto",
					style: c ? `--c:${c}` : "",
					"aria-label": names[i] ?? String(i),
					title: names[i] ?? "",
				}),
			),
		);
	}

	private number(): HTMLElement {
		const max = LOOKS_RANGES.number - 1;
		const out = h("span", "slider-v g-num");
		const input = h("input", {
			type: "range",
			min: 0,
			max,
			step: 1,
			"data-nav-step": 1,
			"aria-label": "Race number",
		});
		const sync = () => {
			input.value = String(this.looks.number);
			input.style.setProperty("--v", `${(this.looks.number / max) * 100}%`);
			out.textContent =
				this.looks.number > 0 ? String(this.looks.number) : "None";
		};
		this.syncs.push(sync);
		input.addEventListener("input", () => {
			this.looks.number = Number(input.value);
			this.changed();
		});
		return h("div", "slider g-slider", input, out);
	}
}
