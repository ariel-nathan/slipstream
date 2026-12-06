/**
 * Deterministic bot drivers. Per track we precompute (and cache) a racing
 * line, target speeds and drift zones; botInput is then a pure function of
 * (world, track, kart, skill). Noise is a hash of (tick, kart, seed).
 */
import {
	ALLEY_WIDTH,
	type Alley,
	alleyU,
	inAlleySpan,
	sampleAlley,
	trackAlley,
} from "./branch.ts";
import { COUNTDOWN_TICKS } from "./constants.ts";
import { EDGE_LEFT, EDGE_RIGHT, edgeOpen, openEdges } from "./edges.ts";
import {
	botFeatureButtons,
	botFeatureLat,
	botTrick,
	Feature,
	type TrackFeature,
	trackFeatures,
} from "./features.ts";
import { botItemButtons, botItemLat } from "./items.ts";
import { atan2, clamp, cos, hash01, mod, sin, valueNoise } from "./math.ts";
import {
	botRulesLat,
	botSurgeButtons,
	classDriftRamp,
	classPlanSpeed,
	classTuning,
	classYawRate,
} from "./mechanics/index.ts";
import { deltaS, emptyTrackSample, sampleTrack } from "./track.ts";
import {
	DRIFT_BRAKE_TAP_TICKS,
	DRIFT_MIN_SPEED,
	driftTurnFor,
	driftYawRate,
	GRIP_DROP,
	GRIP_LAT,
	START_PERFECT_MAX,
	START_PERFECT_MIN,
	VMAX,
} from "./tuning.ts";
import {
	Button,
	type Input,
	type KartState,
	type Track,
	type World,
} from "./types.ts";

interface BotTrack {
	/** Racing-line lateral offset per sample. */
	offset: Float64Array;
	/** Target speed gripping through every corner (braking zones folded in). */
	vGrip: Float64Array;
	/** Target speed drifting through drift zones. */
	vDrift: Float64Array;
	/** Drift zone index per sample, or -1. */
	zone: Int32Array;
	/** Zone at or within ~110 m ahead of each sample, or -1. */
	nextZone: Int32Array;
	zoneDir: number[];
	/** Arc length where each zone ends. */
	zoneEnd: number[];
}

const cache = new WeakMap<Track, BotTrack>();
/** Kart clearance from the walls along the racing line, m. */
const LINE_MARGIN = 1.8;
/** Braking deceleration assumed when planning, m/s^2 (real brakes are stronger). */
const PLAN_BRAKE = 13;
const ZONE_ON = 1 / 42;
const ZONE_OFF = 1 / 70;
const ZONE_MIN_LENGTH = 20;
/** Lateral offset (m) from a kart being passed. */
const PASS_OFFSET = 3.2;
/** Curvature (1/m) from which a bend ahead has an inside worth passing on. */
const INSIDE_CURVATURE = 1 / 120;
/** A kart at most this far (m) behind is alongside: keep a lane's width from it. */
const ALONGSIDE = 2.5;
/** A kart behind within this many metres puts a bot under pressure. */
const PRESSURE_RANGE = 14;
/** Under pressure, the chance per corner (and lap) of fumbling it is NERVES * (1.2 - skill). */
const NERVES = 0.9;
/** Fraction of its planned speed a bot lifts to through a fumbled corner. */
const RATTLED_PACE = 0.8;
/** Drift arc (driftTurn) bots plan corners for, leaving room to tighten. */
const PLAN_DRIFT_TURN = 0.8;
/** Bots end a charged drift once the line needs a driftTurn below this (-2: the line runs straight). */
const DRIFT_EXIT_TURN = -2;
/** Bots drift a corner only if its drift speed is at least this fraction of its grip speed. */
const DRIFT_WORTH = 0.75;
/** The racing line keeps this clear of mud and oil (m), from this far before to this far past. */
const LINE_FEATURE_MARGIN = 1.3;
const LINE_MUD_MARGIN = 2.6;
const LINE_FEATURE_LEAD = 12;
const LINE_FEATURE_TRAIL = 6;
/** The line's extra clearance from a street bollard and from an open edge (m). */
const LINE_BOLLARD_MARGIN = 2.2;
const LINE_EDGE_MARGIN = 1.6;
/** Bots aim at least this far (m) in from an open edge. */
const AIM_EDGE_MARGIN = 1.3;

