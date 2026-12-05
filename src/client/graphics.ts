/**
 * Graphics quality at run time: which tier the renderer draws at, and the
 * pixel ratio. Auto starts on a tier picked from the device (or the one it
 * settled on last time) and lets the frame governor trade resolution for
 * frame rate; if that isn't enough it steps down a tier, between races. A
 * manual tier is fixed: full resolution up to the tier's pixel-ratio cap.
 */
import {
	type DeviceInfo,
	FrameGovernor,
	higherTier,
	lowerTier,
	MIN_PIXEL_RATIO,
	PIXEL_CAP,
	pickTier,
	type Tier,
} from "./quality.ts";
import type { Renderer } from "./render/index.ts";
import type { Settings } from "./ui/settings.ts";

/**
 * The tier Auto stepped down to, remembered for the next visits for a week
 * (then Auto tries the device's own tier again: browsers and drivers change).
 */
const AUTO_KEY = "slipstream.autoTier.v1";
const AUTO_DAYS = 7;
/**
 * Smooth full-resolution windows (about seconds) before Auto, sitting below
 * the device's own tier, tries one tier up: a remembered downgrade can come
 * from a bad session (a browser stuck in a degraded GPU state until restart).
 */
const CLIMB_WINDOWS = 20;

const TIER_RANK: Record<Tier, number> = { low: 0, medium: 1, high: 2 };

const TIER_NAMES: Record<Tier, string> = {
	low: "Low",
	medium: "Medium",
	high: "High",
};

interface StoredAuto {
	tier: Tier;
	/** A climb back up was tried and proved too slow: don't try again. */
	noClimb: boolean;
}

function storedAutoTier(): StoredAuto | null {
	try {
		const v = JSON.parse(localStorage.getItem(AUTO_KEY) ?? "null") as {
			tier?: unknown;
			at?: unknown;
			noClimb?: unknown;
		} | null;
		const fresh =
			typeof v?.at === "number" && Date.now() - v.at < AUTO_DAYS * 864e5;
		const t = v?.tier;
		return fresh && (t === "low" || t === "medium" || t === "high")
			? { tier: t, noClimb: v?.noClimb === true }
			: null;
	} catch {
		return null;
	}
}

function storeAutoTier(t: Tier | null, noClimb = false) {
	try {
		if (t)
			localStorage.setItem(
				AUTO_KEY,
				JSON.stringify({ tier: t, at: Date.now(), noClimb }),
			);
		else localStorage.removeItem(AUTO_KEY);
	} catch {
		// Storage blocked: Auto just re-learns next time.
	}
}

export class Graphics {
	/** Called when the tier or the resolution changes (settings note). */
	onChange: () => void = () => {};
	private renderer: Renderer | null = null;
	private governor = new FrameGovernor();
	private autoTier: Tier;
	/** Auto asked for a lower tier; applied at the next safe moment. */
	private pending: Tier | null = null;
	private applied: Tier;
	/** Auto may still try one tier up this visit (see CLIMB_WINDOWS). */
	private canClimb = true;
	/** Auto climbed this visit: stepping down again means it can't. */
	private climbed = false;

	constructor(
		private settings: Settings,
		private device: DeviceInfo,
	) {
		const stored = storedAutoTier();
		this.autoTier = stored?.tier ?? pickTier(device);
		if (stored?.noClimb) this.canClimb = false;
		this.applied = this.tier;
	}

	get auto(): boolean {
		return this.settings.graphics === "auto";
	}

	/** The tier to draw at now. */
	get tier(): Tier {
		const g = this.settings.graphics;
		return g === "auto" ? this.autoTier : g;
	}

	/**
	 * The renderer is up: Auto's tier was picked from what the browser offers
	 * ("gpu" in navigator), so pick again from the backend actually in use.
	 * Chrome Android exposes navigator.gpu even when no adapter comes back and
	 * three falls back to WebGL 2; a software renderer forces Low.
	 */
	attach(renderer: Renderer, software: boolean) {
		this.renderer = renderer;
		const webgpu = renderer.capabilities?.webgpu;
		if (webgpu !== undefined) this.device.webgpu = webgpu;
		if (software) this.device.software = true;
		const picked = pickTier(this.device);
		if (this.auto && TIER_RANK[picked] < TIER_RANK[this.autoTier]) {
			this.autoTier = picked;
			this.apply();
		}
		this.watchPixelRatio();
	}

