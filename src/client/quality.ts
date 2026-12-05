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
 * A window at least this fast that misses (almost) no display refreshes is a
 * 48 / 50 Hz display, not a slow GPU: 49.9 fps there is as good as it gets.
 * Slower steady rates still count as slow (e.g. 30 fps on a 60 Hz display:
 * a GPU just too slow for every refresh paces exactly like that).
 */
const VSYNC_FPS = 45;
/** Missed refreshes (fraction of frames) a vsync-locked window may have. */
const VSYNC_MISSES = 0.05;

export type GovernorAction = "scale" | "downgrade" | null;

/**
 * Adaptive resolution from measured frame rate. Feed it every frame's
 * duration; it answers "scale" when `scale` changed and "downgrade" when even
 * the lowest useful resolution is too slow. A resolution cut that buys no
 * frame rate (CPU bound, or the browser caps the frame rate, as iOS Low Power
 * Mode does at 30) is undone, and only a lower tier is tried after that. A
 * steady rate locked to a 48 / 50 Hz display never counts as slow.
 */
export class FrameGovernor {
	/** Resolution multiplier, MIN_SCALE..1. */
	scale = 1;
	/** Smooth windows in a row at full resolution: headroom to spare. */
	steady = 0;
	private frames = 0;
	private elapsed = 0;
	/** Shortest frame in the window: about one display refresh. */
	private shortest = Infinity;
	private slow = 0;
	private fast = 0;
	private fastNeed = FAST_WINDOWS;
	/** The last cut and the frame rate before it (judged next window). */
	private cut: { scale: number; fps: number } | null = null;
	/** Just raised the resolution: a slow next window means it was too far. */
	private raised = false;
	private fillBound = true;

	frame(ms: number): GovernorAction {
		if (!(ms >= 0) || ms > HITCH_MS) {
			this.clearWindow();
			return null;
		}
		this.frames++;
		this.elapsed += ms;
		if (ms > 0 && ms < this.shortest) this.shortest = ms;
		if (this.elapsed < WINDOW_MS) return null;
		const frames = this.frames;
		const elapsed = this.elapsed;
		const fps = (frames * 1000) / elapsed;
		// Refreshes the window spanned that got no frame of their own.
		const missed = elapsed / this.shortest - frames;
		this.clearWindow();
		if (frames < MIN_FRAMES) return null;
		const locked = fps >= VSYNC_FPS && missed <= frames * VSYNC_MISSES;
		return this.judge(fps, locked);
	}

	/** Forget the measurements (new tier, menus, a held frame). Keeps `scale`. */
	restart(): void {
		this.clearWindow();
		this.steady = 0;
		this.slow = 0;
		this.fast = 0;
		this.cut = null;
		this.raised = false;
	}

	/** A new tier: resolution back to full and fill rate worth trying again. */
	reset(): void {
		this.restart();
		this.scale = 1;
		this.fastNeed = FAST_WINDOWS;
		this.fillBound = true;
	}

	private clearWindow(): void {
		this.frames = 0;
		this.elapsed = 0;
		this.shortest = Infinity;
	}

	/**
	 * `locked`: the frames kept pace with the display's refresh (a steady
	 * 48 / 50 Hz panel), so the rate is the display's, not the GPU's: never
	 * slow, and as good as smooth for winning back resolution.
	 */
	private judge(fps: number, locked: boolean): GovernorAction {
		const cut = this.cut;
		this.cut = null;
		const raised = this.raised;
		this.raised = false;
		if (cut && fps < cut.fps * 1.08) {
			// The cut bought nothing: not fill-rate bound. Undo it.
			this.scale = cut.scale;
			this.fillBound = false;
			return "scale";
		}
		if (fps < SLOW_FPS && !locked) {
			this.steady = 0;
			this.fast = 0;
			if (raised) this.fastNeed = Math.min(64, this.fastNeed * 2);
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
		this.raised = true;
		this.scale = Math.min(1, round2(this.scale + STEP_UP));
		return "scale";
	}
}

function round2(v: number): number {
	return Math.round(v * 100) / 100;
}
