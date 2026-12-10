/**
 * Track editor (loaded on demand from the title, pause and results menus).
 *
 * It edits the real track in the 3D world. The camera orbits, pans and zooms
 * over the rendered road and scenery (Top view for a plan, Frame to see it
 * all). Corners are balls on stems: drag one across the ground to move it
 * (edges snap to 15 degree steps, or a 5 m grid), Shift-drag or pull its
 * arrow to raise it, and shape the selected corner right on the road: the
 * grips at the road edges set its width, the magenta grip on the inside its
 * roominess, the amber one over the outside its banking. A + between two
 * corners, a double-click on the road, or N adds a corner; Delete removes
 * one. Features (pads, mud, oil, sweepers, planters, trams, ramps) are pins
 * above the road: tap the road to place one, drag it along, Delete it.
 * Start from a quick shape or sketch a loop in one stroke.
 *
 * Every change rebuilds the road through buildSpec, the path races use: a
 * few ms, so it runs on every pointer move and a soft ghost of the new road
 * follows the drag at once. The 3D world (terrain, road, scenery) is rebuilt
 * from that road once the pointer rests, then the ghost goes. checkTrack's
 * problems glow red on the road itself (soft-edged, breathing gently unless
 * calm mode is on), and a bot lap in the solo worker estimates the lap time.
 * Undo and redo cover every change; Test drive races the track at once, and
 * Remix (pause or results) comes back to it with the history intact.
 */
import { estimateLap } from "../../net/session.ts";
import {
	ALL_ENVIRONMENTS,
	ALL_LAYOUTS,
	buildSpec,
	type Environment,
	type Issue,
	type Layout,
	MAX_TRACK_LENGTH,
	MIN_TRACK_LENGTH,
	pinToFeature,
	quantizeSpec,
	rampFeature,
	SPEC_BANK_MAX,
	SPEC_BANK_MIN,
	SPEC_ELEV_MAX,
	SPEC_ELEV_MIN,
	SPEC_ELEV_STEP,
	SPEC_FRACTION,
	SPEC_GRID,
	SPEC_HILLS_MAX,
	SPEC_MAX_FEATURES,
	SPEC_MAX_POINTS,
	SPEC_MIN_POINTS,
	SPEC_PICK_MAX,
	SPEC_RAMP,
	SPEC_WIDTH_MAX,
	SPEC_WIDTH_MIN,
	SPEC_WIDTH_STEP,
	type SpecBuild,
	type SpecFeature,
	type SpecPoint,
	type Track,
	type TrackSpec,
	toBase64Url,
	trackFeatures,
} from "../../sim/index.ts";
import type { MenuAction } from "../input/index.ts";
import type { CameraShot } from "../render/index.ts";
import { formatTime, h } from "../ui/dom.ts";
import { Screen } from "../ui/screens.ts";
import { History } from "./history.ts";
import { OrbitCamera, PITCH_TOP, type Ray } from "./orbit.ts";
import {
	hitLevel,
	hitRoad,
	hitUpright,
	nearestSample,
	roadPoint,
	sampleAt,
} from "./pick.ts";
import {
	type Band,
	type Beam,
	EditorScene,
	type Marker,
	PROBLEM,
	type Spot,
} from "./scene.ts";
import { QUICK_SHAPES, sketchToCorners } from "./shapes.ts";
import { type Guide, snapCorner } from "./snap.ts";

export interface EditorHooks {
	/** Race the track now (a valid code). */
	test(code: Uint8Array): void;
	/** Leave the editor. */
	close(): void;
}

/** Arrow keys / d-pad move the selected corner this far (m). */
const NUDGE = 2;
/** Pause after the last change before the bot lap runs (ms). */
const LAP_DELAY_MS = 600;
/** The 3D world follows the road this long after the last change (ms)... */
const WORLD_DELAY_MS = 90;
/** ...or after the pointer rests mid-drag. */
const WORLD_DRAG_DELAY_MS = 380;
/** Pointer travel (CSS px) that turns a press into a drag. */
const DRAG_PX = 5;
/** Handle sizes on screen (radius, CSS px) and how high corners float. */
const CORNER_PX = 9;
const LIFT_PX = 30;

type Tool = "shape" | "features" | "sketch";
type Grip = "corner" | "mid" | "height" | "width" | "room" | "bank" | "feature";

/** Feature kinds to place: the features system's pins (1-4, 6, 7) and ramps. */
const FEATURE_KINDS = [
	"1",
	"2",
	"3",
	"4",
	"6",
	"7",
	String(SPEC_RAMP),
] as const;
const FEATURE_LABEL: Record<number, string> = {
	1: "Pad",
	2: "Mud",
	3: "Oil",
	4: "Sweeper",
	6: "Planter",
	7: "Tram",
	[SPEC_RAMP]: "Ramp",
};
const FEATURE_NAME: Record<number, string> = {
	1: "Boost pad",
	2: "Mud on the inside of a corner",
	3: "Oil slick",
	4: "Sweeper gate",
	6: "Planter (solid; drive round it)",
	7: "Tram crossing (a tram runs across the road and back)",
	[SPEC_RAMP]: "Ramp",
};
const FEATURE_COLOR: Record<number, number> = {
	1: 0x4de8ff,
	2: 0xa8743f,
	3: 0xb58cff,
	4: 0xff4fd8,
	6: 0x8fd16a,
	7: 0xffd23f,
	[SPEC_RAMP]: 0xffb547,
};

const ENV_LABEL: Record<Environment, string> = {
	meadow: "Meadow",
	canyon: "Canyon",
	alpine: "Alpine",
	coast: "Coast",
	skyway: "Skyway",
	city: "City",
};
const LAYOUT_LABEL: Record<Layout, string> = {
	classic: "Classic",
	speedway: "Sweeping",
	technical: "Twisty",
	ribbon: "Ribbon",
	streets: "Streets",
};

const C = {
	corner: 0x4de8ff,
	hover: 0xb8f6ff,
	sel: 0xffffff,
	mid: 0x1b2547,
	shade: 0x0c1226,
	height: 0x4de8ff,
	width: 0x8f7bff,
	room: 0xff5fcf,
	bank: 0xffb547,
	guide: 0x4de8ff,
};

const clone = (s: TrackSpec): TrackSpec => ({
	...s,
	points: s.points.map((p) => ({ ...p })),
	features: s.features?.map((f) => ({ ...f })) ?? null,
});
const specKey = (s: TrackSpec) => JSON.stringify(quantizeSpec(s));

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

/** A press on the stage, from down to up. */
type Gesture =
	| { kind: "press"; id: number; sx: number; sy: number; button: number }
	| { kind: "orbit"; id: number; sx: number; sy: number }
	| { kind: "pan"; id: number; sx: number; sy: number }
	| {
			kind: "pinch";
			a: number;
			b: number;
			d: number;
			ang: number;
			mx: number;
			my: number;
	  }
	| { kind: "stroke"; id: number; pts: [number, number][]; y: number }
	| {
			kind: "grip";
			id: number;
			grip: Grip;
			index: number;
			moved: boolean;
			sx: number;
			sy: number;
			/** Grab offset (corner), start values (others). */
			ox: number;
			oz: number;
			y0: number;
			v0: number;
			/** Corner apex sample and its frame (width / bank). */
			i: number;
	  };

interface Target {
	grip: Grip;
	index: number;
	x: number;
	y: number;
	z: number;
	px: number;
}

export class Editor extends Screen {
	/** Objects the renderer adds to its scene while the editor is open. */
	readonly scene = new EditorScene();
	/** Rebuild timings (ms): the last buildSpec and the last world rebuild. */
	readonly stats = { spec: 0, specAvg: 0, world: 0, worldAvg: 0 };

	private spec: TrackSpec;
	private build: SpecBuild | null = null;
	/** The last build that made a road (handle heights, picking). */
	private good: Track | null = null;
	/** The road the 3D world should show (follows `build` after a pause). */
	private worldTrack: Track | null = null;
	private worldAt = 0;
	private worldAsked = 0;
	private worldPending = false;
	/** The spec this editor was opened on (reopening it resumes). */
	private origin = "";
	private readonly history = new History<TrackSpec>(clone, specKey, 120);
	private dirty = false;
	private sel = -1;
	private featSel = -1;
	private featKind = 1;
	private tool: Tool = "shape";
	private snapOn = true;
	private readonly cam = new OrbitCamera();
	private gesture: Gesture | null = null;
	private readonly pointers = new Map<number, { x: number; y: number }>();
	private hover: Target | null = null;
	private hoverRoad: { x: number; y: number; z: number } | null = null;
	private guides: Guide[] = [];
	private targets: Target[] = [];
	/** Per corner: the road sample nearest it, and the road height there. */
	private apex: number[] = [];
	private baseY: number[] = [];
	private lapKey = "";
	private lapTimer: ReturnType<typeof setTimeout> | undefined;
	private time = 0;
	private freeW = 1;
	private lastTap = { t: 0, x: 0, y: 0 };

	private readonly stage = h("div", {
		class: "ed-stage",
		tabindex: 0,
		"aria-label": "Track view: drag corners, scroll to zoom",
	});
	private readonly ink = h("canvas", "ed-ink");
	private readonly hint = h("div", "ed-hint");
	private readonly panel = h("aside", "ed-panel glass");
	private readonly backBtn = chip("Back");
	private readonly undoBtn = chip("Undo");
	private readonly redoBtn = chip("Redo");
	private readonly toolSeg = seg(
		"Tool",
		["shape", "features", "sketch"] as const,
		(v) => (v === "shape" ? "Shape" : v === "features" ? "Features" : "Sketch"),
		(v) => this.setTool(v),
	);
	private readonly topBtn = chip("Top view", "chip-btn ed-tog");
	private readonly frameBtn = chip("Frame", "chip-btn");
	private readonly snapBtn = chip("Snap", "chip-btn ed-tog");

