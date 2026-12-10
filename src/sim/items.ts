/**
 * Items: rows of pods on the road, one held item per kart, and the gusts and
 * eddies live on the track. All state lives in World / KartState, so it is
 * deterministic, encoded in snapshots and rolled back like everything else.
 *
 * - Pods: POD_ROW pods across the road at 2-3 places per lap (podSpots, from
 *   the track curve, away from tight bends and jump crests). Driving through
 *   one with an empty slot takes it; it is back POD_RESPAWN_TICKS later.
 * - The roll is a hash of (seed, tick, kart) weighted by place: leaders mostly
 *   get Eddies, the back of the pack more Gusts and Tailwinds.
 * - Item press (an edge of Button.Item) uses it; holding Brake throws it the
 *   other way (a Gust backward, an Eddy tossed ahead).
 * - Gust: flies along the track (s, lateral) at GUST_SPEED, bounces off the
 *   walls GUST_BOUNCES times, gone after GUST_LIFE. Eddy: sits on the road for
 *   EDDY_LIFE. Either one knocks a kart it touches (HIT_TICKS: a spin, engine
 *   off, speed scrubbed) and is used up; a Gust and an Eddy cancel out.
 * - Tailwind: TAILWIND_TICKS of boost plus a small kick.
 */
import { DT, TICK_RATE } from "./constants.ts";
import { clamp, cos, hash01, mod, sin } from "./math.ts";
import { grantBoost } from "./mechanics/boost.ts";
import { canSee, isNight } from "./mechanics/night.ts";
import {
	BOT_HOLD_RANGE,
	eddyLife,
	eddySize,
	FAN_LATS,
	FAN_STAGGER,
	MAX_ALL_THINGS,
	MAX_ITEM_LEVEL,
	SQUALL_LATS,
	SQUALL_SPEED,
	TAILWIND_LEVEL,
	TWIN_OFFSET,
	TWIN_SPREAD,
} from "./mechanics/power.ts";
import { classTuning } from "./mechanics/speedclass.ts";
import { reward, SURGE_HIT_FILL, shielded } from "./mechanics/surge.ts";
import { deltaS, emptyTrackSample, sampleTrack } from "./track.ts";
import {
	Button,
	type Input,
	Item,
	type ItemThing,
	type KartState,
	type Track,
	type World,
} from "./types.ts";

/** Live gust/eddy slots per world (bounded snapshot size). */
export const MAX_THINGS = 16;
/** Pods per row, spread across the road. */
export const POD_ROW = 4;
export const POD_RESPAWN_TICKS = 2 * TICK_RATE;
/** Pod height above the road (m): renderer and pickup share it. */
export const POD_HEIGHT = 1.1;
/** Pickup roll: the slot spins this long before the item can be used. */
export const ITEM_ROLL_TICKS = Math.round(0.7 * TICK_RATE);
/** Knock after a hit: spin, engine off, speed scrubbed. */
export const HIT_TICKS = Math.round(0.9 * TICK_RATE);
/** Then items pass through the kart for this long (no chain hits). */
export const HIT_SAFE_TICKS = Math.round(0.8 * TICK_RATE);
/** Speed scrub while knocked, fraction per second (~60% of the speed kept). */
const HIT_SCRUB = 0.55;
/** Steering authority while knocked. */
export const HIT_STEER = 0.35;
export const GUST_SPEED = 48;
export const GUST_LIFE = 4 * TICK_RATE;
export const GUST_BOUNCES = 3;
export const GUST_RADIUS = 0.5;
/** Cap on a gust's sideways speed, m/s (it skims along the road, not across it). */
const GUST_MAX_LAT = 7;
export const EDDY_LIFE = 20 * TICK_RATE;
/** An Eddy thrown forward lands this far ahead (m); dropped, this far behind. */
export const EDDY_TOSS = 14;
const EDDY_DROP = 2.6;
export const TAILWIND_TICKS = Math.round(1.3 * TICK_RATE);
const TAILWIND_KICK = 5;
/** The user's own item can't hit them for this long. */
const OWNER_SAFE_GUST = 30;
const OWNER_SAFE_EDDY = 90;
/** Contact half-extents (m) along the road and across it, kart vs item. */
const HIT_S = 1.5;
const HIT_LAT = 1.3;
const PICK_S = 1.7;
const PICK_LAT = 1.7;
/** Karts this many ticks airborne fly over items. */
const HIT_AIR = 10;

