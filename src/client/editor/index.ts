/**
 * Track editor (loaded on demand from the title, pause and results menus).
 *
 * A top-down plan of the loop: sketch it freehand (simplified to 6-24
 * corners, the gap back to the first corner closes by itself), drag corners,
 * shape the selected corner (roominess, height, width), pick the setting,
 * hills and scenery roll, then test drive it. The road is rebuilt on every
 * change through the same path as races (buildSpec), so what is drawn is the
 * track that will be raced; problems from checkTrack are painted red with a
 * short note, and a bot lap in the solo worker estimates the lap time.
 */
import { estimateLap } from "../../net/session.ts";
import {
	buildSpec,
	ENVIRONMENTS,
	type Environment,
	type Issue,
	LAYOUTS,
	type Layout,
	MAX_TRACK_LENGTH,
	MIN_TRACK_LENGTH,
	SPEC_ELEV_MAX,
	SPEC_ELEV_MIN,
	SPEC_ELEV_STEP,
	SPEC_EXTENT,
	SPEC_GRID,
	SPEC_HILLS_MAX,
	SPEC_MAX_POINTS,
	SPEC_PICK_MAX,
	SPEC_WIDTH_MAX,
	SPEC_WIDTH_MIN,
	SPEC_WIDTH_STEP,
	type SpecBuild,
	type SpecPoint,
	type TrackSpec,
	toBase64Url,
} from "../../sim/index.ts";
import type { MenuAction } from "../input/index.ts";
import { formatTime, h } from "../ui/dom.ts";
import { Screen } from "../ui/screens.ts";

export interface EditorHooks {
	/** Race the track now (a valid code). */
	test(code: Uint8Array): void;
	/** Leave the editor. */
	close(): void;
}

/** Sketches simplify to this many corners. */
const SKETCH_MIN = 6;
const SKETCH_MAX = 24;
/** Arrow keys / d-pad move the selected corner this far (m). */
const NUDGE = 2;
/** Undo steps kept. */
const UNDO_MAX = 60;
/** Pause after the last change before the bot lap runs (ms). */
const LAP_DELAY_MS = 500;

const ENV_LABEL: Record<Environment, string> = {
	meadow: "Meadow",
	canyon: "Canyon",
	alpine: "Alpine",
	coast: "Coast",
};
const LAYOUT_LABEL: Record<Layout, string> = {
	classic: "Classic",
	speedway: "Sweeping",
	technical: "Twisty",
};
const ENV_EDGE: Record<Environment, string> = {
	meadow: "#7fdc84",
	canyon: "#f0a067",
	alpine: "#d6e8ff",
	coast: "#62e0e4",
};

const clone = (s: TrackSpec): TrackSpec => ({
	...s,
	points: s.points.map((p) => ({ ...p })),
	features: s.features?.map((f) => ({ ...f })) ?? null,
});

const snap = (v: number) =>
	Math.max(
		-SPEC_EXTENT,
		Math.min(SPEC_EXTENT, Math.round(v / SPEC_GRID) * SPEC_GRID),
	);

/** A labelled range input in a settings-style row (nav: left/right adjusts). */
function range(min: number, max: number): HTMLInputElement {
	return h("input", {
		type: "range",
		min,
		max,
		step: 1,
		"data-nav-step": 1,
	});
}

function seg<T extends string>(
	label: string,
	options: readonly T[],
	text: (v: T) => string,
	pick: (v: T) => void,
): { el: HTMLElement; set(v: T): void } {
	const el = h("div", {
		class: "seg",
		role: "radiogroup",
		"aria-label": label,
	});
	const btns = options.map((v) => {
		const b = h(
			"button",
			{ type: "button", role: "radio", "aria-checked": "false" },
			text(v),
		);
		b.addEventListener("click", () => pick(v));
		el.append(b);
		return [v, b] as const;
	});
	return {
		el,
		set(v) {
			for (const [o, b] of btns)
				b.setAttribute("aria-checked", String(o === v));
		},
	};
}

function chip(label: string, cls = "chip-btn"): HTMLButtonElement {
	return h("button", { class: cls, type: "button" }, label);
}

/**
 * Ramer-Douglas-Peucker on an open polyline: the points that stay within
 * `eps` metres of the original.
 */
function simplify(pts: [number, number][], eps: number): [number, number][] {
	if (pts.length < 3) return pts.slice();
	const keep = new Uint8Array(pts.length);
	keep[0] = 1;
	keep[pts.length - 1] = 1;
	const stack: [number, number][] = [[0, pts.length - 1]];
	while (stack.length) {
		const [a, b] = stack.pop() as [number, number];
		const [ax, az] = pts[a] as [number, number];
		const [bx, bz] = pts[b] as [number, number];
		const dx = bx - ax;
		const dz = bz - az;
		const len = Math.hypot(dx, dz) || 1;
		let worst = -1;
		let at = -1;
		for (let i = a + 1; i < b; i++) {
			const [px, pz] = pts[i] as [number, number];
			const d = Math.abs((px - ax) * dz - (pz - az) * dx) / len;
			if (d > worst) {
				worst = d;
				at = i;
			}
		}
		if (worst > eps && at > 0) {
			keep[at] = 1;
			stack.push([a, at], [at, b]);
		}
	}
	return pts.filter((_, i) => keep[i]);
}