	private readonly cornerHead = h("div", "section", "Corner");
	private readonly cornerNote = h("div", "ed-note");
	private readonly pick = range(0, SPEC_PICK_MAX);
	private readonly pickVal = h("span", "slider-v");
	private readonly elev = range(SPEC_ELEV_MIN, SPEC_ELEV_MAX);
	private readonly elevVal = h("span", "slider-v");
	private readonly width = range(SPEC_WIDTH_MIN, SPEC_WIDTH_MAX);
	private readonly widthVal = h("span", "slider-v");
	private readonly bank = range(SPEC_BANK_MIN, SPEC_BANK_MAX);
	private readonly bankVal = h("span", "slider-v");
	private readonly cornerRows: HTMLElement;
	private readonly addBtn = chip("Add corner");
	private readonly remove = chip("Delete corner");

	private readonly featHead = h("div", "section", "Features");
	private readonly featNote = h("div", "ed-note");
	private readonly featSeg = seg(
		"Feature to place",
		FEATURE_KINDS,
		(v) => FEATURE_LABEL[Number(v)] ?? v,
		(v) => {
			this.featKind = Number(v);
			this.featSeg.set(v);
		},
	);
	private readonly featRemove = chip("Remove");
	private readonly featAuto = chip("Place automatically");
	private readonly featRows = h(
		"div",
		"ed-feat",
		this.featSeg.el,
		h("div", "ed-actions", this.featRemove, this.featAuto),
	);
	private readonly sketchNote = h(
		"div",
		"ed-note",
		"Draw the loop in one stroke on the plan. It closes by itself.",
	);

	private readonly shapeBtns = QUICK_SHAPES.map((s) => {
		const b = h(
			"button",
			{ class: "ed-shape", type: "button", title: s.blurb },
			h("span", "ed-shape-name", s.name),
		);
		b.prepend(shapeIcon(s.points));
		b.addEventListener("click", () => this.useShape(s.points));
		return b;
	});

