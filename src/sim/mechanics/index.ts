/**
 * Race-rule mechanics: the hooks world.ts, bot.ts and items.ts call. Each
 * mechanic lives in its own module; this file only wires them up, so a
 * mechanic can be removed by deleting its module and its lines here.
 */
import { HIT_SAFE_TICKS, HIT_TICKS } from "../items.ts";
import { GRACE_TICKS } from "../tuning.ts";
import type { KartState, Track, World } from "../types.ts";
import { stepBumps } from "./bumps.ts";
import { botDraftLat, draftPull, stepDraft } from "./draft.ts";
import { botNeonLat, stepNeon } from "./night.ts";
import { stepPower } from "./power.ts";
import {
	botSparkLat,
	loseSparks,
	SPARKS_LOST_HIT,
	SPARKS_LOST_RESPAWN,
	sparkSpeed,
	stepSparks,
} from "./sparks.ts";
import { classTuning } from "./speedclass.ts";
import { stepSurge } from "./surge.ts";

export { CHAIN_CAP, CHAIN_CHARGE, chainCharge, grantBoost } from "./boost.ts";
export * from "./bumps.ts";
export * from "./draft.ts";
export * from "./night.ts";
export * from "./power.ts";
export * from "./sparks.ts";
export * from "./speedclass.ts";
export * from "./surge.ts";

/**
 * Per-kart state the mechanics add (part of KartState; encoded only when a
 * toggle is on, see world.ts). jolt/joltBy/joltIn are rewritten every tick.
 */
export const MECHANIC_KART_FIELDS = {
	/** Sparks held. */
	sparks: 0,
	/** Slipstream meter, ticks. */
	draft: 0,
	/** Neon lane glow meter, ticks. */
	glow: 0,
	/** Ticks until a bump counts again. */
	bumpCool: 0,
	/** Velocity change (m/s) from kart contact this tick. */
	jolt: 0,
	/** Kart that caused `jolt`, -1 none. */
	joltBy: -1,
	/** Own speed into that kart before the contact (m/s). */
	joltIn: 0,
	/** Item power level of the held item (1..3; 0 none or rule off). */
	itemLevel: 0,
	/** Ticks left of a Tailwind L3 shoulder. */
	ram: 0,
	/** Surge meter units (SURGE_CELL per cell). */
	surge: 0,
	/** Ticks the Surge button has been held (0 released). */
	surgeHold: 0,
};

/** Engine top-speed factor for k under the rules (exactly 1 with none). */
export function topSpeedFactor(world: World, k: KartState): number {
	const r = world.rules;
	let f = classTuning(r.speedClass).speed;
	if (r.sparks) f *= sparkSpeed(k);
	if (r.draft) f *= draftPull(k);
	return f;
}

/** After items each tick (every phase after the countdown). */
export function stepMechanics(world: World, track: Track): void {
	const r = world.rules;
	if (r.sparks) {
		for (const k of world.karts) {
			// Fresh this tick: an item knock or a respawn.
			if (k.hit === HIT_TICKS + HIT_SAFE_TICKS) loseSparks(k, SPARKS_LOST_HIT);
			if (k.grace === GRACE_TICKS) loseSparks(k, SPARKS_LOST_RESPAWN);
		}
	}
	if (r.sparks || r.bumpTrade) stepBumps(world);
	if (r.sparks) stepSparks(world, track);
	if (r.draft) stepDraft(world);
	if (r.neon) stepNeon(world, track);
	if (r.power) stepPower(world, track);
	if (r.surge) stepSurge(world);
}

/**
 * Where a bot aims across the road for the mechanics (before items and
 * traffic, which may override it): neon lane, else spark line, else a wake.
 */
export function botRulesLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
	half: number,
): number {
	if (world.phase !== "racing") return lat;
	const neon = botNeonLat(world, track, k, skill, lat, half);
	if (neon !== lat) return neon;
	const spark = botSparkLat(world, track, k, skill, lat);
	if (spark !== lat) return spark;
	return botDraftLat(world, track, k, skill, lat);
}
