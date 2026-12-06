// Street furniture that follows the sim's city geometry, plus the corner
// warning chevrons (built with the world, one merged mesh per material):
//
// - the alley (sim branch.ts): a cobbled lane between low stone walls,
//   starting where it leaves the main road (the barrier opens there,
//   trackmesh.ts);
// - the canal (track.canal): stone quays with a pale coping, and each
//   humpback bridge's spandrel walls with an arch over the water;
// - tram lines (Feature.Tram): rails set in a concrete strip across the road
//   and on a raised bed out to a stop on each side, sleepers, buffers, a
//   platform with a shelter, and striped posts at the barrier gap;
// - chevron boards on the outside barrier into every tight city corner, and
//   glowing chevrons floating off the open (unrailed) edge into skyway
//   corners.
//
// Look (original): warm grey cobbles with dark joints; sandstone walls and
// quays; the tram stop a white platform under a blue canopy; chevrons are
// yellow on an ink board (city) or bare red-orange light (skyway).
import {
	Fn,
	floor,
	fract,
	fwidth,
	hash,
	min,
	mix,
	mrt,
	positionWorld,
	smoothstep,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import {
	type AlleyProjection,
	edgeOpen,
	emptyTrackSample,
	Feature,
	openEdges,
	projectAlley,
	sampleTrack,
	type TrackSample,
	trackFeatures,
} from "../../sim/index.ts";
import { mod } from "../../sim/math.ts";
import { GeoBuilder } from "./geom.ts";
import { CelMaterial } from "./materials.ts";
import type { ColorName } from "./palette.ts";
import { CANAL_DEPTH } from "./terrain.ts";
import type { TrackInfo } from "./trackinfo.ts";
import { TRAM_GAP_PAD } from "./trackmesh.ts";

export interface CityMeshes {
	group: THREE.Group;
	dispose(): void;
}

/** Alley walls: height above the lane and thickness (m). */
const WALL_H = 1.0;
const WALL_T = 0.45;
/** Main-road barrier height and thickness (trackmesh.ts). */
const BARRIER_H = 0.75;
const BARRIER_T = 0.32;
/** Tram line: rail gauge, bed half width, stop platform width / length (m). */
const GAUGE = 1.44;
const BED_HALF = 2.2;
const PLATFORM_W = 1.8;
const PLATFORM_L = 12;
/** City corners tighter than this radius (m) get chevron boards. */
const TIGHT_R = 24;
/** Skyway corners with an open outside edge tighter than this (m) get chevrons. */
const OPEN_R = 55;
/** Chevrons: start this far before the corner, this far apart, at most this many. */
const CHEV_LEAD = 12;
const CHEV_STEP = 5;
const CHEV_MAX = 5;

let cobbleMat: CelMaterial | null = null;
let glowMat: THREE.MeshBasicNodeMaterial | null = null;

/** Cobbles in world space: staggered rows of stones, mortar joints, fading to an average far off. */
function getCobbleMat(): CelMaterial {
	if (cobbleMat) return cobbleMat;
	const m = new CelMaterial();
	m.name = "cobble";
	m.colorNode = Fn(() => {
		const p = positionWorld.xz.mul(2.4);
		const row = floor(p.y);
		const q = vec2(p.x.add(row.mul(0.5)), p.y);
		const cell = floor(q);
		const f = fract(q);
		const e = min(min(f.x, f.y), min(f.x.oneMinus(), f.y.oneMinus()));
		const w = fwidth(q.x).max(fwidth(q.y));
		const joint = smoothstep(w.add(0.03), w.add(0.11), e);
		const tone = hash(cell.x.mul(7.13).add(cell.y.mul(131.7)))
			.mul(0.2)
			.add(0.8);
		const stone = vec3(0.6, 0.55, 0.5).mul(tone);
		const grout = vec3(0.3, 0.28, 0.27);
		const far = smoothstep(0.3, 0.7, w);
		return vec4(mix(mix(grout, stone, joint), vec3(0.5, 0.46, 0.42), far), 1);
	})();
	cobbleMat = m;
	return m;
}

/** Unlit red-orange that blooms (skyway chevrons). */
function getGlowMat(): THREE.MeshBasicNodeMaterial {
	if (glowMat) return glowMat;
	const m = new THREE.MeshBasicNodeMaterial({ fog: true });
	m.name = "chevron-glow";
	const c = vec3(1.0, 0.22, 0.04);
	m.colorNode = vec4(c.mul(1.6), 1);
	m.mrtNode = mrt({ emissive: vec4(c.mul(2.2), 1) });
	glowMat = m;
	return m;
}

const S = emptyTrackSample();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();

/** Point at (lat, up) in a sampled frame. */
function at(
	F: TrackSample,
	lat: number,
	up: number,
	out: THREE.Vector3,
	along = 0,
): THREE.Vector3 {
	return out.set(
		F.x + F.rx * lat + F.nx * up + F.tx * along,
		F.y + F.ry * lat + F.ny * up + F.ty * along,
		F.z + F.rz * lat + F.nz * up + F.tz * along,
	);
}

/** Matrix of a frame: x right, y up, z along, at (lat, up, along). */
function basis(
	F: TrackSample,
	lat: number,
	up: number,
	along: number,
	out: THREE.Matrix4,
): THREE.Matrix4 {
	_x.set(F.rx, F.ry, F.rz);
	_y.set(F.nx, F.ny, F.nz);
	_z.crossVectors(_x, _y);
	// Keep z along the travel direction (x right, y up is left-handed otherwise).
	if (_z.x * F.tx + _z.y * F.ty + _z.z * F.tz < 0) _x.negate();
	_z.set(F.tx, F.ty, F.tz);
	out.makeBasis(_x, _y, _z);
	at(F, lat, up, _a, along);
	out.setPosition(_a);
	return out;
}

/** Copy the alley's frame at sample k into a TrackSample. */
function alleyFrame(
	P: Float64Array,
	T: Float64Array,
	N: Float64Array,
	R: Float64Array,
	k: number,
	out: TrackSample,
): TrackSample {
	out.x = P[k * 3] as number;
	out.y = P[k * 3 + 1] as number;
	out.z = P[k * 3 + 2] as number;
	out.tx = T[k * 3] as number;
	out.ty = T[k * 3 + 1] as number;
	out.tz = T[k * 3 + 2] as number;
	out.nx = N[k * 3] as number;
	out.ny = N[k * 3 + 1] as number;
	out.nz = N[k * 3 + 2] as number;
	out.rx = R[k * 3] as number;
	out.ry = R[k * 3 + 1] as number;
	out.rz = R[k * 3 + 2] as number;
	return out;
}

/**
 * Builds the city dressing and chevrons in steps; null when the track has
 * none of it (not a city, no open skyway corners).
 */
export function* buildCityMeshes(
	info: TrackInfo,
	world: THREE.Material,
	heightAt: (x: number, z: number) => number,
): Generator<void, CityMeshes | null, void> {
	const t = info.track;
	const L = t.length;
	const city = t.theme.layout === "streets";
	const edges = openEdges(t);
	const stone = new GeoBuilder();
	const cobble = new GeoBuilder();
	const glow = new GeoBuilder();

	/** Lateral offset from the main road at (x, z) and its half width, or null far off. */
	const mainAt = (x: number, z: number) => {
		const nr = info.nearest(x, z, 30, false);
		if (!nr) return null;
		const i = nr.i;
		const lat =
			(x - info.px(i)) * (t.right[i * 3] as number) +
			(z - info.pz(i)) * (t.right[i * 3 + 2] as number);
		return { lat, hw: info.halfWidth(i) };
	};

	// ---- Alley: cobbled lane and walls.
	const al = info.alley;
	if (al) {
		const hw = al.width / 2;
		const side = al.side;
		const F0 = emptyTrackSample();
		const F1 = emptyTrackSample();
		const COLS = 4;
		/** Lane edge laterals per sample (near edge clipped to the main road); NaN = on the main road. */
		const lo = new Float64Array(al.count);
		for (let k = 0; k < al.count; k++) {
			alleyFrame(al.position, al.tangent, al.normal, al.right, k, F0);
			at(F0, side * hw, 0, _a);
			const far = mainAt(_a.x, _a.z);
			if (far && side * far.lat <= far.hw + 0.05) {
				lo[k] = Number.NaN;
				continue;
			}
			at(F0, -side * hw, 0, _a);
			const near = mainAt(_a.x, _a.z);
			let l0 = -side * hw;
			if (near && side * near.lat < near.hw) l0 += side * near.hw - near.lat;
			lo[k] = l0;
		}
		for (let k = 1; k < al.count; k++) {
			const l0 = lo[k - 1] as number;
			const l1 = lo[k] as number;
			if (Number.isNaN(l0) || Number.isNaN(l1)) continue;
			alleyFrame(al.position, al.tangent, al.normal, al.right, k - 1, F0);
			alleyFrame(al.position, al.tangent, al.normal, al.right, k, F1);
			_f.set(F0.nx, F0.ny, F0.nz);
			for (let c = 0; c < COLS; c++) {
				const u0 = c / COLS;
				const u1 = (c + 1) / COLS;
				const far = side * hw;
				at(F0, l0 + (far - l0) * u0, 0.02, _a);
				at(F0, l0 + (far - l0) * u1, 0.02, _b);
				at(F1, l1 + (far - l1) * u1, 0.02, _c);
				at(F1, l1 + (far - l1) * u0, 0.02, _d);
				cobble.quadFacing(_a, _b, _c, _d, "wall", _f);
			}
		}
		yield;
		// Walls every 2 m on both sides, except over the main road.
		for (let k = 0; k + 2 < al.count; k += 2) {
			alleyFrame(al.position, al.tangent, al.normal, al.right, k, F0);
			alleyFrame(al.position, al.tangent, al.normal, al.right, k + 2, F1);
			for (const e of [-1, 1]) {
				at(F0, e * (hw + WALL_T / 2), 0, _a);
				at(F1, e * (hw + WALL_T / 2), 0, _b);
				const m = mainAt((_a.x + _b.x) / 2, (_a.z + _b.z) / 2);
				if (m && Math.abs(m.lat) < m.hw + BARRIER_T + WALL_T) continue;
				wallSegment(stone, F0, F1, e * hw, e, -0.6, WALL_H, WALL_T);
			}
		}
		yield;
	}

	// ---- Canal: quays and bridges.
	const cn = info.canal;
	if (cn) {
		const water = info.canalWaterY;
		const bottom = water - CANAL_DEPTH + 0.2;
		const dry = water + 0.5;
		const px = -cn.dz;
		const pz = cn.dx;
		/** Bank top just outside the quay at (x, z), pushed `ox, oz` outward. */
		const top = (x: number, z: number, ox: number, oz: number) =>
			Math.max(heightAt(x + ox * 0.15, z + oz * 0.15), dry) + 0.04;
		const quay = (
			x0: number,
			z0: number,
			x1: number,
			z1: number,
			ox: number,
			oz: number,
		) => {
			const len = Math.hypot(x1 - x0, z1 - z0);
			const steps = Math.max(1, Math.ceil(len / 2));
			_f.set(-ox, 0, -oz);
			for (let q = 0; q < steps; q++) {
				const ax = x0 + ((x1 - x0) * q) / steps;
				const az = z0 + ((z1 - z0) * q) / steps;
				const bx = x0 + ((x1 - x0) * (q + 1)) / steps;
				const bz = z0 + ((z1 - z0) * (q + 1)) / steps;
				const ta = top(ax, az, ox, oz);
				const tb = top(bx, bz, ox, oz);
				// Face toward the water.
				_a.set(ax, bottom, az);
				_b.set(bx, bottom, bz);
				_c.set(bx, tb + 0.2, bz);
				_d.set(ax, ta + 0.2, az);
				stone.quadFacing(_a, _b, _c, _d, "sand", _f);
				// Coping: a pale kerb along the top.
				_a.set(ax, ta + 0.2, az);
				_b.set(bx, tb + 0.2, bz);
				_c.set(bx + ox * 0.5, tb + 0.2, bz + oz * 0.5);
				_d.set(ax + ox * 0.5, ta + 0.2, az + oz * 0.5);
				stone.quadFacing(_a, _b, _c, _d, "offWhite", _y.set(0, 1, 0));
				_a.set(ax + ox * 0.5, ta - 0.1, az + oz * 0.5);
				_b.set(bx + ox * 0.5, tb - 0.1, bz + oz * 0.5);
				_c.set(bx + ox * 0.5, tb + 0.2, bz + oz * 0.5);
				_d.set(ax + ox * 0.5, ta + 0.2, az + oz * 0.5);
				stone.quadFacing(_a, _b, _c, _d, "offWhite", _y.set(ox, 0, oz));
			}
		};
		for (const e of [-1, 1]) {
			const ox = px * e;
			const oz = pz * e;
			quay(
				cn.x + cn.dx * cn.t0 + ox * cn.half,
				cn.z + cn.dz * cn.t0 + oz * cn.half,
				cn.x + cn.dx * cn.t1 + ox * cn.half,
				cn.z + cn.dz * cn.t1 + oz * cn.half,
				ox,
				oz,
			);
			const te = e < 0 ? cn.t0 : cn.t1;
			quay(
				cn.x + cn.dx * te - px * cn.half,
				cn.z + cn.dz * te - pz * cn.half,
				cn.x + cn.dx * te + px * cn.half,
				cn.z + cn.dz * te + pz * cn.half,
				cn.dx * e,
				cn.dz * e,
			);
		}
		yield;
		// Bridges: spandrel walls down to an arch over the water (or to the
		// bank past the quays), and the arch's underside.
		const across = (x: number, z: number) =>
			(z - cn.z) * cn.dx - (x - cn.x) * cn.dz;
		const F0 = emptyTrackSample();
		const F1 = emptyTrackSample();
		for (const sb of cn.bridges) {
			sampleTrack(t, sb, S);
			const rise = Math.max(1, S.y - 0.9 - water);
			const arch = (e: number) =>
				water + rise * Math.sqrt(Math.max(0, 1 - (e / cn.half) ** 2));
			const span = 20;
			for (let s = sb - span; s < sb + span; s += 1) {
				sampleTrack(t, s, F0);
				sampleTrack(t, s + 1, F1);
				const h0 = F0.width / 2 + BARRIER_T;
				const h1 = F1.width / 2 + BARRIER_T;
				const lows: number[] = [];
				for (const e of [-1, 1]) {
					at(F0, e * h0, -0.2, _a);
					at(F1, e * h1, -0.2, _b);
					const ea = across(_a.x, _a.z);
					const eb = across(_b.x, _b.z);
					if (Math.abs(ea) > cn.half + 7 && Math.abs(eb) > cn.half + 7)
						continue;
					const over = Math.abs(ea) < cn.half && Math.abs(eb) < cn.half;
					const ba =
						Math.abs(ea) < cn.half ? arch(ea) : heightAt(_a.x, _a.z) - 0.4;
					const bb =
						Math.abs(eb) < cn.half ? arch(eb) : heightAt(_b.x, _b.z) - 0.4;
					if (_a.y - ba < 0.05 && _b.y - bb < 0.05) continue;
					_f.set(F0.rx * e, F0.ry * e, F0.rz * e);
					_c.set(_b.x, Math.min(bb, _b.y), _b.z);
					_d.set(_a.x, Math.min(ba, _a.y), _a.z);
					stone.quadFacing(_d, _c, _b, _a, "sand", _f);
					if (over) {
						// Arch ring: a pale band just proud of the wall.
						const pa = _d.clone().addScaledVector(_f, 0.06);
						const pb = _c.clone().addScaledVector(_f, 0.06);
						const qa = pa.clone().setY(pa.y + 0.4);
						const qb = pb.clone().setY(pb.y + 0.4);
						stone.quadFacing(pa, pb, qb, qa, "offWhite", _f);
						lows.push(_d.x, _d.y, _d.z, _c.x, _c.y, _c.z);
					}
				}
				if (lows.length === 12) {
					_a.fromArray(lows, 0);
					_b.fromArray(lows, 3);
					_c.fromArray(lows, 9);
					_d.fromArray(lows, 6);
					stone.quadFacing(_a, _b, _c, _d, "rockDark", _y.set(0, -1, 0));
				}
			}
			yield;
		}
	}

	// ---- Tram lines.
	const proj: AlleyProjection = { u: 0, lateral: 0, height: 0, beyond: false };
	const trams = trackFeatures(t).filter((f) => f.kind === Feature.Tram);
	for (const f of trams) {
		const F = emptyTrackSample();
		sampleTrack(t, f.s + f.len / 2, F);
		const hw = F.width / 2;
		const reach = f.amp + f.half + 2.5;
		_f.set(F.nx, F.ny, F.nz);
		// Concrete strip across the road, the rails set flush in it.
		quadRA(stone, F, -hw, hw, -1.3, 1.3, 0.02, "wall");
		for (const g of [-GAUGE / 2, GAUGE / 2]) {
			quadRA(stone, F, -hw, hw, g - 0.06, g + 0.06, 0.03, "darkMetal");
		}
		for (const e of [-1, 1]) {
			const l0 = e * hw;
			const l1 = e * reach;
			// Raised bed at road level out to the stop, its sides down to the ground.
			quadRA(stone, F, l0, l1, -BED_HALF, BED_HALF, 0.01, "rock");
			const steps = Math.max(1, Math.ceil((reach - hw) / 2));
			for (let q = 0; q < steps; q++) {
				const la = l0 + ((l1 - l0) * q) / steps;
				const lb = l0 + ((l1 - l0) * (q + 1)) / steps;
				for (const g of [-BED_HALF, BED_HALF]) {
					at(F, la, 0.01, _a, g);
					at(F, lb, 0.01, _b, g);
					_c.copy(_b).setY(heightAt(_b.x, _b.z) - 0.3);
					_d.copy(_a).setY(heightAt(_a.x, _a.z) - 0.3);
					stone.quadFacing(
						_a,
						_b,
						_c,
						_d,
						"wall",
						_y.set(F.tx * g, F.ty * g, F.tz * g),
					);
				}
			}
			at(F, l1, 0.01, _a, -BED_HALF);
			at(F, l1, 0.01, _b, BED_HALF);
			_c.copy(_b).setY(heightAt(_b.x, _b.z) - 0.3);
			_d.copy(_a).setY(heightAt(_a.x, _a.z) - 0.3);
			stone.quadFacing(_a, _b, _c, _d, "wall", _y.set(F.rx * e, 0, F.rz * e));
			// Sleepers and rails on the bed.
			for (let l = hw + 0.5; l < reach - 0.3; l += 0.75)
				stone.add(
					new THREE.BoxGeometry(0.26, 0.08, GAUGE + 0.6),
					basis(F, e * l, 0.05, 0, _m),
					"woodDark",
				);
			for (const g of [-GAUGE / 2, GAUGE / 2])
				stone.add(
					new THREE.BoxGeometry(reach - hw, 0.1, 0.1),
					basis(F, (e * (hw + reach)) / 2, 0.13, g, _m),
					"darkMetal",
				);
			// Buffer stop at the end.
			stone.add(
				new THREE.BoxGeometry(0.4, 0.7, GAUGE + 0.4),
				basis(F, e * (reach - 0.2), 0.36, 0, _m),
				"red",
			);
			// Stop: platform beside the bed and a canopy over it.
			const pl = e * f.amp;
			const pa = BED_HALF + PLATFORM_W / 2;
			stone.add(
				new THREE.BoxGeometry(PLATFORM_L, 0.36, PLATFORM_W),
				basis(F, pl, 0.18, pa, _m),
				"offWhite",
			);
			stone.add(
				new THREE.BoxGeometry(PLATFORM_L, 0.02, 0.25),
				basis(F, pl, 0.37, BED_HALF + 0.2, _m),
				"yellow",
			);
			for (const d of [-3.5, 3.5])
				stone.add(
					new THREE.BoxGeometry(0.14, 2.4, 0.14),
					basis(F, pl + d, 1.56, pa + 0.5, _m),
					"darkMetal",
				);
			stone.add(
				new THREE.BoxGeometry(9, 0.14, PLATFORM_W + 0.3),
				basis(F, pl, 2.8, pa, _m),
				"barrierBlue",
			);
			// Striped posts where the barrier opens.
			for (const g of [-1, 1]) {
				const a = g * (f.len / 2 + TRAM_GAP_PAD);
				const lp = e * (hw + BARRIER_T / 2);
				for (let b = 0; b < 5; b++)
					stone.add(
						new THREE.BoxGeometry(0.22, 0.28, 0.22),
						basis(F, lp, 0.14 + b * 0.28, a, _m),
						b % 2 ? "ink" : "yellow",
					);
				stone.add(
					new THREE.SphereGeometry(0.16, 8, 6),
					basis(F, lp, 1.55, a, _m),
					"red",
					{ flat: false },
				);
			}
		}
		yield;
	}

	// ---- Chevrons into corners.
	const curv = info.curvature;
	const n = t.count;
	const K = 1 / 80;
	const nearTram = (s: number) =>
		trams.some(
			(f) =>
				Math.abs(mod(s - f.s - f.len / 2 + L / 2, L) - L / 2) <
				f.len / 2 + TRAM_GAP_PAD + 1.5,
		);
	// Start from a straight so no corner is split by the seam.
	let i0 = 0;
	while (i0 < n && Math.abs(curv[i0] as number) >= K) i0++;
	for (let q = 0; q < n; ) {
		const i = (i0 + q) % n;
		const k = curv[i] as number;
		if (Math.abs(k) < K) {
			q++;
			continue;
		}
		const sg = Math.sign(k);
		let peak = 0;
		let apex = i;
		const start = q;
		while (q < n && (curv[(i0 + q) % n] as number) * sg > K) {
			const kk = Math.abs(curv[(i0 + q) % n] as number);
			if (kk > peak) {
				peak = kk;
				apex = (i0 + q) % n;
			}
			q++;
		}
		const outside = -sg;
		const sIn = i * t.spacing;
		const sApex = apex * t.spacing;
		const toApex = mod(sApex - sIn, L);
		const r = 1 / peak;
		if (city && r < TIGHT_R) {
			let placed = 0;
			for (
				let d = -CHEV_LEAD;
				d <= toApex && placed < CHEV_MAX;
				d += CHEV_STEP
			) {
				const s = mod(sIn + d, L);
				if (nearTram(s)) continue;
				sampleTrack(t, s, S);
				const lat = outside * (S.width / 2 + BARRIER_T / 2);
				at(S, lat, 0, _a);
				if (al) {
					projectAlley(al, _a.x, _a.y, _a.z, proj);
					if (!proj.beyond && Math.abs(proj.lateral) < al.width / 2 + 1)
						continue;
				}
				chevronBoard(stone, S, lat, -outside);
				placed++;
			}
		} else if (edges && r < OPEN_R && edgeOpen(edges, t, sApex, outside)) {
			let placed = 0;
			for (
				let d = -CHEV_LEAD * 2;
				d <= toApex && placed < CHEV_MAX;
				d += CHEV_STEP * 1.4
			) {
				const s = mod(sIn + d, L);
				if (!edgeOpen(edges, t, s, outside)) continue;
				sampleTrack(t, s, S);
				chevronGlow(glow, S, outside * (S.width / 2 + 2.2), -outside);
				placed++;
			}
		}
		if (q === start) q++;
	}
	yield;

	const group = new THREE.Group();
	group.name = "city";
	const geos: THREE.BufferGeometry[] = [];
	const add = (
		gb: GeoBuilder,
		m: THREE.Material,
		name: string,
		shadow: boolean,
	) => {
		if (gb.vertexCount === 0) return;
		const g = gb.build();
		geos.push(g);
		const mesh = new THREE.Mesh(g, m);
		mesh.name = name;
		mesh.receiveShadow = true;
		mesh.castShadow = shadow;
		group.add(mesh);
	};
	add(cobble, getCobbleMat(), "alley-lane", false);
	add(stone, world, "city-props", true);
	add(glow, getGlowMat(), "chevron-glow", false);
	if (group.children.length === 0) return null;
	return {
		group,
		dispose() {
			for (const g of geos) g.dispose();
		},
	};
}

/** A flat quad in a road frame: lateral l0..l1, along a0..a1, `up` above. */
function quadRA(
	gb: GeoBuilder,
	F: TrackSample,
	l0: number,
	l1: number,
	a0: number,
	a1: number,
	up: number,
	col: ColorName,
) {
	at(F, l0, up, _a, a0);
	at(F, l1, up, _b, a0);
	at(F, l1, up, _c, a1);
	at(F, l0, up, _d, a1);
	gb.quadFacing(_a, _b, _c, _d, col, _y.set(F.nx, F.ny, F.nz));
}

/** A wall from frame F0 to F1 along lateral `inner` (its face) outward by `e`: faces, coping. */
function wallSegment(
	gb: GeoBuilder,
	F0: TrackSample,
	F1: TrackSample,
	inner: number,
	e: number,
	lo: number,
	hi: number,
	thick: number,
) {
	const outer = inner + e * thick;
	const face = (l: number, col: ColorName, dir: number) => {
		at(F0, l, lo, _a);
		at(F1, l, lo, _b);
		at(F1, l, hi, _c);
		at(F0, l, hi, _d);
		gb.quadFacing(
			_a,
			_b,
			_c,
			_d,
			col,
			_f.set(F0.rx * dir, F0.ry * dir, F0.rz * dir),
		);
	};
	face(inner, "sand", -e);
	face(outer, "sand", e);
	at(F0, inner, hi, _a);
	at(F1, inner, hi, _b);
	at(F1, outer, hi, _c);
	at(F0, outer, hi, _d);
	gb.quadFacing(_a, _b, _c, _d, "offWhite", _f.set(F0.nx, F0.ny, F0.nz));
	// End caps (the run is broken at mouths and gaps).
	for (const [F, dir] of [
		[F0, -1],
		[F1, 1],
	] as const) {
		at(F, inner, lo, _a);
		at(F, outer, lo, _b);
		at(F, outer, hi, _c);
		at(F, inner, hi, _d);
		gb.quadFacing(
			_a,
			_b,
			_c,
			_d,
			"sand",
			_f.set(F.tx * dir, F.ty * dir, F.tz * dir),
		);
	}
}

/**
 * Chevron shape (two bars) at a `basis` frame's origin, pointing `dir`
 * (+1 = the road's right; the frame's x is the road's left).
 */
function chevronBars(
	gb: GeoBuilder,
	frame: THREE.Matrix4,
	dir: number,
	z: number,
	thick: number,
	col: ColorName,
) {
	const m = new THREE.Matrix4();
	const dx = -dir;
	for (const e of [-1, 1]) {
		const bar = new THREE.BoxGeometry(0.62, 0.16, thick);
		m.makeRotationZ(-e * dx * 0.66);
		m.setPosition(-dx * 0.02, e * 0.17, z);
		gb.add(bar, m.premultiply(frame), col);
	}
}

/** A board on the barrier top, facing oncoming karts, its chevron toward `dir`. */
function chevronBoard(
	gb: GeoBuilder,
	F: TrackSample,
	lat: number,
	dir: number,
) {
	const frame = basis(F, lat, BARRIER_H, 0, new THREE.Matrix4());
	const local = new THREE.Matrix4();
	gb.add(
		new THREE.BoxGeometry(0.1, 0.5, 0.1),
		local.makeTranslation(0, 0.25, 0).premultiply(frame),
		"darkMetal",
	);
	gb.add(
		new THREE.BoxGeometry(0.95, 0.75, 0.06),
		local.makeTranslation(0, 0.85, 0).premultiply(frame),
		"ink",
	);
	// The board faces -z (toward karts coming along the road): chevron in front.
	const face = new THREE.Matrix4()
		.makeTranslation(0, 0.85, 0)
		.premultiply(frame);
	chevronBars(gb, face, dir, -0.04, 0.03, "yellow");
}

/**
 * A floating chevron of light off an open edge, toward `dir`; upright (not
 * tilted with the road's banking) so it always reads as an arrow.
 */
function chevronGlow(gb: GeoBuilder, F: TrackSample, lat: number, dir: number) {
	at(F, lat, 0, _c);
	const tl = Math.hypot(F.tx, F.tz) || 1;
	const U = emptyTrackSample();
	U.x = _c.x;
	U.y = _c.y;
	U.z = _c.z;
	U.tx = F.tx / tl;
	U.tz = F.tz / tl;
	U.ny = 1;
	U.rx = -U.tz;
	U.rz = U.tx;
	const frame = basis(U, 0, 1.9, 0, new THREE.Matrix4());
	const big = new THREE.Matrix4().makeScale(2.8, 2.8, 1).premultiply(frame);
	chevronBars(gb, big, dir, 0, 0.08, "yellow");
}