export interface PodSpot {
	s: number;
	lat: number;
}

const podCache = new WeakMap<Track, PodSpot[]>();
const S = emptyTrackSample();

/**
 * Pod positions for a track, POD_ROW consecutive entries per row. Rows go
 * near evenly spaced fractions of the lap, each moved to the calmest nearby
 * spot: no tight bend within 30 m and no jump crest.
 */
export function podSpots(track: Track): readonly PodSpot[] {
	let spots = podCache.get(track);
	if (!spots) {
		spots = buildPodSpots(track);
		podCache.set(track, spots);
	}
	return spots;
}

function buildPodSpots(track: Track): PodSpot[] {
	const n = track.count;
	const sp = track.spacing;
	const L = track.length;
	const win = Math.max(1, Math.round(30 / sp));
	const k = Math.max(1, Math.round(8 / sp));
	const P = track.position;
	const y = (i: number) => P[mod(i, n) * 3 + 1] as number;
	// Badness: the sharpest bend within 30 m, and any crest (sharp convexity).
	const bend = new Float64Array(n);
	const crest = new Float64Array(n);
	const h2 = k * sp * (k * sp);
	for (let i = 0; i < n; i++) {
		const c = (y(i - k) + y(i + k) - 2 * y(i)) / h2;
		crest[i] = Math.max(0, -c);
	}
	const bad = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let b = 0;
		let c = 0;
		for (let o = -win; o <= win; o++) {
			const j = mod(i + o, n);
			b = Math.max(b, Math.abs(track.curvature[j] as number));
			c = Math.max(c, crest[j] as number);
		}
		bend[i] = b;
		bad[i] = b * 40 + (c > 0.006 ? 10 : c * 100);
	}
	const rows = L >= 1150 ? 3 : 2;
	const out: PodSpot[] = [];
	const reach = Math.round(90 / sp);
	for (let r = 0; r < rows; r++) {
		const target = Math.round(((0.15 + r / rows) * L) / sp);
		let best = target;
		let bestBad = Number.POSITIVE_INFINITY;
		for (let o = -reach; o <= reach; o++) {
			const j = mod(target + o, n);
			// Prefer the target itself among equally calm spots.
			const v = (bad[j] as number) + Math.abs(o) * 1e-4;
			if (v < bestBad) {
				bestBad = v;
				best = j;
			}
		}
		const half = (track.width[best] as number) / 2;
		const gap = Math.min(3.4, (2 * (half - 1.8)) / (POD_ROW - 1));
		for (let j = 0; j < POD_ROW; j++)
			out.push({ s: best * sp, lat: (j - (POD_ROW - 1) / 2) * gap });
	}
	return out;
}

/** Fresh item state for a new world. */
export function initItems(world: World, track: Track): void {
	world.pods = world.items ? podSpots(track).map(() => 0) : [];
	world.things = world.items
		? Array.from({ length: thingSlots(world.rules.power) }, emptyThing)
		: [];
}

/** Item slots in a world (more with the item power rule). */
export function thingSlots(power: boolean): number {
	return power ? MAX_ALL_THINGS : MAX_THINGS;
}

export function emptyThing(): ItemThing {
	return { kind: 0, owner: 0, s: 0, lat: 0, vs: 0, vl: 0, age: 0, bounces: 0 };
}

/** Knock k (an item hit): spin, no drift, no boost. */
function knock(k: KartState): void {
	k.hit = HIT_TICKS + HIT_SAFE_TICKS;
	k.boost = 0;
	k.driftArm = 0;
	cancelDrift(k);
}

/** Drop the drift without a boost; Drift must be released before the next one. */
export function cancelDrift(k: KartState): void {
	k.drift = 0;
	k.driftLevel = 0;
	k.driftCharge = 0;
	k.driftGap = 0;
	k.driftTurn = 0;
	k.driftLock = 1;
}

