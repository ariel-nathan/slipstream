/**
 * Track features: boost pads, mud, oil slicks and sweepers (bumpers that
 * slide across the road on a fixed cycle), plus tricks off the jumps that the
 * generator builds into the road (Track.jumps, see track.ts).
 *
 * Placement is a pure function of the track (trackFeatures, cached like
 * podSpots), so every peer derives the same features from the seed. Sweeper
 * positions are a function of the world tick only, so rollback and replays
 * stay exact. Per-kart effects live in KartState (slip, trick, boost) and are
 * encoded with the rest of the snapshot.
 *
 * The numbers follow docs/track-design-research.md: features are spaced at
 * least FEATURE_GAP apart (over a second at top speed), the start straight and
 * the item pod rows stay clear, and a lap carries 2-3 pads, 1-2 mud corner
 * cuts, 1-2 oil slicks and at most one sweeper gate.
 */
import { ALLEY_WIDTH, trackAlley } from "./branch.ts";
import { DT, TICK_RATE } from "./constants.ts";
import { podSpots } from "./items.ts";
import {
	atan2,
	clamp,
	cos,
	hash01,
	hashInt,
	mod,
	mulberry32,
	PI,
	sin,
	wrapAngle,
} from "./math.ts";
import { deltaS, emptyTrackSample, sampleTrack } from "./track.ts";
import { SPEC_TRAM_STEP } from "./trackcode.ts";
import { GRAVITY, VMAX } from "./tuning.ts";
import {
	Button,
	type FeaturePin,
	Item,
	type KartState,
	type Track,
	type World,
} from "./types.ts";

export const Feature = {
	/** Driving over it gives PAD_BOOST_TICKS of boost. */
	Pad: 1,
	/** Slows a kart that isn't boosting to MUD_VMAX of top speed. */
	Mud: 2,
	/** Sends a kart into a short slide (KartState.slip). */
	Oil: 3,
	/** A bumper sliding across the road, solid (sweeperLat). */
	Sweeper: 4,
	/**
	 * Street furniture (city): a solid round post, planter or kiosk that stays
	 * put; hitting it knocks a kart aside like a sweeper bumper. Pin param =
	 * radius (m). Kind 5 is taken by track codes' ramps (trackcode.ts).
	 */
	Bollard: 6,
	/**
	 * A tram crossing (city): a tram runs across the road on rails square to
	 * it, from a stop beyond one kerb to a stop beyond the other and back, on
	 * a fixed cycle (tramLat). Solid, but a hit glances off rather than
	 * stopping the kart like a wall. Pin s = the rails' centre, param = phase
	 * (ticks, 0..TRAM_PERIOD).
	 */
	Tram: 7,
} as const;

/** Bollard radius (m) range a track code can hold: BOLLARD_MIN + 0.2 * param. */
export const BOLLARD_MIN = 0.6;

/**
 * A feature in track space. Zones (pad, mud, oil) cover arc lengths
 * [s, s + len) and laterals lat +- half. A sweeper is a round bumper of
 * radius `half` centred at s + len / 2 whose lateral swings between
 * lat - amp and lat + amp every `period` ticks, offset by `phase`. A tram
 * covers [s, s + len) along the road (its width) and runs across it, its
 * centre between -amp and +amp (tramLat), `half` = half its length.
 */
export interface TrackFeature {
	kind: number;
	s: number;
	len: number;
	lat: number;
	half: number;
	amp: number;
	period: number;
	phase: number;
	/** Mud: the inside of the corner (+1 right, the wall it runs along); else 0. */
	side: number;
}

/* ---- Effects ---- */

/** Boost from a pad, ticks (between a tier-1 and a tier-2 drift boost). */
export const PAD_BOOST_TICKS = Math.round(0.8 * TICK_RATE);
/** Extra forward speed (m/s) on touching a pad. */
const PAD_KICK = 3;
/** Top speed in mud, as a fraction of VMAX (boosting karts ignore mud). */
export const MUD_VMAX = 0.38;
/** Deceleration (m/s^2) above the mud cap, and the engine's strength in mud. */
const MUD_DRAG = 30;
export const MUD_ACCEL = 0.4;
/** Oil slide length (ticks), grip, steering authority and fishtail yaw rate. */
export const OIL_TICKS = Math.round(0.9 * TICK_RATE);
export const OIL_GRIP = 2.5;
export const OIL_STEER = 0.45;
const OIL_SPIN = 4.6;
/** Slower than this (m/s) a kart crawls across oil without sliding. */
const OIL_MIN_SPEED = 8;
/** Bots look for jumps from this many metres before a lip to this far past it. */
const JUMP_LEAD = 8;
const JUMP_TRAIL = 30;
/**
 * Air tricks: after TRICK_AIR ticks in the air, Drift + a steer direction
 * (at least TRICK_STEER of full lock) starts a flat spin that way. A spin
 * takes TRICK_SPIN_TICKS; holding Drift at the end of one chains the next.
 * Landing square (between spins) pays TRICK_BOOST_TICKS per spin, up to
 * TRICK_MAX_SPINS; landing mid-spin is sketchy and keeps TRICK_SKETCHY of
 * the speed. The spin is a render-only yaw (KartView.spin): heading,
 * collision and physics never see it.
 */
export const TRICK_AIR = 12;
export const TRICK_STEER = 0.3;
export const TRICK_SPIN_TICKS = 22;
export const TRICK_BOOST_TICKS = 30;
export const TRICK_MAX_SPINS = 3;
export const TRICK_SKETCHY = 0.85;
/** Sweeper bumper radius (m), cycle (ticks) and clearance to the wall at full swing (m). */
export const SWEEP_RADIUS = 1.3;
export const SWEEP_PERIOD = Math.round(4 * TICK_RATE);
/**
 * The second bumper of a gate lags the first by the time a kart at racing
 * speed (~27 m/s) takes between them, so a well-timed kart passes both on one
 * line: a rhythm to read rather than a slalom.
 */
