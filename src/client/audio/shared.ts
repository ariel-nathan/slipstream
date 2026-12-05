/** Pieces shared by both audio backends (Faust worklet and node graph). */
import type { KartView } from "../../sim/index.ts";
import type { ItemSound } from "./items.ts";

/**
 * Mix knobs (linear gain multipliers, 1 = as designed). Tweak by ear.
 * Read every frame, except bots/sfx in the node-graph fallback (read at start).
 */
export const MIX = {
	/** Player engine. */
	engine: 1,
	/** Other karts' engines (only the nearest BOT_VOICES are voiced). */
	bots: 1,
	/** Tyre scrub + squeal while drifting. */
	drift: 1,
	/** Boost hit + sustained roar. */
	boost: 1,
	/** World level at the bottom of the boost duck (lower = punchier). */
	duck: 0.35,
	/** Speed air rush. */
	air: 1,
	/** UI and race-event one-shots. */
	sfx: 1,
};

export interface AudioFrame {
	/** Kart the camera/listener sits on (for panning), or null. */
	listener: KartView | null;
	/** Local player's kart when driving, else null (engine idles out). */
	player: KartView | null;
	/** 0..1 throttle from input (0.15 = off the gas). */
	throttle: number;
	karts: readonly KartView[];
	/** Index of `player`/`listener` in karts to skip for bot voices. */
	self: number;
}

export type ImpactKind = "drift2" | "drift3" | "bump" | "finish" | "start";
export type StartResult = "perfect" | "good" | "stall";

/** What GameAudio forwards to whichever backend is running. */
export interface Backend {
	calm: boolean;
	readonly ready: boolean;
	setVolume(volume: number, muted: boolean): void;
	setEngineMix(mix: number): void;
	update(f: AudioFrame): void;
	countdownBeep(): void;
	goTone(): void;
	chime(level: number): void;
	thunk(bump: number): void;
	impact(kind: ImpactKind): void;
	start(result: StartResult): void;
	lap(final: boolean): void;
	finish(place: number): void;
	click(): void;
	confirm(): void;
	back(): void;
	/** Item one-shot; `gain` 0..1 (distance for other karts). */
	item(kind: ItemSound, gain?: number): void;
}

export const BOT_VOICES = 3;
export const BOT_RANGE = 70;
/** Speed that maps to the top of the rev range (sim VMAX). */
export const TOP_SPEED = 30;
/** Firing frequency (Hz) at idle and at the top of a gear. Narrow and low on purpose. */
export const F_IDLE = 34;
export const F_TOP = 84;
/** Virtual gears: speed fraction where each gear starts. */
export const GEARS = [0, 0.3, 0.62] as const;
/** Squeal centre per drift charge level: nearly steady, a gentle colour step only (no climbing whine). */
export const SQUEAL = [640, 655, 672, 692] as const;
/** Boost hit strength per drift level released. */
export const DRIFT_HIT = [0.5, 0.55, 0.78, 1] as const;

export const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

/** Engine "rpm" 0..~1.15 for a speed fraction in a gear (top gear soft-caps). */
export function gearRpm(s: number, gear: number): number {
	const lo = GEARS[gear] ?? 0;
	const hi = GEARS[gear + 1] ?? 1;
	const x = (s - lo) / (hi - lo);
	if (gear === 0) return clamp01(x) * 0.95;
	if (x <= 1) return 0.5 + 0.5 * Math.max(0, x);
	return 1 + 0.15 * (1 - Math.exp(-(x - 1) * 1.6));
}

/** Gear for a speed fraction without hysteresis (bots). */
export function gearFor(s: number): number {
	let g = 0;
	for (let i = 1; i < GEARS.length; i++) if (s >= (GEARS[i] as number)) g = i;
	return g;
}

/** Next gear with hysteresis so it never hunts at a boundary. */
export function nextGear(s: number, gear: number): number {
	const up = GEARS[gear + 1];
	if (up !== undefined && s > up + 0.01) return gear + 1;
	if (gear > 0 && s < (GEARS[gear] as number) - 0.04) return gear - 1;
	return gear;
}

/**
 * Picks the nearest karts for the BOT_VOICES engine voices, keeping a voice on
 * the same kart while it stays in range. `slots` holds kart indices (-1 free).
 */
export function assignBots(f: AudioFrame, slots: number[]): void {
	const L = f.listener;
	const chosen: { i: number; d: number }[] = [];
	if (L) {
		for (let i = 0; i < f.karts.length; i++) {
			if (i === f.self) continue;
			const k = f.karts[i] as KartView;
			const d = Math.hypot(k.x - L.x, k.y - L.y, k.z - L.z);
			if (d < BOT_RANGE) chosen.push({ i, d });
		}
		chosen.sort((a, b) => a.d - b.d);
		chosen.length = Math.min(chosen.length, slots.length);
	}
	const want = new Set(chosen.map((c) => c.i));
	for (let s = 0; s < slots.length; s++)
		if (!want.has(slots[s] as number)) slots[s] = -1;
	for (const c of chosen) {
		if (slots.includes(c.i)) continue;
		const free = slots.indexOf(-1);
		if (free >= 0) slots[free] = c.i;
	}
}

/** Listener-relative pan (-1..1) and distance for a kart. */
export function placeKart(
	L: KartView,
	k: KartView,
): { pan: number; dist: number } {
	const dx = k.x - L.x;
	const dz = k.z - L.z;
	const dist = Math.max(1, Math.hypot(dx, k.y - L.y, dz));
	const rx = -Math.cos(L.yaw);
	const rz = Math.sin(L.yaw);
	const pan = Math.max(-1, Math.min(1, ((dx * rx + dz * rz) / dist) * 0.85));
	return { pan, dist };
}