/** Is k knocked right now (spinning: engine off, little steering)? */
export function knocked(k: KartState): boolean {
	return k.hit > HIT_SAFE_TICKS;
}

/** Speed kept per tick while knocked. */
export const HIT_KEEP = 1 - HIT_SCRUB * DT;

/**
 * Place-weighted roll: p = 0 for the leader, 1 for the last kart.
 * Leader: 55% Eddy, 35% Gust, 10% Tailwind. Last: 10 / 35 / 55.
 */
function rollItem(world: World, track: Track, k: KartState): number {
	const n = world.karts.length;
	const p = n > 1 ? (k.place - 1) / (n - 1) : 0;
	const eddy = 0.55 - 0.45 * p;
	const gust = 0.35;
	const r = hash01(track.seed | 0, world.tick, k.id * 131 + 7);
	return r < eddy ? Item.Eddy : r < eddy + gust ? Item.Gust : Item.Tailwind;
}

/** A free slot, else the oldest eddy (else the oldest gust) is recycled. */
function slot(things: ItemThing[]): ItemThing {
	let best = things[0] as ItemThing;
	let score = -1;
	for (const t of things) {
		if (t.kind === 0) return t;
		const v = t.age + (t.kind === Item.Eddy ? 1e7 : 0);
		if (v > score) {
			score = v;
			best = t;
		}
	}
	return best;
}

/**
 * Use the held item on an Item press. Call before the kart drives this tick
 * (k.buttons still holds last tick's buttons, for the edge).
 */
export function useItem(
	world: World,
	track: Track,
	k: KartState,
	input: Input,
): void {
	const b = input.buttons | 0;
	if ((b & ~k.buttons & Button.Item) === 0) return;
	if (
		!world.items ||
		world.phase !== "racing" ||
		k.item === Item.None ||
		k.itemRoll > 0 ||
		knocked(k) ||
		// Gusts and eddies run along the main road: not thrown from the alley.
		(k.branch !== 0 && k.item !== Item.Tailwind) ||
		k.finishTick >= 0
	)
		return;
	const item = k.item;
	k.item = Item.None;
	// Item power: the level the item was charged to (always 1 without it).
	const level = world.rules.power ? Math.max(1, k.itemLevel) : 1;
	k.itemLevel = 0;
	const hx = sin(k.yaw);
	const hz = cos(k.yaw);
	if (item === Item.Tailwind) {
		const ticks = Math.round(TAILWIND_TICKS * (TAILWIND_LEVEL[level] ?? 1));
		grantBoost(world.rules, k, ticks);
		k.vx += hx * TAILWIND_KICK;
		k.vz += hz * TAILWIND_KICK;
		if (level >= 3) k.ram = ticks;
		return;
	}
	const back = (b & Button.Brake) !== 0;
	sampleTrack(track, k.s, S);
	const half = S.width / 2 - 1;
	const lat0 = clamp(k.lateral, -half, half);
	if (item === Item.Gust) {
		// Along the kart's heading, decomposed into the track frame.
		const along = hx * S.tx + hz * S.tz;
		const side = hx * S.rx + hz * S.rz;
		const dir = back ? -1 : 1;
		const sign = dir * (along >= 0 ? 1 : -1);
		// Gusts keep pace with the speed class (rules.speedClass).
		const speed = GUST_SPEED * classTuning(world.rules.speedClass).speed;
		const vs = sign * Math.max(Math.abs(along), 0.5) * speed;
		const vl = clamp(dir * side * speed, -GUST_MAX_LAT, GUST_MAX_LAT);
		const s = mod(k.s + sign * 2.4, track.length);
		if (level === 1) throwGust(world, k, s, lat0, vs, vl, GUST_BOUNCES);
		else if (level === 2)
			for (const d of [-1, 1])
				throwGust(
					world,
					k,
					s,
					clamp(lat0 + d * TWIN_OFFSET, -half, half),
					vs,
					vl + d * TWIN_SPREAD,
					GUST_BOUNCES,
				);
		else
			for (const d of SQUALL_LATS)
				throwGust(
					world,
					k,
					s,
					clamp(lat0 + d, -half, half),
					vs * SQUALL_SPEED,
					0,
					0,
				);
		return;
	}
	const s = mod(k.s + (back ? EDDY_TOSS : -EDDY_DROP), track.length);
	if (level === 1) dropEddy(world, k, s, lat0, 0);
	else if (level === 2) dropEddy(world, k, s, lat0, 2);
	else
		for (const d of FAN_LATS)
			dropEddy(
				world,
				k,
				mod(s - (d !== 0 ? FAN_STAGGER : 0) * (back ? -1 : 1), track.length),
				clamp(lat0 + d, -half, half),
				0,
			);
}