const SWEEP_LAG = Math.round((20 / 27) * TICK_RATE);
const SWEEP_EDGE = 4.2;
/** A bumper knocks a kart aside: this much forward speed kept, this sideways shove (m/s), then an oil-style slide. */
const SWEEP_KEEP = 0.7;
const SWEEP_SHOVE = 5;
const KART_R = 1.1;
/** Bots judge a sweeper over this many ticks either side of their arrival. */
const BOT_SWEEP_SPAN = 8;
/** Tram body (m): length along its rails (across the road) and width. */
export const TRAM_LENGTH = 11;
export const TRAM_WIDTH = 2.6;
/**
 * Tram cycle (ticks): a crossing (eased: pulls away, runs, brakes) then a
 * wait at the stop, each way. 17.6 s in all, so it reads like a signal.
 */
export const TRAM_PERIOD = 16 * SPEC_TRAM_STEP;
export const TRAM_MOVE = Math.round(6.4 * TICK_RATE);
export const TRAM_DWELL = TRAM_PERIOD / 2 - TRAM_MOVE;
/** Track codes hold a tram's phase in 16 steps. */
export const TRAM_PHASE_STEP = SPEC_TRAM_STEP;
/** At a stop the tram is clear of the kerb by this much (m). */
const TRAM_CLEAR = 3;
/**
 * A tram hit (its side): the speed into it goes (no rebound, unlike a wall),
 * TRAM_KEEP of the speed along it stays and TRAM_GLANCE of the lost speed
 * turns along it, toward its nearer end. Its ends shove a kart TRAM_SHOVE m/s
 * faster than the tram moves.
 */
const TRAM_KEEP = 0.9;
const TRAM_GLANCE = 0.4;
const TRAM_SHOVE = 3;
/** Most a glance off a tram turns the kart's nose toward its new heading (rad). */
const TRAM_TURN = 1.1;
/** Bots judge a tram over this many ticks either side of their arrival. */
const BOT_TRAM_SPAN = 20;

/* ---- Placement rules (m) ---- */

/** Least gap between two features (ramp + pad combos excepted). */
export const FEATURE_GAP = 35;
/** Road kept clear behind and ahead of the start line. */
export const START_CLEAR_BEHIND = 90;
export const START_CLEAR_AHEAD = 70;
/** Road kept clear around a pod row. */
export const POD_CLEAR = 18;
/** Road kept clear around a jump: from before the run-up to past the landing. */
export const JUMP_CLEAR_BEFORE = 20;
export const JUMP_CLEAR_AFTER = 55;
const PAD_LEN = 6;
const PAD_HALF = 1.8;
const OIL_LEN = 4.5;
const OIL_HALF = 1.7;
/** Mud covers this fraction of the road on the inside of its corner. */
const MUD_DEPTH = 0.4;
/** Sweeper gate: two bumpers this far apart. */
const SWEEP_SPACING = 20;
/** Where a sweeper gate fits: [straight road needed (m), sharpest bend (1/m)], best first. */
const SWEEP_FITS: [number, number][] = [
	[70, 1 / 120],
	[50, 1 / 80],
];
/** Where a pad fits after a corner: [straight road after it (m), sharpest bend (1/m)], best first. */
const PAD_FITS: [number, number][] = [
	[70, 1 / 150],
	[40, 1 / 90],
	[25, 1 / 60],
];

const cache = new WeakMap<Track, TrackFeature[]>();
const S = emptyTrackSample();

/**
 * The track's features in lap order (cached per track): its explicit pins
 * (Track.features, e.g. from a track code) or else the seed's auto-placement.
 */
export function trackFeatures(track: Track): readonly TrackFeature[] {
	let f = cache.get(track);
	if (!f) {
		f = expandFeatures(track, track.features ?? seedPins(track));
		cache.set(track, f);
	}
	return f;
}

/** The seed's own feature pins (what a track without explicit pins gets). */
export function seedPins(track: Track): FeaturePin[] {
	return placeFeatures(track, mulberry32(hashInt(track.seed, 0xfea7)));
}

/**
 * Pins -> track-space features: zone extents from the kind's constants and
 * the road width there; a sweeper pin becomes its gate's two bumpers.
 */
export function expandFeatures(
	track: Track,
	pins: readonly FeaturePin[],
): TrackFeature[] {
	const L = track.length;
	const half = (s: number) => {
		const i = Math.floor(mod(s, L) / track.spacing);
		return (track.width[i >= track.count ? 0 : i] as number) / 2;
	};
	const out: TrackFeature[] = [];
	const add = (f: Partial<TrackFeature> & { kind: number; s: number }) => {
		out.push({
			len: 0,
			lat: 0,
			half: 0,
			amp: 0,
			period: 0,
			phase: 0,
			side: 0,
			...f,
			s: mod(f.s, L),
		});
	};
	for (const p of pins) {
		if (p.kind === Feature.Pad || p.kind === Feature.Oil) {
			const pad = p.kind === Feature.Pad;
			add({
				kind: p.kind,
				s: p.s,
				len: pad ? PAD_LEN : OIL_LEN,
				lat: p.lat,
				half: pad ? PAD_HALF : OIL_HALF,
			});
		} else if (p.kind === Feature.Mud) {
			// From the inside wall (side = sign of lat) across MUD_DEPTH of the road.
			const side = p.lat < 0 ? -1 : 1;
			const len = p.param;
			let hw = Number.POSITIVE_INFINITY;
			for (let d = 0; d <= len; d += track.spacing)
				hw = Math.min(hw, half(p.s + d));
			const depth = MUD_DEPTH * 2 * hw;
			add({
				kind: Feature.Mud,
				s: p.s,
				len,
				lat: side * (hw + 1 - (depth + 1) / 2),
				half: (depth + 1) / 2,
				side,
			});
		} else if (p.kind === Feature.Bollard) {
			const r = Math.max(BOLLARD_MIN, p.param);
			add({
				kind: Feature.Bollard,
				s: p.s - r,
				len: 2 * r,
				lat: p.lat,
				half: r,
			});
		} else if (p.kind === Feature.Tram) {
			add({
				kind: Feature.Tram,
				s: p.s - TRAM_WIDTH / 2,
				len: TRAM_WIDTH,
				half: TRAM_LENGTH / 2,
				amp: half(p.s) + TRAM_LENGTH / 2 + TRAM_CLEAR,
				period: TRAM_PERIOD,
				phase: p.param,
			});
		} else if (p.kind === Feature.Sweeper) {
			for (let b = 0; b < 2; b++) {
				const sb = p.s + b * SWEEP_SPACING;
				add({
					kind: Feature.Sweeper,
					s: sb,
					len: 2 * SWEEP_RADIUS,
					lat: p.lat,
					half: SWEEP_RADIUS,
					amp: Math.max(1, half(sb + SWEEP_RADIUS) - SWEEP_EDGE),
					period: SWEEP_PERIOD,
					phase: p.param - b * SWEEP_LAG,
				});
			}
		}
	}
	out.sort((a, b) => a.s - b.s);
	return out;
}

