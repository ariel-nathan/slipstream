/**
 * Slipstream (rules.draft): drive in the wake of a kart ahead to charge the
 * draft meter (KartState.draft, ticks). While it charges the kart is pulled
 * along a little (top speed up to +DRAFT_PULL); full, it slingshots: a boost.
 * Out of the wake the meter drains twice as fast as it fills.
 *
 * The wake: a kart 3..DRAFT_RANGE m ahead along your heading, inside a
 * narrow cone, both of you above DRAFT_MIN_SPEED. The leader never drafts,
 * so it is a gentle, skill-based catch-up.
 */
import { TICK_RATE } from "../constants.ts";
import { cos, sin } from "../math.ts";
import { deltaS } from "../track.ts";
import type { KartState, Track, World } from "../types.ts";
import { reward, SURGE_CELL } from "./surge.ts";

export const DRAFT_RANGE = 22;
const DRAFT_NEAR = 3;
export const DRAFT_MIN_SPEED = 16;
/** Ticks in the wake for the slingshot (1.2 s). */
export const DRAFT_CHARGE_TICKS = Math.round(1.2 * TICK_RATE);
export const DRAFT_BOOST_TICKS = Math.round(0.8 * TICK_RATE);
/** Top-speed pull at a full meter. */
export const DRAFT_PULL = 0.05;

/** The kart k is drafting behind (index), or -1. */
export function wakeOf(world: World, k: KartState): number {
	const hx = sin(k.yaw);
	const hz = cos(k.yaw);
	const v = k.vx * hx + k.vz * hz;
	if (v < DRAFT_MIN_SPEED || k.air > 3) return -1;
	let best = -1;
	let bestD = DRAFT_RANGE;
	for (let i = 0; i < world.karts.length; i++) {
		const o = world.karts[i] as KartState;
		if (o === k || o.grace > 0 || o.branch !== k.branch) continue;
		const dx = o.x - k.x;
		const dz = o.z - k.z;
		const dy = o.y - k.y;
		if (dy > 3 || dy < -3) continue;
		const along = dx * hx + dz * hz;
		if (along < DRAFT_NEAR || along > bestD) continue;
		const side = Math.abs(dx * hz - dz * hx);
		if (side > 1.3 + along * 0.05) continue;
		if (o.vx * hx + o.vz * hz < DRAFT_MIN_SPEED * 0.85) continue;
		best = i;
		bestD = along;
	}
	return best;
}

export function stepDraft(world: World): void {
	for (const k of world.karts) {
		if (wakeOf(world, k) >= 0) {
			if (++k.draft >= DRAFT_CHARGE_TICKS) {
				reward(world.rules, k, DRAFT_BOOST_TICKS, SURGE_CELL);
				k.draft = 0;
			}
		} else if (k.draft > 0) k.draft = Math.max(0, k.draft - 2);
	}
}

/** Top-speed factor from the draft meter (exactly 1 when empty). */
export function draftPull(k: KartState): number {
	return 1 + (DRAFT_PULL * k.draft) / DRAFT_CHARGE_TICKS;
}

/**
 * Bot aim: tuck in behind a kart 8..30 m ahead on the road (skilled bots
 * more often), unless it is far off the planned line. The usual passing
 * logic then pulls out once close: the classic slingshot.
 */
export function botDraftLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
): number {
	if (!world.rules.draft) return lat;
	let best = -1;
	let bestD = 30;
	for (let i = 0; i < world.karts.length; i++) {
		const o = world.karts[i] as KartState;
		if (o === k || o.grace > 0 || o.hit > 0 || o.branch !== k.branch) continue;
		const ds = deltaS(track, k.s, o.s);
		if (ds < 8 || ds > bestD) continue;
		if (Math.abs(o.lateral - lat) > 3.5) continue;
		best = i;
		bestD = ds;
	}
	if (best < 0) return lat;
	if (skill < 0.6 && (k.id + Math.floor(world.tick / 240)) % 3 === 0)
		return lat;
	return (world.karts[best] as KartState).lateral;
}