/** A closed freehand stroke as SKETCH_MIN..SKETCH_MAX corners (null: too small). */
export function sketchToCorners(
	stroke: [number, number][],
): [number, number][] | null {
	let length = 0;
	for (let i = 1; i < stroke.length; i++) {
		const [ax, az] = stroke[i - 1] as [number, number];
		const [bx, bz] = stroke[i] as [number, number];
		length += Math.hypot(bx - ax, bz - az);
	}
	if (length < 150 || stroke.length < 8) return null;
	// Close the loop: the stroke ends back at its start.
	const closed = [...stroke, stroke[0] as [number, number]];
	let lo = 0.5;
	let hi = 200;
	let best: [number, number][] | null = null;
	for (let it = 0; it < 24; it++) {
		const eps = (lo + hi) / 2;
		const s = simplify(closed, eps).slice(0, -1);
		if (s.length > SKETCH_MAX) lo = eps;
		else {
			best = s;
			if (s.length < SKETCH_MIN + 4) hi = eps;
			else lo = eps;
		}
	}
	let pts = best ?? simplify(closed, hi).slice(0, -1);
	// Corners closer than 12 m merge (they'd fold the road).
	pts = pts.filter((p, i) => {
		const q = pts[(i + 1) % pts.length] as [number, number];
		return i === pts.length - 1 || Math.hypot(q[0] - p[0], q[1] - p[1]) >= 12;
	});
	if (pts.length < SKETCH_MIN) {
		// Too few: split the longest edges.
		while (pts.length < SKETCH_MIN) {
			let e = 0;
			let el = 0;
			for (let i = 0; i < pts.length; i++) {
				const a = pts[i] as [number, number];
				const b = pts[(i + 1) % pts.length] as [number, number];
				const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
				if (l > el) {
					el = l;
					e = i;
				}
			}
			const a = pts[e] as [number, number];
			const b = pts[(e + 1) % pts.length] as [number, number];
			pts.splice(e + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
		}
	}
	return pts;
}

type Hit =
	| { kind: "point"; index: number }
	| { kind: "mid"; index: number }
	| null;

export class Editor extends Screen {
	private spec: TrackSpec;
	private build: SpecBuild | null = null;
	private selected = -1;
	private tool: "drag" | "sketch" = "drag";
	private undoStack: TrackSpec[] = [];

	private readonly canvas = h("canvas", {
		class: "ed-canvas",
		tabindex: 0,
		"aria-label": "Track plan",
	});
	private readonly ctx: CanvasRenderingContext2D;
	private readonly hint = h("div", "ed-hint");
	private readonly backBtn = chip("Back");
	private readonly toolSeg = seg(
		"Tool",
		["drag", "sketch"] as const,
		(v) => (v === "drag" ? "Drag" : "Sketch"),
		(v) => this.setTool(v),
	);
	private readonly clear = chip("Clear");
	private readonly undoBtn = chip("Undo");

	private readonly cornerHead = h("div", "section", "Corner");
	private readonly cornerNote = h("div", "ed-note");
	private readonly pick = range(0, SPEC_PICK_MAX);
	private readonly pickVal = h("span", "slider-v");
	private readonly elev = range(SPEC_ELEV_MIN, SPEC_ELEV_MAX);
	private readonly elevVal = h("span", "slider-v");
	private readonly width = range(SPEC_WIDTH_MIN, SPEC_WIDTH_MAX);
	private readonly widthVal = h("span", "slider-v");
	private readonly cornerRows: HTMLElement;
	private readonly remove = chip("Delete corner");

	private readonly envSeg = seg(
		"Setting",
		ENVIRONMENTS,
		(v) => ENV_LABEL[v],
		(v) => this.change((s) => (s.env = v)),
	);
	private readonly layoutSeg = seg(
		"Style",
		LAYOUTS,
		(v) => LAYOUT_LABEL[v],
		(v) => this.change((s) => (s.layout = v)),
	);
	private readonly hills = range(0, SPEC_HILLS_MAX);
	private readonly hillsVal = h("span", "slider-v");
	private readonly reroll = chip("Reroll scenery");

	private readonly meterFill = h("i", "ed-meter-fill");
	private readonly meterText = h("span", "ed-meter-text");
	private readonly lapText = h("span", "ed-lap");
	private readonly issues = h("ul", { class: "ed-issues", role: "status" });
	private readonly copy = chip("Copy link");
	readonly drive = h(
		"button",
		{ class: "btn btn-primary ed-drive", type: "button", "data-primary": true },
		h("span", "btn-label", "Test drive"),
	);

	private view = { cx: 0, cz: 0, scale: 1 };
	private drag: { index: number; moved: boolean; id: number } | null = null;
	private stroke: [number, number][] | null = null;
	private strokeId = -1;
	private hover: Hit = null;
	private queued = false;
	private lapKey = "";
	private lapTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly hooks: EditorHooks) {
		super("editor", "editor");
		injectStyle();
		this.ctx = this.canvas.getContext("2d") as CanvasRenderingContext2D;
		this.spec = {
			env: "meadow",
			layout: "classic",
			night: false,
			hillSeed: 1,
			hills: 10,
			crests: 0,
			start: null,
			points: [],
			features: null,
		};
		const row = (label: string, control: HTMLElement, value?: HTMLElement) =>
			h(
				"div",
				"row",
				h("div", "row-l", h("div", "row-label", label)),
				h("div", "row-c", control, ...(value ? [value] : [])),
			);
		this.cornerRows = h(
			"div",
			"ed-corner",
			row("Roominess", h("div", "slider", this.pick, this.pickVal)),
			row("Height", h("div", "slider", this.elev, this.elevVal)),
			row("Width", h("div", "slider", this.width, this.widthVal)),
			h("div", "ed-actions", this.remove),
		);
		const meter = h(
			"div",
			"ed-meter",
			h("div", "ed-meter-bar", h("i", "ed-meter-ok"), this.meterFill),
			h("div", "ed-meter-row", this.meterText, this.lapText),
		);
		this.el.append(
			h("div", "ed-stage", this.canvas, this.hint),
			h(
				"div",
				"ed-panel glass",
				h(
					"div",
					"ed-head",
					this.backBtn,
					h("h2", "ed-title", "Track editor"),
					this.undoBtn,
				),
				meter,
				h("div", "section", "Draw"),
				h(
					"div",
					{ class: "ed-actions", "data-row": "" },
					this.toolSeg.el,
					this.clear,
				),
				this.cornerHead,
				this.cornerNote,
				this.cornerRows,
				h("div", "section", "Track"),
				row("Setting", this.envSeg.el),
				row("Style", this.layoutSeg.el),
				row("Hills", h("div", "slider", this.hills, this.hillsVal)),
				h("div", "ed-actions", this.reroll),
				this.issues,
				h("div", { class: "ed-foot", "data-row": "" }, this.copy, this.drive),
			),
		);

		this.backBtn.addEventListener("click", () => this.hooks.close());
		this.undoBtn.addEventListener("click", () => this.undo());
		this.clear.addEventListener("click", () => {
			if (this.spec.points.length === 0) return;
			this.pushUndo();
			this.spec.points = [];
			this.spec.start = null;
			this.selected = -1;
			this.setTool("sketch");
			this.rebuild();
		});
		const corner = (
			input: HTMLInputElement,
			key: "pick" | "elev" | "width",
		): void => {
			let started = false;
			input.addEventListener("input", () => {
				const p = this.spec.points[this.selected];
				if (!p) return;
				if (!started) this.pushUndo();
				started = true;
				p[key] = Number(input.value);
				this.rebuild();
			});
			input.addEventListener("change", () => {
				started = false;
			});
		};
		corner(this.pick, "pick");
		corner(this.elev, "elev");
		corner(this.width, "width");
		this.remove.addEventListener("click", () => this.deleteSelected());
		let hillsStarted = false;
		this.hills.addEventListener("input", () => {
			if (!hillsStarted) this.pushUndo();
			hillsStarted = true;
			this.spec.hills = Number(this.hills.value);
			this.rebuild();
		});
		this.hills.addEventListener("change", () => {
			hillsStarted = false;
		});
		this.reroll.addEventListener("click", () =>
			this.change((s) => {
				s.hillSeed = (Math.random() * 2 ** 32) >>> 0;
			}),
		);
		this.copy.addEventListener("click", () => {
			const b = this.build;
			if (!b || b.code.length === 0) return;
			const u = new URL(location.href);
			u.search = "";
			u.searchParams.set("c", toBase64Url(b.code));
			void navigator.clipboard?.writeText(u.href).then(
				() => this.flash(this.copy, "Copied"),
				() => this.flash(this.copy, "Copy failed"),
			);
		});
		this.drive.addEventListener("click", () => {
			const b = this.build;
			if (b?.track && b.issues.length === 0) this.hooks.test(b.code);
		});

		const c = this.canvas;
		c.addEventListener("pointerdown", (e) => this.down(e));
		c.addEventListener("pointermove", (e) => this.move(e));
		c.addEventListener("pointerup", (e) => this.up(e));
		c.addEventListener("pointercancel", (e) => this.up(e));
		c.addEventListener("pointerleave", () => {
			this.hover = null;
			this.queue();
		});
		c.addEventListener("keydown", (e) => {
			if (e.key === "Delete" || e.key === "Backspace") {
				this.deleteSelected();
				e.preventDefault();
			}
		});
		this.el.addEventListener("keydown", (e) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
				this.undo();
				e.preventDefault();
			}
		});
		new ResizeObserver(() => {
			this.fit();
			this.queue();
		}).observe(c);
	}

	/** Open on `spec` (a remix of a seed, a code's spec, or a blank page). */
	open(spec: TrackSpec): void {
		this.spec = clone(spec);
		this.undoStack = [];
		this.selected = -1;
		this.setTool(spec.points.length === 0 ? "sketch" : "drag");
		this.show();
		this.rebuild();
		this.fit();
	}

	/** Esc / B: drop the selection or a stroke; false = nothing left, close. */
	back(): boolean {
		if (this.stroke) {
			this.stroke = null;
			this.queue();
			return true;
		}
		if (this.selected >= 0) {
			this.select(-1);
			return true;
		}
		return false;
	}

	/**
	 * Keyboard / gamepad: shoulders pick the corner, and with the plan focused
	 * the arrows / d-pad move it. True if the action was used.
	 */
	action(a: MenuAction): boolean {
		const n = this.spec.points.length;
		if ((a === "shoulderL" || a === "shoulderR") && n > 0) {
			const dir = a === "shoulderL" ? -1 : 1;
			this.select(
				this.selected < 0
					? dir > 0
						? 0
						: n - 1
					: (this.selected + dir + n) % n,
			);
			if (document.activeElement !== this.canvas)
				this.canvas.focus({ preventScroll: true });
			return true;
		}
		if (a === "faceX") {
			this.undo();
			return true;
		}
		if (document.activeElement !== this.canvas) return false;
		if (a === "confirm") return true;
		const d =
			a === "left"
				? [-NUDGE, 0]
				: a === "right"
					? [NUDGE, 0]
					: a === "up"
						? [0, -NUDGE]
						: a === "down"
							? [0, NUDGE]
							: null;
		if (!d) return false;
		if (n === 0) return false;
		if (this.selected < 0) {
			// Down from the plan with nothing picked: into the panel.
			if (a === "down" || a === "right") return false;
			this.select(0);
			return true;
		}
		const p = this.spec.points[this.selected] as SpecPoint;
		this.pushUndo();
		p.x = snap(p.x + (d[0] as number));
		p.z = snap(p.z + (d[1] as number));
		this.rebuild();
		return true;
	}

	// ------------------------------------------------------------ editing

	private change(edit: (s: TrackSpec) => void): void {
		this.pushUndo();
		edit(this.spec);
		this.rebuild();
	}

	private pushUndo(): void {
		this.undoStack.push(clone(this.spec));
		if (this.undoStack.length > UNDO_MAX) this.undoStack.shift();
	}

	private undo(): void {
		const s = this.undoStack.pop();
		if (!s) return;
		this.spec = s;
		if (this.selected >= s.points.length) this.selected = -1;
		this.rebuild();
		this.fit();
	}

	private setTool(t: "drag" | "sketch"): void {
		this.tool = t;
		this.toolSeg.set(t);
		this.queue();
		this.refreshPanel();
	}

	private select(i: number): void {
		this.selected = i;
		this.refreshPanel();
		this.queue();
	}

	private deleteSelected(): void {
		if (this.selected < 0 || this.spec.points.length <= 4) return;
		this.pushUndo();
		this.spec.points.splice(this.selected, 1);
		this.spec.start = null;
		this.selected = Math.min(this.selected, this.spec.points.length - 1);
		this.rebuild();
	}

	/** Rebuild the road from the spec (every change), then redraw. */
	private rebuild(): void {
		this.build = this.spec.points.length > 0 ? buildSpec(this.spec) : null;
		this.refreshPanel();
		this.scheduleLap();
		this.queue();
	}

	private scheduleLap(): void {
		clearTimeout(this.lapTimer);
		const b = this.build;
		if (!b?.track || b.issues.length > 0) {
			this.lapKey = "";
			this.lapText.textContent = b?.track ? "Fix the red parts to race" : "";
			return;
		}
		const key = b.code.join(",");
		if (key === this.lapKey) return;
		this.lapKey = key;
		this.lapText.textContent = "Lap ≈ …";
		this.lapTimer = setTimeout(() => {
			void estimateLap(b.code).then((s) => {
				if (this.lapKey !== key) return;
				this.lapText.textContent =
					s > 0 ? `Lap ≈ ${formatTime(s).replace(/\d$/, "")}` : "No lap time";
			});
		}, LAP_DELAY_MS);
	}

	private refreshPanel(): void {
		const s = this.spec;
		const p = s.points[this.selected];
		this.cornerRows.hidden = !p;
		this.cornerNote.textContent = p
			? `Corner ${this.selected + 1} of ${s.points.length}`
			: s.points.length
				? "Tap a corner on the plan to shape it."
				: "Sketch a loop first.";
		if (p) {
			this.pick.value = String(p.pick);
			this.pickVal.textContent = String(p.pick);
			this.elev.value = String(p.elev);
			this.elevVal.textContent = `${p.elev > 0 ? "+" : ""}${Math.round(p.elev * SPEC_ELEV_STEP * 10) / 10} m`;
			this.width.value = String(p.width);
			this.widthVal.textContent = `${p.width > 0 ? "+" : ""}${p.width * SPEC_WIDTH_STEP} m`;
			this.remove.disabled = s.points.length <= 4;
		}
		this.envSeg.set(s.env);
		this.layoutSeg.set(s.layout);
		this.hills.value = String(s.hills);
		this.hillsVal.textContent = `${s.hills * 10}%`;
		this.undoBtn.disabled = this.undoStack.length === 0;
		this.clear.disabled = s.points.length === 0;

		const b = this.build;
		const L = b?.track?.length ?? 0;
		const span = MAX_TRACK_LENGTH * 1.1;
		this.meterFill.style.width = `${Math.min(100, (L / span) * 100)}%`;
		this.meterFill.classList.toggle(
			"bad",
			L > 0 && (L < MIN_TRACK_LENGTH || L > MAX_TRACK_LENGTH),
		);
		this.meterText.textContent =
			L > 0 ? `${Math.round(L)} m of road` : "No road yet";
		const seen = new Set<string>();
		const list: Issue[] = [];
		for (const i of b?.issues ?? [])
			if (!seen.has(i.message)) {
				seen.add(i.message);
				list.push(i);
			}
		this.issues.replaceChildren(
			...list.slice(0, 4).map((i) => h("li", "", i.message)),
		);
		this.drive.disabled = !b?.track || (b?.issues.length ?? 1) > 0;
		this.copy.disabled = !b || b.code.length === 0;
		this.hint.textContent =
			this.tool === "sketch"
				? "Draw your loop in one stroke. It closes by itself."
				: s.points.length
					? "Drag corners · drag a + to add one · tap a corner to shape it"
					: "";
	}

	// ------------------------------------------------------------ pointer

	private toWorld(e: PointerEvent): [number, number] {
		const r = this.canvas.getBoundingClientRect();
		const v = this.view;
		return [
			v.cx + (e.clientX - r.left - r.width / 2) / v.scale,
			v.cz + (e.clientY - r.top - r.height / 2) / v.scale,
		];
	}

	private toScreen(x: number, z: number): [number, number] {
		const v = this.view;
		const w = this.canvas.clientWidth;
		const hh = this.canvas.clientHeight;
		return [w / 2 + (x - v.cx) * v.scale, hh / 2 + (z - v.cz) * v.scale];
	}

	private hit(e: PointerEvent): Hit {
		const r = this.canvas.getBoundingClientRect();
		const mx = e.clientX - r.left;
		const my = e.clientY - r.top;
		const reach = e.pointerType === "touch" ? 28 : 16;
		const pts = this.spec.points;
		let best: Hit = null;
		let bestD = reach;
		pts.forEach((p, i) => {
			const [sx, sy] = this.toScreen(p.x, p.z);
			const d = Math.hypot(sx - mx, sy - my);
			if (d < bestD) {
				bestD = d;
				best = { kind: "point", index: i };
			}
		});
		if (best || pts.length >= SPEC_MAX_POINTS) return best;
		pts.forEach((p, i) => {
			const q = pts[(i + 1) % pts.length] as SpecPoint;
			const [sx, sy] = this.toScreen((p.x + q.x) / 2, (p.z + q.z) / 2);
			const d = Math.hypot(sx - mx, sy - my);
			if (d < bestD * 0.8) {
				bestD = d / 0.8;
				best = { kind: "mid", index: i };
			}
		});
		return best;
	}

	private down(e: PointerEvent): void {
		if (e.button !== 0 && e.pointerType === "mouse") return;
		this.canvas.focus({ preventScroll: true });
		const target = this.tool === "sketch" ? null : this.hit(e);
		if (target?.kind === "point") {
			this.select(target.index);
			this.drag = { index: target.index, moved: false, id: e.pointerId };
		} else if (target?.kind === "mid") {
			this.pushUndo();
			const pts = this.spec.points;
			const a = pts[target.index] as SpecPoint;
			const b = pts[(target.index + 1) % pts.length] as SpecPoint;
			pts.splice(target.index + 1, 0, {
				x: snap((a.x + b.x) / 2),
				z: snap((a.z + b.z) / 2),
				pick: Math.round((a.pick + b.pick) / 2),
				elev: Math.round((a.elev + b.elev) / 2),
				width: Math.round((a.width + b.width) / 2),
			});
			this.spec.start = null;
			this.select(target.index + 1);
			this.drag = { index: target.index + 1, moved: true, id: e.pointerId };
			this.rebuild();
		} else if (this.tool === "sketch" || this.spec.points.length === 0) {
			this.stroke = [this.toWorld(e)];
			this.strokeId = e.pointerId;
		} else {
			this.select(-1);
			return;
		}
		this.canvas.setPointerCapture(e.pointerId);
	}

	private move(e: PointerEvent): void {
		if (this.stroke && e.pointerId === this.strokeId) {
			const p = this.toWorld(e);
			const last = this.stroke[this.stroke.length - 1] as [number, number];
			if (Math.hypot(p[0] - last[0], p[1] - last[1]) * this.view.scale > 3)
				this.stroke.push(p);
			this.queue();
			return;
		}
		const d = this.drag;
		if (d && e.pointerId === d.id) {
			const p = this.spec.points[d.index];
			if (!p) return;
			if (!d.moved) this.pushUndo();
			d.moved = true;
			const [x, z] = this.toWorld(e);
			p.x = snap(x);
			p.z = snap(z);
			this.rebuild();
			return;
		}
		if (e.pointerType === "mouse") {
			const hv = this.tool === "drag" ? this.hit(e) : null;
			if (hv?.kind !== this.hover?.kind || hv?.index !== this.hover?.index) {
				this.hover = hv;
				this.canvas.style.cursor = hv ? "grab" : "";
				this.queue();
			}
		}
	}

	private up(e: PointerEvent): void {
		if (this.stroke && e.pointerId === this.strokeId) {
			const corners = sketchToCorners(this.stroke);
			this.stroke = null;
			if (corners) {
				this.pushUndo();
				this.spec.points = corners.map(([x, z]) => ({
					x: snap(x),
					z: snap(z),
					pick: 16,
					elev: 0,
					width: 0,
				}));
				this.spec.start = null;
				this.selected = -1;
				this.setTool("drag");
				this.rebuild();
				this.fit();
			} else this.queue();
		}
		if (this.drag && e.pointerId === this.drag.id) {
			if (this.drag.moved) this.spec.start = null;
			this.drag = null;
			this.rebuild();
		}
	}

	// ------------------------------------------------------------ drawing

	/** Frame the loop (or the whole buildable area when empty). */
	private fit(): void {
		const w = this.canvas.clientWidth;
		const hh = this.canvas.clientHeight;
		if (w === 0 || hh === 0) return;
		let x0 = -300;
		let x1 = 300;
		let z0 = -300;
		let z1 = 300;
		const pts = this.spec.points;
		if (pts.length > 0) {
			x0 = Math.min(...pts.map((p) => p.x));
			x1 = Math.max(...pts.map((p) => p.x));
			z0 = Math.min(...pts.map((p) => p.z));
			z1 = Math.max(...pts.map((p) => p.z));
		}
		const span = Math.min(1100, Math.max(400, x1 - x0 + 160, z1 - z0 + 160));
		const spanX = Math.max(span, x1 - x0 + 160);
		const spanZ = Math.max(span, z1 - z0 + 160);
		this.view = {
			cx: (x0 + x1) / 2,
			cz: (z0 + z1) / 2,
			scale: Math.min(w / spanX, hh / spanZ),
		};
	}

	private queue(): void {
		if (this.queued) return;
		this.queued = true;
		requestAnimationFrame(() => {
			this.queued = false;
			this.draw();
		});
	}

	private draw(): void {
		const c = this.canvas;
		const dpr = Math.min(2, devicePixelRatio || 1);
		const w = c.clientWidth;
		const hh = c.clientHeight;
		if (w === 0 || hh === 0) return;
		if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hh * dpr)) {
			c.width = Math.round(w * dpr);
			c.height = Math.round(hh * dpr);
		}
		const g = this.ctx;
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		g.fillStyle = "#0c1222";
		g.fillRect(0, 0, w, hh);
		const v = this.view;
		const S = (x: number, z: number) => this.toScreen(x, z);

		// Grid: 50 m, stronger every 250 m; the buildable square.
		g.lineWidth = 1;
		const step = 50;
		const gx0 = Math.floor((v.cx - w / 2 / v.scale) / step) * step;
		const gx1 = v.cx + w / 2 / v.scale;
		const gz0 = Math.floor((v.cz - hh / 2 / v.scale) / step) * step;
		const gz1 = v.cz + hh / 2 / v.scale;
		for (let x = gx0; x <= gx1; x += step) {
			g.strokeStyle =
				x % 250 === 0 ? "rgba(255,255,255,0.09)" : "rgba(255,255,255,0.04)";
			const [sx] = S(x, 0);
			g.beginPath();
			g.moveTo(sx, 0);
			g.lineTo(sx, hh);
			g.stroke();
		}
		for (let z = gz0; z <= gz1; z += step) {
			g.strokeStyle =
				z % 250 === 0 ? "rgba(255,255,255,0.09)" : "rgba(255,255,255,0.04)";
			const [, sy] = S(0, z);
			g.beginPath();
			g.moveTo(0, sy);
			g.lineTo(w, sy);
			g.stroke();
		}
		const [bx0, bz0] = S(-SPEC_EXTENT, -SPEC_EXTENT);
		const [bx1, bz1] = S(SPEC_EXTENT, SPEC_EXTENT);
		g.strokeStyle = "rgba(143,123,255,0.35)";
		g.setLineDash([6, 6]);
		g.strokeRect(bx0, bz0, bx1 - bx0, bz1 - bz0);
		g.setLineDash([]);

		const b = this.build;
		const t = b?.track;
		if (t) {
			const n = t.count;
			const P = t.position;
			let y0 = Number.POSITIVE_INFINITY;
			let y1 = Number.NEGATIVE_INFINITY;
			for (let i = 0; i < n; i++) {
				y0 = Math.min(y0, P[i * 3 + 1] as number);
				y1 = Math.max(y1, P[i * 3 + 1] as number);
			}
			const yr = Math.max(1, y1 - y0);
			g.lineCap = "round";
			// Kerbs (setting colour) under the asphalt, shaded by height.
			const seg = (i: number, extra: number, style: string) => {
				const j = (i + 2) % n;
				const [ax, ay] = S(P[i * 3] as number, P[i * 3 + 2] as number);
				const [cx, cy] = S(P[j * 3] as number, P[j * 3 + 2] as number);
				g.strokeStyle = style;
				g.lineWidth = Math.max(2, ((t.width[i] as number) + extra) * v.scale);
				g.beginPath();
				g.moveTo(ax, ay);
				g.lineTo(cx, cy);
				g.stroke();
			};
			for (let i = 0; i < n; i += 2) seg(i, 2.4, ENV_EDGE[this.spec.env]);
			for (let i = 0; i < n; i += 2) {
				const u = ((P[i * 3 + 1] as number) - y0) / yr;
				const l = Math.round(26 + u * 30);
				seg(i, 0, `hsl(228 18% ${l}%)`);
			}
			// Problems on the road, in red.
			for (const is of b.issues) {
				if (is.from < 0) continue;
				const len = (is.to - is.from + n) % n;
				for (let o = 0; o <= len; o += 2)
					seg((is.from + o) % n, 3, "rgba(255,77,106,0.85)");
			}
			// Crests (jumps): amber ticks across the road.
			for (const cr of b.crests) {
				const i = Math.round(cr.at * n) % n;
				this.across(t, i, 1.4, "#ffb547", 4);
			}
			// Start line and the direction of travel.
			this.across(t, 0, 1.2, "#ffffff", 4);
			const [ax, ay] = S(P[0] as number, P[2] as number);
			const k = Math.min(n - 1, Math.round(30 / t.spacing));
			const [cx, cy] = S(P[k * 3] as number, P[k * 3 + 2] as number);
			const ang = Math.atan2(cy - ay, cx - ax);
			g.save();
			g.translate(cx, cy);
			g.rotate(ang);
			g.fillStyle = "#ffffff";
			g.beginPath();
			g.moveTo(8, 0);
			g.lineTo(-6, -6);
			g.lineTo(-6, 6);
			g.closePath();
			g.fill();
			g.restore();
		}
		// Problems that keep the road from being built: rings at the corner.
		for (const is of b?.issues ?? []) {
			if (is.from >= 0 || (is.x === 0 && is.z === 0 && is.point < 0)) continue;
			const [sx, sy] = S(is.x, is.z);
			g.strokeStyle = "#ff4d6a";
			g.lineWidth = 3;
			g.beginPath();
			g.arc(sx, sy, 18, 0, Math.PI * 2);
			g.stroke();
		}

		// The corners: the editable polygon.
		const pts = this.spec.points;
		if (pts.length > 0) {
			g.strokeStyle = "rgba(255,255,255,0.28)";
			g.lineWidth = 1.5;
			g.setLineDash([4, 6]);
			g.beginPath();
			pts.forEach((p, i) => {
				const [sx, sy] = S(p.x, p.z);
				if (i === 0) g.moveTo(sx, sy);
				else g.lineTo(sx, sy);
			});
			g.closePath();
			g.stroke();
			g.setLineDash([]);
			if (this.tool === "drag" && pts.length < SPEC_MAX_POINTS)
				pts.forEach((p, i) => {
					const q = pts[(i + 1) % pts.length] as SpecPoint;
					const [sx, sy] = S((p.x + q.x) / 2, (p.z + q.z) / 2);
					const on = this.hover?.kind === "mid" && this.hover.index === i;
					g.fillStyle = on ? "rgba(77,232,255,0.9)" : "rgba(255,255,255,0.18)";
					g.beginPath();
					g.arc(sx, sy, on ? 7 : 5, 0, Math.PI * 2);
					g.fill();
					g.strokeStyle = on ? "#0c1222" : "rgba(255,255,255,0.7)";
					g.lineWidth = 1.5;
					g.beginPath();
					g.moveTo(sx - 3, sy);
					g.lineTo(sx + 3, sy);
					g.moveTo(sx, sy - 3);
					g.lineTo(sx, sy + 3);
					g.stroke();
				});
			pts.forEach((p, i) => {
				const [sx, sy] = S(p.x, p.z);
				const sel = i === this.selected;
				const hov = this.hover?.kind === "point" && this.hover.index === i;
				g.fillStyle = sel
					? "#4de8ff"
					: hov
						? "#ffffff"
						: "rgba(255,255,255,0.85)";
				g.strokeStyle = "#0c1222";
				g.lineWidth = 2;
				g.beginPath();
				g.arc(sx, sy, sel ? 9 : 6.5, 0, Math.PI * 2);
				g.fill();
				g.stroke();
				if (p.elev !== 0 || sel) {
					g.fillStyle = sel ? "#4de8ff" : "rgba(255,255,255,0.75)";
					g.font = "600 11px system-ui, sans-serif";
					g.fillText(
						p.elev === 0
							? `${i + 1}`
							: `${p.elev > 0 ? "▲" : "▼"} ${Math.abs(Math.round(p.elev * SPEC_ELEV_STEP))} m`,
						sx + 12,
						sy - 10,
					);
				}
			});
		}

		// A stroke being sketched, and the ghost segment that closes it.
		const st = this.stroke;
		if (st && st.length > 0) {
			g.strokeStyle = "#4de8ff";
			g.lineWidth = 4;
			g.lineJoin = "round";
			g.beginPath();
			st.forEach(([x, z], i) => {
				const [sx, sy] = S(x, z);
				if (i === 0) g.moveTo(sx, sy);
				else g.lineTo(sx, sy);
			});
			g.stroke();
			const [fx, fy] = S(...(st[0] as [number, number]));
			const [lx, ly] = S(...(st[st.length - 1] as [number, number]));
			g.strokeStyle = "rgba(77,232,255,0.5)";
			g.setLineDash([8, 8]);
			g.beginPath();
			g.moveTo(lx, ly);
			g.lineTo(fx, fy);
			g.stroke();
			g.setLineDash([]);
			g.fillStyle = "#4de8ff";
			g.beginPath();
			g.arc(fx, fy, 6, 0, Math.PI * 2);
			g.fill();
		}
	}

	/** A short bar across the road at sample i. */
	private across(
		t: NonNullable<SpecBuild["track"]>,
		i: number,
		over: number,
		style: string,
		lw: number,
	): void {
		const P = t.position;
		const R = t.right;
		const half = ((t.width[i] as number) / 2) * over;
		const x = P[i * 3] as number;
		const z = P[i * 3 + 2] as number;
		const [ax, ay] = this.toScreen(
			x - (R[i * 3] as number) * half,
			z - (R[i * 3 + 2] as number) * half,
		);
		const [bx, by] = this.toScreen(
			x + (R[i * 3] as number) * half,
			z + (R[i * 3 + 2] as number) * half,
		);
		const g = this.ctx;
		g.strokeStyle = style;
		g.lineWidth = lw;
		g.lineCap = "butt";
		g.beginPath();
		g.moveTo(ax, ay);
		g.lineTo(bx, by);
		g.stroke();
		g.lineCap = "round";
	}

	private flash(b: HTMLButtonElement, text: string): void {
		const was = b.textContent;
		b.textContent = text;
		setTimeout(() => {
			b.textContent = was;
		}, 1400);
	}
}