interface Corner {
	/** Sample range [a, b] (b may run past count) and the peak sample. */
	a: number;
	b: number;
	peak: number;
	angle: number;
	dir: number;
}

function findCorners(track: Track, on: number): Corner[] {
	const n = track.count;
	const sp = track.spacing;
	const k = track.curvature;
	let origin = 0;
	for (let i = 1; i < n; i++)
		if (Math.abs(k[i] as number) < Math.abs(k[origin] as number)) origin = i;
	const out: Corner[] = [];
	let cur: Corner | null = null;
	for (let q = 0; q <= n; q++) {
		const i = (origin + q) % n;
		const v = q < n ? (k[i] as number) : 0;
		const dir = v > on ? 1 : v < -on ? -1 : 0;
		if (cur && dir !== cur.dir) {
			out.push(cur);
			cur = null;
		}
		if (!cur && dir !== 0)
			cur = { a: origin + q, b: origin + q, peak: i, angle: 0, dir };
		if (cur) {
			cur.b = origin + q;
			cur.angle += Math.abs(v) * sp;
			if (Math.abs(v) > Math.abs(k[cur.peak] as number)) cur.peak = i;
		}
	}
	return out;
}

/**
 * Auto-placement: where a track's features go, as plain pins (a pure
 * function of the track and `rng`). Spacing rules: FEATURE_GAP between
 * features, the start straight, jump run-ups and landings and the item pod
 * rows kept clear (a pad on a ramp's run-up is the one deliberate combo).
 */
export function placeFeatures(track: Track, rng: () => number): FeaturePin[] {
	const L = track.length;
	const n = track.count;
	const sp = track.spacing;
	const idx = (s: number) => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	const half = (s: number) => (track.width[idx(s)] as number) / 2;
	/** Sharpest bend between s + a and s + b. */
	const maxK = (s: number, a: number, b: number) => {
		let m = 0;
		for (let d = a; d <= b; d += sp)
			m = Math.max(m, Math.abs(track.curvature[idx(s + d)] as number));
		return m;
	};
	// Claimed road: [a, b) arc intervals (a anywhere, b > a).
	const busy: [number, number][] = [];
	const overlaps = (a: number, b: number) => {
		for (const [c, d] of busy)
			if (mod(c - a, L) < b - a || mod(a - c, L) < d - c) return true;
		return false;
	};
	busy.push([L - START_CLEAR_BEHIND, L + START_CLEAR_AHEAD]);
	for (const j of track.jumps)
		busy.push([j.s - j.run - JUMP_CLEAR_BEFORE, j.s + JUMP_CLEAR_AFTER]);
	const pods = podSpots(track);
	for (let i = 0; i < pods.length; i += 4) {
		const p = pods[i]?.s ?? 0;
		busy.push([p - POD_CLEAR, p + POD_CLEAR]);
	}
	// The city alley (branch.ts): its stretch of the main road, mouths and all.
	const alley = trackAlley(track);
	if (alley) busy.push([alley.s0 - 12, alley.s0 + alley.span + 12]);
	const out: FeaturePin[] = [];
	const pin = (kind: number, s: number, lat: number, param = 0) => {
		out.push({ kind, s: mod(s, L), lat, param });
	};
	/** Claim [a, b) plus the gap on both sides, if free. */
	const take = (a: number, b: number, gap = FEATURE_GAP) => {
		if (overlaps(a - gap, b + gap)) return false;
		busy.push([a, b]);
		return true;
	};

	// Ramp + pad combo: a pad on the run-up launches a longer flight.
	for (const j of track.jumps) {
		if (!j.ramp || rng() > 0.6) continue;
		pin(
			Feature.Pad,
			j.s - j.run - PAD_LEN - 2,
			(rng() - 0.5) * 0.5 * half(j.s),
		);
	}

	// Mud: the inside of a medium corner (a cut for anyone with a boost).
	const corners = findCorners(track, 1 / 60).filter(
		(c) =>
			c.angle > 0.7 && Math.abs(track.curvature[c.peak] as number) > 1 / 48,
	);
	corners.sort(
		(a, b) =>
			Math.abs(a.angle - 1.3) - Math.abs(b.angle - 1.3) || a.peak - b.peak,
	);
	const wantMud = track.theme.layout === "technical" ? 2 : 1;
	let mud = 0;
	for (const c of corners) {
		if (mud >= wantMud) break;
		const len = clamp((c.b - c.a) * sp * 0.6, 14, 30);
		const s0 = (c.peak - len / 2 / sp) * sp;
		if (!take(s0, s0 + len)) continue;
		pin(Feature.Mud, s0, c.dir, len);
		mud++;
	}

	// Tram crossings (city) claim their straights before the sweeper and pads.
	if (track.theme.env === "city") placeTrams(track, rng, take, pin);

	// Sweeper gate on a straight (not on short tracks).
	const sweepOff = Math.floor(rng() * n);
	let gate = false;
	for (const [straight, kLim] of SWEEP_FITS) {
		if (gate || L < 1050) break;
		for (let q = 0; q < n; q += Math.max(1, Math.round(5 / sp))) {
			const s = ((sweepOff + q) % n) * sp;
			if (maxK(s, -10, straight) > kLim) continue;
			const s0 = s + 15 - SWEEP_RADIUS;
			const s1 = s0 + SWEEP_SPACING + 2 * SWEEP_RADIUS;
			if (!take(s0, s1)) continue;
			pin(Feature.Sweeper, s0, 0, Math.floor(rng() * SWEEP_PERIOD));
			gate = true;
			break;
		}
	}

	// Pads where a corner opens onto a straight, mostly on the track-out side.
	const wantPads = L >= 1150 ? 3 : 2;
	let pads = out.filter((f) => f.kind === Feature.Pad).length;
	const exits = findCorners(track, 1 / 70)
		.filter((c) => c.angle > 0.5)
		.map((c) => ({ c, s: (c.b + 1) * sp + 6, straight: 0 }));
	for (const [minStraight, kLim] of PAD_FITS) {
		for (const e of exits) {
			let d = 0;
			while (
				d < 200 &&
				Math.abs(track.curvature[idx(e.s + d)] as number) < kLim
			)
				d += sp;
			e.straight = d;
		}
		exits.sort((a, b) => b.straight - a.straight || a.s - b.s);
		for (const e of exits) {
			if (pads >= wantPads) break;
			if (e.straight < minStraight || !take(e.s, e.s + PAD_LEN)) continue;
			const side = rng() < 0.65 ? -e.c.dir : e.c.dir;
			pin(Feature.Pad, e.s, side * (0.25 + 0.2 * rng()) * half(e.s));
			pads++;
		}
	}

	// Never a lap without a pad: fall back to any gentle stretch.
	for (const [ahead, kLim] of [
		[25, 1 / 70],
		[10, 1 / 45],
	] as const) {
		for (let q = 0; q < n && pads === 0; q += Math.max(1, Math.round(5 / sp))) {
			const s = q * sp;
			if (maxK(s, -5, ahead) > kLim || !take(s, s + PAD_LEN)) continue;
			pin(Feature.Pad, s, 0);
			pads++;
		}
	}

	// Oil on gentle road, somewhere across the lane.
	const wantOil = L >= 1250 ? 2 : 1;
	let oil = 0;
	const off = Math.floor(rng() * n);
	for (
		let q = 0;
		q < n && oil < wantOil;
		q += Math.max(1, Math.round(7 / sp))
	) {
		const s = ((off + q) % n) * sp;
		if (maxK(s, -15, 15) > 1 / 90) continue;
		if (!take(s, s + OIL_LEN)) continue;
		pin(Feature.Oil, s, (rng() * 2 - 1) * 0.4 * half(s));
		oil++;
	}

	if (track.theme.env === "city") placeStreetFurniture(track, rng, take, pin);

	out.sort((a, b) => a.s - b.s);
	return out;
}

