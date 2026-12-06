/**
 * Sparks (rules.sparks): little charged crystals in short lines along the
 * road. Each one held raises the kart's top speed by SPARK_SPEED, up to
 * MAX_SPARKS. They are lost to bumps, item hits and respawns, so a clean
 * driver keeps a small edge and a scrappy pack bleeds them.
 *
 * State: KartState.sparks (count) and World.sparks (per spot: ticks until it
 * is back, 0 = there). A full kart drives through sparks without taking them.
 */
import { TICK_RATE } from "../constants.ts";
import { hash01, mod } from "../math.ts";
import { deltaS } from "../track.ts";
import type { KartState, Track, World } from "../types.ts";

export const MAX_SPARKS = 10;
/** Top speed per spark held (fraction of the class top speed). */
export const SPARK_SPEED = 0.006;
/** A spark is back this long after it was taken. */
export const SPARK_RESPAWN_TICKS = 4 * TICK_RATE;
/** Sparks per line, and their spacing along the road (m). */
export const SPARK_LINE = 4;
const SPARK_GAP = 4.5;
/** Height above the road (renderer and pickup agree). */
export const SPARK_HEIGHT = 0.8;
const PICK_S = 1.5;
const PICK_LAT = 1.4;
/** Lost to an item hit / a respawn. */
export const SPARKS_LOST_HIT = 3;
export const SPARKS_LOST_RESPAWN = 3;
/** A kart-contact velocity change (m/s) from which a bump costs 1 spark, and 2. */
export const SPARK_JOLT = 3.5;
export const SPARK_JOLT_HARD = 7;

export interface SparkSpot {
	s: number;
	lat: number;
}

const spotCache = new WeakMap<Track, SparkSpot[]>();

/**
 * Spark spots, SPARK_LINE consecutive entries per line: one line every
 * ~130 m, alternating sides (from the seed), clear of the item pod rows
 * (which sit near 15/48/82% of the lap or 15/65%).
 */
export function sparkSpots(track: Track): readonly SparkSpot[] {
	let spots = spotCache.get(track);
	if (spots) return spots;
	spots = [];
	const L = track.length;
	const lines = Math.max(4, Math.floor(L / 130));
	for (let i = 0; i < lines; i++) {
		const s0 = mod(((i + 0.62) * L) / lines, L);
		const idx = Math.floor(s0 / track.spacing) % track.count;
		const half = (track.width[idx] as number) / 2;
		const r = hash01(track.seed | 0, i, 0x5a);
		// Middle of the road a third of the time, else a side lane.
		const lane = r < 0.33 ? 0 : r < 0.66 ? -1 : 1;
		const lat = lane * Math.max(0, half - 3);
		for (let j = 0; j < SPARK_LINE; j++)
			spots.push({ s: mod(s0 + j * SPARK_GAP, L), lat });
	}
	spotCache.set(track, spots);
	return spots;
}

/** Fresh spark timers for a new world (empty when sparks are off). */
export function initSparks(world: World, track: Track): void {
	world.sparks = world.rules.sparks ? sparkSpots(track).map(() => 0) : [];
}

/** Top-speed factor from the sparks k holds (exactly 1 with none). */
export function sparkSpeed(k: KartState): number {
	return 1 + SPARK_SPEED * k.sparks;
}

export function loseSparks(k: KartState, n: number): void {
	k.sparks = Math.max(0, k.sparks - n);
}

/** Timers and pickups. Losses are applied by mechanics/index.ts. */
export function stepSparks(world: World, track: Track): void {
	const timers = world.sparks;
	for (let i = 0; i < timers.length; i++)
		if ((timers[i] as number) > 0) timers[i] = (timers[i] as number) - 1;
	if (world.phase !== "racing") return;
	const spots = sparkSpots(track);
	for (const k of world.karts) {
		if (k.sparks >= MAX_SPARKS || k.finishTick >= 0 || k.grace > 0) continue;
		if (k.air > 12 || k.branch !== 0) continue;
		for (let i = 0; i < spots.length; i += SPARK_LINE) {
			const first = spots[i] as SparkSpot;
			const ds = deltaS(track, first.s, k.s);
			if (ds < -PICK_S || ds > SPARK_GAP * SPARK_LINE + PICK_S) continue;
			if (Math.abs(first.lat - k.lateral) >= PICK_LAT) break;
			for (let j = i; j < i + SPARK_LINE; j++) {
				if ((timers[j] as number) > 0) continue;
				const sp = spots[j] as SparkSpot;
				if (Math.abs(deltaS(track, sp.s, k.s)) < PICK_S) {
					timers[j] = SPARK_RESPAWN_TICKS;
					if (++k.sparks >= MAX_SPARKS) break;
				}
			}
			break;
		}
	}
}

/** Bot aim: line up with a spark line ahead that still has sparks. */
export function botSparkLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
): number {
	if (!world.rules.sparks || k.sparks >= MAX_SPARKS) return lat;
	const spots = sparkSpots(track);
	const timers = world.sparks;
	for (let i = 0; i < spots.length; i += SPARK_LINE) {
		const first = spots[i] as SparkSpot;
		const ds = deltaS(track, k.s, first.s);
		if (ds < -SPARK_GAP * (SPARK_LINE - 1) || ds > 45) continue;
		let left = 0;
		for (let j = i; j < i + SPARK_LINE; j++) if (timers[j] === 0) left++;
		if (left === 0) break;
		const row = i / SPARK_LINE + 977 * Math.max(0, k.lap);
		if (hash01(track.seed * 131 + row, k.id, 0x5b) >= 0.25 + 0.7 * skill) break;
		// Worth a detour only if it isn't far off the planned line.
		if (Math.abs(first.lat - lat) > 6) break;
		return first.lat;
	}
	return lat;
}
