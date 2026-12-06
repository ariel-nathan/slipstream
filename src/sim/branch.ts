/**
 * The city alley: a narrow second road that forks off the main loop on the
 * inside of a street corner, cuts through the block on a diagonal and
 * rejoins the cross street after the corner. Risky (half the width, walls
 * close, two kinks) and a little shorter: the doc's "narrow alley fork"
 * (docs/map-concepts.md).
 *
 * The sim treats it as a second path between two main-track arc lengths,
 * s0 and s0 + span. A kart in it has KartState.branch = 1 and its `s` is the
 * main-track arc length the alley maps to: every alley sample carries one
 * (sMap), equal to the main road's own where the two roads overlap at the
 * mouths and spread evenly in between. So laps, gates, places and progress
 * work unchanged, and the only thing the alley can gain is its designed
 * saving (span minus its length), which it pays for in corners and width.
 * World.ts decides which road a kart is on (world.ts constrain): it moves
 * onto the alley only past the main road's wall where the alley's road is,
 * and back once it is past the alley's walls inside the main road.
 *
 * Pure function of the track (cached per Track), like the open edges.
 * Only the `streets` layout has an alley, and not every street track finds
 * a corner that fits one.
 */
import { podSpots } from "./items.ts";
import { atan2, cos, hashInt, mod, sin } from "./math.ts";
import { emptyTrackSample, projectInto, sampleTrack } from "./track.ts";
import type { Track, TrackProjection, TrackSample } from "./types.ts";

/** Road width of the alley, wall to wall (m). */
export const ALLEY_WIDTH = 7;
/** Straight run (m) along the main road's inner side at each mouth. */
const MERGE = 12;
/** Radius (m) of the two kinks where the alley turns off and back on. */
const KINK_R = 24;
/** Least gap (m) between the alley's and the main road's walls past the mouths. */
const ISLAND = 4;
/** Longest straight (m) the alley may follow before / after its corner. */
const LEAD_MAX = 50;
/** Shortest straight (m) a mouth needs: the merge run plus a little. */
const LEAD_MIN = MERGE + 2;
/** Curvature (1/m) below which the main road counts as straight. */
const CALM_K = 1 / 160;

export interface Alley {
	/** Main-track arc length of the fork (alley u = 0). */
	s0: number;
	/** Main-track arc length bypassed: the alley rejoins at s0 + span (mod length). */
	span: number;
	/** The alley's side of the main road: +1 right, -1 left (the corner's inside). */
	side: number;
	/** Alley centreline length (m) and samples (count - 1 segments, open ends). */
	length: number;
	count: number;
	spacing: number;
	position: Float64Array;
	tangent: Float64Array;
	normal: Float64Array;
	right: Float64Array;
	width: number;
	/** Main-track arc length (unwrapped, s0..s0 + span) of each sample, increasing. */
	sMap: Float64Array;
}

/** Where a point is relative to the alley (see projectAlley). */
export interface AlleyProjection {
	/** Arc length along the alley, [0, length]. */
	u: number;
	lateral: number;
	height: number;
	/** Past one of the alley's open ends (into the main road). */
	beyond: boolean;
}

const cache = new WeakMap<Track, Alley | null>();

/** The track's alley, or null (only city streets have one). */
export function trackAlley(track: Track): Alley | null {
	if (cache.has(track)) return cache.get(track) ?? null;
	const a = track.theme.layout === "streets" ? buildAlley(track) : null;
	cache.set(track, a);
	return a;
}

/** Main-track arc length (wrapped) a kart at alley arc length u counts as. */
export function alleyS(a: Alley, u: number, trackLength: number): number {
	return mod(mapAt(a.sMap, a.spacing, u), trackLength);
}