function throwGust(
	world: World,
	k: KartState,
	s: number,
	lat: number,
	vs: number,
	vl: number,
	bounces: number,
): void {
	const t = slot(world.things);
	t.owner = k.id;
	t.age = 0;
	t.kind = Item.Gust;
	t.s = s;
	t.lat = lat;
	t.vs = vs;
	t.vl = vl;
	t.bounces = bounces;
}

/** An eddy at (s, lat); `bounces` = 2 marks a big one (item power L2). */
function dropEddy(
	world: World,
	k: KartState,
	s: number,
	lat: number,
	bounces: number,
): void {
	const t = slot(world.things);
	t.owner = k.id;
	t.age = 0;
	t.kind = Item.Eddy;
	t.s = s;
	t.lat = lat;
	t.vs = 0;
	t.vl = 0;
	t.bounces = bounces;
}

/**
 * Advance items one tick (after the karts moved): timers, gusts, collisions,
 * pickups. Runs in every phase after the countdown.
 */
export function stepItems(world: World, track: Track): void {
	if (!world.items) return;
	const karts = world.karts;
	const things = world.things;
	const L = track.length;
	for (const k of karts) {
		if (k.hit > 0) k.hit--;
		if (k.itemRoll > 0) k.itemRoll--;
	}
	const pods = world.pods;
	for (let i = 0; i < pods.length; i++)
		if ((pods[i] as number) > 0) pods[i] = (pods[i] as number) - 1;

	// Move.
	for (const t of things) {
		if (t.kind === 0) continue;
		t.age++;
		if (t.kind === Item.Eddy) {
			if (t.age >= EDDY_LIFE * eddyLife(t.bounces)) t.kind = 0;
			continue;
		}
		if (t.age >= GUST_LIFE) {
			t.kind = 0;
			continue;
		}
		t.s = mod(t.s + t.vs * DT, L);
		t.lat += t.vl * DT;
		const i = Math.floor(t.s / track.spacing);
		const half =
			(track.width[i < track.count ? i : 0] as number) / 2 - GUST_RADIUS;
		if (t.lat > half || t.lat < -half) {
			const side = t.lat > 0 ? half : -half;
			t.lat = 2 * side - t.lat;
			t.vl = -t.vl;
			if (--t.bounces < 0) t.kind = 0;
		}
	}

	// A gust cancels another gust or an eddy.
	for (let i = 0; i < things.length; i++) {
		const a = things[i] as ItemThing;
		if (a.kind === 0) continue;
		for (let j = i + 1; j < things.length; j++) {
			const b = things[j] as ItemThing;
			if (b.kind === 0 || (a.kind !== Item.Gust && b.kind !== Item.Gust))
				continue;
			// Thrown together (item power twins, squalls) they don't cancel.
			if (a.owner === b.owner && a.age === b.age) continue;
			if (
				Math.abs(deltaS(track, a.s, b.s)) < 1.6 &&
				Math.abs(a.lat - b.lat) < 1.6
			) {
				a.kind = 0;
				b.kind = 0;
				break;
			}
		}
	}

	// Hits.
	for (const t of things) {
		if (t.kind === 0) continue;
		const safe = t.kind === Item.Gust ? OWNER_SAFE_GUST : OWNER_SAFE_EDDY;
		for (const k of karts) {
			if (
				k.finishTick >= 0 ||
				k.grace > 0 ||
				k.hit > 0 ||
				k.air > HIT_AIR ||
				k.branch !== 0
			)
				continue;
			if (k.id === t.owner && t.age < safe) continue;
			const size = t.kind === Item.Eddy ? eddySize(t.bounces) : 1;
			if (
				Math.abs(deltaS(track, t.s, k.s)) < HIT_S * size &&
				Math.abs(k.lateral - t.lat) < HIT_LAT * size
			) {
				t.kind = 0;
				// Surge shield: soaks the hit.
				if (world.rules.surge && shielded(k)) break;
				knock(k);
				if (world.rules.power) {
					k.item = Item.None;
					k.itemLevel = 0;
					k.itemRoll = 0;
				}
				const by = karts[t.owner];
				if (world.rules.surge && by && by !== k)
					reward(world.rules, by, 0, SURGE_HIT_FILL);
				break;
			}
		}
	}

	// Pickups.
	if (world.phase !== "racing") return;
	const spots = podSpots(track);
	const power = world.rules.power;
	for (const k of karts) {
		if (k.finishTick >= 0 || k.branch !== 0) continue;
		// Item power: another pod levels the held item up (after its roll).
		const levelUp =
			power &&
			k.item !== Item.None &&
			k.itemRoll === 0 &&
			k.itemLevel < MAX_ITEM_LEVEL;
		if (k.item !== Item.None && !levelUp) continue;
		for (let i = 0; i < spots.length; i += POD_ROW) {
			const row = spots[i] as PodSpot;
			if (Math.abs(deltaS(track, row.s, k.s)) >= PICK_S) continue;
			for (let j = i; j < i + POD_ROW; j++) {
				if ((pods[j] as number) > 0) continue;
				if (Math.abs((spots[j] as PodSpot).lat - k.lateral) < PICK_LAT) {
					pods[j] = POD_RESPAWN_TICKS;
					if (levelUp) k.itemLevel++;
					else {
						k.item = rollItem(world, track, k);
						k.itemRoll = ITEM_ROLL_TICKS;
						if (power) k.itemLevel = 1;
					}
					break;
				}
			}
			break;
		}
	}
}