let styled = false;
function injectStyle(): void {
	if (styled) return;
	styled = true;
	document.head.append(h("style", "", CSS));
}

const CSS = `
.editor { display: grid; grid-template-columns: 1fr minmax(300px, 340px); background: #0c1222; }
.editor .ed-stage { position: relative; min-width: 0; min-height: 0; }
.editor .ed-canvas { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
.editor .ed-canvas:focus-visible { box-shadow: inset 0 0 0 2px rgba(77,232,255,0.6); }
.editor .ed-hint { position: absolute; left: 50%; bottom: calc(18px + var(--sb)); transform: translateX(-50%);
	padding: 8px 14px; border-radius: 99px; background: rgba(12,18,34,0.7); color: var(--dim);
	font-size: 13px; pointer-events: none; white-space: nowrap; }
.editor .ed-hint:empty { display: none; }
.editor .ed-panel { display: flex; flex-direction: column; gap: 6px; padding: calc(14px + var(--st)) calc(16px + var(--sr)) calc(14px + var(--sb)) 16px;
	overflow-y: auto; border-width: 0 0 0 1px; border-radius: 0; }
.editor .ed-head { display: flex; align-items: center; gap: 10px; }
.editor .ed-title { flex: 1; margin: 0; font-size: 20px; font-weight: 850; letter-spacing: -0.01em; transform: skewX(-8deg); }
.editor .section { margin-top: 10px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--faint); }
.editor .ed-note { font-size: 13px; color: var(--dim); }
.editor .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 40px; }
.editor .row-label { font-size: 14px; font-weight: 600; }
.editor .row-c { display: flex; align-items: center; gap: 8px; }
.editor .seg button { padding: 0 10px; font-size: 13px; }
.editor input[type="range"] { width: 120px; }
.editor .slider-v { width: 52px; }
.editor .ed-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.editor .ed-meter { margin-top: 8px; }
.editor .ed-meter-bar { position: relative; height: 8px; border-radius: 99px; background: rgba(255,255,255,0.08); overflow: hidden; }
.editor .ed-meter-ok { position: absolute; top: 0; bottom: 0; left: ${(MIN_TRACK_LENGTH / (MAX_TRACK_LENGTH * 1.1)) * 100}%;
	width: ${((MAX_TRACK_LENGTH - MIN_TRACK_LENGTH) / (MAX_TRACK_LENGTH * 1.1)) * 100}%; background: rgba(77,232,255,0.14); }
.editor .ed-meter-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 99px; background: var(--accent); transition: width 0.15s ease; }
.editor .ed-meter-fill.bad { background: var(--red); }
.editor .ed-meter-row { display: flex; justify-content: space-between; margin-top: 6px; font-size: 13px; color: var(--dim); font-variant-numeric: tabular-nums; }
.editor .ed-lap { color: var(--text); font-weight: 650; }
.editor .ed-issues { margin: 8px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.editor .ed-issues li { padding: 8px 10px; border-radius: 10px; background: rgba(255,77,106,0.14); border: 1px solid rgba(255,77,106,0.4); font-size: 13px; line-height: 1.35; }
.editor .ed-foot { margin-top: auto; padding-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.editor .ed-drive { height: 52px; padding: 0 26px; font-size: 18px; }
@media (max-width: 760px), (max-height: 480px) {
	.editor { grid-template-columns: 1fr minmax(240px, 280px); }
	.editor .ed-panel { gap: 2px; padding-top: calc(8px + var(--st)); }
	.editor .row { min-height: 34px; }
	.editor input[type="range"] { width: 90px; }
	.editor .ed-title { font-size: 16px; }
}
`;