	private readonly envSeg = seg(
		"Setting",
		ALL_ENVIRONMENTS,
		(v) => ENV_LABEL[v],
		(v) => this.change((s) => (s.env = v)),
	);
	private readonly layoutSeg = seg(
		"Style",
		ALL_LAYOUTS,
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

	constructor(private readonly hooks: EditorHooks) {
		super("editor", "editor");
		injectStyle();
		this.spec = blankSpec();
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
			row("Banking", h("div", "slider", this.bank, this.bankVal)),
			h("div", "ed-actions", this.addBtn, this.remove),
		);
		const meter = h(
			"div",
			"ed-meter",
			h("div", "ed-meter-bar", h("i", "ed-meter-ok"), this.meterFill),
			h("div", "ed-meter-row", this.meterText, this.lapText),
		);
		this.panel.append(
			h(
				"div",
				"ed-head",
				this.backBtn,
				h("h2", "ed-title", "Track editor"),
				this.undoBtn,
				this.redoBtn,
			),
			meter,
			this.issues,
			h(
				"div",
				{ class: "ed-actions ed-tools", "data-row": "" },
				this.toolSeg.el,
			),
			this.cornerHead,
			this.cornerNote,
			this.cornerRows,
			this.featHead,
			this.featNote,
			this.featRows,
			this.sketchNote,
			h("div", "section", "Start from"),
			h("div", { class: "ed-shapes", "data-row": "" }, ...this.shapeBtns),
			h("div", "section", "Track"),
			row("Setting", this.envSeg.el),
			row("Style", this.layoutSeg.el),
			row("Hills", h("div", "slider", this.hills, this.hillsVal)),
			h("div", "ed-actions", this.reroll),
			h("div", { class: "ed-foot", "data-row": "" }, this.copy, this.drive),
		);
		this.el.append(
			this.stage,
			this.ink,
			this.hint,
			h(
				"div",
				{ class: "ed-bar glass", "data-row": "" },
				this.topBtn,
				this.frameBtn,
				this.snapBtn,
			),
			this.panel,
		);

		this.backBtn.addEventListener("click", () => this.hooks.close());
		this.undoBtn.addEventListener("click", () => this.undo());
		this.redoBtn.addEventListener("click", () => this.redo());
		this.topBtn.addEventListener("click", () => this.toggleTop());
		this.frameBtn.addEventListener("click", () => this.frameAll());
		this.snapBtn.addEventListener("click", () => {
			this.snapOn = !this.snapOn;
			this.refreshPanel();
		});
		const slider = (
			input: HTMLInputElement,
			key: "pick" | "elev" | "width" | "bank",
		): void => {
			let started = false;
			input.addEventListener("input", () => {
				const p = this.spec.points[this.sel];
				if (!p) return;
				if (!started) this.history.record(this.spec);
				started = true;
				p[key] = Number(input.value);
				this.touch();
			});
			input.addEventListener("change", () => {
				started = false;
				this.history.settle(this.spec);
				this.refreshPanel();
			});
		};
		slider(this.pick, "pick");
		slider(this.elev, "elev");
		slider(this.width, "width");
		slider(this.bank, "bank");
		this.addBtn.addEventListener("click", () => this.insertAfter(this.sel));
		this.remove.addEventListener("click", () => this.deleteSelected());
		this.featSeg.set("1");
		this.featRemove.addEventListener("click", () => this.deleteFeature());
		this.featAuto.addEventListener("click", () => {
			if (this.spec.features === null) return;
			this.featSel = -1;
			this.change((s) => {
				s.features = null;
			});
		});
		let hillsStarted = false;
		this.hills.addEventListener("input", () => {
			if (!hillsStarted) this.history.record(this.spec);
			hillsStarted = true;
			this.spec.hills = Number(this.hills.value);
			this.touch();
		});
		this.hills.addEventListener("change", () => {
			hillsStarted = false;
			this.history.settle(this.spec);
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
		this.drive.addEventListener("click", () => this.testDrive());

		const st = this.stage;
		st.addEventListener("pointerdown", (e) => this.down(e));
		st.addEventListener("pointermove", (e) => this.move(e));
		st.addEventListener("pointerup", (e) => this.up(e));
		st.addEventListener("pointercancel", (e) => this.up(e, true));
		st.addEventListener("pointerleave", (e) => {
			if (e.pointerType === "mouse" && !this.gesture) {
				this.hover = null;
				this.hoverRoad = null;
			}
		});
		st.addEventListener("contextmenu", (e) => e.preventDefault());
		st.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
		st.addEventListener("dblclick", (e) =>
			this.doubleTap(e.clientX, e.clientY),
		);
		this.el.addEventListener("keydown", (e) => this.key(e));
		new ResizeObserver(() => this.layout()).observe(this.el);
	}

	// ------------------------------------------------------------ shell API

	/** The road the 3D world should show (null: keep what is there). */
	get world(): Track | null {
		return this.worldTrack;
	}

	/**
	 * Open on `spec` (a remix of a seed, a code's spec, or a blank page). The
	 * spec it was last opened on, or the track it was left on, resumes where
	 * it was, history and camera included.
	 */
	open(spec: TrackSpec): void {
		const key = specKey(spec);
		const resume =
			this.build !== null &&
			(key === this.origin || key === specKey(this.spec));
		if (!resume) {
			this.origin = key;
			this.spec = clone(spec);
			if (this.spec.points.length < SPEC_MIN_POINTS) {
				// A blank page starts from the first quick shape.
				this.spec.points = clone({
					...this.spec,
					points: QUICK_SHAPES[0]?.points ?? [],
				}).points;
				this.spec.start = null;
				this.spec.features = null;
			}
			this.history.clear();
			this.sel = -1;
			this.featSel = -1;
			this.worldTrack = null;
			this.good = null;
			this.setTool("shape");
			this.rebuild();
			this.worldAt = 0;
		}
		this.show();
		this.layout();
		this.refreshPanel();
		if (!resume) {
			this.cam.goal.pitch = 0.78;
			this.cam.goal.yaw = 0.6;
			this.frameAll();
			this.cam.snap();
		}
		this.stage.focus({ preventScroll: true });
	}

	/** Esc / B: drop a stroke, gesture or selection; false = nothing left, close. */
	back(): boolean {
		if (this.gesture) {
			this.endGesture(true);
			return true;
		}
		if (this.tool === "sketch") {
			this.setTool("shape");
			return true;
		}
		if (this.featSel >= 0) {
			this.featSel = -1;
			this.refreshPanel();
			return true;
		}
		if (this.sel >= 0) {
			this.select(-1);
			return true;
		}
		return false;
	}

	/**
	 * Keyboard / gamepad: shoulders pick the corner (or feature), X undoes,
	 * Y toggles the top view, and with the view focused the arrows / d-pad
	 * move the selection (or the camera). True if the action was used.
	 */
	action(a: MenuAction): boolean {
		if (a === "faceX") {
			this.undo();
			return true;
		}
		if (a === "faceY") {
			this.toggleTop();
			return true;
		}
		if (a === "shoulderL" || a === "shoulderR") {
			const dir = a === "shoulderL" ? -1 : 1;
			if (this.tool === "features") this.cycleFeature(dir);
			else {
				const n = this.spec.points.length;
				if (n > 0)
					this.select(
						this.sel < 0 ? (dir > 0 ? 0 : n - 1) : (this.sel + dir + n) % n,
					);
				this.lookAtSelection();
			}
			if (document.activeElement !== this.stage)
				this.stage.focus({ preventScroll: true });
			return true;
		}
		if (document.activeElement !== this.stage) return false;
		if (a === "confirm") return true;
		const dx = a === "left" ? -1 : a === "right" ? 1 : 0;
		const dy = a === "up" ? 1 : a === "down" ? -1 : 0;
		if (dx === 0 && dy === 0) return false;
		if (this.tool === "features") return this.nudgeFeature(dx, dy);
		const p = this.spec.points[this.sel];
		const ax = this.cam.screenAxes();
		if (!p) {
			// Nothing picked: the arrows fly the camera.
			this.cam.pan(-dx * 60, dy * 60);
			return true;
		}
		this.history.record(this.spec);
		p.x = clampSpec(p.x + (ax.rx * dx + ax.ux * dy) * NUDGE);
		p.z = clampSpec(p.z + (ax.rz * dx + ax.uz * dy) * NUDGE);
		this.touch();
		return true;
	}

	/**
	 * Per frame while open: camera, gamepad camera, rebuilds and the 3D
	 * handles. `busy`: the renderer is still building or warming a world.
	 * Returns the camera pose for the renderer.
	 */
	frame(dt: number, busy: boolean, calm: boolean): CameraShot {
		this.time += dt;
		this.padCamera(dt);
		this.cam.update(dt);
		if (this.dirty) this.rebuild();
		const now = performance.now();
		const b = this.build;
		if (b?.track && b.track !== this.worldTrack && now >= this.worldAt) {
			this.worldTrack = b.track;
			this.worldAsked = now;
			this.worldPending = true;
		}
		if (this.worldPending && !busy && now - this.worldAsked > 20) {
			// The world caught up: how long the rebuild took, all told.
			this.worldPending = false;
			const ms = now - this.worldAsked;
			this.stats.world = ms;
			this.stats.worldAvg = this.stats.worldAvg
				? this.stats.worldAvg * 0.7 + ms * 0.3
				: ms;
		}
		const lagging = !!b?.track && (b.track !== this.worldTrack || busy);
		this.scene.setGhost(lagging ? (b?.track ?? null) : null, this.lift());
		this.scene.pulse.value = calm ? 1 : 0.82 + 0.18 * Math.sin(this.time * 2.4);
		this.drawScene();
		this.drawInk();
		return this.cam.shot();
	}

	/** The world's road, for parking a kart on it (scale). */
	get parkTrack(): Track | null {
		return this.worldTrack;
	}

	// ------------------------------------------------------------ editing

	/** Record, edit, rebuild. */
	private change(edit: (s: TrackSpec) => void): void {
		this.history.record(this.spec);
		edit(this.spec);
		// Picking what was already picked leaves no step.
		this.history.settle(this.spec);
		this.touch();
	}

	/** The spec changed: rebuild on the next frame, the world a bit later. */
	private touch(): void {
		this.dirty = true;
		const g = this.gesture;
		this.worldAt =
			performance.now() +
			(g?.kind === "grip" || g?.kind === "stroke"
				? WORLD_DRAG_DELAY_MS
				: WORLD_DELAY_MS);
		this.refreshPanel();
	}

	private undo(): void {
		const s = this.history.undo(this.spec);
		if (s) this.restore(s);
	}

	private redo(): void {
		const s = this.history.redo(this.spec);
		if (s) this.restore(s);
	}

	private restore(s: TrackSpec): void {
		this.spec = s;
		if (this.sel >= s.points.length) this.sel = -1;
		if (this.featSel >= (s.features?.length ?? 0)) this.featSel = -1;
		this.dirty = true;
		this.worldAt = performance.now() + WORLD_DELAY_MS;
		this.refreshPanel();
	}

	private setTool(t: Tool): void {
		if (this.gesture) this.endGesture(true);
		const was = this.tool;
		this.tool = t;
		this.toolSeg.set(t);
		if (t === "sketch" && was !== "sketch") {
			// Sketching is done on the plan.
			this.cam.goal.pitch = PITCH_TOP;
			this.frameAll(true);
		}
		this.refreshPanel();
	}

	private select(i: number): void {
		this.sel = i;
		this.refreshPanel();
		this.refreshBands();
	}

	private deleteSelected(): void {
		if (this.sel < 0 || this.spec.points.length <= SPEC_MIN_POINTS) return;
		this.history.record(this.spec);
		this.spec.points.splice(this.sel, 1);
		this.sel = Math.min(this.sel, this.spec.points.length - 1);
		this.touch();
	}

	/** A corner halfway along the edge after corner `i` (or at x, z). */
	private insertAfter(i: number, at?: { x: number; z: number }): number {
		const pts = this.spec.points;
		if (i < 0 || pts.length >= SPEC_MAX_POINTS) return -1;
		const a = pts[i] as SpecPoint;
		const b = pts[(i + 1) % pts.length] as SpecPoint;
		this.history.record(this.spec);
		const ba = a.bank ?? 0;
		const bb = b.bank ?? 0;
		const bank = Math.round((ba + bb) / 2);
		pts.splice(i + 1, 0, {
			x: clampSpec(at ? at.x : (a.x + b.x) / 2),
			z: clampSpec(at ? at.z : (a.z + b.z) / 2),
			pick: Math.round((a.pick + b.pick) / 2),
			elev: Math.round((a.elev + b.elev) / 2),
			width: Math.round((a.width + b.width) / 2),
			...(bank ? { bank } : {}),
		});
		this.sel = i + 1;
		this.touch();
		return i + 1;
	}

	private useShape(points: readonly SpecPoint[]): void {
		this.change((s) => {
			s.points = points.map((p) => ({ ...p }));
			s.start = null;
			s.features = null;
		});
		this.sel = -1;
		this.featSel = -1;
		this.setTool("shape");
		this.rebuild();
		this.frameAll();
	}

	private testDrive(): void {
		if (this.dirty) this.rebuild();
		const b = this.build;
		if (b?.track && b.issues.length === 0) this.hooks.test(b.code);
	}

	/** Rebuild the road from the spec (every change), then the panel. */
	private rebuild(): void {
		this.dirty = false;
		const t0 = performance.now();
		this.build =
			this.spec.points.length >= SPEC_MIN_POINTS ? buildSpec(this.spec) : null;
		// A reshaped loop whose start is no longer calm: back to the calmest stretch.
		if (
			this.spec.start !== null &&
			this.build?.issues.some((i) => i.kind === "start")
		) {
			this.spec.start = null;
			this.build = buildSpec(this.spec);
		}
		const ms = performance.now() - t0;
		this.stats.spec = ms;
		this.stats.specAvg = this.stats.specAvg
			? this.stats.specAvg * 0.8 + ms * 0.2
			: ms;
		const t = this.build?.track ?? null;
		if (t) this.good = t;
		this.measureCorners();
		if (!this.worldTrack && t) {
			// The first road shows at once.
			this.worldTrack = t;
			this.worldAsked = performance.now();
			this.worldPending = true;
		}
		this.refreshPanel();
		this.refreshBands();
		this.scheduleLap();
	}

	/** Each corner's nearest road sample and the road height there. */
	private measureCorners(): void {
		const t = this.good;
		const pts = this.spec.points;
		this.apex.length = pts.length;
		this.baseY.length = pts.length;
		pts.forEach((p, k) => {
			if (!t) {
				this.apex[k] = -1;
				this.baseY[k] = this.baseY[k] ?? 0;
				return;
			}
			const i = nearestSample(t, p.x, p.z);
			this.apex[k] = i;
			this.baseY[k] = t.position[i * 3 + 1] as number;
		});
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

	// ------------------------------------------------------------ panel

	private refreshPanel(): void {
		const s = this.spec;
		const p = s.points[this.sel];
		const tool = this.tool;
		const shape = tool === "shape";
		const feats = tool === "features";
		this.cornerHead.hidden = !shape;
		this.cornerNote.hidden = !shape;
		this.cornerRows.hidden = !p || !shape;
		this.featHead.hidden = !feats;
		this.featNote.hidden = !feats;
		this.featRows.hidden = !feats;
		this.sketchNote.hidden = tool !== "sketch";
		const fs = s.features?.[this.featSel];
		this.featNote.textContent =
			s.features === null
				? "Placed automatically. Tap the road to add one, or a pin to move it."
				: fs
					? `${FEATURE_NAME[fs.kind] ?? "Feature"}: drag its pin along the road.`
					: `${s.features.length} placed. Tap the road to add one.`;
		this.featRemove.disabled = !fs;
		this.featAuto.disabled = s.features === null;
		this.cornerNote.textContent = p
			? `Corner ${this.sel + 1} of ${s.points.length}`
			: "Tap a corner ball to shape it.";
		if (p) {
			this.pick.value = String(p.pick);
			this.pickVal.textContent = String(p.pick);
			this.elev.value = String(p.elev);
			this.elevVal.textContent = `${p.elev > 0 ? "+" : ""}${Math.round(p.elev * SPEC_ELEV_STEP * 10) / 10} m`;
			this.width.value = String(p.width);
			this.widthVal.textContent = `${p.width > 0 ? "+" : ""}${p.width * SPEC_WIDTH_STEP} m`;
			const bank = p.bank ?? 0;
			this.bank.value = String(bank);
			this.bankVal.textContent = this.bankText(this.sel);
			this.remove.disabled = s.points.length <= SPEC_MIN_POINTS;
			this.addBtn.disabled = s.points.length >= SPEC_MAX_POINTS;
		}
		this.envSeg.set(s.env);
		this.layoutSeg.set(s.layout);
		this.hills.value = String(s.hills);
		this.hillsVal.textContent = `${s.hills * 10}%`;
		this.undoBtn.disabled = !this.history.canUndo;
		this.redoBtn.disabled = !this.history.canRedo;
		this.topBtn.setAttribute(
			"aria-pressed",
			String(this.cam.goal.pitch > PITCH_TOP - 0.05),
		);
		this.snapBtn.setAttribute("aria-pressed", String(this.snapOn));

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
			...list.slice(0, 3).map((i) => {
				const li = h(
					"li",
					"",
					h("button", { type: "button", class: "ed-issue" }, i.message),
				);
				li.firstElementChild?.addEventListener("click", () =>
					this.lookAtIssue(i),
				);
				return li;
			}),
		);
		this.drive.disabled = !b?.track || (b?.issues.length ?? 1) > 0;
		this.copy.disabled = !b || b.code.length === 0;
		this.hint.textContent = this.hintText();
	}

	private hintText(): string {
		const touch = matchMedia("(pointer: coarse)").matches;
		if (this.tool === "sketch") return "Draw your loop in one stroke";
		if (this.tool === "features")
			return touch
				? "Tap the road to place · drag a pin to move it"
				: "Click the road to place · drag a pin to move it · Delete removes";
		if (this.sel >= 0)
			return touch
				? "Drag the arrow to raise · grips on the road shape the corner"
				: "Shift-drag or the arrow raises it · road grips: width, roominess (pink), banking (amber)";
		return touch
			? "Drag a ball to move a corner · + adds one · two fingers zoom"
			: "Drag a ball to move a corner · double-click the road to add one · right-drag pans";
	}

	/** Peak banking near corner k (degrees, signed: negative leans out). */
	private bankText(k: number): string {
		const t = this.good;
		const i = this.apex[k] ?? -1;
		if (!t || i < 0) return "–";
		let best = 0;
		const reach = Math.round(30 / t.spacing);
		for (let d = -reach; d <= reach; d++) {
			const j = (i + d + t.count) % t.count;
			const a = Math.asin(
				Math.max(-1, Math.min(1, t.right[j * 3 + 1] as number)),
			);
			if (Math.abs(a) > Math.abs(best)) best = a;
		}
		const deg = Math.round((Math.abs(best) * 180) / Math.PI);
		const out = (this.spec.points[k]?.bank ?? 0) < -4;
		return out && deg > 0 ? `${deg}° out` : `${deg}°`;
	}

	// ------------------------------------------------------------ camera

	private layout(): void {
		const w = this.el.clientWidth || innerWidth;
		const hh = this.el.clientHeight || innerHeight;
		const r = this.panel.getBoundingClientRect();
		const right = r.width > 0 ? Math.max(0, r.left - 8) : w;
		this.freeW = right;
		this.cam.setViewport(innerWidth, innerHeight, 0, right);
		const dpr = Math.min(2, devicePixelRatio || 1);
		this.ink.width = Math.round(w * dpr);
		this.ink.height = Math.round(hh * dpr);
	}

	private toggleTop(): void {
		const g = this.cam.goal;
		g.pitch = g.pitch > PITCH_TOP - 0.05 ? 0.78 : PITCH_TOP;
		this.refreshPanel();
	}

	/** Frame the whole loop (or the buildable middle when there is none). */
	private frameAll(keepPitch = false): void {
		const pts = this.spec.points;
		let x0 = -300;
		let x1 = 300;
		let z0 = -300;
		let z1 = 300;
		if (pts.length > 0) {
			x0 = Math.min(...pts.map((p) => p.x)) - 30;
			x1 = Math.max(...pts.map((p) => p.x)) + 30;
			z0 = Math.min(...pts.map((p) => p.z)) - 30;
			z1 = Math.max(...pts.map((p) => p.z)) + 30;
		}
		const y = this.good
			? (this.good.position[1] as number)
			: (this.baseY[0] ?? 0);
		if (!keepPitch && this.cam.goal.pitch < 0.5) this.cam.goal.pitch = 0.78;
		this.cam.frame(x0, x1, z0, z1, y, this.freeW);
		this.refreshPanel();
	}

	/** Bring the selected corner into view (gamepad / keyboard picking). */
	private lookAtSelection(): void {
		const p = this.spec.points[this.sel];
		if (!p) return;
		const g = this.cam.goal;
		g.x = p.x;
		g.z = p.z;
		g.y = this.baseY[this.sel] ?? g.y;
		g.dist = Math.min(g.dist, 260);
	}

	private lookAtIssue(i: Issue): void {
		const t = this.build?.track;
		let x = i.x;
		let z = i.z;
		let y = this.cam.goal.y;
		if (t && i.from >= 0) {
			const n = t.count;
			const mid = (i.from + ((i.to - i.from + n) % n) / 2) % n;
			const k = Math.floor(mid) * 3;
			x = t.position[k] as number;
			y = t.position[k + 1] as number;
			z = t.position[k + 2] as number;
		}
		const g = this.cam.goal;
		g.x = x;
		g.y = y;
		g.z = z;
		g.dist = Math.min(g.dist, 200);
		if (i.point >= 0) this.select(i.point);
	}

	/** Right stick orbits, the triggers zoom (the left stick and d-pad nudge). */
	private padCamera(dt: number): void {
		const pads = navigator.getGamepads?.() ?? [];
		for (const p of pads) {
			if (!p?.connected) continue;
			const dz = (v: number) => (Math.abs(v) < 0.18 ? 0 : v);
			const rx = dz(p.axes[2] ?? 0);
			const ry = dz(p.axes[3] ?? 0);
			if (rx || ry) this.cam.orbit(-rx * 2.2 * dt, ry * 1.3 * dt);
			const lt = p.buttons[6]?.value ?? 0;
			const rt = p.buttons[7]?.value ?? 0;
			if (lt > 0.1 || rt > 0.1) this.cam.zoom(1 + (lt - rt) * 1.6 * dt);
			if (rx || ry || lt > 0.1 || rt > 0.1) this.refreshTopFlag();
			break;
		}
	}

	private refreshTopFlag(): void {
		this.topBtn.setAttribute(
			"aria-pressed",
			String(this.cam.goal.pitch > PITCH_TOP - 0.05),
		);
	}

	/** Bands sit this far above the road (more from afar: depth precision). */
	private lift(): number {
		return 0.12 + this.cam.cur.dist * 0.0007;
	}

	// ------------------------------------------------------------ 3D overlay

	private refreshBands(): void {
		const t = this.build?.track ?? null;
		const bands: Band[] = [];
		if (t) {
			for (const is of this.build?.issues ?? []) {
				if (is.from < 0) continue;
				bands.push({
					from: is.from,
					to: is.to,
					color: PROBLEM,
					alpha: 0.62,
					fade: 8,
					over: 1.2,
				});
			}
			// The selected corner's stretch, halfway to its neighbours' apexes.
			const n = this.spec.points.length;
			const a = this.apex[this.sel] ?? -1;
			if (this.tool === "shape" && a >= 0 && n > 1) {
				const prev = this.apex[(this.sel + n - 1) % n] ?? a;
				const next = this.apex[(this.sel + 1) % n] ?? a;
				const c = t.count;
				const back = Math.min(((a - prev + c) % c) / 2, 120 / t.spacing);
				const fwd = Math.min(((next - a + c) % c) / 2, 120 / t.spacing);
				bands.push({
					from: Math.round(a - back + c) % c,
					to: Math.round(a + fwd) % c,
					color: C.corner,
					alpha: 0.2,
					fade: 22,
					over: 0.4,
				});
			}
		}
		this.scene.setBands(t, bands, this.lift());
	}

	/** Handles for this frame: markers to draw and targets to pick. */
	private drawScene(): void {
		const markers: Marker[] = [];
		const beams: Beam[] = [];
		const spots: Spot[] = [];
		const targets: Target[] = [];
		const [ex, ey, ez] = this.cam.eye;
		const pxToM =
			(2 * Math.tan((this.cam.fov * Math.PI) / 360)) / this.cam.height;
		const mAt = (x: number, y: number, z: number) =>
			Math.hypot(x - ex, y - ey, z - ez) * pxToM;
		const hov = (g: Grip, i: number) =>
			this.hover?.grip === g && this.hover.index === i;
		const active = (g: Grip, i: number) =>
			this.gesture?.kind === "grip" &&
			this.gesture.grip === g &&
			this.gesture.index === i;
		const pts = this.spec.points;
		const n = pts.length;
		const t = this.good;
		const bad = new Set<number>();
		for (const is of this.build?.issues ?? [])
			if (is.point >= 0) bad.add(is.point);

		if (this.tool !== "sketch") {
			// Corners: balls on stems, the control polygon between them.
			const ball: [number, number, number][] = [];
			for (let k = 0; k < n; k++) {
				const p = pts[k] as SpecPoint;
				const y0 = this.baseY[k] ?? 0;
				const y = y0 + mAt(p.x, y0, p.z) * LIFT_PX;
				ball.push([p.x, y, p.z]);
			}
			const shape = this.tool === "shape";
			for (let k = 0; k < n; k++) {
				const [x, y, z] = ball[k] as [number, number, number];
				const [bx, by, bz] = ball[(k + 1) % n] as [number, number, number];
				// A dark under-stroke so the line reads on snow and grass alike.
				beams.push({
					ax: x,
					ay: y,
					az: z,
					bx,
					by,
					bz,
					px: 3.2,
					color: C.shade,
					alpha: shape ? 0.38 : 0.16,
				});
				beams.push({
					ax: x,
					ay: y,
					az: z,
					bx,
					by,
					bz,
					px: 1.3,
					color: C.corner,
					alpha: shape ? 0.75 : 0.3,
				});
				const sel = k === this.sel && shape;
				const color = bad.has(k)
					? PROBLEM
					: sel
						? C.sel
						: hov("corner", k) || active("corner", k)
							? C.hover
							: C.corner;
				const px = (sel ? 1.25 : hov("corner", k) ? 1.15 : 1) * CORNER_PX;
				markers.push({
					shape: "ball",
					x,
					y,
					z,
					px: shape ? px : px * 0.6,
					color,
					glow: sel ? 0.5 : bad.has(k) ? 0.4 : 0.06,
					stem: this.baseY[k] ?? 0,
				});
				spots.push({
					x,
					y: (this.baseY[k] ?? 0) + 0.2,
					z,
					r: mAt(x, y, z) * 16,
					color: bad.has(k) ? PROBLEM : sel ? C.sel : C.shade,
					alpha: bad.has(k) ? 0.6 : sel ? 0.4 : 0.3,
				});
				if (shape) targets.push({ grip: "corner", index: k, x, y, z, px });
				// + between this corner and the next.
				if (shape && n < SPEC_MAX_POINTS) {
					const mx = (x + bx) / 2;
					const my = (y + by) / 2;
					const mz = (z + bz) / 2;
					const on = hov("mid", k);
					markers.push({
						shape: "ball",
						x: mx,
						y: my,
						z: mz,
						px: on ? 6.5 : 4.5,
						color: on ? C.corner : C.mid,
						glow: on ? 0.3 : 0,
					});
					targets.push({ grip: "mid", index: k, x: mx, y: my, z: mz, px: 6 });
				}
			}
			// The selected corner's gizmos.
			const k = this.sel;
			const p = pts[k];
			const i = this.apex[k] ?? -1;
			if (shape && p && t && i >= 0)
				this.gizmos(k, p, t, i, ball, markers, beams, targets, mAt, hov);
		}

		// Snap guides while a corner is dragged.
		for (const g of this.guides) {
			const y = this.baseY[this.sel] ?? 0;
			beams.push({
				ax: g.ax,
				ay: y + 0.6,
				az: g.az,
				bx: g.bx,
				by: y + 0.6,
				bz: g.bz,
				px: 1.6,
				color: C.guide,
				alpha: 0.55,
			});
		}

		// Polygon problems (no road to glow on): soft red spots.
		const b = this.build;
		if (b && !b.track)
			for (const is of b.issues)
				if (is.from < 0 && (is.point >= 0 || is.x !== 0 || is.z !== 0))
					spots.push({
						x: is.x,
						y: (this.baseY[Math.max(0, is.point)] ?? 0) + 0.4,
						z: is.z,
						r: 18,
						color: PROBLEM,
						alpha: 0.75,
					});

		// Features: pins above the road.
		const bt = b?.track ?? null;
		if (this.tool === "features" && bt) {
			(this.spec.features ?? []).forEach((f, j) => {
				const [x, y0, z] = this.featurePoint(bt, f);
				const y = y0 + mAt(x, y0, z) * 22;
				const sel = j === this.featSel;
				const color = FEATURE_COLOR[f.kind] ?? 0xffffff;
				const px = sel ? 9 : hov("feature", j) ? 8 : 6.5;
				markers.push({
					shape: "diamond",
					x,
					y,
					z,
					px,
					color,
					glow: sel ? 0.6 : 0.15,
					squash: 1.4,
					stem: y0,
				});
				if (sel) spots.push({ x, y: y0 + 0.2, z, r: 7, color, alpha: 0.6 });
				targets.push({ grip: "feature", index: j, x, y, z, px: px + 2 });
			});
			if (this.spec.features === null)
				// Automatic: show where they are (not draggable until made explicit).
				for (const f of trackFeatures(bt)) {
					const [x, y0, z] = roadPoint(
						bt,
						sampleAt(bt, f.s + f.len / 2),
						f.lat,
					);
					spots.push({
						x,
						y: y0 + 0.2,
						z,
						r: 4,
						color: FEATURE_COLOR[f.kind] ?? 0xffffff,
						alpha: 0.5,
					});
				}
			const hr = this.hoverRoad;
			if (hr && !this.gesture && !this.hover)
				spots.push({
					x: hr.x,
					y: hr.y + 0.2,
					z: hr.z,
					r: 4.5,
					color: FEATURE_COLOR[this.featKind] ?? 0xffffff,
					alpha: 0.55,
				});
		}

		this.targets = targets;
		this.scene.draw(markers, beams, spots, this.cam.eye, pxToM);
	}

	/** Height arrow, width grips, roominess and banking grips of corner k. */
	private gizmos(
		k: number,
		p: SpecPoint,
		t: Track,
		i: number,
		ball: [number, number, number][],
		markers: Marker[],
		beams: Beam[],
		targets: Target[],
		mAt: (x: number, y: number, z: number) => number,
		hov: (g: Grip, i: number) => boolean,
	): void {
		const n = this.spec.points.length;
		const [x, y, z] = ball[k] as [number, number, number];
		const m = mAt(x, y, z);
		// Height: an arrow over the ball, about as far up on screen from any
		// angle (none from straight above: Shift-drag or the slider there).
		const pitch = this.cam.cur.pitch;
		if (pitch < 1.3) {
			const hy = y + (m * 28) / Math.max(0.35, Math.cos(pitch));
			markers.push({
				shape: "cone",
				x,
				y: hy,
				z,
				px: hov("height", k) ? 9 : 7.5,
				color: C.height,
				glow: 0.35,
				stem: y,
			});
			targets.push({ grip: "height", index: k, x, y: hy, z, px: 10 });
		}
		// Width: grips on both road edges at the apex.
		const half = (t.width[i] as number) / 2;
		const ends: [number, number, number][] = [];
		for (const side of [-1, 1]) {
			const [wx, wy, wz] = roadPoint(t, i, side * (half + 0.3), 0.6);
			ends.push([wx, wy, wz]);
			markers.push({
				shape: "ball",
				x: wx,
				y: wy,
				z: wz,
				px: hov("width", side) ? 9.5 : 8,
				color: C.width,
				glow: 0.3,
				squash: 0.7,
			});
			targets.push({ grip: "width", index: side, x: wx, y: wy, z: wz, px: 8 });
		}
		const [a0, a1] = ends as [
			[number, number, number],
			[number, number, number],
		];
		beams.push({
			ax: a0[0],
			ay: a0[1],
			az: a0[2],
			bx: a1[0],
			by: a1[1],
			bz: a1[2],
			px: 2,
			color: C.width,
			alpha: 0.7,
		});
		// Roominess: a grip on the bisector, inside the corner.
		const bis = this.bisector(k);
		if (bis) {
			const d = roomDist(p.pick);
			const rx = p.x + bis[0] * d;
			const rz = p.z + bis[1] * d;
			markers.push({
				shape: "ball",
				x: rx,
				y,
				z: rz,
				px: hov("room", k) ? 8.5 : 7,
				color: C.room,
				glow: 0.35,
			});
			beams.push({
				ax: x,
				ay: y,
				az: z,
				bx: rx,
				by: y,
				bz: rz,
				px: 1.2,
				color: C.room,
				alpha: 0.5,
			});
			targets.push({ grip: "room", index: k, x: rx, y, z: rz, px: 8 });
		}
		// Banking: over the outside edge, higher the more it banks.
		const prev = this.spec.points[(k + n - 1) % n] as SpecPoint;
		const next = this.spec.points[(k + 1) % n] as SpecPoint;
		const turn =
			(p.x - prev.x) * (next.z - p.z) - (p.z - prev.z) * (next.x - p.x);
		// Road right is (−tz, tx) of the travel direction: a left turn (turn
		// < 0 in x-z) has its outside on the right.
		const outside = turn < 0 ? 1 : -1;
		// A little past the apex, clear of the corner ball.
		const j = (i + Math.round(26 / t.spacing)) % t.count;
		const bh = (t.width[j] as number) / 2;
		const [ox, oy, oz] = roadPoint(t, j, outside * (bh + 3), 0);
		const by = oy + m * (10 + 1.4 * ((p.bank ?? 0) + 8));
		markers.push({
			shape: "ball",
			x: ox,
			y: by,
			z: oz,
			px: hov("bank", k) ? 8.5 : 7,
			color: C.bank,
			glow: 0.35,
			stem: oy,
		});
		targets.push({ grip: "bank", index: k, x: ox, y: by, z: oz, px: 8 });
	}

	/** Unit vector from corner k into its corner (null on a straight). */
	private bisector(k: number): [number, number] | null {
		const pts = this.spec.points;
		const n = pts.length;
		const p = pts[k] as SpecPoint;
		const a = pts[(k + n - 1) % n] as SpecPoint;
		const b = pts[(k + 1) % n] as SpecPoint;
		const al = Math.hypot(a.x - p.x, a.z - p.z) || 1;
		const bl = Math.hypot(b.x - p.x, b.z - p.z) || 1;
		const x = (a.x - p.x) / al + (b.x - p.x) / bl;
		const z = (a.z - p.z) / al + (b.z - p.z) / bl;
		const l = Math.hypot(x, z);
		return l < 0.05 ? null : [x / l, z / l];
	}

	/** The sketch stroke, on a 2D layer over the view. */
	private drawInk(): void {
		const c = this.ink;
		const g = c.getContext("2d");
		if (!g) return;
		g.setTransform(1, 0, 0, 1, 0, 0);
		g.clearRect(0, 0, c.width, c.height);
		const st = this.gesture?.kind === "stroke" ? this.gesture : null;
		if (!st || st.pts.length < 2) return;
		const dpr = c.width / Math.max(1, c.clientWidth);
		g.setTransform(dpr, 0, 0, dpr, 0, 0);
		const sp = st.pts
			.map(([x, z]) => this.cam.project(x, st.y, z))
			.filter((q): q is [number, number] => q !== null);
		if (sp.length < 2) return;
		g.lineJoin = "round";
		g.lineCap = "round";
		g.strokeStyle = "rgba(77,232,255,0.25)";
		g.lineWidth = 14;
		g.beginPath();
		for (const [i, [x, y]] of sp.entries()) {
			if (i === 0) g.moveTo(x, y);
			else g.lineTo(x, y);
		}
		g.stroke();
		g.strokeStyle = "#4de8ff";
		g.lineWidth = 4;
		g.stroke();
		const [fx, fy] = sp[0] as [number, number];
		const [lx, ly] = sp[sp.length - 1] as [number, number];
		g.strokeStyle = "rgba(77,232,255,0.45)";
		g.setLineDash([8, 8]);
		g.beginPath();
		g.moveTo(lx, ly);
		g.lineTo(fx, fy);
		g.stroke();
		g.setLineDash([]);
	}

	// ------------------------------------------------------------ pointer

	private local(e: { clientX: number; clientY: number }): [number, number] {
		return [e.clientX, e.clientY];
	}

	private rayAt(sx: number, sy: number): Ray {
		return this.cam.ray(sx, sy);
	}

	/** The handle under screen point (sx, sy), nearest first. */
	private targetAt(sx: number, sy: number, touch: boolean): Target | null {
		let best: Target | null = null;
		let bestD = Number.POSITIVE_INFINITY;
		for (const tg of this.targets) {
			const q = this.cam.project(tg.x, tg.y, tg.z);
			if (!q) continue;
			const d = Math.hypot(q[0] - sx, q[1] - sy);
			const reach = tg.px + (touch ? 16 : 6);
			// Gizmos and corners beat the little + handles.
			const bias = tg.grip === "mid" ? 4 : 0;
			if (d < reach && d + bias < bestD) {
				bestD = d + bias;
				best = tg;
			}
		}
		return best;
	}

	private down(e: PointerEvent): void {
		this.stage.focus({ preventScroll: true });
		this.capture(e);
		const [sx, sy] = this.local(e);
		this.pointers.set(e.pointerId, { x: sx, y: sy });
		if (this.pointers.size === 2) {
			// Second finger: whatever the first was doing becomes a pinch.
			if (this.gesture && this.gesture.kind !== "pinch") this.endGesture(true);
			const [a, b] = [...this.pointers.entries()] as [
				[number, { x: number; y: number }],
				[number, { x: number; y: number }],
			];
			this.gesture = {
				kind: "pinch",
				a: a[0],
				b: b[0],
				d: Math.hypot(a[1].x - b[1].x, a[1].y - b[1].y),
				ang: Math.atan2(b[1].y - a[1].y, b[1].x - a[1].x),
				mx: (a[1].x + b[1].x) / 2,
				my: (a[1].y + b[1].y) / 2,
			};
			return;
		}
		if (this.gesture) return;
		const touch = e.pointerType !== "mouse";
		if (e.pointerType === "mouse" && e.button !== 0) {
			this.gesture = { kind: "pan", id: e.pointerId, sx, sy };
			return;
		}
		if (this.tool === "sketch") {
			const y = this.cam.goal.y;
			const h0 = hitLevel(this.rayAt(sx, sy), y);
			this.gesture = {
				kind: "stroke",
				id: e.pointerId,
				pts: h0 ? [[h0.x, h0.z]] : [],
				y,
			};
			return;
		}
		const tg = this.targetAt(sx, sy, touch);
		if (tg) {
			this.startGrip(tg, e.pointerId, sx, sy, e.shiftKey);
			return;
		}
		this.gesture = { kind: "press", id: e.pointerId, sx, sy, button: e.button };
	}

	private startGrip(
		tg: Target,
		id: number,
		sx: number,
		sy: number,
		shift: boolean,
	): void {
		let grip = tg.grip;
		const index = tg.index;
		if (grip === "corner") this.select(index);
		if (grip === "corner" && shift) grip = "height";
		if (grip === "feature") {
			this.featSel = index;
			this.refreshPanel();
		}
		const k = grip === "width" ? this.sel : index;
		const p = this.spec.points[k];
		const g: Gesture = {
			kind: "grip",
			id,
			grip,
			index: k,
			moved: false,
			sx,
			sy,
			ox: 0,
			oz: 0,
			y0: tg.y,
			v0: 0,
			i: this.apex[k] ?? -1,
		};
		if (grip === "mid") {
			// The + itself: a corner there once it moves (or on a tap).
			g.ox = tg.x;
			g.oz = tg.z;
		}
		if (grip === "corner" && p) {
			const hit = hitLevel(this.rayAt(sx, sy), tg.y);
			g.ox = hit ? p.x - hit.x : 0;
			g.oz = hit ? p.z - hit.z : 0;
		}
		if (grip === "height" && p) {
			g.y0 = hitUpright(this.rayAt(sx, sy), p.x, p.z) ?? tg.y;
			g.v0 = p.elev;
		}
		if (grip === "width" && p) g.v0 = p.width;
		if (grip === "bank" && p) g.v0 = p.bank ?? 0;
		this.gesture = g;
	}

	private move(e: PointerEvent): void {
		const [sx, sy] = this.local(e);
		const ptr = this.pointers.get(e.pointerId);
		if (ptr) {
			ptr.x = sx;
			ptr.y = sy;
		}
		const g = this.gesture;
		if (!g) {
			if (e.pointerType === "mouse") this.hoverAt(sx, sy);
			return;
		}
		if (g.kind === "pinch") {
			this.pinch(g);
			return;
		}
		if (g.id !== e.pointerId) return;
		if (g.kind === "press") {
			if (Math.hypot(sx - g.sx, sy - g.sy) < DRAG_PX) return;
			// Empty ground dragged: the camera. Top view pans; otherwise orbit
			// (Shift or the right button pans).
			const top = this.cam.goal.pitch > 1.2;
			this.gesture = {
				kind: top || e.shiftKey ? "pan" : "orbit",
				id: g.id,
				sx: g.sx,
				sy: g.sy,
			};
			this.move(e);
			return;
		}
		if (g.kind === "orbit") {
			this.cam.orbit(-(sx - g.sx) * 0.006, (sy - g.sy) * 0.005);
			g.sx = sx;
			g.sy = sy;
			this.refreshTopFlag();
			return;
		}
		if (g.kind === "pan") {
			this.cam.pan(sx - g.sx, sy - g.sy);
			// Panning moves the goal: keep up at once (no lag under the finger).
			this.cam.snap();
			g.sx = sx;
			g.sy = sy;
			return;
		}
		if (g.kind === "stroke") {
			const hit = hitLevel(this.rayAt(sx, sy), g.y);
			if (!hit) return;
			const last = g.pts[g.pts.length - 1];
			if (
				!last ||
				Math.hypot(hit.x - last[0], hit.z - last[1]) / this.cam.metresPerPx > 3
			)
				g.pts.push([hit.x, hit.z]);
			return;
		}
		this.dragGrip(g, sx, sy, e.altKey);
	}

	private dragGrip(
		g: Extract<Gesture, { kind: "grip" }>,
		sx: number,
		sy: number,
		alt: boolean,
	): void {
		if (!g.moved && Math.hypot(sx - g.sx, sy - g.sy) < DRAG_PX) return;
		if (g.grip === "mid" && !this.splitEdge(g)) return;
		const pts = this.spec.points;
		const ray = this.rayAt(sx, sy);
		if (g.grip === "feature") {
			this.dragFeature(g, ray);
			return;
		}
		const p = pts[g.index];
		if (!p) return;
		if (!g.moved) this.history.record(this.spec);
		g.moved = true;
		const t = this.good;
		const n = pts.length;
		switch (g.grip) {
			case "corner": {
				const hit = hitLevel(ray, g.y0);
				if (!hit) return;
				const s = snapCorner(
					hit.x + g.ox,
					hit.z + g.oz,
					pts[(g.index + n - 1) % n] ?? null,
					pts[(g.index + 1) % n] ?? null,
					this.snapOn !== alt,
				);
				if (s.x === p.x && s.z === p.z) return;
				p.x = s.x;
				p.z = s.z;
				this.guides = s.guides;
				break;
			}
			case "height": {
				const y = hitUpright(ray, p.x, p.z);
				if (y === null) return;
				const v = clampInt(
					g.v0 + Math.round((y - g.y0) / SPEC_ELEV_STEP),
					SPEC_ELEV_MIN,
					SPEC_ELEV_MAX,
				);
				if (v === p.elev) return;
				p.elev = v;
				break;
			}
			case "width": {
				if (!t || g.i < 0) return;
				const o = g.i * 3;
				const hit = hitLevel(ray, t.position[o + 1] as number);
				if (!hit) return;
				const lat = Math.abs(
					(hit.x - (t.position[o] as number)) * (t.right[o] as number) +
						(hit.z - (t.position[o + 2] as number)) *
							(t.right[o + 2] as number),
				);
				// The road's own width there, without this corner's offset.
				const base = (t.width[g.i] as number) - g.v0 * SPEC_WIDTH_STEP;
				const v = clampInt(
					Math.round((2 * lat - 0.6 - base) / SPEC_WIDTH_STEP),
					SPEC_WIDTH_MIN,
					SPEC_WIDTH_MAX,
				);
				if (v === p.width) return;
				p.width = v;
				break;
			}
			case "room": {
				const bis = this.bisector(g.index);
				const hit = hitLevel(ray, g.y0);
				if (!bis || !hit) return;
				const d = (hit.x - p.x) * bis[0] + (hit.z - p.z) * bis[1];
				const v = clampInt(roomPick(d), 0, SPEC_PICK_MAX);
				if (v === p.pick) return;
				p.pick = v;
				break;
			}
			case "bank": {
				// Screen-vertical: up banks more.
				const steps = Math.round((g.sy - sy) / 14);
				const v = clampInt(g.v0 + steps, SPEC_BANK_MIN, SPEC_BANK_MAX);
				if (v === (p.bank ?? 0)) return;
				if (v === 0) delete p.bank;
				else p.bank = v;
				break;
			}
			default:
				return;
		}
		this.touch();
	}

	private up(e: PointerEvent, cancel = false): void {
		const [sx, sy] = this.local(e);
		this.pointers.delete(e.pointerId);
		const g = this.gesture;
		if (!g) return;
		if (g.kind === "pinch") {
			if (g.a === e.pointerId || g.b === e.pointerId) this.gesture = null;
			return;
		}
		if (g.id !== e.pointerId) return;
		if (g.kind === "press" && !cancel) {
			this.gesture = null;
			this.tap(sx, sy, e.pointerType !== "mouse");
			return;
		}
		this.endGesture(cancel);
	}

	/** Finish the gesture (a stroke becomes the loop; drags settle history). */
	private endGesture(cancel: boolean): void {
		const g = this.gesture;
		this.gesture = null;
		this.guides = [];
		if (!g) return;
		if (g.kind === "stroke" && !cancel) {
			const corners = sketchToCorners(g.pts);
			if (corners) {
				this.change((s) => {
					s.points = corners.map(([x, z]) => ({
						x: clampSpec(x),
						z: clampSpec(z),
						pick: 16,
						elev: 0,
						width: 0,
					}));
					s.start = null;
				});
				this.sel = -1;
				this.setTool("shape");
				this.cam.goal.pitch = 0.78;
				this.rebuild();
				this.frameAll();
			}
			return;
		}
		if (g.kind === "grip" && g.grip === "mid" && !cancel) {
			// A tap on a +.
			this.splitEdge(g);
			this.refreshBands();
			return;
		}
		if (g.kind === "grip" && g.moved) {
			this.history.settle(this.spec);
			this.worldAt = performance.now() + WORLD_DELAY_MS;
			this.dirty = true;
			this.refreshPanel();
		}
	}

	/** A + grip becomes a new corner on its edge, then drags as one. */
	private splitEdge(g: Extract<Gesture, { kind: "grip" }>): boolean {
		const i = this.insertAfter(g.index, { x: g.ox, z: g.oz });
		if (i < 0) return false;
		g.grip = "corner";
		g.index = i;
		g.ox = 0;
		g.oz = 0;
		g.moved = true;
		return true;
	}

	/** A press that didn't move: pick, place, or deselect. */
	private tap(sx: number, sy: number, touch: boolean): void {
		const now = performance.now();
		const again =
			now - this.lastTap.t < 350 &&
			Math.hypot(sx - this.lastTap.x, sy - this.lastTap.y) < 24;
		this.lastTap = { t: now, x: sx, y: sy };
		if (touch && again) {
			this.doubleTap(sx, sy);
			return;
		}
		const t = this.build?.track;
		if (this.tool === "features" && t) {
			const hit = hitRoad(t, this.rayAt(sx, sy), 4);
			if (hit) {
				this.placeFeatureAt(hit);
				return;
			}
			this.featSel = -1;
			this.refreshPanel();
			return;
		}
		// The road near a corner picks it; elsewhere drops the selection.
		const hit = t ? hitRoad(t, this.rayAt(sx, sy), 6) : null;
		if (hit) {
			let best = -1;
			let bestD = 70;
			this.apex.forEach((a, k) => {
				if (a < 0 || !t) return;
				const ds =
					Math.min(Math.abs(a - hit.i), t.count - Math.abs(a - hit.i)) *
					t.spacing;
				if (ds < bestD) {
					bestD = ds;
					best = k;
				}
			});
			this.select(best);
			return;
		}
		this.select(-1);
	}

	/** Double-click / double-tap on the road: a corner there. */
	private doubleTap(sx: number, sy: number): void {
		if (this.tool !== "shape") return;
		const t = this.build?.track ?? this.good;
		const hit = t ? hitRoad(t, this.rayAt(sx, sy), 4) : null;
		const ground = hit ?? hitLevel(this.rayAt(sx, sy), this.cam.goal.y);
		if (!ground) {
			this.frameAll();
			return;
		}
		// The polygon edge nearest the point gets the corner.
		const pts = this.spec.points;
		let best = -1;
		let bestD = Number.POSITIVE_INFINITY;
		for (let i = 0; i < pts.length; i++) {
			const a = pts[i] as SpecPoint;
			const b = pts[(i + 1) % pts.length] as SpecPoint;
			const d = segDist(ground.x, ground.z, a.x, a.z, b.x, b.z);
			if (d < bestD) {
				bestD = d;
				best = i;
			}
		}
		if (best < 0 || bestD > 90) return;
		this.insertAfter(best, { x: ground.x, z: ground.z });
		this.refreshBands();
	}

	private hoverAt(sx: number, sy: number): void {
		const tg = this.targetAt(sx, sy, false);
		this.hover = tg;
		this.hoverRoad = null;
		if (!tg && this.tool === "features") {
			const t = this.build?.track;
			const hit = t ? hitRoad(t, this.rayAt(sx, sy), 4) : null;
			if (hit) this.hoverRoad = { x: hit.x, y: hit.y, z: hit.z };
		}
		this.stage.style.cursor = tg
			? "grab"
			: this.tool === "sketch"
				? "crosshair"
				: this.tool === "features" && this.hoverRoad
					? "copy"
					: "";
	}

	private pinch(g: Extract<Gesture, { kind: "pinch" }>): void {
		const a = this.pointers.get(g.a);
		const b = this.pointers.get(g.b);
		if (!a || !b) return;
		const d = Math.hypot(a.x - b.x, a.y - b.y);
		const ang = Math.atan2(b.y - a.y, b.x - a.x);
		const mx = (a.x + b.x) / 2;
		const my = (a.y + b.y) / 2;
		this.cam.pan(mx - g.mx, my - g.my);
		this.cam.snap();
		if (d > 10 && g.d > 10) {
			const at = hitLevel(this.rayAt(mx, my), this.cam.goal.y) ?? undefined;
			this.cam.zoom(g.d / d, at);
		}
		let da = ang - g.ang;
		if (da > Math.PI) da -= Math.PI * 2;
		if (da < -Math.PI) da += Math.PI * 2;
		this.cam.orbit(-da, 0);
		this.cam.snap();
		g.d = d;
		g.ang = ang;
		g.mx = mx;
		g.my = my;
	}

	private wheel(e: WheelEvent): void {
		e.preventDefault();
		const [sx, sy] = this.local(e);
		const ray = this.rayAt(sx, sy);
		const t = this.build?.track ?? this.good;
		const at =
			(t ? hitRoad(t, ray, 30) : null) ??
			hitLevel(ray, this.cam.goal.y) ??
			undefined;
		const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
		this.cam.zoom(Math.exp(Math.max(-1, Math.min(1, dy * 0.0015))), at);
	}

	private capture(e: PointerEvent): void {
		try {
			this.stage.setPointerCapture(e.pointerId);
		} catch {
			// Already lifted (or a synthetic pointer): nothing to capture.
		}
	}

	private key(e: KeyboardEvent): void {
		const mod = e.ctrlKey || e.metaKey;
		const k = e.key.toLowerCase();
		if (mod && k === "z") {
			if (e.shiftKey) this.redo();
			else this.undo();
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		if (mod && k === "y") {
			this.redo();
			e.preventDefault();
			e.stopPropagation();
			return;
		}
		// The rest only with the view (not a slider or button) focused.
		if (document.activeElement !== this.stage || mod || e.altKey) return;
		let used = true;
		const sel = this.spec.points[this.sel];
		switch (e.key) {
			case "Delete":
			case "Backspace":
				if (this.tool === "features" && this.featSel >= 0) this.deleteFeature();
				else if (this.tool === "shape" && sel) this.deleteSelected();
				else used = e.key === "Delete";
				break;
			case "q":
			case "Q":
				this.cam.orbit(0.35, 0);
				break;
			case "e":
			case "E":
				this.cam.orbit(-0.35, 0);
				break;
			case "t":
			case "T":
				this.toggleTop();
				break;
			case "f":
			case "F":
				this.frameAll();
				break;
			case "g":
			case "G":
				this.snapOn = !this.snapOn;
				this.refreshPanel();
				break;
			case "+":
			case "=":
				this.cam.zoom(0.8);
				break;
			case "-":
			case "_":
				this.cam.zoom(1.25);
				break;
			case "n":
			case "N":
			case "Insert":
				if (this.tool === "shape" && sel) this.insertAfter(this.sel);
				break;
			case "PageUp":
			case "PageDown":
				if (sel) {
					const v = clampInt(
						sel.elev + (e.key === "PageUp" ? 1 : -1),
						SPEC_ELEV_MIN,
						SPEC_ELEV_MAX,
					);
					if (v !== sel.elev) this.change(() => (sel.elev = v));
				}
				break;
			case "[":
				this.action("shoulderL");
				break;
			case "]":
				this.action("shoulderR");
				break;
			default:
				used = false;
		}
		if (used) {
			e.preventDefault();
			e.stopPropagation();
		}
	}

	// ------------------------------------------------------------ features

	/** Auto-placed features become explicit, so they can be edited. */
	private materialize(): void {
		if (this.spec.features) return;
		const b = this.build;
		const t = b?.track;
		this.spec.features = t
			? [
					...b.ramps.map((r) => rampFeature(r.at, r.run, r.rise)),
					...(t.features ?? []).map((f) => pinToFeature(f, t.length)),
				].slice(0, SPEC_MAX_FEATURES)
			: [];
	}

	/** Where a spec feature sits on the road (ramps: near their lip). */
	private featurePoint(t: Track, f: SpecFeature): [number, number, number] {
		const s = (f.s / SPEC_FRACTION) * t.length;
		const i = sampleAt(t, s);
		const half = (t.width[i] as number) / 2;
		const lat =
			f.kind === 2
				? Math.sign(f.lateral || 1) * half * 0.6
				: f.kind === 1 || f.kind === 3 || f.kind === 6
					? f.lateral
					: 0;
		return roadPoint(t, sampleAt(t, s + (f.kind === 2 ? 10 : 0)), lat);
	}

	/** Place / move a feature of `kind` at arc length s, lateral lat. */
	private placeFeature(
		f: SpecFeature,
		kind: number,
		s: number,
		lat: number,
		length: number,
	): void {
		const frac = (((s / length) % 1) + 1) % 1;
		if (kind === SPEC_RAMP) {
			const keep = f.kind === SPEC_RAMP;
			const r = rampFeature(frac, keep ? 8 + f.param : 16, 2);
			if (keep) r.lateral = f.lateral;
			Object.assign(f, r);
			return;
		}
		f.kind = kind;
		f.s = Math.round(frac * SPEC_FRACTION) % SPEC_FRACTION;
		f.lateral =
			kind === 2
				? lat < 0
					? -4
					: 4
				: kind === 4 || kind === 7
					? 0
					: Math.max(-8, Math.min(7, Math.round(lat)));
	}

	private placeFeatureAt(hit: { s: number; lat: number }): void {
		const t = this.build?.track;
		if (!t) return;
		if (
			this.spec.features !== null &&
			this.spec.features.length >= SPEC_MAX_FEATURES
		)
			return;
		this.history.record(this.spec);
		this.materialize();
		const list = this.spec.features as SpecFeature[];
		if (list.length >= SPEC_MAX_FEATURES) return;
		const f: SpecFeature = { kind: 1, s: 0, lateral: 0, param: 0 };
		if (this.featKind === 2) f.param = 5;
		if (this.featKind === 6) f.param = 3;
		this.placeFeature(f, this.featKind, hit.s, hit.lat, t.length);
		list.push(f);
		this.featSel = list.length - 1;
		this.touch();
	}

	private dragFeature(g: Extract<Gesture, { kind: "grip" }>, ray: Ray): void {
		const t = this.build?.track;
		if (!t) return;
		if (!g.moved) {
			this.history.record(this.spec);
			this.materialize();
		}
		g.moved = true;
		const f = this.spec.features?.[g.index];
		const hit = hitRoad(t, ray, 12);
		if (!f || !hit) return;
		this.placeFeature(f, f.kind, hit.s, hit.lat, t.length);
		this.touch();
	}

	private deleteFeature(): void {
		const list = this.spec.features;
		if (!list || this.featSel < 0 || this.featSel >= list.length) return;
		this.history.record(this.spec);
		list.splice(this.featSel, 1);
		this.featSel = Math.min(this.featSel, list.length - 1);
		this.touch();
	}

	private cycleFeature(dir: number): void {
		if (!this.build?.track) return;
		if (this.spec.features === null) {
			this.history.record(this.spec);
			this.materialize();
			this.touch();
		}
		const n = this.spec.features?.length ?? 0;
		if (n === 0) return;
		this.featSel =
			this.featSel < 0 ? (dir > 0 ? 0 : n - 1) : (this.featSel + dir + n) % n;
		const f = this.spec.features?.[this.featSel];
		const t = this.build.track;
		if (f) {
			const [x, y, z] = this.featurePoint(t, f);
			Object.assign(this.cam.goal, { x, y, z });
			this.cam.goal.dist = Math.min(this.cam.goal.dist, 220);
		}
		this.refreshPanel();
	}

	/** Arrows on a picked feature: up/down along the road, left/right across. */
	private nudgeFeature(dx: number, dy: number): boolean {
		const t = this.build?.track;
		const f = this.spec.features?.[this.featSel];
		if (!f || !t) {
			this.cam.pan(-dx * 60, dy * 60);
			return true;
		}
		this.history.record(this.spec);
		const s = (f.s / SPEC_FRACTION) * t.length + dy * NUDGE;
		const lat = f.kind === 2 ? f.lateral + dx * 8 : f.lateral + dx;
		this.placeFeature(f, f.kind, s, lat, t.length);
		this.touch();
		return true;
	}

	private flash(b: HTMLButtonElement, text: string): void {
		const was = b.textContent;
		b.textContent = text;
		setTimeout(() => {
			b.textContent = was;
		}, 1400);
	}
}

// ---------------------------------------------------------------- helpers

function blankSpec(): TrackSpec {
	return {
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
}

const clampInt = (v: number, lo: number, hi: number) =>
	Math.max(lo, Math.min(hi, Math.round(v)));

/** On the code's grid and inside its square. */
const clampSpec = (v: number) =>
	Math.max(-511.5, Math.min(511.5, Math.round(v / SPEC_GRID) * SPEC_GRID));

/** The roominess grip's distance from its corner (m) and back. */
const roomDist = (pick: number) => 10 + pick * 2.2;
const roomPick = (d: number) => Math.round((d - 10) / 2.2);

function segDist(
	px: number,
	pz: number,
	ax: number,
	az: number,
	bx: number,
	bz: number,
): number {
	const dx = bx - ax;
	const dz = bz - az;
	const l = dx * dx + dz * dz || 1;
	const u = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l));
	return Math.hypot(px - (ax + dx * u), pz - (az + dz * u));
}

/** A little outline of a quick shape for its button. */
function shapeIcon(points: readonly SpecPoint[]): SVGSVGElement {
	const ns = "http://www.w3.org/2000/svg";
	const svg = document.createElementNS(ns, "svg");
	svg.setAttribute("viewBox", "-1.1 -1.1 2.2 2.2");
	svg.setAttribute("aria-hidden", "true");
	const xs = points.map((p) => p.x);
	const zs = points.map((p) => p.z);
	const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
	const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
	const r =
		Math.max(
			Math.max(...xs) - Math.min(...xs),
			Math.max(...zs) - Math.min(...zs),
		) / 2 || 1;
	const path = document.createElementNS(ns, "path");
	// Rounded through edge midpoints (quadratic curves at each corner).
	const n = points.length;
	const P = points.map((p) => [(p.x - cx) / r, (p.z - cz) / r] as const);
	const mid = (i: number) => {
		const a = P[i % n] as readonly [number, number];
		const b = P[(i + 1) % n] as readonly [number, number];
		return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
	};
	const m0 = mid(n - 1);
	let d = `M${m0[0]?.toFixed(3)} ${m0[1]?.toFixed(3)}`;
	for (let i = 0; i < n; i++) {
		const c = P[i] as readonly [number, number];
		const m = mid(i);
		d += ` Q${c[0].toFixed(3)} ${c[1].toFixed(3)} ${m[0]?.toFixed(3)} ${m[1]?.toFixed(3)}`;
	}
	path.setAttribute("d", `${d}Z`);
	svg.append(path);
	return svg;
}

let styled = false;
function injectStyle(): void {
	if (styled) return;
	styled = true;
	document.head.append(h("style", "", CSS));
}

const CSS = `
.editor { --ed-panel-w: 330px; }
.editor .ed-stage { position: absolute; inset: 0; touch-action: none; outline: none; }
.editor .ed-stage:focus-visible { box-shadow: inset 0 0 0 2px rgba(77,232,255,0.5); }
.editor .ed-ink { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.editor .ed-hint { position: absolute; left: calc((100% - var(--ed-panel-w) - 24px) / 2); top: calc(14px + var(--st));
	transform: translateX(-50%); max-width: calc(100% - var(--ed-panel-w) - 60px); padding: 8px 14px; border-radius: 99px;
	background: rgba(12,18,34,0.62); color: var(--dim); font-size: 13px; pointer-events: none; text-align: center;
	backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); }
.editor .ed-hint:empty { display: none; }
.editor .ed-bar { position: absolute; left: calc(14px + var(--sl)); bottom: calc(14px + var(--sb)); display: flex; gap: 4px;
	padding: 5px; border-radius: 99px; }
.editor .ed-bar .chip-btn { height: 34px; }
.editor .ed-tog[aria-pressed="true"] { color: var(--text); background: rgba(77,232,255,0.16); box-shadow: inset 0 0 0 1px rgba(77,232,255,0.45); }
.editor .ed-panel { position: absolute; top: calc(12px + var(--st)); right: calc(12px + var(--sr)); bottom: calc(12px + var(--sb));
	width: var(--ed-panel-w); display: flex; flex-direction: column; gap: 6px; padding: 14px 16px; border-radius: 22px;
	overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; }
.editor .ed-head { display: flex; align-items: center; gap: 6px; }
.editor .ed-title { flex: 1; margin: 0 0 0 4px; font-size: 19px; font-weight: 850; letter-spacing: -0.01em; transform: skewX(-8deg); white-space: nowrap; }
.editor .section { margin-top: 10px; font-size: 11px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: var(--faint); }
.editor .ed-note { font-size: 13px; color: var(--dim); }
.editor .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 40px; flex-wrap: wrap; }
.editor .row-label { font-size: 14px; font-weight: 600; }
.editor .row-c { display: flex; align-items: center; gap: 8px; flex-shrink: 1; min-width: 0; }
.editor .ed-panel > * { flex-shrink: 0; }
.editor .seg { flex-wrap: wrap; border-radius: 18px; }
.editor .seg button { padding: 0 10px; font-size: 13px; }
.editor .ed-tools .seg { width: 100%; }
.editor .ed-tools .seg button { flex: 1; }
.editor input[type="range"] { width: 120px; }
.editor .slider-v { width: 56px; }
.editor .ed-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.editor .ed-feat { display: flex; flex-direction: column; gap: 8px; }
.editor .ed-feat .seg { align-self: flex-start; flex-wrap: wrap; }
.editor .ed-shapes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
.editor .ed-shape { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 8px 4px 6px; border-radius: 14px;
	border: 1px solid var(--line); background: var(--glass-2); color: var(--dim); cursor: pointer; font-size: 12px; font-weight: 650;
	transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease; }
.editor .ed-shape svg { width: 44px; height: 30px; overflow: visible; }
.editor .ed-shape path { fill: none; stroke: currentColor; stroke-width: 0.16; stroke-linejoin: round; }
@media (hover: hover) { .editor .ed-shape:hover { color: var(--text); border-color: var(--line-2); background: rgba(255,255,255,0.1); } }
.editor .ed-meter { margin-top: 6px; }
.editor .ed-meter-bar { position: relative; height: 8px; border-radius: 99px; background: rgba(255,255,255,0.08); overflow: hidden; }
.editor .ed-meter-ok { position: absolute; top: 0; bottom: 0; left: ${(MIN_TRACK_LENGTH / (MAX_TRACK_LENGTH * 1.1)) * 100}%;
	width: ${((MAX_TRACK_LENGTH - MIN_TRACK_LENGTH) / (MAX_TRACK_LENGTH * 1.1)) * 100}%; background: rgba(77,232,255,0.14); }
.editor .ed-meter-fill { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 99px; background: var(--accent); transition: width 0.15s ease; }
.editor .ed-meter-fill.bad { background: var(--red); }
.editor .ed-meter-row { display: flex; justify-content: space-between; margin-top: 6px; font-size: 13px; color: var(--dim); font-variant-numeric: tabular-nums; }
.editor .ed-lap { color: var(--text); font-weight: 650; }
.editor .ed-issues { margin: 4px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.editor .ed-issues:empty { display: none; }
.editor .ed-issue { width: 100%; text-align: left; padding: 8px 10px 8px 26px; border-radius: 12px; border: 0; cursor: pointer;
	background: radial-gradient(circle at 13px 50%, rgba(255,77,106,0.95) 0 4px, rgba(255,77,106,0.25) 6px, transparent 10px),
		linear-gradient(90deg, rgba(255,77,106,0.16), rgba(255,77,106,0.05));
	font-size: 13px; line-height: 1.35; color: var(--text); }
.editor .ed-foot { margin-top: auto; padding-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.editor .ed-drive { height: 52px; padding: 0 26px; font-size: 18px; }
@media (max-width: 900px), (max-height: 560px) {
	.editor { --ed-panel-w: 270px; }
	.editor .ed-panel { gap: 2px; padding: 10px 12px; top: calc(8px + var(--st)); bottom: calc(8px + var(--sb)); right: calc(8px + var(--sr)); border-radius: 18px; }
	.editor .row { min-height: 34px; }
	.editor input[type="range"] { width: 96px; }
	.editor .ed-title { font-size: 16px; }
	.editor .ed-hint { display: none; }
	.editor .ed-drive { height: 44px; padding: 0 18px; font-size: 16px; }
	.editor .ed-shape svg { width: 34px; height: 22px; }
}
`;