/** Planter / kiosk radii (m) and how many planters a city lap gets. */
const PLANTER_R = 1.2;
const KIOSK_R = 2;
const PLANTERS: [number, number] = [3, 2];
/** Clear road (m) kept between a piece of furniture and any other feature. */
const FURNITURE_GAP = 10;

/**
 * City street furniture (after everything else, so the other features of a
 * seed are as before): planters against the kerb on straights, alternating
 * sides, and on a wide boulevard a kiosk in the middle of the road that
 * splits it into two lanes (pick a side early). Each leaves well over 60% of
 * the road clear and is a solid, visible object, so it reads at speed.
 */
function placeStreetFurniture(
	track: Track,
	rng: () => number,
	take: (a: number, b: number, gap?: number) => boolean,
	pin: (kind: number, s: number, lat: number, param?: number) => void,
): void {
	const L = track.length;
	const n = track.count;
	const sp = track.spacing;
	const idx = (s: number) => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	const half = (s: number) => (track.width[idx(s)] as number) / 2;
	const calm = (s: number, a: number, b: number, lim: number) => {
		for (let d = a; d <= b; d += sp)
			if (Math.abs(track.curvature[idx(s + d)] as number) > lim) return false;
		return true;
	};
	// Kiosk: the widest calm stretch, if it is a boulevard.
	let best = -1;
	let bestW = 18.4;
	for (let q = 0; q < n; q += Math.max(1, Math.round(4 / sp))) {
		const s = q * sp;
		const w = Math.min(half(s - 10), half(s), half(s + 10)) * 2;
		if (w > bestW && calm(s, -25, 25, 1 / 200)) {
			bestW = w;
			best = s;
		}
	}
	if (best >= 0 && take(best - KIOSK_R, best + KIOSK_R, FURNITURE_GAP))
		pin(Feature.Bollard, best, 0, KIOSK_R);
	// Planters.
	const want = PLANTERS[0] + Math.floor(rng() * PLANTERS[1]);
	let side = rng() < 0.5 ? -1 : 1;
	let placed = 0;
	const off = Math.floor(rng() * n);
	for (
		let q = 0;
		q < n && placed < want;
		q += Math.max(1, Math.round(4 / sp))
	) {
		const s = ((off + q) % n) * sp;
		if (!calm(s, -8, 8, 1 / 70)) continue;
		if (!take(s - PLANTER_R, s + PLANTER_R, FURNITURE_GAP)) continue;
		pin(Feature.Bollard, s, side * (half(s) - PLANTER_R - 0.25), PLANTER_R);
		side = -side;
		placed++;
	}
}

/** Road (m) a tram crossing needs dead straight before and after it. */
const TRAM_STRAIGHT = 14;
/** Clear road (m) kept between a tram crossing and any other feature. */
const TRAM_GAP = 20;
/** Free ground (m) the rails need beside any other road. */
const TRAM_ROOM = 2.5;

/**
 * City tram crossings: on a dead straight (never in a corner), with the
 * rails' whole run, both stops included, clear of every other street, the
 * alley and the canal. One a lap, two on a long one.
 */
