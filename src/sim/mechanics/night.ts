/**
 * Time of day (rules.time) and the two night mechanics.
 *
 * - Day / Night: fixed. Track: about a third of tracks are night tracks,
 *   from the seed (trackIsNight). Dusk: the sky darkens with the leader's
 *   progress and is full night from the start of the final lap (one-lap
 *   races: from 70%). duskLevel is sim state (the leader's progress), so it
 *   is identical everywhere and the night mechanics switch on at the same tick.
 * - Neon lanes (rules.neon, at night): glowing lanes along calm stretches of
 *   road, off the racing line. Riding one fills the kart's glow meter; full,
 *   it fires a boost. Leaving the lane drains it slowly.
 * - Headlights (rules.headlights, at night): items and hazards can only be
 *   seen inside a kart's headlight reach. The renderer hides them for the
 *   local driver; bots use the same test (canSee) for pods and eddies.
 */
import { TICK_RATE } from "../constants.ts";
import { clamp, hash01, mod } from "../math.ts";
import type { RaceRules } from "../rules.ts";
import { TimeOfDay } from "../rules.ts";
import { deltaS } from "../track.ts";
import type { KartState, Track, World } from "../types.ts";
import { reward, SURGE_CELL } from "./surge.ts";

/** Share of tracks that are night tracks under TimeOfDay.Track. */
const NIGHT_TRACK_SHARE = 0.3;

export function trackIsNight(track: Track): boolean {
	return hash01(track.seed | 0, 0x4e17, 0x9a) < NIGHT_TRACK_SHARE;
}

/**
 * How dark it is, 0 (day) .. 1 (night). Pure function of the world: the
 * renderer and the sim agree. Dusk follows the leading kart's progress.
 */
export function duskLevel(world: World, track: Track): number {
	const t = world.rules.time;
	if (t === TimeOfDay.Night) return 1;
	if (t === TimeOfDay.Track) return trackIsNight(track) ? 1 : 0;
	if (t !== TimeOfDay.Dusk) return 0;
	let lead = 0;
	for (const k of world.karts) if (k.progress > lead) lead = k.progress;
	const total = world.laps * track.length;
	const end = world.laps > 1 ? (world.laps - 1) / world.laps : 0.7;
	const start = Math.min(0.1, end / 2);
	return clamp((lead / total - start) / (end - start), 0, 1);
}

/** Night mechanics are live (full dark). */
export function isNight(world: World, track: Track): boolean {
	return duskLevel(world, track) >= 1;
}

/* ---- Neon lanes ---------------------------------------------------------- */

export interface NeonLane {
	/** Arc length where it starts; it runs NEON_LENGTH forward. */
	s: number;
	lat: number;
}

export const NEON_LENGTH = 48;
/** Half-width (m) of a lane for riding it. */
export const NEON_HALF = 0.9;
/** Glow ticks on a lane to fire a boost (0.75 s: a full lane gives one). */
export const NEON_CHARGE = Math.round(0.75 * TICK_RATE);
export const NEON_BOOST_TICKS = Math.round(0.8 * TICK_RATE);
/** Lane spacing along the lap, m. */
const NEON_EVERY = 170;

const laneCache = new WeakMap<Track, NeonLane[]>();

/**
 * Lanes for a track: one per NEON_EVERY metres, moved to the straightest
 * stretch nearby, on a side picked from the seed, 2.4 m in from the wall.
 */
export function neonLanes(track: Track): readonly NeonLane[] {
	let lanes = laneCache.get(track);
	if (lanes) return lanes;
	lanes = [];
	const n = track.count;
	const sp = track.spacing;
	const L = track.length;
	const len = Math.round(NEON_LENGTH / sp);
	const count = Math.max(2, Math.floor(L / NEON_EVERY));
	const reach = Math.round(50 / sp);
	for (let i = 0; i < count; i++) {
		const target = Math.round(((i + 0.35) * L) / count / sp);
		let best = target;
		let bestBend = Number.POSITIVE_INFINITY;
		for (let o = -reach; o <= reach; o += 2) {
			let bend = 0;
			for (let j = 0; j < len; j += 2)
				bend = Math.max(
					bend,
					Math.abs(track.curvature[mod(target + o + j, n)] as number),
				);
			const v = bend + Math.abs(o) * 1e-6;
			if (v < bestBend) {
				bestBend = v;
				best = mod(target + o, n);
			}
		}
		const half = (track.width[best] as number) / 2;
		const side = hash01(track.seed | 0, i, 0x6e) < 0.5 ? -1 : 1;
		lanes.push({ s: best * sp, lat: side * Math.max(0, half - 2.4) });
	}
	laneCache.set(track, lanes);
	return lanes;
}

/** The lane under k, or -1. */
export function laneAt(track: Track, k: KartState): number {
	if (k.branch !== 0) return -1;
	const lanes = neonLanes(track);
	for (let i = 0; i < lanes.length; i++) {
		const l = lanes[i] as NeonLane;
		const ds = deltaS(track, l.s, k.s);
		if (ds >= 0 && ds <= NEON_LENGTH && Math.abs(k.lateral - l.lat) < NEON_HALF)
			return i;
	}
	return -1;
}

/** Glow meter: fills on a lane (grounded), drains off it, boosts when full. */
export function stepNeon(world: World, track: Track): void {
	if (!isNight(world, track)) {
		for (const k of world.karts) k.glow = 0;
		return;
	}
	for (const k of world.karts) {
		if (k.air === 0 && laneAt(track, k) >= 0) {
			if (++k.glow >= NEON_CHARGE) {
				reward(world.rules, k, NEON_BOOST_TICKS, SURGE_CELL);
				k.glow = 0;
			}
		} else if (k.glow > 0) k.glow = Math.max(0, k.glow - 0.5);
	}
}

/** Bot aim: ride a lane that starts just ahead, if it is near the line. */
export function botNeonLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
	half: number,
): number {
	if (!world.rules.neon || !isNight(world, track)) return lat;
	const lanes = neonLanes(track);
	for (let i = 0; i < lanes.length; i++) {
		const l = lanes[i] as NeonLane;
		const ds = deltaS(track, k.s, l.s);
		// Approaching (up to 35 m out) or on it.
		if (ds > 35 || ds < -NEON_LENGTH + 4) continue;
		const row = i + 977 * Math.max(0, k.lap);
		if (hash01(track.seed * 131 + row, k.id, 0x4b) >= 0.3 + 0.7 * skill) break;
		if (Math.abs(l.lat - lat) > 6.5) break;
		return clamp(l.lat, -half, half);
	}
	return lat;
}

/* ---- Headlights ---------------------------------------------------------- */

/** How far ahead headlights reach (m); behind, a little glow. */
export const HEADLIGHT_REACH = 26;
const HEADLIGHT_BEHIND = 5;

/** Is the headlight rule hiding things right now? */
export function lightsOut(world: World, track: Track): boolean {
	return world.rules.headlights && isNight(world, track);
}

/**
 * Can kart k see a thing at track position (s, lat)? Always, unless the
 * headlight rule is on at night: then only inside a cone ahead (widening
 * with distance) or very close behind.
 */
export function canSee(
	rules: RaceRules,
	night: boolean,
	track: Track,
	k: KartState,
	s: number,
	lat: number,
): boolean {
	if (!rules.headlights || !night) return true;
	const ds = deltaS(track, k.s, s);
	if (ds < -HEADLIGHT_BEHIND || ds > HEADLIGHT_REACH) return false;
	return Math.abs(lat - k.lateral) < 3 + Math.max(0, ds) * 0.35;
}