function getBotTrack(track: Track): BotTrack {
	let bt = cache.get(track);
	if (!bt) {
		bt = buildBotTrack(track);
		cache.set(track, bt);
	}
	return bt;
}

function buildBotTrack(track: Track): BotTrack {
	const n = track.count;
	const sp = track.spacing;
	const P = track.position;
	const R = track.right;
	const cx = new Float64Array(n);
	const cz = new Float64Array(n);
	const rx = new Float64Array(n);
	const rz = new Float64Array(n);
	const lo = new Float64Array(n);
	const hi = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		cx[i] = P[i * 3] as number;
		cz[i] = P[i * 3 + 2] as number;
		const x = R[i * 3] as number;
		const z = R[i * 3 + 2] as number;
		const l = Math.sqrt(x * x + z * z) || 1;
		rx[i] = x / l;
		rz[i] = z / l;
		hi[i] = (track.width[i] as number) / 2 - LINE_MARGIN;
		lo[i] = -(hi[i] as number);
	}
	// Keep the line off mud and oil: shrink the lane on the feature's side.
	for (const f of trackFeatures(track) as TrackFeature[]) {
		if (
			f.kind !== Feature.Mud &&
			f.kind !== Feature.Oil &&
			f.kind !== Feature.Bollard
		)
			continue;
		const margin =
			f.kind === Feature.Mud
				? LINE_MUD_MARGIN
				: f.kind === Feature.Bollard
					? LINE_BOLLARD_MARGIN
					: LINE_FEATURE_MARGIN;
		const a = Math.floor((f.s - LINE_FEATURE_LEAD) / sp);
		const b = Math.ceil((f.s + f.len + LINE_FEATURE_TRAIL) / sp);
		for (let q = a; q <= b; q++) {
			const i = mod(q, n);
			if (f.lat > 0) {
				const h = f.lat - f.half - margin;
				if (h - (lo[i] as number) > 2) hi[i] = Math.min(hi[i] as number, h);
			} else {
				const l = f.lat + f.half + margin;
				if ((hi[i] as number) - l > 2) lo[i] = Math.max(lo[i] as number, l);
			}
		}
	}
	// Open edges (skyway): keep the line well clear of the drop.
	const edges = openEdges(track);
	if (edges)
		for (let i = 0; i < n; i++) {
			const e = edges[i] as number;
			if (e & EDGE_RIGHT) hi[i] = (hi[i] as number) - LINE_EDGE_MARGIN;
			if (e & EDGE_LEFT) lo[i] = (lo[i] as number) + LINE_EDGE_MARGIN;
		}
	// Racing line: relax each point toward the midpoint of its neighbours
	// (coarse to fine), clamped to the road -> a minimum-curvature line.
	const off = new Float64Array(n);
	for (const k of [48, 24, 12, 6, 3]) {
		for (let it = 0; it < 30; it++) {
			for (let i = 0; i < n; i++) {
				const a = (i + n - k) % n;
				const b = (i + k) % n;
				const mx =
					((cx[a] as number) +
						(rx[a] as number) * (off[a] as number) +
						(cx[b] as number) +
						(rx[b] as number) * (off[b] as number)) /
					2;
				const mz =
					((cz[a] as number) +
						(rz[a] as number) * (off[a] as number) +
						(cz[b] as number) +
						(rz[b] as number) * (off[b] as number)) /
					2;
				const want =
					(mx - (cx[i] as number)) * (rx[i] as number) +
					(mz - (cz[i] as number)) * (rz[i] as number);
				const o = (off[i] as number) + 0.6 * (want - (off[i] as number));
				off[i] = clamp(o, lo[i] as number, hi[i] as number);
			}
		}
	}
	// Line curvature (signed, + = right).
	const lx = new Float64Array(n);
	const lz = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		lx[i] = (cx[i] as number) + (rx[i] as number) * (off[i] as number);
		lz[i] = (cz[i] as number) + (rz[i] as number) * (off[i] as number);
	}
	const raw = new Float64Array(n);
	const h = 3;
	for (let i = 0; i < n; i++) {
		const a = (i + n - h) % n;
		const b = (i + h) % n;
		let t1x = (lx[i] as number) - (lx[a] as number);
		let t1z = (lz[i] as number) - (lz[a] as number);
		let t2x = (lx[b] as number) - (lx[i] as number);
		let t2z = (lz[b] as number) - (lz[i] as number);
		const l1 = Math.sqrt(t1x * t1x + t1z * t1z) || 1;
		const l2 = Math.sqrt(t2x * t2x + t2z * t2z) || 1;
		t1x /= l1;
		t1z /= l1;
		t2x /= l2;
		t2z /= l2;
		const tx = t1x + t2x;
		const tz = t1z + t2z;
		const tl = Math.sqrt(tx * tx + tz * tz) || 1;
		// (t2 - t1) . right, right = (-tz, tx)
		raw[i] =
			((t2x - t1x) * (-tz / tl) + (t2z - t1z) * (tx / tl)) / ((l1 + l2) / 2);
	}
	const kap = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		let acc = 0;
		for (let o = -4; o <= 4; o++) acc += raw[(i + o + n) % n] as number;
		kap[i] = acc / 9;
	}

	// Drift zones with hysteresis, scanning from the calmest sample.
	let origin = 0;
	for (let i = 1; i < n; i++)
		if (Math.abs(kap[i] as number) < Math.abs(kap[origin] as number))
			origin = i;
	const zone = new Int32Array(n).fill(-1);
	const zoneDir: number[] = [];
	const zoneStartQ: number[] = [];
	const zoneEndQ: number[] = [];
	let cur = 0;
	let startQ = 0;
	for (let q = 0; q <= n; q++) {
		const v = q < n ? (kap[(origin + q) % n] as number) : 0;
		if (cur === 0) {
			if (v > ZONE_ON || v < -ZONE_ON) {
				cur = v > 0 ? 1 : -1;
				startQ = q;
			}
		} else if (v * cur < ZONE_OFF || q === n) {
			const last = zoneEndQ.length - 1;
			if (
				last >= 0 &&
				zoneDir[last] === cur &&
				(startQ - (zoneEndQ[last] as number)) * sp < 12
			) {
				zoneEndQ[last] = q;
			} else {
				zoneDir.push(cur);
				zoneStartQ.push(startQ);
				zoneEndQ.push(q);
			}
			cur = 0;
			if (v > ZONE_ON || v < -ZONE_ON) {
				cur = v > 0 ? 1 : -1;
				startQ = q;
			}
		}
	}
	const keepDir: number[] = [];
	const zoneEnd: number[] = [];
	const drop = GRIP_DROP / (VMAX * VMAX);
	const planRate = driftYawRate(PLAN_DRIFT_TURN, VMAX);
	for (let z = 0; z < zoneDir.length; z++) {
		// Start the drift a little early, release a little before the exit.
		const s0 = (zoneStartQ[z] as number) - Math.round(6 / sp);
		const s1 = (zoneEndQ[z] as number) - Math.round(4 / sp);
		if ((s1 - s0) * sp < ZONE_MIN_LENGTH) continue;
		// Skip corners so tight that drifting them is much slower than gripping.
		let peak = 0;
		for (let q = s0; q < s1; q++)
			peak = Math.max(peak, Math.abs(kap[(origin + q + n) % n] as number));
		if (planRate / peak < DRIFT_WORTH * Math.sqrt(GRIP_LAT / (peak + drop)))
			continue;
		const id = keepDir.length;
		keepDir.push(zoneDir[z] as number);
		zoneEnd.push(((origin + s1) % n) * sp);
		for (let q = s0; q < s1; q++) zone[(origin + q + n) % n] = id;
	}

	// Target speeds.
	const vGrip = new Float64Array(n);
	const vDrift = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const ak = Math.abs(kap[i] as number);
		const g = Math.sqrt(GRIP_LAT / (ak + drop));
		vGrip[i] = Math.min(VMAX + 2, g);
		// Drifting turns at a set rate, so the corner fixes the speed.
		const d = ak > 1e-4 ? planRate / ak : VMAX;
		vDrift[i] =
			(zone[i] as number) >= 0 ? Math.min(VMAX + 2, d) : (vGrip[i] as number);
	}
	propagateBraking(vGrip, sp);
	propagateBraking(vDrift, sp);

	const nextZone = new Int32Array(n).fill(-1);
	const look = Math.round(110 / sp);
	let next = -1;
	let dist = 1e9;
	for (let q = 2 * n - 1; q >= 0; q--) {
		const i = q % n;
		const z = zone[i] as number;
		if (z >= 0) {
			next = z;
			dist = 0;
		} else dist++;
		if (q < n) nextZone[i] = dist <= look ? next : -1;
	}
	return {
		offset: off,
		vGrip,
		vDrift,
		zone,
		nextZone,
		zoneDir: keepDir,
		zoneEnd,
	};
}