function placeTrams(
	track: Track,
	rng: () => number,
	take: (a: number, b: number, gap?: number) => boolean,
	pin: (kind: number, s: number, lat: number, param?: number) => void,
): void {
	const L = track.length;
	const n = track.count;
	const sp = track.spacing;
	const P = track.position;
	const W = track.width;
	const idx = (s: number) => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	const straight = (s: number) => {
		for (let d = -TRAM_STRAIGHT; d <= TRAM_STRAIGHT; d += sp)
			if (Math.abs(track.curvature[idx(s + d)] as number) > 1 / 200)
				return false;
		return true;
	};
	const alley = trackAlley(track);
	const canal = track.canal;
	// Is the rails' run at s clear of everything but its own street?
	const clear = (s: number) => {
		sampleTrack(track, s, S);
		const reach = S.width / 2 + TRAM_LENGTH + TRAM_CLEAR + 1;
		const rl = Math.sqrt(S.rx * S.rx + S.rz * S.rz) || 1;
		const rx = S.rx / rl;
		const rz = S.rz / rl;
		for (let d = -reach; d <= reach; d += 1.5) {
			const x = S.x + rx * d;
			const z = S.z + rz * d;
			for (let k = 0; k < n; k += 2) {
				if (Math.abs(mod(k * sp - s + L / 2, L) - L / 2) < 30) continue;
				const ex = x - (P[k * 3] as number);
				const ez = z - (P[k * 3 + 2] as number);
				const need = (W[k] as number) / 2 + TRAM_ROOM + 1;
				if (ex * ex + ez * ez < need * need) return false;
			}
			if (alley) {
				const A = alley.position;
				for (let k = 0; k < alley.count; k += 2) {
					const ex = x - (A[k * 3] as number);
					const ez = z - (A[k * 3 + 2] as number);
					const need = ALLEY_WIDTH / 2 + TRAM_ROOM + 1;
					if (ex * ex + ez * ez < need * need) return false;
				}
			}
			if (canal) {
				const wx = x - canal.x;
				const wz = z - canal.z;
				const t = Math.max(
					canal.t0,
					Math.min(canal.t1, wx * canal.dx + wz * canal.dz),
				);
				const ex = wx - canal.dx * t;
				const ez = wz - canal.dz * t;
				const need = canal.half + TRAM_ROOM;
				if (ex * ex + ez * ez < need * need) return false;
			}
		}
		return true;
	};
	const want = L >= 1250 ? 2 : 1;
	let placed = 0;
	const at: number[] = [];
	const off = Math.floor(rng() * n);
	for (
		let q = 0;
		q < n && placed < want;
		q += Math.max(1, Math.round(6 / sp))
	) {
		const s = ((off + q) % n) * sp;
		if (at.some((a) => Math.abs(mod(s - a + L / 2, L) - L / 2) < 150)) continue;
		if (!straight(s) || !clear(s)) continue;
		if (!take(s - TRAM_WIDTH, s + TRAM_WIDTH, TRAM_GAP)) continue;
		pin(Feature.Tram, s, 0, Math.floor(rng() * 16) * TRAM_PHASE_STEP);
		at.push(s);
		placed++;
	}
}

/* ------------------------------------------------------------------------ */
/* Queries                                                                   */

/** Kind of the zone feature (pad, mud, oil) under track point (s, lat), or 0. */
export function surfaceAt(track: Track, s: number, lat: number): number {
	const fs = trackFeatures(track);
	const L = track.length;
	for (let i = 0; i < fs.length; i++) {
		const f = fs[i] as TrackFeature;
		if (
			f.kind === Feature.Sweeper ||
			f.kind === Feature.Bollard ||
			f.kind === Feature.Tram
		)
			continue;
		if (mod(s - f.s, L) < f.len && Math.abs(lat - f.lat) < f.half)
			return f.kind;
	}
	return 0;
}

/** Lateral offset of a sweeper's bumper at `tick`: an eased swing with a dwell at each end. */
export function sweeperLat(f: TrackFeature, tick: number): number {
	const u = mod(tick + f.phase, f.period) / f.period;
	const tri = u < 0.5 ? 4 * u - 1 : 3 - 4 * u;
	return f.lat + f.amp * sin((tri * PI) / 2);
}

/**
 * A tram's centre across the road at `tick` (m along its rails, + = the
 * road's right): from the stop at -amp to the stop at +amp, eased at both
 * ends, a wait, and back. A pure function of the tick, like the sweepers.
 */
export function tramLat(f: TrackFeature, tick: number): number {
	const u = mod(tick + f.phase, f.period);
	const ease = (x: number) => (1 - cos(PI * x)) / 2;
	if (u < TRAM_MOVE) return f.amp * (2 * ease(u / TRAM_MOVE) - 1);
	if (u < TRAM_MOVE + TRAM_DWELL) return f.amp;
	const v = u - TRAM_MOVE - TRAM_DWELL;
	if (v < TRAM_MOVE) return f.amp * (1 - 2 * ease(v / TRAM_MOVE));
	return -f.amp;
}

/** Is s on a jump (just before its lip to a little past it)? */
export function inJump(track: Track, s: number): boolean {
	const L = track.length;
	for (const j of track.jumps)
		if (mod(s - (j.s - JUMP_LEAD), L) < JUMP_LEAD + JUMP_TRAIL) return true;
	return false;
}

/* ------------------------------------------------------------------------ */
/* Kart effects (called from world.ts)                                       */

/**
 * A Drift press this tick with steer `steer` (-1..1): starts a spin if the
 * kart has been airborne long enough and isn't drifting. Returns true if it
 * did (the press is then not buffered as a drift).
 */
export function tryTrick(k: KartState, steer: number): boolean {
	if (k.trick !== 0 || k.drift !== 0 || k.air < TRICK_AIR || k.grace > 0)
		return false;
	if (Math.abs(steer) < TRICK_STEER) return false;
	k.trick = steer > 0 ? 1 : -1;
	return true;
}

