/**
 * Graphics quality: the render tier Auto starts on (picked from the device)
 * and the frame governor that keeps Auto smooth, first by lowering the render
 * resolution, then by stepping down a tier. No DOM access at module level
 * (the pure parts are unit tested).
 */

export type Tier = "low" | "medium" | "high";
export type QualitySetting = "auto" | Tier;

/** Device pixel ratio cap per tier (before the governor's scale). */
export const PIXEL_CAP: Record<Tier, number> = {
	low: 1.25,
	medium: 1.5,
	high: 2,
};
/** The governor never renders below this fraction of a CSS pixel. */
export const MIN_PIXEL_RATIO = 0.5;

export interface DeviceInfo {
	/** Phone or tablet (touch-first). */
	mobile: boolean;
	/** navigator.hardwareConcurrency (0 = unknown). */
	cores: number;
	/** navigator.deviceMemory in GB (0 = unknown; Safari never says). */
	memory: number;
	/** WebGPU is available (not the WebGL 2 fallback). */
	webgpu: boolean;
	/** Rendering on the CPU (hardware acceleration off or blocked). */
	software: boolean;
}

/**
 * Auto's starting tier. Desktops start on High (as before Auto existed); the
 * governor steps down if that turns out slow. Phones and tablets start on
 * Medium only with clear signs of a strong device, else Low.
 */
export function pickTier(d: DeviceInfo): Tier {
	if (d.software) return "low";
	if (!d.mobile) return "high";
	const strong = d.webgpu && d.cores >= 6 && (d.memory === 0 || d.memory >= 6);
	return strong ? "medium" : "low";
}

export function lowerTier(t: Tier): Tier {
	return t === "high" ? "medium" : "low";
}

export function higherTier(t: Tier): Tier {
	return t === "low" ? "medium" : "high";
}

/** Measuring window (ms) and the frame rates that count as slow / smooth. */
const WINDOW_MS = 1000;
/** Fewer frames than this in a window: a throttled background tab, ignore. */
const MIN_FRAMES = 8;
const SLOW_FPS = 50;
const FAST_FPS = 57;
const MIN_SCALE = 0.6;
const STEP_DOWN = 0.15;
const STEP_UP = 0.1;
/** Slow windows at the lowest useful scale before asking for a lower tier. */
const SLOW_WINDOWS = 3;
/** Smooth windows before raising the resolution again (doubles on a miss). */
const FAST_WINDOWS = 4;
/** A frame this long is a hitch (held frame, tab switch): restart the window. */
const HITCH_MS = 250;
/**
 * A window at least this fast with about one frame per display refresh is a
 * 48 / 50 Hz display, not a slow GPU: 49.9 fps there is as good as it gets.
 * Slower steady rates still count as slow (e.g. 30 fps on a 60 Hz display:
 * a GPU just too slow for every refresh paces exactly like that).
 */
const VSYNC_FPS = 45;
/** Missed refreshes (fraction of frames) a vsync-locked window may have. */
const VSYNC_MISSES = 0.05;
/** A frame longer than this many refresh periods missed a refresh. */
const MISS_RATIO = 1.5;
/**
 * A window's refresh period estimate: this quantile of its frame times. A low
 * quantile, not the shortest frame: one early rAF timestamp (jitter) would
 * otherwise make every on-time frame look late.
 */
const PERIOD_QUANTILE = 0.25;
/**
 * The display's period is the shortest window estimate seen (a steady 48 fps
 * on a 144 Hz display is three refreshes a frame, not a 48 Hz panel). After
 * this many judged windows with none near it, the current window's estimate
 * takes over (the page moved to another display).
 */
const PERIOD_WINDOWS = 60;
/** A window estimate within this factor of the period confirms it. */
const PERIOD_SLACK = 1.15;
/** Frame times kept per window (more than any display delivers in one). */
const MAX_SAMPLES = 1024;

export type GovernorAction = "scale" | "downgrade" | null;

/**
 * Adaptive resolution from measured frame rate. Feed it every frame's
 * duration; it answers "scale" when `scale` changed and "downgrade" when even
 * the lowest useful resolution is too slow. A resolution cut that buys no
 * frame rate (CPU bound, or the browser caps the frame rate, as iOS Low Power
 * Mode does at 30) is undone, and only a lower tier is tried after that; a
 * raise that proves too far goes back to the scale before it. A rate locked
 * to the display (about one frame per refresh, as on a 48 / 50 Hz panel)
 * never counts as slow.
 */
export class FrameGovernor {
	/** Resolution multiplier, MIN_SCALE..1. */
	scale = 1;
	/** Smooth windows in a row at full resolution: headroom to spare. */
	steady = 0;
	private frames = 0;
	private elapsed = 0;
	/** The window's frame times (fixed size: no allocation per frame). */
	private readonly samples = new Float64Array(MAX_SAMPLES);
	/** The display's refresh period (ms), as far as frames have shown it. */
	private period = Infinity;
	/** Judged windows since one confirmed `period`. */
	private periodAge = 0;
	/** The window holds idle frames (see idle()). */
	private idling = false;
	private slow = 0;
	private fast = 0;
	private fastNeed = FAST_WINDOWS;
	/** The last cut and the frame rate before it (judged next window). */
	private cut: { scale: number; fps: number } | null = null;
	/** Scale before the last raise: a slow next window means it went too far. */
	private raisedFrom: number | null = null;
	private fillBound = true;