/** Alley arc length whose mapped main-track arc length is s (clamped to the alley). */
export function alleyU(a: Alley, s: number, trackLength: number): number {
	const m = a.sMap;
	const last = a.count - 1;
	let su = a.s0 + mod(s - a.s0, trackLength);
	// Just before the fork wraps to the far end of the lap: clamp to the start.
	if (su > (m[last] as number) + trackLength / 2) su -= trackLength;
	if (su <= (m[0] as number)) return 0;
	if (su >= (m[last] as number)) return a.length;
	let lo = 0;
	let hi = last;
	while (hi - lo > 1) {
		const mid = (lo + hi) >> 1;
		if ((m[mid] as number) <= su) lo = mid;
		else hi = mid;
	}
	const ma = m[lo] as number;
	const mb = m[lo + 1] as number;
	return (lo + (mb > ma ? (su - ma) / (mb - ma) : 0)) * a.spacing;
}

/** Is main-track arc length s within the alley's stretch (widened by `margin` m)? */
export function inAlleySpan(
	a: Alley,
	s: number,
	trackLength: number,
	margin: number,
): boolean {
	return mod(s - a.s0 + margin, trackLength) <= a.span + 2 * margin;
}

/** The alley's frame at arc length u (clamped), as a TrackSample. */
export function sampleAlley(
	a: Alley,
	u: number,
	out: TrackSample,
): TrackSample {
	const f = Math.max(0, Math.min(a.count - 1.000001, u / a.spacing));
	const i = Math.floor(f);
	const t = f - i;
	const lerp = (arr: Float64Array, k: number) =>
		(arr[i * 3 + k] as number) +
		((arr[i * 3 + 3 + k] as number) - (arr[i * 3 + k] as number)) * t;
	out.x = lerp(a.position, 0);
	out.y = lerp(a.position, 1);
	out.z = lerp(a.position, 2);
	out.tx = lerp(a.tangent, 0);
	out.ty = lerp(a.tangent, 1);
	out.tz = lerp(a.tangent, 2);
	out.nx = lerp(a.normal, 0);
	out.ny = lerp(a.normal, 1);
	out.nz = lerp(a.normal, 2);
	out.rx = lerp(a.right, 0);
	out.ry = lerp(a.right, 1);
	out.rz = lerp(a.right, 2);
	out.width = a.width;
	return out;
}

const projS = emptyTrackSample();

/** Project a world point onto the alley (allocation-free; the alley is short, so a full scan). */
export function projectAlley(
	a: Alley,
	x: number,
	y: number,
	z: number,
	out: AlleyProjection,
): AlleyProjection {
	const P = a.position;
	const n = a.count;
	let best = 0;
	let bestD = Number.POSITIVE_INFINITY;
	for (let k = 0; k < n; k++) {
		const ex = x - (P[k * 3] as number);
		const ey = y - (P[k * 3 + 1] as number);
		const ez = z - (P[k * 3 + 2] as number);
		const d = ex * ex + ey * ey + ez * ez;
		if (d < bestD) {
			bestD = d;
			best = k;
		}
	}
	const T = a.tangent;
	const o = best * 3;
	const along =
		(x - (P[o] as number)) * (T[o] as number) +
		(y - (P[o + 1] as number)) * (T[o + 1] as number) +
		(z - (P[o + 2] as number)) * (T[o + 2] as number);
	let u: number;
	let beyond = false;
	if (best === 0 && along < 0) {
		u = 0;
		beyond = along < -0.5;
	} else if (best === n - 1 && along > 0) {
		u = a.length;
		beyond = along > 0.5;
	} else {
		const i0 = along >= 0 ? best : best - 1;
		const i1 = i0 + 1;
		const sx = (P[i1 * 3] as number) - (P[i0 * 3] as number);
		const sy = (P[i1 * 3 + 1] as number) - (P[i0 * 3 + 1] as number);
		const sz = (P[i1 * 3 + 2] as number) - (P[i0 * 3 + 2] as number);
		const sl = sx * sx + sy * sy + sz * sz;
		const fx = x - (P[i0 * 3] as number);
		const fy = y - (P[i0 * 3 + 1] as number);
		const fz = z - (P[i0 * 3 + 2] as number);
		const t = sl > 0 ? (fx * sx + fy * sy + fz * sz) / sl : 0;
		u = (i0 + Math.max(0, Math.min(1, t))) * a.spacing;
	}
	const S = sampleAlley(a, u, projS);
	const qx = x - S.x;
	const qy = y - S.y;
	const qz = z - S.z;
	out.u = u;
	out.lateral = qx * S.rx + qy * S.ry + qz * S.rz;
	out.height = qx * S.nx + qy * S.ny + qz * S.nz;
	out.beyond = beyond;
	return out;
}