/** v[i] <= sqrt(v[i+1]^2 + 2*a*ds), wrapping around the loop. */
function propagateBraking(v: Float64Array, ds: number): void {
	const n = v.length;
	for (let q = 2 * n - 1; q >= 0; q--) {
		const i = q % n;
		const nx = v[(i + 1) % n] as number;
		const lim = Math.sqrt(nx * nx + 2 * PLAN_BRAKE * ds);
		if ((v[i] as number) > lim) v[i] = lim;
	}
}

const tmp = emptyTrackSample();

/* ---- The city alley (branch.ts) ---- */

/** Chance a bot takes the alley on a lap (scaled by skill: 0.6 to 1.2 of it). */
const ALLEY_TAKE = 0.35;
/** Bots aim this far (m) in from the alley's walls. */
const ALLEY_AIM_MARGIN = 1.3;

const alleyPlans = new WeakMap<Alley, Float64Array>();

/** Gripping speed plan along the alley, per sample (braking folded in; open exit). */
function alleyPlan(a: Alley): Float64Array {
	let v = alleyPlans.get(a);
	if (v) return v;
	const n = a.count;
	const T = a.tangent;
	const drop = GRIP_DROP / (VMAX * VMAX);
	v = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		const p = Math.max(0, i - 2);
		const q = Math.min(n - 1, i + 2);
		const ax = T[p * 3] as number;
		const az = T[p * 3 + 2] as number;
		const bx = T[q * 3] as number;
		const bz = T[q * 3 + 2] as number;
		const turn = Math.abs(atan2(ax * bz - az * bx, ax * bx + az * bz));
		const ak = turn / Math.max(1e-6, (q - p) * a.spacing);
		// (Gripping, with a margin: the walls are close.)
		v[i] = Math.min(VMAX + 2, 0.92 * Math.sqrt(GRIP_LAT / (ak + drop)));
	}
	for (let i = n - 2; i >= 0; i--) {
		const nx = v[i + 1] as number;
		const lim = Math.sqrt(nx * nx + 2 * PLAN_BRAKE * a.spacing);
		if ((v[i] as number) > lim) v[i] = lim;
	}
	alleyPlans.set(a, v);
	return v;
}