/** One airborne tick of a trick: a spin always finishes; held Drift chains another. */
export function stepTrick(k: KartState): void {
	const n = Math.abs(k.trick);
	if (n === 0 || n >= TRICK_SPIN_TICKS * TRICK_MAX_SPINS) return;
	if (n % TRICK_SPIN_TICKS !== 0 || (k.buttons & Button.Drift) !== 0)
		k.trick += Math.sign(k.trick);
}

/** Whole spins in a trick counter, and whether it sits between spins. */
export function trickSpins(trick: number): { spins: number; square: boolean } {
	const n = Math.abs(trick);
	return {
		spins: Math.floor(n / TRICK_SPIN_TICKS),
		square: n % TRICK_SPIN_TICKS === 0,
	};
}

/** The kart touched down mid-trick: boost per clean spin, or a sketchy landing. */
export function landTrick(k: KartState): void {
	const { spins, square } = trickSpins(k.trick);
	k.trick = 0;
	if (k.hit > 0) return;
	if (square) {
		const pay = Math.min(spins, TRICK_MAX_SPINS) * TRICK_BOOST_TICKS;
		k.boost = Math.max(k.boost, pay);
	} else {
		k.vx *= TRICK_SKETCHY;
		k.vy *= TRICK_SKETCHY;
		k.vz *= TRICK_SKETCHY;
		k.bump = Math.max(k.bump, 4);
	}
}

/**
 * A grounded kart on a pad: tops up the boost. Returns the forward kick
 * (m/s) to add, only on first touch.
 */
export function touchPad(k: KartState): number {
	if (k.grace > 0) return 0;
	const kick = k.boost < PAD_BOOST_TICKS - 10 ? PAD_KICK : 0;
	k.boost = Math.max(k.boost, PAD_BOOST_TICKS);
	return kick;
}

/** A grounded kart on oil at `speed` (m/s): starts a slide unless already sliding or crawling. */
export function touchOil(k: KartState, speed: number): void {
	if (k.slip !== 0 || k.grace > 0 || speed <= OIL_MIN_SPEED) return;
	// The tail swings away from the way the kart was steering (or off the patch's centre).
	const dir =
		k.steer > 0.05 ? -1 : k.steer < -0.05 ? 1 : k.lateral >= 0 ? 1 : -1;
	k.slip = dir * OIL_TICKS;
}

/** Extra yaw rate (rad/s, + = right) of an oil slide: swings out, then back to the old heading. */
export function slipYaw(k: KartState): number {
	if (k.slip === 0) return 0;
	const left = Math.abs(k.slip);
	const u = 1 - left / OIL_TICKS;
	return Math.sign(k.slip) * OIL_SPIN * cos(PI * u);
}

/** Mud: forward speed vf pulled down toward the mud cap. */
export function mudSpeed(vf: number): number {
	const cap = VMAX * MUD_VMAX;
	return vf > cap ? Math.max(cap, vf - MUD_DRAG * DT) : vf;
}

/**
 * Sweeper bumpers vs karts (after kart-kart contact, before the walls). A
 * bumper is solid: a kart is pushed out of it and knocked aside (sideways
 * shove plus the bumper's own motion, some forward speed lost, a short slide)
 * rather than stopped dead, so a head-on hit costs about a second.
 */
export function stepSweepers(world: World, track: Track): void {
	const fs = trackFeatures(track);
	for (let i = 0; i < fs.length; i++) {
		const f = fs[i] as TrackFeature;
		let lat: number;
		let vlat: number;
		if (f.kind === Feature.Sweeper) {
			lat = sweeperLat(f, world.tick);
			vlat = (sweeperLat(f, world.tick + 1) - lat) * TICK_RATE;
		} else if (f.kind === Feature.Bollard) {
			lat = f.lat;
			vlat = 0;
		} else {
			if (f.kind === Feature.Tram) stepTram(world, track, f);
			continue;
		}
		sampleTrack(track, f.s + f.len / 2, S);
		const bx = S.x + S.rx * lat;
		const by = S.y + S.ry * lat;
		const bz = S.z + S.rz * lat;
		const minD = KART_R + f.half;
		for (const k of world.karts) {
			const dy = k.y - by;
			if (dy > 1.6 || dy < -1.6) continue;
			const dx = k.x - bx;
			const dz = k.z - bz;
			const d2 = dx * dx + dz * dz;
			if (d2 >= minD * minD) continue;
			const d = Math.sqrt(d2);
			const ux = d > 1e-6 ? dx / d : S.rx;
			const uz = d > 1e-6 ? dz / d : S.rz;
			k.x = bx + ux * minD;
			k.z = bz + uz * minD;
			// Which side of the bumper the kart goes (ties: the way the bumper moves).
			const across = ux * S.rx + uz * S.rz;
			let side = across > 0.05 ? 1 : across < -0.05 ? -1 : vlat >= 0 ? 1 : -1;
			// A kerb planter always sends the kart out into the road (between it
			// and the wall the kart would be pinned).
			const post = f.kind === Feature.Bollard;
			if (post && Math.abs(f.lat) > 1) side = f.lat > 0 ? -1 : 1;
			const vt = k.vx * S.tx + k.vz * S.tz;
			const vr = k.vx * S.rx + k.vz * S.rz;
			const into = (vlat - vr) * side + Math.max(0, -(k.vx * ux + k.vz * uz));
			if (into <= 0.5) {
				if (post) stopInto(k, ux, uz);
				continue;
			}
			const fresh = k.slip === 0 && k.grace === 0;
			const nt = fresh ? vt * SWEEP_KEEP : vt;
			const nr = vlat + side * SWEEP_SHOVE;
			k.vx += S.tx * (nt - vt) + S.rx * (nr - vr);
			k.vz += S.tz * (nt - vt) + S.rz * (nr - vr);
			// A post is never driven through: what speed is left into it goes.
			if (post) stopInto(k, ux, uz);
			if (into > k.bump) k.bump = into;
			if (!fresh) continue;
			k.slip = side * OIL_TICKS;
			k.drift = 0;
			k.driftLevel = 0;
			k.driftCharge = 0;
			k.driftGap = 0;
			k.driftTurn = 0;
			k.driftLock = 1;
		}
	}
}