function mapAt(m: Float64Array, spacing: number, u: number): number {
	const last = m.length - 1;
	const f = Math.max(0, Math.min(last, u / spacing));
	const i = Math.min(last - 1, Math.floor(f));
	const t = f - i;
	return (m[i] as number) + ((m[i + 1] as number) - (m[i] as number)) * t;
}

/* ------------------------------------------------------------------------ */
/* Building                                                                  */

interface Corner {
	/** Sample range (unwrapped, a <= b) and apex sample. */
	a: number;
	b: number;
	peak: number;
	angle: number;
	dir: number;
}

/** Single street corners (about 70 to 110 degrees of one-way turning). */
function streetCorners(track: Track): Corner[] {
	const n = track.count;
	const sp = track.spacing;
	const k = track.curvature;
	let origin = 0;
	for (let i = 1; i < n; i++)
		if (Math.abs(k[i] as number) < Math.abs(k[origin] as number)) origin = i;
	const out: Corner[] = [];
	let cur: Corner | null = null;
	const ON = 1 / 110;
	for (let q = 0; q <= n; q++) {
		const i = (origin + q) % n;
		const v = q < n ? (k[i] as number) : 0;
		const dir = v > ON ? 1 : v < -ON ? -1 : 0;
		if (cur && dir !== cur.dir) {
			out.push(cur);
			cur = null;
		}
		if (!cur && dir !== 0)
			cur = { a: origin + q, b: origin + q, peak: origin + q, angle: 0, dir };
		if (cur) {
			cur.b = origin + q;
			cur.angle += Math.abs(v) * sp;
			if (Math.abs(v) > Math.abs(k[cur.peak % n] as number))
				cur.peak = origin + q;
		}
	}
	return out.filter((c) => c.angle > 1.2 && c.angle < 1.95);
}

function buildAlley(track: Track): Alley | null {
	const corners = streetCorners(track);
	if (corners.length === 0) return null;
	const n = track.count;
	const sp = track.spacing;
	const K = track.curvature;
	// Straight road (m) running back from sample i (dir -1) or on from it (+1).
	const straight = (i: number, dir: number) => {
		let q = 0;
		while (q * sp < LEAD_MAX + 4) {
			const j = (((i + dir * (q + 1)) % n) + n) % n;
			if (Math.abs(K[j] as number) > CALM_K) break;
			q++;
		}
		return q * sp;
	};
	const off = hashInt(track.seed, 0xa11e) % corners.length;
	for (let q = 0; q < corners.length; q++) {
		const c = corners[(q + off) % corners.length] as Corner;
		// The corner's own turning, then as much straight as there is (the fork
		// and join must sit on straights), longest first.
		let before = c.a;
		while (Math.abs(K[(((before - 1) % n) + n) % n] as number) > CALM_K)
			before--;
		let after = c.b;
		while (Math.abs(K[(after + 1) % n] as number) > CALM_K) after++;
		const cb = Math.min(LEAD_MAX, straight(before, -1) - 3);
		const ca = Math.min(LEAD_MAX, straight(after, 1) - 3);
		for (let x = cb; x >= LEAD_MIN; x -= 6)
			for (let y = ca; y >= LEAD_MIN; y -= 6) {
				const lin = (c.peak - before) * sp + x;
				const lout = (after - c.peak) * sp + y;
				const a = tryAlley(track, c, lin, lout);
				if (a) return a;
			}
	}
	return null;
}

const S = emptyTrackSample();
const proj: TrackProjection = { s: 0, lateral: 0, height: 0 };

