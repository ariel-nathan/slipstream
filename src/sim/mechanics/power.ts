/**
 * Item power (rules.power): drive through another pod while holding an item
 * and the item levels up instead of the pod being skipped (max 3). Getting
 * hit drops whatever you hold. Levels change what an item does, never who
 * it targets (nothing homes in on the leader):
 *
 * - Gust: L2 two gusts that spread in a V; L3 a squall, a wall of four
 *   gusts across half the road that you dodge by changing lane.
 * - Eddy: L2 one big, long-lived eddy; L3 three eddies in a fan.
 * - Tailwind: L2 a longer boost; L3 longer still, and you shoulder aside
 *   karts you touch while it lasts.
 *
 * Extra items share the world's item slots, which grow from 16 to 24 with
 * this rule (MAX_ALL_THINGS), so default races keep their exact slot use.
 */
import { DT } from "../constants.ts";
import { clamp } from "../math.ts";
import { deltaS, emptyTrackSample, sampleTrack } from "../track.ts";
import type { Track, World } from "../types.ts";

export const MAX_ITEM_LEVEL = 3;
/** Item slots with item power on (16 without). */
export const MAX_ALL_THINGS = 24;
/** Tailwind length factor per level (L1 is the plain item). */
export const TAILWIND_LEVEL = [1, 1, 1.6, 2] as const;
/** Gust L2: lateral offset and spread speed of the two gusts (m, m/s). */
export const TWIN_OFFSET = 0.9;
export const TWIN_SPREAD = 5;
/** Gust L3: lateral offsets of the squall's gusts (> 1.6 m apart). */
export const SQUALL_LATS = [-2.55, -0.85, 0.85, 2.55] as const;
/** Squall gusts fly straight and slower, so there is time to dodge. */
export const SQUALL_SPEED = 0.75;
/** Eddy L2 ("big"): hit area and lifetime factor. Stored as bounces = 2. */
export const BIG_EDDY_SIZE = 1.5;
export const BIG_EDDY_LIFE = 1.5;
/** Eddy L3: lateral offsets of the fan, and how far back the sides sit. */
export const FAN_LATS = [-2.4, 0, 2.4] as const;
export const FAN_STAGGER = 2;
/** Shoulder (Tailwind L3): reach along / across, and the shove speed. */
export const RAM_ALONG = 2.2;
export const RAM_SIDE = 2;
export const RAM_SHOVE = 6;
/** Speed kept per tick by a kart being shouldered. */
export const RAM_SCRUB = 1 - 1.2 * DT;
/** Hold an item for a level-up if a pod row is this close ahead (bots). */
export const BOT_HOLD_RANGE = 70;

const S = emptyTrackSample();

/** Size factor of an eddy (big eddies have bounces = 2). */
export function eddySize(bounces: number): number {
	return bounces >= 2 ? BIG_EDDY_SIZE : 1;
}

/** Lifetime factor of an eddy. */
export function eddyLife(bounces: number): number {
	return bounces >= 2 ? BIG_EDDY_LIFE : 1;
}

/** Shoulder: while k.ram runs, karts it touches are shoved aside. */
export function stepPower(world: World, track: Track): void {
	for (const k of world.karts) {
		if (k.ram <= 0) continue;
		k.ram--;
		for (const o of world.karts) {
			if (o === k || o.finishTick >= 0 || o.grace > 0 || o.branch !== k.branch)
				continue;
			const ds = deltaS(track, k.s, o.s);
			const dl = o.lateral - k.lateral;
			if (Math.abs(ds) > RAM_ALONG || Math.abs(dl) > RAM_SIDE) continue;
			sampleTrack(track, o.s, S);
			const side = dl >= 0 ? 1 : -1;
			// Only top up to the shove speed, so contact doesn't keep adding.
			const away = ((o.vx - k.vx) * S.rx + (o.vz - k.vz) * S.rz) * side;
			const add = clamp(RAM_SHOVE - away, 0, RAM_SHOVE);
			o.vx = o.vx * RAM_SCRUB + S.rx * side * add;
			o.vz = o.vz * RAM_SCRUB + S.rz * side * add;
		}
	}
}
