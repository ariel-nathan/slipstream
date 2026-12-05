/**
 * Race rules: optional mechanics the host switches on for a race (see
 * docs/mechanics-proposals.md). They live in World.rules, are encoded in the
 * world snapshot header (so rollback, resimulation and replays carry them),
 * and the defaults are exactly the game as it was before any of them existed.
 *
 * Each mechanic is its own module in src/sim/mechanics/ with small hooks in
 * world.ts / bot.ts / items.ts. To delete one: drop its flag here, its module,
 * and the hook lines that call it (grep the module name).
 */

/** Race-wide speed class: top speed, acceleration and handling. */
export const SpeedClass = {
	Breeze: 0,
	Gale: 1,
	Storm: 2,
	Tempest: 3,
} as const;

export const SPEED_CLASS_NAMES = [
	"Breeze",
	"Gale",
	"Storm",
	"Tempest",
] as const;

/** Time of day. Track: the track's own pick (seeded). Dusk: falls across the race. */
export const TimeOfDay = {
	Day: 0,
	Night: 1,
	Track: 2,
	Dusk: 3,
} as const;

export const TIME_NAMES = ["Day", "Night", "By track", "Dusk"] as const;

export interface RaceRules {
	/** SpeedClass.* (default Gale: today's speeds). */
	speedClass: number;
	/** TimeOfDay.* (default Day). */
	time: number;
	/** Sparks: collectibles that raise top speed, lost when bumped or hit. */
	sparks: boolean;
	/** Slipstream: tuck in behind a kart to charge a boost. */
	draft: boolean;
	/** Boost chain: boosts add up (capped) instead of overlapping. */
	chain: boolean;
	/** Bump trade: win a side bump for a mini-boost (and a spark). */
	bumpTrade: boolean;
	/** Night: neon lanes on the road charge a boost while you ride them. */
	neon: boolean;
	/** Night: items and hazards only show inside your headlights. */
	headlights: boolean;
	/** Item power: more pods while holding an item level it up (max 3). */
	power: boolean;
	/** Surge: a 3-cell meter filled by style; tap to boost, hold to shield. */
	surge: boolean;
}

export const DEFAULT_RULES: Readonly<RaceRules> = Object.freeze({
	speedClass: SpeedClass.Gale,
	time: TimeOfDay.Day,
	sparks: false,
	draft: false,
	chain: false,
	bumpTrade: false,
	neon: false,
	headlights: false,
	power: false,
	surge: false,
});

/** Toggle bits, in RaceRules order (the wire / snapshot format). */
const FLAG_KEYS = [
	"sparks",
	"draft",
	"chain",
	"bumpTrade",
	"neon",
	"headlights",
	"power",
	"surge",
] as const;
export type RuleToggle = (typeof FLAG_KEYS)[number];
export const RULE_TOGGLES: readonly RuleToggle[] = FLAG_KEYS;

/** Rules made safe: unknown values fall back to the defaults. */
export function cleanRules(r?: Partial<RaceRules> | null): RaceRules {
	const out: RaceRules = { ...DEFAULT_RULES };
	if (!r) return out;
	if (Number.isInteger(r.speedClass) && (r.speedClass as number) >= 0)
		out.speedClass = Math.min(r.speedClass as number, 3);
	if (Number.isInteger(r.time) && (r.time as number) >= 0)
		out.time = Math.min(r.time as number, 3);
	for (const key of FLAG_KEYS) out[key] = r[key] === true;
	return out;
}

/** The toggles as a bitfield. */
export function ruleFlags(r: RaceRules): number {
	let f = 0;
	FLAG_KEYS.forEach((key, i) => {
		if (r[key]) f |= 1 << i;
	});
	return f;
}

/** Rules from their 3 encoded bytes (speed class, time, flags). */
export function rulesFromBytes(
	speedClass: number,
	time: number,
	flags: number,
): RaceRules {
	const r: Partial<RaceRules> = { speedClass, time };
	FLAG_KEYS.forEach((key, i) => {
		r[key] = (flags & (1 << i)) !== 0;
	});
	return cleanRules(r);
}

export function sameRules(a: RaceRules, b: RaceRules): boolean {
	return (
		a.speedClass === b.speedClass &&
		a.time === b.time &&
		ruleFlags(a) === ruleFlags(b)
	);
}

export function isDefaultRules(r: RaceRules): boolean {
	return sameRules(r, DEFAULT_RULES);
}