/** Take away k's velocity into a post (unit normal u, pointing out of it). */
function stopInto(k: KartState, ux: number, uz: number): void {
	const vin = k.vx * ux + k.vz * uz;
	if (vin >= 0) return;
	k.vx -= ux * vin;
	k.vz -= uz * vin;
}

/** End a drift and (ticks > 0) start a short slide: a solid hit. */
function knockSlide(k: KartState, dir: number, ticks: number): void {
	if (ticks > 0) k.slip = (dir >= 0 ? 1 : -1) * ticks;
	k.drift = 0;
	k.driftLevel = 0;
	k.driftCharge = 0;
	k.driftGap = 0;
	k.driftTurn = 0;
	k.driftLock = 1;
}

/**
 * A tram vs karts: a box TRAM_LENGTH long across the road (axis a, the
 * road's right) and TRAM_WIDTH wide (axis b, along the road), the kart a
 * circle. Hitting its side glances off: the speed into it goes but there is
 * no rebound, and part of it turns along the tram (a wall keeps less: it
 * bounces the kart back and scrubs it). Its ends shove a kart aside.
 */
function stepTram(world: World, track: Track, f: TrackFeature): void {
	const p = tramLat(f, world.tick);
	const va = (tramLat(f, world.tick + 1) - p) * TICK_RATE;
	sampleTrack(track, f.s + f.len / 2, S);
	const al = Math.sqrt(S.rx * S.rx + S.rz * S.rz) || 1;
	const ax = S.rx / al;
	const az = S.rz / al;
	// b: across a, so along the road.
	const bx = -az;
	const bz = ax;
	const cx = S.x + S.rx * p;
	const cy = S.y + S.ry * p;
	const cz = S.z + S.rz * p;
	const hl = TRAM_LENGTH / 2 + KART_R;
	const hw = TRAM_WIDTH / 2 + KART_R;
	for (const k of world.karts) {
		const dy = k.y - cy;
		if (dy > 2.5 || dy < -1.6) continue;
		const dx = k.x - cx;
		const dz = k.z - cz;
		const da = dx * ax + dz * az;
		const db = dx * bx + dz * bz;
		const penA = hl - Math.abs(da);
		const penB = hw - Math.abs(db);
		if (penA <= 0 || penB <= 0) continue;
		const fresh = k.slip === 0 && k.grace === 0;
		const vA = k.vx * ax + k.vz * az;
		const vB = k.vx * bx + k.vz * bz;
		if (penB <= penA) {
			// Its side: out along b.
			const nb = db >= 0 ? 1 : -1;
			k.x += bx * nb * penB;
			k.z += bz * nb * penB;
			const lost = -vB * nb;
			if (lost <= 0) continue;
			const dir = da > 0.3 ? 1 : da < -0.3 ? -1 : va > 0 ? -1 : 1;
			const nA = vA * TRAM_KEEP + dir * TRAM_GLANCE * lost;
			k.vx += ax * (nA - vA) - bx * vB;
			k.vz += az * (nA - vA) - bz * vB;
			// Turn the nose to the new heading (up to TRAM_TURN rad a hit), so the
			// tyres don't scrub the glance away; no slide, but the drift is over.
			if (Math.abs(nA) > 2) {
				const d = wrapAngle(atan2(k.vx, k.vz) - k.yaw);
				k.yaw = wrapAngle(k.yaw + clamp(d, -TRAM_TURN, TRAM_TURN));
			}
			if (lost > k.bump) k.bump = lost;
			if (lost > 2 && k.drift !== 0) knockSlide(k, dir, 0);
		} else {
			// An end: out along a, and shoved if the tram is coming on.
			const na = da >= 0 ? 1 : -1;
			k.x += ax * na * penA;
			k.z += az * na * penA;
			const want = va * na > 0 ? va + na * TRAM_SHOVE : 0;
			const into = (want - vA) * na;
			if (into <= 0) continue;
			const nB = fresh ? vB * TRAM_KEEP : vB;
			k.vx += ax * (want - vA) + bx * (nB - vB);
			k.vz += az * (want - vA) + bz * (nB - vB);
			if (into > k.bump) k.bump = into;
			if (fresh && into > 2) knockSlide(k, na, Math.round(OIL_TICKS / 2));
		}
	}
}

/* ------------------------------------------------------------------------ */
/* Bots                                                                      */

/**
 * Where a bot aims across the road with the features in mind: onto a pad it
 * can reach, around oil and mud (or straight through mud on a boost that
 * lasts), and clear of a sweeper's predicted position when it gets there.
 */
