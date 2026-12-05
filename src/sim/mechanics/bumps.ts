/**
 * What kart-kart contact costs or earns under the rules. The contact itself
 * is physics (world.ts interact): it records, per kart, the velocity change
 * it took (jolt), from whom (joltBy) and how fast it was driving into the
 * other kart (joltIn).
 *
 * - Bump trade (rules.bumpTrade): in a side or front contact closing at
 *   TRADE_MIN m/s or more, the kart that drove into the other harder (by
 *   TRADE_MARGIN) wins: a mini-boost, and one spark taken from the loser if
 *   sparks are on. Running into someone's back never wins (no rewards for
 *   rear-ending). Both karts then sit out BUMP_COOL ticks.
 * - Sparks (rules.sparks): any other contact that jolts a kart by SPARK_JOLT
 *   or more knocks sparks loose (1, or 2 past SPARK_JOLT_HARD).
 */
import { cos, sin } from "../math.ts";
import type { KartState, World } from "../types.ts";
import {
	loseSparks,
	MAX_SPARKS,
	SPARK_JOLT,
	SPARK_JOLT_HARD,
} from "./sparks.ts";
import { reward, SURGE_CELL } from "./surge.ts";

/** Closing speed (m/s) for a trade, and how much harder the winner must hit. */
export const TRADE_MIN = 3;
export const TRADE_MARGIN = 1;
export const TRADE_BOOST_TICKS = 24;
/** Ticks after a counted bump during which further bumps don't count. */
export const BUMP_COOL = 60;

export function stepBumps(world: World): void {
	const karts = world.karts;
	const rules = world.rules;
	for (const k of karts) if (k.bumpCool > 0) k.bumpCool--;
	if (rules.bumpTrade)
		for (const a of karts) {
			const b = karts[a.joltBy];
			// Each mutual contact once (from its lower id).
			if (!b || b.joltBy !== a.id || a.id > b.id) continue;
			if (a.bumpCool > 0 || b.bumpCool > 0) continue;
			if (a.joltIn + b.joltIn < TRADE_MIN) continue;
			const d = a.joltIn - b.joltIn;
			if (Math.abs(d) < TRADE_MARGIN) continue;
			const win = d > 0 ? a : b;
			const lose = d > 0 ? b : a;
			if (fromBehind(win, lose)) continue;
			reward(rules, win, TRADE_BOOST_TICKS, SURGE_CELL / 2);
			if (rules.sparks && lose.sparks > 0) {
				lose.sparks--;
				win.sparks = Math.min(MAX_SPARKS, win.sparks + 1);
			}
			win.bumpCool = BUMP_COOL;
			lose.bumpCool = BUMP_COOL;
		}
	if (rules.sparks)
		for (const k of karts) {
			if (k.bumpCool > 0 || k.jolt < SPARK_JOLT) continue;
			loseSparks(k, k.jolt >= SPARK_JOLT_HARD ? 2 : 1);
			k.bumpCool = BUMP_COOL;
		}
}

/** Did `win` hit `lose` from behind (pushing it along its own heading)? */
function fromBehind(win: KartState, lose: KartState): boolean {
	const dx = lose.x - win.x;
	const dz = lose.z - win.z;
	const d = Math.sqrt(dx * dx + dz * dz) || 1;
	return (dx * sin(lose.yaw) + dz * cos(lose.yaw)) / d > 0.7;
}