	/**
	 * devicePixelRatio changes without a resize (browser zoom on some
	 * platforms, dragging the window to a screen with another density): a
	 * media query on the current ratio fires once, then is armed afresh.
	 */
	private watchPixelRatio() {
		if (typeof matchMedia !== "function") return;
		const mq = matchMedia(`(resolution: ${devicePixelRatio || 1}dppx)`);
		mq.addEventListener(
			"change",
			() => {
				this.resize();
				this.onChange();
				this.watchPixelRatio();
			},
			{ once: true },
		);
	}

	/** Pixel ratio for the canvas: the tier's cap, times Auto's scale. */
	pixelRatio(): number {
		const dpr = Math.min(devicePixelRatio || 1, PIXEL_CAP[this.tier]);
		const scale = this.auto ? this.governor.scale : 1;
		return Math.max(Math.min(dpr, MIN_PIXEL_RATIO), dpr * scale);
	}

	resize() {
		this.renderer?.resize(innerWidth, innerHeight, this.pixelRatio());
	}

	/** The Graphics setting changed. Choosing Auto again re-detects. */
	changed() {
		if (this.auto) {
			storeAutoTier(null);
			this.autoTier = pickTier(this.device);
			this.canClimb = true;
			this.climbed = false;
		}
		this.pending = null;
		this.governor.reset();
		this.apply();
	}

	/** Auto only: drop to Low now (e.g. the title runs far too slowly). */
	forceLow() {
		if (!this.auto || this.autoTier === "low") return;
		this.autoTier = "low";
		this.canClimb = false;
		storeAutoTier("low", this.climbed);
		this.governor.reset();
		this.apply();
	}

	/**
	 * Every frame. `ms`: the frame's duration. `measure`: frames reflect the
	 * game's rendering (visible, not in a held frame). `safe`: a tier change
	 * (which rebuilds the world for a moment) won't interrupt a race.
	 */
	frame(ms: number, measure: boolean, safe: boolean) {
		if (!this.auto) return;
		if (this.pending && safe) {
			const up = TIER_RANK[this.pending] > TIER_RANK[this.autoTier];
			this.autoTier = this.pending;
			this.pending = null;
			this.canClimb = false;
			if (up) this.climbed = true;
			// Back on the device's own tier: nothing to remember.
			if (up && this.autoTier === pickTier(this.device)) storeAutoTier(null);
			else storeAutoTier(this.autoTier, !up && this.climbed);
			this.governor.reset();
			this.apply();
			return;
		}
		if (!measure || this.renderer?.busy) {
			// Held frames still show the display's refresh rate.
			this.governor.idle(ms);
			return;
		}
		const act = this.governor.frame(ms);
		if (act === "scale") {
			this.resize();
			this.onChange();
		} else if (act === "downgrade" && this.autoTier !== "low") {
			this.pending = lowerTier(this.autoTier);
			this.governor.restart();
		} else if (
			this.canClimb &&
			!this.pending &&
			this.governor.steady >= CLIMB_WINDOWS &&
			TIER_RANK[this.autoTier] < TIER_RANK[pickTier(this.device)]
		) {
			this.pending = higherTier(this.autoTier);
			this.governor.restart();
		}
	}

	/** "Now Medium, 85% resolution" under Graphics (Auto only). */
	describe(): string {
		if (!this.auto) return "";
		const s = Math.round(this.governor.scale * 100);
		return `Now ${TIER_NAMES[this.tier]}${s < 100 ? `, ${s}% resolution` : ""}`;
	}

	/** Short form for the FPS overlay: "Auto Medium ×1.13". */
	label(): string {
		const name = TIER_NAMES[this.tier];
		return `${this.auto ? "Auto " : ""}${name} ×${this.pixelRatio().toFixed(2)}`;
	}

	private apply() {
		const tier = this.tier;
		if (tier !== this.applied) {
			this.applied = tier;
			this.renderer?.setOptions({ quality: tier });
		}
		this.resize();
		this.onChange();
	}
}