/* ------------------------------------------------------------------------ */
/* Bots                                                                      */

/**
 * Where a bot aims across the road, given its planned lateral `lat`: toward a
 * free pod in the row ahead (empty slot), around an eddy it can see coming.
 * Skilled bots do both more reliably.
 */
export function botItemLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
	half: number,
): number {
	if (!world.items || world.phase !== "racing") return lat;
	const seed = track.seed | 0;
	// Headlights rule at night: bots only react to what their lights show.
	const night = world.rules.headlights && isNight(world, track);
	if (k.item === Item.None || wantsLevel(world, k)) {
		const spots = podSpots(track);
		for (let i = 0; i < spots.length; i += POD_ROW) {
			const row0 = spots[i] as PodSpot;
			const ds = deltaS(track, k.s, row0.s);
			if (ds < 4 || ds > 40) continue;
			if (!canSee(world.rules, night, track, k, row0.s, lat)) break;
			// Go for it or not: decided afresh for each row, every lap.
			const row = i / POD_ROW + 977 * Math.max(0, k.lap);
			if (hash01(seed * 131 + row, k.id, 0x9d) >= 0.35 + 0.65 * skill) break;
			let best = lat;
			let bestD = 3.6;
			for (let j = i; j < i + POD_ROW; j++) {
				if ((world.pods[j] as number) > 0) continue;
				const d = Math.abs((spots[j] as PodSpot).lat - lat);
				if (d < bestD) {
					bestD = d;
					best = (spots[j] as PodSpot).lat;
				}
			}
			lat = best;
			break;
		}
	}
	for (let i = 0; i < world.things.length; i++) {
		const t = world.things[i] as ItemThing;
		if (t.kind !== Item.Eddy) continue;
		const ds = deltaS(track, k.s, t.s);
		if (ds < 3 || ds > 32 || Math.abs(t.lat - lat) > 2.4) continue;
		if (!canSee(world.rules, night, track, k, t.s, t.lat)) continue;
		// Seen or not: decided once per eddy (keyed by when it appeared).
		const born = world.tick - t.age;
		if (hash01(seed, k.id * 64 + i, born) > 0.3 + 0.65 * skill) continue;
		const left = t.lat - 2.7;
		const right = t.lat + 2.7;
		const goLeft = lat < t.lat ? left > -half : right > half;
		lat = goLeft ? left : right;
	}
	return lat;
}

