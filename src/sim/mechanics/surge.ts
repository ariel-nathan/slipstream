/**
 * Surge (rules.surge): one meter of three cells, filled by driving with
 * style, spent on its own button. Tap: a boost (one cell). Hold: a shield
 * that drains a cell every half second and soaks up one Gust or Eddy hit.
 *
 * Fills from: holding a drift at its top tier, landing an item hit, and,
 * while this rule is on, the slipstream, neon lanes and bump trades pay
 * into the meter instead of boosting on the spot (`reward`). That keeps the
 * number of separate speed sources down: style banks surge, the player
 * chooses when to cash it in, or saves it to defend.
 */
import { TICK_RATE } from "../constants.ts";
import { hash01 } from "../math.ts";
import type { RaceRules } from "../rules.ts";
import { deltaS } from "../track.ts";
import {
	Button,
	type Input,
	Item,
	type KartState,
	type Track,
	type World,
} from "../types.ts";
import { grantBoost } from "./boost.ts";

/** Meter units per cell; the meter holds SURGE_CELLS. */
export const SURGE_CELL = 120;
export const SURGE_CELLS = 3;
export const SURGE_MAX = SURGE_CELL * SURGE_CELLS;
/** Presses released within this many ticks are taps (boost); longer, a shield. */
export const SURGE_TAP = 12;
/** Boost bought with one cell, ticks (as long as a slingshot). */
export const SURGE_BOOST_TICKS = Math.round(0.8 * TICK_RATE);
/** Shield drain per tick: one cell per half second. */
export const SURGE_DRAIN = SURGE_CELL / (0.5 * TICK_RATE);
/**
 * Fill per tick while a drift sits at its top tier (a cell per 1.5 s); half
 * that at the middle tier.
 */
export const SURGE_DRIFT_FILL = SURGE_CELL / (1.5 * TICK_RATE);
/** Fill for landing a Gust or Eddy hit on another kart. */
export const SURGE_HIT_FILL = SURGE_CELL;

export function addSurge(k: KartState, units: number): void {
	k.surge = Math.min(SURGE_MAX, k.surge + units);
}

/**
 * A mechanic's reward: `ticks` of boost now, or with the surge rule
 * `units` into the meter instead.
 */
export function reward(
	rules: RaceRules,
	k: KartState,
	ticks: number,
	units: number,
): void {
	if (rules.surge) addSurge(k, units);
	else grantBoost(rules, k, ticks);
}

/** Is k's shield up (holding Surge past a tap, with meter left)? */
export function shielded(k: KartState): boolean {
	return k.surgeHold > SURGE_TAP && k.surge > 0;
}

/**
 * The Surge button, before the kart drives (k.buttons still holds last
 * tick's buttons). `able`: racing, not knocked, not finished.
 */
export function useSurge(
	world: World,
	k: KartState,
	input: Input,
	able: boolean,
): void {
	const held = ((input.buttons | 0) & Button.Surge) !== 0;
	if (!able) {
		k.surgeHold = 0;
		return;
	}
	if (held) {
		k.surgeHold = Math.min(255, k.surgeHold + 1);
		if (k.surgeHold > SURGE_TAP && k.surge > 0)
			k.surge = Math.max(0, k.surge - SURGE_DRAIN);
		return;
	}
	if (k.surgeHold > 0 && k.surgeHold <= SURGE_TAP && k.surge >= SURGE_CELL) {
		k.surge -= SURGE_CELL;
		grantBoost(world.rules, k, SURGE_BOOST_TICKS);
	}
	k.surgeHold = 0;
}

/** Meter fill from driving, after the karts moved. */
export function stepSurge(world: World): void {
	for (const k of world.karts)
		if (k.drift !== 0 && k.driftLevel >= 2)
			addSurge(k, k.driftLevel >= 3 ? SURGE_DRIFT_FILL : SURGE_DRIFT_FILL / 2);
}

/**
 * Surge buttons for a bot: hold the shield when a gust is closing in or an
 * eddy is right ahead in its lane; otherwise tap a boost on a straight when
 * it has two cells (or a full meter anywhere). Skilled bots shield more.
 */
export function botSurgeButtons(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	straight: boolean,
): number {
	if (!world.rules.surge || world.phase !== "racing" || k.finishTick >= 0)
		return 0;
	if (k.surge <= 0) return 0;
	const holding = k.surgeHold > 0;
	if (threatened(world, track, k)) {
		const window = Math.floor(world.tick / 20);
		if (
			holding ||
			hash01(track.seed | 0, window, k.id + 0x5a) < 0.35 + 0.6 * skill
		)
			return Button.Surge;
	}
	// Mid-press without a threat: let go (a short press is a tap).
	if (holding) return 0;
	if (k.boost > 0 || k.drift !== 0) return 0;
	if (k.surge >= SURGE_MAX || (straight && k.surge >= 2 * SURGE_CELL))
		return Button.Surge;
	return 0;
}

/** A gust heading at k within ~1 s, or an eddy just ahead in its lane. */
function threatened(world: World, track: Track, k: KartState): boolean {
	if (k.branch !== 0) return false;
	for (const t of world.things) {
		if (t.kind === Item.Eddy) {
			const ds = deltaS(track, k.s, t.s);
			if (ds > 2 && ds < 14 && Math.abs(t.lat - k.lateral) < 1.6) return true;
		} else if (t.kind === Item.Gust && t.owner !== k.id) {
			const ds = deltaS(track, k.s, t.s);
			const closing = ds > 0 ? -t.vs : t.vs;
			if (
				closing > 0 &&
				Math.abs(ds) < 40 &&
				Math.abs(ds) < closing &&
				Math.abs(t.lat - k.lateral) < 2.4
			)
				return true;
		}
	}
	return false;
}
