/**
 * Deterministic bot drivers. Per track we precompute (and cache) a racing
 * line, target speeds and drift zones; botInput is then a pure function of
 * (world, track, kart, skill). Noise is a hash of (tick, kart, seed).
 */
import { COUNTDOWN_TICKS } from "./constants.ts";
import { atan2, clamp, cos, hash01, mod, sin, valueNoise } from "./math.ts";
import { deltaS, emptyTrackSample, sampleTrack } from "./track.ts";
import {
	DRIFT_BRAKE_TAP_TICKS,
	DRIFT_FULL_SPEED,
	DRIFT_MIN_SPEED,
	driftTurnFor,
	driftYawRate,
	GRIP_DROP,
	GRIP_LAT,
	maxYawRate,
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
/** Slipstream: tuck in while more than TUCK_GAP m behind and closing slower than TUCK_CLOSING m/s. */
const TUCK_GAP = 4;
const TUCK_CLOSING = 2.5;
/** m/s over the planned speed a tucked-in bot keeps accelerating to. */
const TUCK_OVERSPEED = 2;
/** Lateral offset (m) from a kart being passed. */
const PASS_OFFSET = 3.2;
/** Drift arc (driftTurn) bots plan corners for, leaving room to tighten. */
const PLAN_DRIFT_TURN = 0.8;
/** Bots end a charged drift once the line needs a driftTurn below this (-2: the line runs straight). */
const DRIFT_EXIT_TURN = -2;
/** Bots drift a corner only if its drift speed is at least this fraction of its grip speed. */
const DRIFT_WORTH = 0.75;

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
	const lim = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		cx[i] = P[i * 3] as number;
		cz[i] = P[i * 3 + 2] as number;
		const x = R[i * 3] as number;
		const z = R[i * 3 + 2] as number;
		const l = Math.sqrt(x * x + z * z) || 1;
		rx[i] = x / l;
		rz[i] = z / l;
		lim[i] = (track.width[i] as number) / 2 - LINE_MARGIN;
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
				const L = lim[i] as number;
				const o = (off[i] as number) + 0.6 * (want - (off[i] as number));
				off[i] = o > L ? L : Math.max(o, -L);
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

	// Where to aim laterally: racing line, imprecision, traffic, slipstream.
	const la = 6 + 0.42 * spd;
	const sT = k.s + la;
	const iT = at(sT);
	sampleTrack(track, sT, tmp);
	const half = tmp.width / 2 - 1.4;
	let lat = (bt.offset[iT] as number) * (0.7 + 0.3 * sk);
	lat += (valueNoise(world.tick / 80, id, seed) - 0.5) * 2 * (1 - sk) * 2.2;
	const curZone = bt.zone[at(k.s)] as number;
	let traffic = false;
	// Slipstreamers tuck in behind a kart and pull out once the slingshot fires.
	const drafter = hash01(seed, id, 0x77) < 0.5 + 0.5 * sk;
	let tucked = false;
	for (let j = 0; j < world.karts.length; j++) {
		const o = world.karts[j] as KartState;
		if (o === k || o.grace > 0) continue;
		const ds = deltaS(track, k.s, o.s);
		if (ds <= 0) continue;
		const near = 9 + spd * 0.35;
		const oSpd = Math.sqrt(o.vx * o.vx + o.vz * o.vz);
		if (ds < near) {
			const closing = spd - oSpd;
			if (
				drafter &&
				curZone < 0 &&
				k.boost === 0 &&
				ds > TUCK_GAP &&
				closing < TUCK_CLOSING &&
				Math.abs(o.lateral - k.lateral) < 3
			) {
				lat = o.lateral;
				traffic = true;
				tucked = true;
			} else if (Math.abs(o.lateral - lat) < 2.6 && closing > -1.5) {
				// Pass with room to spare (karts are 2.2 m wide at the bumpers).
				const left = o.lateral - PASS_OFFSET;
				const right = o.lateral + PASS_OFFSET;
				const okL = left > -half;
				const okR = right < half;
				if (okL && (!okR || Math.abs(left - lat) <= Math.abs(right - lat)))
					lat = left;
				else if (okR) lat = right;
				traffic = true;
			}
		} else if (
			!traffic &&
			ds < 28 &&
			curZone < 0 &&
			Math.abs(o.lateral - k.lateral) < 5 &&
			drafter
		) {
			lat = o.lateral;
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
	if (k.drift !== 0) {
		const z = curZone >= 0 ? curZone : zAhead;
		wantDrift = z >= 0 && bt.zoneDir[z] === k.drift;
	} else if (
		zAhead >= 0 &&
		useZone(zAhead) &&
		fwd > DRIFT_MIN_SPEED + 2 &&
		deltaS(track, k.s, bt.zoneEnd[zAhead] as number) > 18 &&
		omegaD * (bt.zoneDir[zAhead] as number) > 0.25
	) {
		wantDrift = true;
		startDir = bt.zoneDir[zAhead] as number;
	}

	let steer: number;
	if (k.drift !== 0) {
		const ramp = Math.min(1, Math.max(fwd, 1) / DRIFT_FULL_SPEED);
		const m = driftTurnFor((omegaD * k.drift) / ramp);
		if (m < DRIFT_EXIT_TURN && k.driftCharge > 0.5) wantDrift = false;
		steer = k.drift * clamp(m, -1, 1);
	} else {
		const mr = maxYawRate(fwd);
		steer = mr > 0.05 ? omegaD / mr : alpha > 0 ? 1 : -1;
		if (startDir !== 0) steer = startDir * Math.max(0.6, steer * startDir);
	}
	steer += (valueNoise(world.tick / 10, id, seed + 1) - 0.5) * (1 - sk) * 0.35;

	// Speed plan.
	const up = bt.nextZone[at(k.s)] as number;
	const plan = useZone(up) ? bt.vDrift : bt.vGrip;
	const vt = (plan[at(k.s + 2 + spd * 0.2)] as number) * (0.9 + 0.1 * sk);
	let buttons = 0;
	// Tucked in, stay on the power to use the slipstream's extra top speed.
	if (fwd < vt + (tucked ? TUCK_OVERSPEED : 0)) buttons |= Button.Accel;
	else if (fwd > vt + 2.5 && k.drift === 0) buttons |= Button.Brake;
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

	// Unstick: nose far off target at walking pace -> reverse out.
	if (fwd < 2 && Math.abs(alpha) > 1.3) {
		buttons = Button.Brake;
		steer = alpha > 0 ? -1 : 1;
	}

	return { steer: Math.round(clamp(steer, -1, 1) * 127), buttons };
}