function tryAlley(
	track: Track,
	c: Corner,
	lin: number,
	lout: number,
): Alley | null {
	const n = track.count;
	const sp = track.spacing;
	const L = track.length;
	const K = track.curvature;
	const sPeak = c.peak * sp;
	const s0 = sPeak - lin;
	const s1 = sPeak + lout;
	const span = s1 - s0;
	const idx = (s: number) => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	// Straight road from before the fork to the corner, and after it to the join.
	const calm = (from: number, to: number) => {
		for (let s = from; s <= to; s += sp)
			if (Math.abs(K[idx(s)] as number) > CALM_K) return false;
		return true;
	};
	if (c.a * sp < s0 + MERGE + 4 || c.b * sp > s1 - MERGE - 4) return null;
	if (!calm(s0 - 2, s0 + MERGE + 2) || !calm(s1 - MERGE - 2, s1 + 2))
		return null;
	// Away from the start, the jumps (bridges too) and the item rows.
	const rel = (s: number) => mod(s + L / 2, L) - L / 2;
	for (let s = s0 - 10; s <= s1 + 10; s += 4)
		if (rel(s) > -60 && rel(s) < 45) return null;
	const overlap = (a: number, b: number, margin: number) =>
		mod(a - (s0 - margin), L) < span + 2 * margin ||
		mod(s0 - margin - a, L) < b - a;
	for (const j of track.jumps)
		if (overlap(j.s - j.run - 8, j.s + (j.ramp ? 30 : j.run), 4)) return null;
	for (const p of podSpots(track)) if (overlap(p.s, p.s, 14)) return null;

	// Centreline: along the main road's inner side, a kink in, the diagonal
	// across the block, a kink out, along the cross street's inner side.
	const side = c.dir;
	const hwA = ALLEY_WIDTH / 2;
	const inner = (s: number) => {
		sampleTrack(track, s, S);
		const lat = side * (S.width / 2 - hwA);
		return [S.x + S.rx * lat, S.z + S.rz * lat] as const;
	};
	const pts = [inner(s0), inner(s0 + MERGE), inner(s1 - MERGE), inner(s1)];
	const planar = openFillet(pts, KINK_R);
	if (!planar) return null;
	const { xs, zs } = planar;
	// Resample every ~1 m.
	const m = xs.length;
	const cum = new Float64Array(m);
	for (let i = 1; i < m; i++)
		cum[i] =
			(cum[i - 1] as number) +
			hyp(
				(xs[i] as number) - (xs[i - 1] as number),
				(zs[i] as number) - (zs[i - 1] as number),
			);
	const len2 = cum[m - 1] as number;
	const segs = Math.max(8, Math.round(len2));
	const count = segs + 1;
	const px = new Float64Array(count);
	const pz = new Float64Array(count);
	let j = 0;
	for (let i = 0; i < count; i++) {
		const s = (len2 * i) / segs;
		while (j < m - 2 && (cum[j + 1] as number) < s) j++;
		const a = cum[j] as number;
		const b = cum[j + 1] as number;
		const t = b > a ? Math.min(1, (s - a) / (b - a)) : 0;
		px[i] = (xs[j] as number) + ((xs[j + 1] as number) - (xs[j] as number)) * t;
		pz[i] = (zs[j] as number) + ((zs[j + 1] as number) - (zs[j] as number)) * t;
	}

	// Main-road projection of each sample; where the alley still lies within
	// the main road (the mouths) it shares the main road's arc length.
	const mainS = new Float64Array(count);
	const mainLat = new Float64Array(count);
	const mainHw = new Float64Array(count);
	let hint = s0;
	for (let i = 0; i < count; i++) {
		sampleTrack(track, hint, S);
		projectInto(track, px[i] as number, S.y, pz[i] as number, hint, proj);
		hint = proj.s;
		mainS[i] = s0 + mod(proj.s - s0 + 20, L) - 20;
		mainLat[i] = proj.lateral;
		sampleTrack(track, proj.s, S);
		mainHw[i] = S.width / 2;
	}
	const inMain = (i: number) =>
		Math.abs(mainLat[i] as number) < (mainHw[i] as number) - 0.2;
	let ia = 0;
	while (ia + 1 < count && inMain(ia + 1)) ia++;
	let ib = count - 1;
	while (ib - 1 > 0 && inMain(ib - 1)) ib--;
	if (ia < 3 || ib > count - 4 || ib - ia < 10) return null;
	// Past the mouths the alley is its own road: an island of buildings
	// between it and the main road, and nowhere near any other street.
	const P = track.position;
	const W = track.width;
	for (let i = ia; i <= ib; i++) {
		const x = px[i] as number;
		const z = pz[i] as number;
		const mouth = Math.min(i - ia, ib - i) * (len2 / segs) < 26;
		for (let k = 0; k < n; k++) {
			const ds = mod(k * sp - s0 + 30, L);
			const near = ds < span + 60;
			const need = (W[k] as number) / 2 + hwA + (near ? ISLAND : 14);
			if (near && mouth) continue;
			const dx = x - (P[k * 3] as number);
			const dz = z - (P[k * 3 + 2] as number);
			if (dx * dx + dz * dz < need * need) return null;
		}
	}
	const canal = track.canal;
	if (canal)
		for (let i = 0; i < count; i++) {
			const wx = (px[i] as number) - canal.x;
			const wz = (pz[i] as number) - canal.z;
			const t = Math.max(
				canal.t0,
				Math.min(canal.t1, wx * canal.dx + wz * canal.dz),
			);
			const ex = wx - canal.dx * t;
			const ez = wz - canal.dz * t;
			if (hyp(ex, ez) < canal.half + hwA + 4) return null;
		}

	// Progress map: the main road's own at the mouths, even in between.
	const sMap = new Float64Array(count);
	for (let i = 0; i <= ia; i++) sMap[i] = mainS[i] as number;
	for (let i = ib; i < count; i++) sMap[i] = mainS[i] as number;
	const ma = mainS[ia] as number;
	const mb = mainS[ib] as number;
	for (let i = ia + 1; i < ib; i++)
		sMap[i] = ma + ((mb - ma) * (i - ia)) / (ib - ia);
	for (let i = 1; i < count; i++)
		if ((sMap[i] as number) <= (sMap[i - 1] as number)) return null;
	// Only ever a shortcut, and a modest one.
	const saving = span - len2;
	if (saving < 6 || saving > 30) return null;

	// Height and frames: the main road's surface at the mouths, its height at
	// the mapped arc length (no banking) in between, blended over 10 m.
	const position = new Float64Array(count * 3);
	const normal = new Float64Array(count * 3);
	const tangent = new Float64Array(count * 3);
	const right = new Float64Array(count * 3);
	const step = len2 / segs;
	for (let i = 0; i < count; i++) {
		const d = Math.min(Math.max(0, ia - i), Math.max(0, i - ib)) * step;
		const into = Math.min(Math.max(0, i - ia), Math.max(0, ib - i)) * step;
		const w = d > 0 || i <= ia || i >= ib ? 1 : Math.max(0, 1 - into / 10);
		sampleTrack(track, mod(sMap[i] as number, L), S);
		const bank = S.ry * (mainLat[i] as number) * w;
		position[i * 3] = px[i] as number;
		position[i * 3 + 1] = S.y + bank;
		position[i * 3 + 2] = pz[i] as number;
		normal[i * 3] = S.nx * w;
		normal[i * 3 + 1] = S.ny * w + (1 - w);
		normal[i * 3 + 2] = S.nz * w;
	}
	for (let i = 0; i < count; i++) {
		const a = Math.max(0, i - 1);
		const b = Math.min(count - 1, i + 1);
		let tx = (position[b * 3] as number) - (position[a * 3] as number);
		let ty = (position[b * 3 + 1] as number) - (position[a * 3 + 1] as number);
		let tz = (position[b * 3 + 2] as number) - (position[a * 3 + 2] as number);
		const tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
		tx /= tl;
		ty /= tl;
		tz /= tl;
		let nx = normal[i * 3] as number;
		let ny = normal[i * 3 + 1] as number;
		let nz = normal[i * 3 + 2] as number;
		const dn = nx * tx + ny * ty + nz * tz;
		nx -= dn * tx;
		ny -= dn * ty;
		nz -= dn * tz;
		const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
		nx /= nl;
		ny /= nl;
		nz /= nl;
		tangent.set([tx, ty, tz], i * 3);
		normal.set([nx, ny, nz], i * 3);
		// right = tangent x normal
		right.set([ty * nz - tz * ny, tz * nx - tx * nz, tx * ny - ty * nx], i * 3);
	}
	// (Arc length u is planar: the street grades stretch it by well under 1%.)
	return {
		s0: mod(sMap[0] as number, L),
		span: (sMap[count - 1] as number) - (sMap[0] as number),
		side,
		length: len2,
		count,
		spacing: step,
		position,
		tangent,
		normal,
		right,
		width: ALLEY_WIDTH,
		sMap: sMap.map((v) => v - (sMap[0] as number) + mod(sMap[0] as number, L)),
	};
}