export function botFeatureLat(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
	lat: number,
	half: number,
	fwd: number,
): number {
	const fs = trackFeatures(track);
	const seed = track.seed | 0;
	const lap = Math.max(0, k.lap);
	const v = Math.max(fwd, 8);
	let sweep = -1;
	for (let i = 0; i < fs.length; i++) {
		const f = fs[i] as TrackFeature;
		const ds = deltaS(track, k.s, f.s);
		const end = ds + f.len;
		if (end < 0 || ds > 45) continue;
		const heed =
			hash01(seed * 131 + i + 977 * lap, k.id, 0xfe) < 0.4 + 0.6 * skill;
		if (f.kind === Feature.Pad) {
			if (ds > 4 && heed && Math.abs(f.lat - lat) < 5) lat = f.lat;
		} else if (f.kind === Feature.Mud) {
			// A boost that outlasts the mud: cut through it.
			if (k.boost * DT * v > end + 4 && heed) {
				lat = clamp(f.lat, -half, half);
				continue;
			}
			if (ds > 30 || !heed) continue;
			if (Math.abs(lat - f.lat) < f.half + 2.4)
				lat = f.lat - Math.sign(f.lat || 1) * (f.half + 2.6);
		} else if (f.kind === Feature.Bollard) {
			if (ds > 34 || end < -1) continue;
			const room = f.half + KART_R + 0.9;
			if (Math.abs(lat - f.lat) < room) {
				const l = f.lat - room - 0.3;
				const r = f.lat + room + 0.3;
				const goL =
					l > -half && (Math.abs(l - lat) <= Math.abs(r - lat) || r > half);
				lat = goL ? l : r;
			}
		} else if (f.kind === Feature.Oil) {
			if (ds > 32 || ds < 1 || !heed) continue;
			if (Math.abs(lat - f.lat) < f.half + 1.1) {
				const l = f.lat - (f.half + 1.6);
				const r = f.lat + (f.half + 1.6);
				const goL =
					l > -half && (Math.abs(l - lat) <= Math.abs(r - lat) || r > half);
				lat = goL ? l : r;
			}
		} else if (f.kind === Feature.Tram) {
			// Where the tram will be on arrival: pass behind it if there's room
			// (the side it is leaving), else in front.
			if (ds < 1 || ds > 55 || !heed) continue;
			const at = world.tick + Math.round((ds / v) * TICK_RATE);
			const p = tramLat(f, at - BOT_TRAM_SPAN);
			const q = tramLat(f, at + BOT_TRAM_SPAN);
			const room = f.half + KART_R + 0.8;
			const lo = Math.min(p, q) - room;
			const hi = Math.max(p, q) + room;
			if (lat <= lo || lat >= hi) continue;
			const behind = q > p ? lo : hi;
			const ahead = behind === lo ? hi : lo;
			const ok = (x: number) => x > -half && x < half;
			if (ok(behind)) lat = behind;
			else if (ok(ahead)) lat = ahead;
		} else if (f.kind === Feature.Sweeper) {
			// Only the nearest bumper steers; the next one vetoes a side it blocks.
			if (ds < 2 || ds > 40 || !heed || sweep >= 0) continue;
			sweep = i;
			const next = fs[(i + 1) % fs.length] as TrackFeature;
			const nds = deltaS(track, k.s, next.s);
			const [lo, hi] = sweptBy(world, f, ds, v);
			if (lat <= lo || lat >= hi) continue;
			const [nlo, nhi] =
				next.kind === Feature.Sweeper && nds > ds
					? sweptBy(world, next, nds, v)
					: [0, 0];
			// Pass on the side nearer the kart (a steady choice), if it has room.
			const near =
				Math.abs(lo - k.lateral) <= Math.abs(hi - k.lateral) ? lo : hi;
			const other = near === lo ? hi : lo;
			const ok = (x: number) => x > -half && x < half;
			const clear = (x: number) => ok(x) && (x <= nlo || x >= nhi);
			lat = clear(near) ? near : clear(other) ? other : ok(near) ? near : other;
		}
	}
	return lat;
}

/** Lateral span a sweeper bumper sweeps while a kart `ds` m away at `v` m/s gets there, widened by a kart. */
function sweptBy(
	world: World,
	f: TrackFeature,
	ds: number,
	v: number,
): [number, number] {
	const at = world.tick + Math.round((ds / v) * TICK_RATE);
	const p = sweeperLat(f, at - BOT_SWEEP_SPAN);
	const q = sweeperLat(f, at + BOT_SWEEP_SPAN);
	const room = f.half + KART_R + 1;
	return [Math.min(p, q) - room, Math.max(p, q) + room];
}

/**
 * Ticks until a kart in the air touches down (ballistic, against the road
 * height ahead; at most `max`).
 */
function ticksToLand(track: Track, k: KartState, max: number): number {
	const vh = Math.hypot(k.vx, k.vz);
	for (let t = 1; t <= max; t++) {
		const dt = t * DT;
		const y = k.y + k.vy * dt - 0.5 * GRAVITY * dt * dt;
		sampleTrack(track, k.s + vh * dt, S);
		if (y <= S.y) return t;
	}
	return max;
}

/**
 * A bot's air trick: 0 = none, +-1 = hold Drift (chain another spin), +-2 =
 * press Drift with full steer that way (start a spin). Spins only when the
 * flight has room for them to finish.
 */
export function botTrick(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
): number {
	const margin = 4;
	const seed = track.seed | 0;
	if (k.trick !== 0) {
		if (Math.abs(k.trick) % TRICK_SPIN_TICKS !== 0) return Math.sign(k.trick);
		const dare = hash01(seed, world.tick, k.id + 0x5a) < skill;
		return dare && ticksToLand(track, k, 90) > TRICK_SPIN_TICKS + margin
			? Math.sign(k.trick)
			: 0;
	}
	if (
		k.air < TRICK_AIR ||
		k.drift !== 0 ||
		k.grace > 0 ||
		(k.buttons & Button.Drift) !== 0
	)
		return 0;
	const want =
		hash01(seed, Math.floor(world.tick / 60), k.id + 0x7c) < 0.35 + 0.6 * skill;
	if (!want || ticksToLand(track, k, 90) <= TRICK_SPIN_TICKS + margin) return 0;
	return hash01(seed, k.id, k.lap + 0x31) < 0.5 ? -2 : 2;
}

/** Feature buttons for a bot: a held Tailwind fired just before a mud cut it means to take. */
export function botFeatureButtons(
	world: World,
	track: Track,
	k: KartState,
	skill: number,
): number {
	const seed = track.seed | 0;
	let b = 0;
	if (
		world.items &&
		world.phase === "racing" &&
		k.item === Item.Tailwind &&
		k.itemRoll === 0 &&
		k.boost === 0 &&
		k.hit === 0
	) {
		const fs = trackFeatures(track);
		for (let i = 0; i < fs.length; i++) {
			const f = fs[i] as TrackFeature;
			if (f.kind !== Feature.Mud) continue;
			const ds = deltaS(track, k.s, f.s);
			if (
				ds > 8 &&
				ds < 22 &&
				hash01(seed, i + 977 * Math.max(0, k.lap), k.id + 0x3d) < skill
			)
				b |= Button.Item;
		}
	}
	return b;
}