/** Item power: k holds an item it could still level up. */
function wantsLevel(world: World, k: KartState): boolean {
	return (
		world.rules.power &&
		k.item !== Item.None &&
		k.itemRoll === 0 &&
		k.itemLevel < MAX_ITEM_LEVEL
	);
}

/** Is a pod row between 4 m and `range` m ahead of k? */
function podRowAhead(track: Track, k: KartState, range: number): boolean {
	const spots = podSpots(track);
	for (let i = 0; i < spots.length; i += POD_ROW) {
		const ds = deltaS(track, k.s, (spots[i] as PodSpot).s);
		if (ds > 4 && ds < range) return true;
	}
	return false;
}

/**
 * Item buttons for a bot this tick (Item, plus Brake to throw backward):
 * Gust at a kart lined up ahead (or back at one right behind), Eddy when
 * someone is close behind, Tailwind on a straight. Reactions come in 6-tick
 * windows, more often for skilled bots.
 */
export function botItemButtons(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
): number {
	if (
		!world.items ||
		world.phase !== "racing" ||
		k.item === Item.None ||
		k.itemRoll > 0 ||
		knocked(k) ||
		(k.branch !== 0 && k.item !== Item.Tailwind) ||
		k.finishTick >= 0
	)
		return 0;
	// Item power: keep it for a level-up if a pod row is coming.
	if (wantsLevel(world, k) && podRowAhead(track, k, BOT_HOLD_RANGE)) return 0;
	const seed = track.seed | 0;
	const window = Math.floor(world.tick / 6);
	if (hash01(seed, window, k.id + 0x1e) > 0.25 + 0.6 * skill) return 0;
	let aheadD = Number.POSITIVE_INFINITY;
	let aheadLat = 0;
	let behindD = Number.POSITIVE_INFINITY;
	let behindLat = 0;
	for (const o of world.karts) {
		if (
			o === k ||
			o.finishTick >= 0 ||
			o.grace > 0 ||
			o.hit > 0 ||
			o.branch !== 0
		)
			continue;
		const ds = deltaS(track, k.s, o.s);
		if (ds > 0 && ds < aheadD) {
			aheadD = ds;
			aheadLat = o.lateral;
		} else if (ds <= 0 && -ds < behindD) {
			behindD = -ds;
			behindLat = o.lateral;
		}
	}
	const idle = hash01(seed, Math.floor(world.tick / 30), k.id + 0x2f);
	if (k.item === Item.Gust) {
		const aim = 1.2 + 1.4 * (1 - skill);
		if (
			aheadD > 6 &&
			aheadD < 40 + 30 * skill &&
			Math.abs(aheadLat - k.lateral) < aim
		)
			return Button.Item;
		if (
			behindD > 3 &&
			behindD < 18 &&
			aheadD > 60 &&
			Math.abs(behindLat - k.lateral) < 2
		)
			return Button.Item | Button.Brake;
		return idle < 0.03 ? Button.Item : 0;
	}
	if (k.item === Item.Eddy) {
		if (
			behindD > 6 &&
			behindD < 12 + 8 * skill &&
			Math.abs(behindLat - k.lateral) < 2.5
		)
			return Button.Item;
		return behindD > 35 && idle < 0.05 ? Button.Item : 0;
	}
	// Tailwind: on a straight, not mid-drift or already boosting.
	if (k.drift !== 0 || k.boost > 0) return 0;
	const fwd = k.vx * sin(k.yaw) + k.vz * cos(k.yaw);
	if (fwd < 10) return 0;
	const n = track.count;
	const i0 = Math.floor(mod(k.s, track.length) / track.spacing);
	const look = Math.round(45 / track.spacing);
	for (let o = 0; o <= look; o += 2)
		if (Math.abs(track.curvature[(i0 + o) % n] as number) > 1 / 70) return 0;
	return Button.Item;
}