/**
 * Is bot k on the alley or committed to it? It decides per lap (a hash), and
 * commits from a little before the fork until it is through.
 */
function alleyMode(
	track: Track,
	a: Alley,
	k: KartState,
	skill: number,
	look: number,
): boolean {
	if (k.branch !== 0) return true;
	const toFork = deltaS(track, k.s, a.s0);
	// (Until well past where the alley leaves the main road.)
	if (toFork > look + 4 || toFork < -0.4 * a.span) return false;
	return (
		hash01(track.seed | 0, k.id, Math.max(0, k.lap) + 0xa1) <
		ALLEY_TAKE * (0.6 + 0.6 * skill)
	);
}

/** Deterministic bot driver. skill in [0,1]. */
export function botInput(
	world: World,
	track: Track,
	kartIndex: number,
	skill: number,
): Input {
	const k = world.karts[kartIndex];
	if (!k) return { steer: 0, buttons: 0 };
	const sk = clamp(skill, 0, 1);
	const bt = getBotTrack(track);
	// Speed class: plans are made for the default class and scaled (mechanics/speedclass.ts).
	const cls = classTuning(world.rules.speedClass);
	const seed = track.seed | 0;
	const id = k.id;

	if (world.phase === "countdown") {
		// Ticks left after the one this input is used for.
		const left = COUNTDOWN_TICKS - (world.tick + 1 - world.phaseTick);
		// Good starters press inside the perfect window; the rest guess, from
		// a late-ish boost to jumping the gun (stall).
		const good = hash01(seed, id, 0x51) < 0.3 + 0.6 * sk;
		const span = START_PERFECT_MAX - START_PERFECT_MIN + 1;
		const pressAt = good
			? START_PERFECT_MIN - 1 + Math.floor(hash01(seed, id, 0x52) * span)
			: 20 + Math.floor(hash01(seed, id, 0x53) * 60);
		return { steer: 0, buttons: left <= pressAt ? Button.Accel : 0 };
	}

	const n = track.count;
	const sp = track.spacing;
	const L = track.length;
	const at = (s: number): number => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	const hx0 = sin(k.yaw);
	const hz0 = cos(k.yaw);
	const spd = Math.sqrt(k.vx * k.vx + k.vz * k.vz);
	const fwd = k.vx * hx0 + k.vz * hz0;

	// Where to aim laterally: racing line, imprecision, traffic.
	const la = 6 + 0.42 * spd;
	const sT = k.s + la;
	const iT = at(sT);
	// The city alley: committed to it (this lap's coin) and the aim point is
	// still in it, aim along the alley instead, with nothing else in mind.
	const al = trackAlley(track);
	const inAlley = al !== null && alleyMode(track, al, k, sk, la);
	// (A shorter look in the alley: its kinks are tight and its walls close.)
	const sA = k.s + 4 + 0.3 * spd;
	const aimAlley = al !== null && inAlley && inAlleySpan(al, sA, L, 0);
	let half: number;
	let lat: number;
	if (aimAlley) {
		sampleAlley(al, alleyU(al, sA, L), tmp);
		half = ALLEY_WIDTH / 2 - ALLEY_AIM_MARGIN;
		lat = (valueNoise(world.tick / 80, id, seed) - 0.5) * 2 * (1 - sk) * 0.8;
	} else {
		sampleTrack(track, sT, tmp);
		half = tmp.width / 2 - 1.4;
		const edges = openEdges(track);
		if (
			edges &&
			(edgeOpen(edges, track, sT, 1) || edgeOpen(edges, track, sT, -1))
		)
			half -= AIM_EDGE_MARGIN;
		lat = (bt.offset[iT] as number) * (0.7 + 0.3 * sk);
		lat += (valueNoise(world.tick / 80, id, seed) - 0.5) * 2 * (1 - sk) * 2.2;
		lat = botRulesLat(world, track, k, sk, lat, half);
		lat = botItemLat(world, track, k, sk, lat, half);
		lat = botFeatureLat(world, track, k, sk, lat, half, fwd);
	}
	const curZone = bt.zone[at(k.s)] as number;
	// The inside of the bend coming up, if it bends enough to pass on.
	const bend = track.curvature[at(k.s + 15 + spd)] as number;
	const inside =
		bend > INSIDE_CURVATURE ? 1 : bend < -INSIDE_CURVATURE ? -1 : 0;
	let pressured = false;
	for (let j = 0; j < world.karts.length; j++) {
		const o = world.karts[j] as KartState;
		// (Karts on the other road are behind a block of buildings.)
		if (o === k || o.grace > 0 || (o.branch !== 0) !== aimAlley) continue;
		const ds = deltaS(track, k.s, o.s);
		if (ds <= 0) {
			if (ds > -PRESSURE_RANGE) pressured = true;
			// Side by side: hold a line clear of it rather than lean on it.
			const side = k.lateral - o.lateral;
			if (ds > -ALONGSIDE && side < PASS_OFFSET && side > -PASS_OFFSET) {
				const away = o.lateral + (side >= 0 ? PASS_OFFSET : -PASS_OFFSET);
				if (away > -half && away < half) lat = away;
			}
			continue;
		}
		const near = 9 + spd * 0.35;
		const oSpd = Math.sqrt(o.vx * o.vx + o.vz * o.vz);
		if (ds < near) {
			const closing = spd - oSpd;
			if (Math.abs(o.lateral - lat) < 2.6 && closing > -1.5) {
				// Pass with room to spare (karts are 2.2 m wide at the bumpers),
				// on the inside of the coming bend if there's room, else the nearer side.
				const left = o.lateral - PASS_OFFSET;
				const right = o.lateral + PASS_OFFSET;
				const okL = left > -half;
				const okR = right < half;
				if (inside < 0 && okL) lat = left;
				else if (inside > 0 && okR) lat = right;
				else if (okL && (!okR || Math.abs(left - lat) <= Math.abs(right - lat)))
					lat = left;
				else if (okR) lat = right;
			}
		}
	}
	lat = clamp(lat, -half, half);

	// Pure pursuit toward the aim point, measured from the direction of travel.
	const px = tmp.x + tmp.rx * lat;
	const pz = tmp.z + tmp.rz * lat;
	let hx = hx0;
	let hz = hz0;
	if (spd > 4) {
		hx = k.vx / spd;
		hz = k.vz / spd;
	}
	const dx = px - k.x;
	const dz = pz - k.z;
	const ahead = dx * hx + dz * hz;
	const side = dx * -hz + dz * hx; // + = target to the right
	const alpha = atan2(side, ahead);
	const dist = Math.sqrt(dx * dx + dz * dz);
	const omegaD = (2 * Math.max(spd, 3) * sin(alpha)) / Math.max(dist, 3);

	// Drift plan.
	const useZone = (z: number) =>
		z >= 0 && hash01(seed * 131 + z, id, 0x91) < 0.45 + 0.55 * sk;
	const zAhead = bt.zone[at(k.s + 3 + spd * 0.12)] as number;
	let wantDrift = false;
	let startDir = 0;
	if (inAlley) {
		// The alley is too narrow to drift: grip through its kinks.
	} else if (k.drift !== 0) {
		const z = curZone >= 0 ? curZone : zAhead;
		wantDrift = z >= 0 && bt.zoneDir[z] === k.drift;
	} else if (
		zAhead >= 0 &&
		useZone(zAhead) &&
		fwd / cls.speed > DRIFT_MIN_SPEED + 2 &&
		deltaS(track, k.s, bt.zoneEnd[zAhead] as number) > 18 &&
		omegaD * (bt.zoneDir[zAhead] as number) > 0.25
	) {
		wantDrift = true;
		startDir = bt.zoneDir[zAhead] as number;
	}

	let steer: number;
	if (k.drift !== 0) {
		const ramp = classDriftRamp(cls, Math.max(fwd, 1)) * cls.handling;
		const m = driftTurnFor((omegaD * k.drift) / ramp);
		if (m < DRIFT_EXIT_TURN && k.driftCharge > 0.5) wantDrift = false;
		steer = k.drift * clamp(m, -1, 1);
	} else {
		const mr = classYawRate(cls, fwd);
		steer = mr > 0.05 ? omegaD / mr : alpha > 0 ? 1 : -1;
		if (startDir !== 0) steer = startDir * Math.max(0.6, steer * startDir);
	}
	steer += (valueNoise(world.tick / 10, id, seed + 1) - 0.5) * (1 - sk) * 0.35;

	// Speed plan.
	const up = inAlley ? -1 : (bt.nextZone[at(k.s)] as number);
	const plan = useZone(up) ? bt.vDrift : bt.vGrip;
	const sPlan = k.s + 2 + spd * 0.2;
	let vPlan = plan[at(sPlan)] as number;
	if (al !== null && inAlley) {
		// The alley's own plan, braking for it before the fork.
		const va = alleyPlan(al);
		const toFork = deltaS(track, sPlan, al.s0);
		if (toFork > 0) {
			const v0 = va[0] as number;
			vPlan = Math.min(vPlan, Math.sqrt(v0 * v0 + 2 * PLAN_BRAKE * toFork));
		} else if (inAlleySpan(al, sPlan, L, 0))
			vPlan = va[
				Math.min(al.count - 1, Math.round(alleyU(al, sPlan, L) / al.spacing))
			] as number;
	}
	const vt = classPlanSpeed(cls, vPlan, plan === bt.vDrift) * (0.9 + 0.1 * sk);
	// With a kart close behind, a bot may fumble the next corner: it lifts
	// early (coasting, never braking harder), which is where passes happen.
	const rattled =
		pressured &&
		up >= 0 &&
		hash01(seed * 131 + up + 977 * Math.max(0, k.lap), id, 0x5e) <
			NERVES * (1.2 - sk);
	const vGas = rattled ? vt * RATTLED_PACE : vt;
	let buttons = 0;
	if (fwd < vGas) buttons |= Button.Accel;
	else if (fwd > vt + (inAlley ? 1 : 2.5) && k.drift === 0)
		buttons |= Button.Brake;
	// Too hot into a drift: brake in taps short enough to keep it.
	else if (
		fwd > vt + 3.5 &&
		k.drift !== 0 &&
		k.brakeHold < DRIFT_BRAKE_TAP_TICKS
	)
		buttons |= Button.Brake;
	if (wantDrift && k.driftLock === 0) {
		// A new drift needs a fresh press: release for a tick if still held.
		if (k.drift !== 0 || (k.buttons & Button.Drift) === 0)
			buttons |= Button.Drift;
	}

	buttons |= botItemButtons(world, track, k, sk);
	buttons |= botFeatureButtons(world, track, k, sk);
	// Air tricks: start a spin with full lock, hold Drift to chain, else let go.
	const trick = botTrick(world, track, k, sk);
	if (trick !== 0) buttons |= Button.Drift;
	else if (k.trick !== 0) buttons &= ~Button.Drift;
	if (Math.abs(trick) === 2) steer = Math.sign(trick);
	buttons |= botSurgeButtons(world, track, k, sk, Math.abs(bend) < 1 / 90);

	// Unstick: nose far off target at walking pace -> reverse out.
	if (fwd < 2 && Math.abs(alpha) > 1.3) {
		buttons = Button.Brake;
		steer = alpha > 0 ? -1 : 1;
	}

	return { steer: Math.round(clamp(steer, -1, 1) * 127), buttons };
}