	frame(ms: number): GovernorAction {
		if (this.idling) {
			this.idling = false;
			this.clearWindow();
		}
		if (!this.collect(ms)) return null;
		const frames = this.frames;
		const n = Math.min(frames, MAX_SAMPLES);
		const fps = (frames * 1000) / this.elapsed;
		if (frames < MIN_FRAMES) {
			this.clearWindow();
			return null;
		}
		this.learnPeriod(this.windowPeriod(), true);
		// Frames that took more than one refresh: refreshes with no frame.
		const late = this.period * MISS_RATIO;
		let missed = 0;
		for (let i = 0; i < n; i++)
			if ((this.samples[i] as number) > late) missed++;
		this.clearWindow();
		const locked = fps >= VSYNC_FPS && missed <= n * VSYNC_MISSES;
		// Every other refresh or worse and short of smooth (50 fps on a 100 Hz
		// display, 48 on 144 Hz) is slow too, however steady.
		const slow = fps < SLOW_FPS || (fps < FAST_FPS && missed > n / 2);
		return this.judge(fps, slow && !locked, locked);
	}

	/**
	 * A frame that says nothing about the game's rendering (held while the
	 * world rebuilds, a hidden page): forgets the measurements as restart()
	 * does, but learns the display's refresh from it (a held frame costs next
	 * to nothing, so held frames come once per refresh).
	 */
	idle(ms: number): void {
		if (!this.idling) {
			this.restart();
			this.idling = true;
		}
		if (!this.collect(ms)) return;
		if (this.frames >= MIN_FRAMES) this.learnPeriod(this.windowPeriod(), false);
		this.clearWindow();
	}

	/** Forget the measurements (new tier, menus, a held frame). Keeps `scale`. */
	restart(): void {
		this.clearWindow();
		this.steady = 0;
		this.slow = 0;
		this.fast = 0;
		this.cut = null;
		this.raisedFrom = null;
	}

	/** A new tier: resolution back to full and fill rate worth trying again. */
	reset(): void {
		this.restart();
		this.scale = 1;
		this.fastNeed = FAST_WINDOWS;
		this.fillBound = true;
	}

	/** Adds a frame to the window; true once the window is complete. */
	private collect(ms: number): boolean {
		if (!(ms >= 0) || ms > HITCH_MS) {
			this.clearWindow();
			return false;
		}
		if (this.frames < MAX_SAMPLES) this.samples[this.frames] = ms;
		this.frames++;
		this.elapsed += ms;
		return this.elapsed >= WINDOW_MS;
	}

	/** The window's refresh period estimate (sorts the window's samples). */
	private windowPeriod(): number {
		const n = Math.min(this.frames, MAX_SAMPLES);
		const sorted = this.samples.subarray(0, n).sort();
		return sorted[Math.floor(n * PERIOD_QUANTILE)] as number;
	}

	private learnPeriod(estimate: number, judged: boolean): void {
		if (!(estimate > 0)) return;
		if (estimate <= this.period * PERIOD_SLACK) {
			this.period = Math.min(this.period, estimate);
			this.periodAge = 0;
		} else if (judged && ++this.periodAge >= PERIOD_WINDOWS) {
			this.period = estimate;
			this.periodAge = 0;
		}
	}

	private clearWindow(): void {
		this.frames = 0;
		this.elapsed = 0;
	}

	/**
	 * `slow`: the window is too slow. `locked`: the frames kept pace with the
	 * display's refresh (a steady 48 / 50 Hz panel), so the rate is the
	 * display's, not the GPU's: as good as smooth for winning back resolution.
	 */
	private judge(fps: number, slow: boolean, locked: boolean): GovernorAction {
		const cut = this.cut;
		this.cut = null;
		const raisedFrom = this.raisedFrom;
		this.raisedFrom = null;
		if (cut && fps < cut.fps * 1.08) {
			// The cut bought nothing: not fill-rate bound. Undo it.
			this.scale = cut.scale;
			this.fillBound = false;
			return "scale";
		}
		if (slow) {
			this.steady = 0;
			this.fast = 0;
			if (raisedFrom !== null) {
				// The raise went too far: back to the scale that was smooth, and
				// wait longer before the next try (no 0.85 <-> 1 see-saw).
				this.fastNeed = Math.min(64, this.fastNeed * 2);
				this.scale = raisedFrom;
				return "scale";
			}
			if (this.fillBound && this.scale > MIN_SCALE + 1e-6) {
				this.cut = { scale: this.scale, fps };
				this.scale = Math.max(MIN_SCALE, round2(this.scale - STEP_DOWN));
				return "scale";
			}
			if (++this.slow >= SLOW_WINDOWS) {
				this.slow = 0;
				return "downgrade";
			}
			return null;
		}
		this.slow = 0;
		const smooth = fps >= FAST_FPS || locked;
		this.steady = smooth && this.scale >= 1 ? this.steady + 1 : 0;
		if (!smooth || this.scale >= 1) {
			this.fast = 0;
			return null;
		}
		if (++this.fast < this.fastNeed) return null;
		this.fast = 0;
		this.raisedFrom = this.scale;
		this.scale = Math.min(1, round2(this.scale + STEP_UP));
		return "scale";
	}
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}