/**
 * Open polyline through `pts` with a circular fillet of radius up to `r` at
 * each inner point, sampled every ~0.25 m. Null if a fillet has no room.
 */
function openFillet(
	pts: readonly (readonly [number, number])[],
	r: number,
): { xs: number[]; zs: number[] } | null {
	const xs: number[] = [];
	const zs: number[] = [];
	const STEP = 0.25;
	const line = (ax: number, az: number, bx: number, bz: number) => {
		const l = hyp(bx - ax, bz - az);
		const k = Math.max(1, Math.ceil(l / STEP));
		for (let q = 0; q < k; q++) {
			xs.push(ax + ((bx - ax) * q) / k);
			zs.push(az + ((bz - az) * q) / k);
		}
	};
	let cx = (pts[0] as readonly [number, number])[0];
	let cz = (pts[0] as readonly [number, number])[1];
	for (let i = 1; i < pts.length - 1; i++) {
		const [ax, az] = pts[i - 1] as readonly [number, number];
		const [bx, bz] = pts[i] as readonly [number, number];
		const [ex, ez] = pts[i + 1] as readonly [number, number];
		const l1 = hyp(bx - ax, bz - az);
		const l2 = hyp(ex - bx, ez - bz);
		const ux = (bx - ax) / l1;
		const uz = (bz - az) / l1;
		const wx = (ex - bx) / l2;
		const wz = (ez - bz) / l2;
		const cross = ux * wz - uz * wx;
		const dot = ux * wx + uz * wz;
		const th = atan2(cross, dot);
		const at = Math.abs(th);
		const tanHalf = sin(at / 2) / cos(at / 2);
		// Each fillet may use up to 0.9 of its own legs (half of a shared one).
		const room = Math.min(
			i === 1 ? l1 * 0.9 : l1 * 0.45,
			i === pts.length - 2 ? l2 * 0.9 : l2 * 0.45,
		);
		const rr = Math.min(r, room / Math.max(tanHalf, 1e-6));
		if (rr < r * 0.6) return null;
		const d = rr * tanHalf;
		const sx = bx - ux * d;
		const sz = bz - uz * d;
		line(cx, cz, sx, sz);
		// Centre toward the turn.
		const sg = th >= 0 ? 1 : -1;
		const ox = sx - uz * sg * rr;
		const oz = sz + ux * sg * rr;
		const steps = Math.max(1, Math.ceil((at * rr) / STEP));
		const vx = sx - ox;
		const vz = sz - oz;
		for (let k = 0; k < steps; k++) {
			const phi = (th * k) / steps;
			const c = cos(phi);
			const s = sin(phi);
			xs.push(ox + vx * c - vz * s);
			zs.push(oz + vx * s + vz * c);
		}
		cx = bx + wx * d;
		cz = bz + wz * d;
	}
	const [lx, lz] = pts[pts.length - 1] as readonly [number, number];
	line(cx, cz, lx, lz);
	xs.push(lx);
	zs.push(lz);
	return { xs, zs };
}

function hyp(x: number, z: number): number {
	return Math.sqrt(x * x + z * z);
}
