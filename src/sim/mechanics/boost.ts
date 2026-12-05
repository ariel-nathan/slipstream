/**
 * Boost chain (rules.chain): boosts add up instead of overlapping. Without
 * it a new boost only tops the remaining ticks up (max); with it, a drift
 * boost released while a start boost is still running adds its full length,
 * up to CHAIN_CAP ticks. Chaining drift into drift keeps you boosting, the
 * way reserves work in some kart racers.
 *
 * Every boost grant (drift release, Tailwind, slipstream, neon lane, bump
 * trade) goes through grantBoost so the rule applies to all of them.
 */
import { TICK_RATE } from "../constants.ts";
import type { RaceRules } from "../rules.ts";
import type { KartState } from "../types.ts";

/** Most boost a chain can bank, ticks (3 s). */
export const CHAIN_CAP = 3 * TICK_RATE;

/** With the chain rule, a drift charges this much faster while boosting. */
export const CHAIN_CHARGE = 1.6;

/** Drift charge rate factor for k (exactly 1 without the chain rule). */
export function chainCharge(rules: RaceRules, k: KartState): number {
	return rules.chain && k.boost > 0 ? CHAIN_CHARGE : 1;
}

export function grantBoost(
	rules: RaceRules,
	k: KartState,
	ticks: number,
): void {
	k.boost = rules.chain
		? Math.max(k.boost, Math.min(CHAIN_CAP, k.boost + ticks))
		: Math.max(k.boost, ticks);
}
