// Track features, drawn from the same pins the sim uses (sim/features.ts):
//
//   static (one merged mesh per track, built with the world): mud beds, oil
//   slicks, pad plates, sweeper grooves, hazard bands at ramp lips, run-up
//   arrows, lip flags and roadside warning signs ahead of every hazard;
//   dynamic (instanced, on the shared paint material): pad chevrons that
//   pulse forward and the sweeper bumpers, placed from the interpolated sim
//   tick; plus particles: mud spray, oil smoke, sweeper sparks, pad flashes
//   and trick sparkles / landing bursts.
//
// Look (original): mud is a lumpy brown bed hugging the inside wall with
// darker puddles; oil a violet-black splash with a sheen; pads a navy plate
// with yellow rails and three glowing chevrons; sweepers squat orange drums
// with a white band riding a dark groove; warning signs are yellow triangles
// on the barrier tops carrying the hazard's colour.
import * as THREE from "three/webgpu";
import {
	emptyTrackSample,
	Feature,
	type KartState,
	MAX_KARTS,
	SWEEP_RADIUS,
	sampleTrack,
	surfaceAt,
	sweeperLat,
	TICK_RATE,
	TRAM_LENGTH,
	TRAM_WIDTH,
	TRICK_SPIN_TICKS,
	type Track,
	type TrackFeature,
	trackFeatures,
	tramLat,
} from "../../sim/index.ts";
import { GeoBuilder, mat } from "./geom.ts";
import type { ItemsFrame } from "./items.ts";
import type { ColorName } from "./palette.ts";
import type { Particles } from "./particles.ts";
import { hash2 } from "./rng.ts";

/** Decal heights above the road surface (the road ribbon sits at +0.01). */
const H_BED = 0.035;
const H_TOP = 0.045;
/** Barrier top (trackmesh.ts) and its inner half thickness. */
const BARRIER_H = 0.75;
const BARRIER_MID = 0.16;
/** Warning signs stand this far before the hazard (m). */
const SIGN_AHEAD = 40;

const MAX_PADS = 8;
const CHEVRONS = 3;
const MAX_BUMPERS = 4;
const MAX_TRAMS = 6;
/** Tram liveries (linear), picked per crossing. */
const TRAM_COLS = [
	new THREE.Color(0.75, 0.12, 0.08),
	new THREE.Color(0.05, 0.42, 0.36),
	new THREE.Color(0.9, 0.5, 0.05),
];
const PAD_COL = new THREE.Color(0.4, 2.0, 3.0);
const BUMPER_COL = new THREE.Color(1.3, 0.36, 0.06);

const S = emptyTrackSample();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _basis = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);

/** World point at (s, lat), `up` above the road; also leaves the road normal in _n. */
function P(
	track: Track,
	s: number,
	lat: number,
	up: number,
	out: THREE.Vector3,
) {
	sampleTrack(track, s, S);
	_n.set(S.nx, S.ny, S.nz);
	return out.set(
		S.x + S.rx * lat + S.nx * up,
		S.y + S.ry * lat + S.ny * up,
		S.z + S.rz * lat + S.nz * up,
	);
}

/** Road frame at (s, lat, up): x right, y up, z along the track. */
function frame(
	track: Track,
	s: number,
	lat: number,
	up: number,
	out: THREE.Matrix4,
): THREE.Matrix4 {
	sampleTrack(track, s, S);
	_y.set(S.nx, S.ny, S.nz);
	_z.set(S.tx, S.ty, S.tz);
	_x.crossVectors(_y, _z);
	out.makeBasis(_x, _y, _z);
	out.setPosition(
		S.x + S.rx * lat + S.nx * up,
		S.y + S.ry * lat + S.ny * up,
		S.z + S.rz * lat + S.nz * up,
	);
	return out;
}

/** Road half width at s. */
function halfAt(track: Track, s: number): number {
	sampleTrack(track, s, S);
	return S.width / 2;
}

/** A flat quad on the road (corners in s/lat), facing up. */
function roadQuad(
	g: GeoBuilder,
	track: Track,
	s0: number,
	s1: number,
	l0: number,
	l1: number,
	up: number,
	col: ColorName,
) {
	P(track, s0, l0, up, _a);
	P(track, s1, l0, up, _b);
	P(track, s1, l1, up, _c);
	P(track, s0, l1, up, _d);
	g.quadFacing(_a, _b, _c, _d, col, _n);
}

/** A lumpy ellipse on the road: centre (s, lat), radii along s / across. */
function blob(
	g: GeoBuilder,
	track: Track,
	s: number,
	lat: number,
	rs: number,
	rl: number,
	up: number,
	col: ColorName,
	seed: number,
) {
	const N = 14;
	const c = P(track, s, lat, up, new THREE.Vector3());
	const ring: THREE.Vector3[] = [];
	for (let i = 0; i < N; i++) {
		const a = (i / N) * Math.PI * 2;
		const j = 0.82 + 0.3 * hash2(seed, i, 41);
		ring.push(
			P(
				track,
				s + Math.cos(a) * rs * j,
				lat + Math.sin(a) * rl * j,
				up,
				new THREE.Vector3(),
			),
		);
	}
	for (let i = 0; i < N; i++) {
		const p = ring[i] as THREE.Vector3;
		const q = ring[(i + 1) % N] as THREE.Vector3;
		P(track, s, lat, up, _a);
		triFacing(g, c, p, q, col, _n);
	}
}

function triFacing(
	g: GeoBuilder,
	a: THREE.Vector3,
	b: THREE.Vector3,
	c: THREE.Vector3,
	col: ColorName,
	facing: THREE.Vector3,
) {
	_b.copy(b).sub(a);
	_c.copy(c).sub(a);
	_b.cross(_c);
	if (_b.dot(facing) >= 0) g.tri(a, b, c, col);
	else g.tri(a, c, b, col);
}

/** Add `geo` at local transform `local` in the road frame `base`. */
function put(
	g: GeoBuilder,
	geo: THREE.BufferGeometry,
	base: THREE.Matrix4,
	local: THREE.Matrix4,
	col: ColorName,
) {
	g.add(geo, _r.multiplyMatrices(base, local), col);
}

/** Yellow warning triangle on the barrier top at s, facing oncoming karts. */
function sign(
	g: GeoBuilder,
	track: Track,
	s: number,
	side: number,
	icon: ColorName,
) {
	const lat = side * (halfAt(track, s) + BARRIER_MID);
	const base = frame(track, s, lat, BARRIER_H, _basis.clone());
	put(
		g,
		new THREE.BoxGeometry(0.12, 1.5, 0.12),
		base,
		mat(0, 0.75, 0),
		"darkMetal",
	);
	const y = 1.5 + 0.55;
	// Facing -z (toward oncoming traffic), a vertex up.
	put(
		g,
		new THREE.CircleGeometry(0.82, 3),
		base,
		mat(0, y, 0.03, 0, Math.PI, Math.PI / 2),
		"ink",
	);
	put(
		g,
		new THREE.CircleGeometry(0.66, 3),
		base,
		mat(0, y, -0.01, 0, Math.PI, Math.PI / 2),
		"yellow",
	);
	put(
		g,
		new THREE.CircleGeometry(0.2, 10),
		base,
		mat(0, y - 0.08, -0.03, 0, Math.PI, 0),
		icon,
	);
	// Back face.
	put(
		g,
		new THREE.CircleGeometry(0.82, 3),
		base,
		mat(0, y, 0.05, 0, 0, Math.PI / 2),
		"darkMetal",
	);
}

/** Post with a pennant on the barrier top (jump lips). */
function flagPost(
	g: GeoBuilder,
	track: Track,
	s: number,
	side: number,
	col: ColorName,
) {
	const lat = side * (halfAt(track, s) + BARRIER_MID);
	const base = frame(track, s, lat, BARRIER_H, _basis.clone());
	put(
		g,
		new THREE.BoxGeometry(0.14, 2.2, 0.14),
		base,
		mat(0, 1.1, 0),
		"offWhite",
	);
	put(g, new THREE.BoxGeometry(0.03, 0.55, 0.9), base, mat(0, 1.9, -0.5), col);
}

/**
 * The static feature geometry of a track, merged into one mesh on the world
 * material (null when the track has none).
 */
export function buildFeatureMesh(
	track: Track,
	material: THREE.Material,
): THREE.Mesh | null {
	const g = new GeoBuilder();
	const fs = trackFeatures(track);
	const seed = track.seed | 0;
	let k = 0;
	for (const f of fs) {
		k++;
		if (f.kind === Feature.Mud) mudBed(g, track, f, seed + k);
		else if (f.kind === Feature.Oil) {
			const sc = f.s + f.len / 2;
			blob(g, track, sc, f.lat, f.len / 2, f.half, H_BED, "oil", seed + k);
			blob(
				g,
				track,
				sc - 0.4,
				f.lat + 0.3,
				f.len * 0.2,
				f.half * 0.35,
				H_TOP,
				"oilSheen",
				seed + k + 7,
			);
			for (let q = 0; q < 3; q++) {
				const a = hash2(seed + k, q, 3) * Math.PI * 2;
				blob(
					g,
					track,
					sc + Math.cos(a) * (f.len / 2 + 0.6),
					f.lat + Math.sin(a) * (f.half + 0.4),
					0.25,
					0.2,
					H_BED,
					"oil",
					seed + k + q,
				);
			}
			sign(g, track, f.s - SIGN_AHEAD, f.lat < 0 ? -1 : 1, "oil");
		} else if (f.kind === Feature.Pad) {
			roadQuad(
				g,
				track,
				f.s,
				f.s + f.len,
				f.lat - f.half,
				f.lat + f.half,
				H_BED,
				"padBase",
			);
			for (const e of [-1, 1])
				roadQuad(
					g,
					track,
					f.s,
					f.s + f.len,
					f.lat + e * f.half,
					f.lat + e * (f.half - 0.18),
					H_TOP,
					"yellow",
				);
		} else if (f.kind === Feature.Sweeper) {
			const sc = f.s + f.len / 2;
			const reach = f.amp + f.half + 0.4;
			roadQuad(
				g,
				track,
				sc - 0.35,
				sc + 0.35,
				f.lat - reach,
				f.lat + reach,
				H_BED,
				"darkMetal",
			);
			for (const e of [-1, 1]) {
				roadQuad(
					g,
					track,
					sc - 0.6,
					sc + 0.6,
					f.lat + e * reach,
					f.lat + e * (reach + 0.5),
					H_BED,
					"yellow",
				);
				const lat = e * (halfAt(track, sc) + BARRIER_MID);
				const base = frame(track, sc, lat, BARRIER_H, _basis.clone());
				put(
					g,
					new THREE.BoxGeometry(0.5, 0.5, 0.5),
					base,
					mat(0, 0.25, 0),
					"orange",
				);
			}
		}
	}
	// Bollards (city furniture, features.ts): solid, so they read as solid. A
	// stone planter with a clipped shrub, or (wide) a round kiosk with an
	// awning; a hazard-striped foot ring on both so they show at speed.
	for (const f of fs) {
		if (f.kind !== Feature.Bollard) continue;
		const r = f.half;
		const base = frame(track, f.s + f.len / 2, f.lat, 0, _basis.clone());
		for (let q = 0; q < 8; q++) {
			const a = (q / 8) * Math.PI * 2;
			put(
				g,
				new THREE.BoxGeometry(r * 0.78, 0.22, 0.16),
				base,
				mat(
					Math.cos(a) * (r + 0.02),
					0.11,
					Math.sin(a) * (r + 0.02),
					0,
					Math.PI / 2 - a,
					0,
				),
				q % 2 ? "ink" : "yellow",
			);
		}
		if (r < 1.6) {
			put(
				g,
				new THREE.CylinderGeometry(r, r, 0.9, 8),
				base,
				mat(0, 0.45, 0),
				"rockDark",
			);
			put(
				g,
				new THREE.CylinderGeometry(r - 0.15, r - 0.15, 0.92, 8),
				base,
				mat(0, 0.46, 0),
				"dirt",
			);
			put(
				g,
				new THREE.IcosahedronGeometry(r * 0.85, 0),
				base,
				mat(0, 1.45, 0, 0, 0, 0, 1, 0.8, 1),
				"bush",
			);
		} else {
			put(
				g,
				new THREE.CylinderGeometry(r - 0.1, r, 2.4, 10),
				base,
				mat(0, 1.2, 0),
				"wall",
			);
			put(
				g,
				new THREE.CylinderGeometry(r + 0.05, r + 0.05, 0.5, 10),
				base,
				mat(0, 1.5, 0),
				"standSeat",
			);
			put(
				g,
				new THREE.ConeGeometry(r + 0.5, 1.2, 10),
				base,
				mat(0, 3.0, 0),
				"roof",
			);
			put(
				g,
				new THREE.SphereGeometry(0.25, 8, 6),
				base,
				mat(0, 3.7, 0),
				"yellow",
			);
		}
	}
	// Tram crossings: a pair of signs (the rails and posts are citymesh.ts).
	for (const f of fs)
		if (f.kind === Feature.Tram)
			for (const e of [-1, 1])
				sign(g, track, f.s - SIGN_AHEAD, e, "barrierBlue");
	// One pair of signs per sweeper gate (its first bumper).
	let lastSweep = -1e9;
	for (const f of fs) {
		if (f.kind !== Feature.Sweeper) continue;
		if (f.s - lastSweep > 30)
			for (const e of [-1, 1]) sign(g, track, f.s - SIGN_AHEAD, e, "orange");
		lastSweep = f.s;
	}
	// Jumps: lip flags; ramps also get a hazard band at the lip and run-up arrows.
	for (const j of track.jumps) {
		for (const e of [-1, 1])
			flagPost(g, track, j.s, e, e < 0 ? "flag0" : "flag1");
		sign(g, track, j.s - j.run - SIGN_AHEAD + 10, 1, "ink");
		if (!j.ramp) continue;
		const hw = halfAt(track, j.s) - 0.1;
		const blocks = Math.max(4, Math.round((2 * hw) / 1.2));
		for (let q = 0; q < blocks; q++) {
			const l0 = -hw + (q / blocks) * 2 * hw;
			const l1 = -hw + ((q + 1) / blocks) * 2 * hw;
			roadQuad(
				g,
				track,
				j.s - 1.4,
				j.s,
				l0,
				l1,
				H_BED,
				q % 2 ? "ink" : "yellow",
			);
		}
		for (const u of [0.35, 0.7]) arrow(g, track, j.s - j.run * u, 0, "white");
	}
	if (g.vertexCount === 0) return null;
	const mesh = new THREE.Mesh(g.build(), material);
	mesh.name = "track-features";
	mesh.receiveShadow = true;
	return mesh;
}

/** A painted chevron on the road pointing along the track. */
function arrow(
	g: GeoBuilder,
	track: Track,
	s: number,
	lat: number,
	col: ColorName,
) {
	for (const e of [-1, 1]) {
		P(track, s - 1.4, lat + e * 1.6, H_BED, _a);
		P(track, s - 1.4, lat + e * 1.0, H_BED, _b);
		P(track, s + 0.2, lat, H_BED, _c);
		P(track, s - 0.5, lat, H_BED, _d);
		g.quadFacing(_a, _b, _c, _d, col, _n);
	}
}

/** Mud bed: from the inside wall across the zone, ends rounded, edge lumpy, with puddles. */
function mudBed(g: GeoBuilder, track: Track, f: TrackFeature, seed: number) {
	const side = f.side || 1;
	const inner = f.lat - side * f.half;
	const rows = Math.max(2, Math.ceil(f.len));
	let pw = 0;
	let pi = 0;
	for (let r = 0; r <= rows; r++) {
		const u = r / rows;
		const s = f.s + u * f.len;
		const wall = side * (halfAt(track, s) - 0.02);
		const shape = Math.sqrt(Math.min(1, Math.sin(Math.PI * u) * 3 + 0.08));
		const lump = (hash2(seed, r, 9) - 0.5) * 0.4;
		const edge = wall + (inner - wall) * shape - side * lump * shape;
		if (r > 0) {
			const s0 = f.s + ((r - 1) / rows) * f.len;
			P(track, s0, pw, H_BED, _a);
			P(track, s, wall, H_BED, _b);
			P(track, s, edge, H_BED, _c);
			P(track, s0, pi, H_BED, _d);
			g.quadFacing(_a, _b, _c, _d, "mud", _n);
		}
		pw = wall;
		pi = edge;
	}
	const depth = Math.abs(inner - side * halfAt(track, f.s + f.len / 2));
	const puddles = 2 + Math.floor(f.len / 8);
	for (let q = 0; q < puddles; q++) {
		const u = 0.15 + 0.7 * hash2(seed, q, 17);
		const across = 0.25 + 0.5 * hash2(seed, q, 23);
		const s = f.s + u * f.len;
		const lat = side * (halfAt(track, s) - across * depth);
		blob(
			g,
			track,
			s,
			lat,
			0.9 + hash2(seed, q, 5),
			0.5 + 0.4 * hash2(seed, q, 6),
			H_TOP,
			"mudDark",
			seed + q,
		);
	}
	sign(g, track, f.s - SIGN_AHEAD, side, "mud");
}

/* ------------------------------------------------------------------------ */
/* Dynamic: chevrons, bumpers, particles                                     */

function chevronGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	for (const e of [-1, 1])
		b.add(
			new THREE.BoxGeometry(0.34, 0.03, 1.2),
			mat(e * 0.38, 0, -0.25, 0, -e * 0.85, 0),
			"paint",
			{ paint: 1 },
		);
	return b.build();
}

function bumperGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	b.add(
		new THREE.CylinderGeometry(1.22, 1.28, 0.8, 16),
		mat(0, 0.45, 0),
		"paint",
		{ paint: 1 },
	);
	b.add(
		new THREE.CylinderGeometry(1.3, 1.3, 0.2, 16),
		mat(0, 0.45, 0),
		"white",
	);
	b.add(new THREE.CylinderGeometry(0.8, 1.0, 0.16, 16), mat(0, 0.92, 0), "ink");
	b.add(new THREE.BoxGeometry(0.3, 0.3, 0.3), mat(0, 0.05, 0), "darkMetal");
	return b.build();
}

/**
 * A single-car low-floor tram (original design), long along x (it runs
 * across the road), floor at the road: a painted lower body under a band of
 * glass, a pale roof with a pantograph, a lit sign and lamps at both ends.
 */
function tramGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	const L = TRAM_LENGTH;
	const W = TRAM_WIDTH;
	b.add(
		new THREE.BoxGeometry(L - 1.2, 0.45, W - 0.4),
		mat(0, 0.42, 0),
		"darkMetal",
	);
	for (const x of [-L * 0.32, L * 0.32])
		for (const z of [-W * 0.36, W * 0.36])
			b.add(
				new THREE.CylinderGeometry(0.36, 0.36, 0.2, 10),
				mat(x, 0.36, z, Math.PI / 2, 0, 0),
				"tyre",
			);
	b.add(new THREE.BoxGeometry(L, 1.05, W), mat(0, 1.15, 0), "paint", {
		paint: 1,
	});
	b.add(
		new THREE.BoxGeometry(L + 0.04, 0.12, W + 0.04),
		mat(0, 0.72, 0),
		"yellow",
	);
	b.add(
		new THREE.BoxGeometry(L - 0.3, 0.95, W + 0.02),
		mat(0, 2.15, 0),
		"glassBlue",
	);
	// Window pillars.
	for (let k = -4; k <= 4; k++)
		b.add(
			new THREE.BoxGeometry(0.14, 0.95, W + 0.05),
			mat(k * 1.2, 2.15, 0),
			"ink",
		);
	b.add(new THREE.BoxGeometry(L, 0.5, W), mat(0, 2.87, 0), "offWhite");
	b.add(
		new THREE.BoxGeometry(L - 1.4, 0.16, W - 0.5),
		mat(0, 3.2, 0),
		"offWhite",
	);
	// Doors on both sides.
	for (const x of [-L * 0.2, L * 0.2])
		for (const z of [-1, 1])
			b.add(
				new THREE.BoxGeometry(1.1, 1.75, 0.05),
				mat(x, 1.55, z * (W / 2 + 0.01)),
				"ink",
			);
	// Ends: windscreen, destination sign, lamps.
	for (const e of [-1, 1]) {
		b.add(
			new THREE.BoxGeometry(0.06, 0.9, W - 0.3),
			mat(e * (L / 2 + 0.01), 2.15, 0),
			"glassBlue",
		);
		b.add(
			new THREE.BoxGeometry(0.06, 0.26, 1.3),
			mat(e * (L / 2 + 0.02), 2.88, 0),
			"windowLit",
		);
		for (const z of [-0.85, 0.85])
			b.add(
				new THREE.SphereGeometry(0.13, 8, 6),
				mat(e * (L / 2 + 0.02), 1.0, z),
				"windowLit",
				{ flat: false },
			);
	}
	// Pantograph: a folded arm and a contact bar.
	for (const e of [-1, 1])
		b.add(
			new THREE.BoxGeometry(0.07, 0.9, 0.07),
			mat(e * 0.3, 3.62, 0, 0, 0, e * 0.6),
			"darkMetal",
		);
	b.add(new THREE.BoxGeometry(0.1, 0.06, 1.6), mat(0, 4.0, 0), "darkMetal");
	return b.build();
}

function instanced(
	geo: THREE.BufferGeometry,
	material: THREE.Material,
	count: number,
	name: string,
) {
	const paint = new THREE.InstancedBufferAttribute(
		new Float32Array(count * 3).fill(1),
		3,
	);
	paint.setUsage(THREE.DynamicDrawUsage);
	geo.setAttribute("paint", paint);
	const mesh = new THREE.InstancedMesh(geo, material, count);
	mesh.name = name;
	mesh.frustumCulled = false;
	mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
	for (let i = 0; i < count; i++) mesh.setMatrixAt(i, _hide);
	mesh.count = 0;
	return { mesh, paint };
}

interface KartFx {
	trick: number;
	slip: number;
	pad: boolean;
	mud: number;
	smoke: number;
	spark: number;
}

export interface FeatureRig {
	group: THREE.Group;
	update(
		frame: ItemsFrame | null,
		track: Track,
		time: number,
		fx: Particles | null,
	): void;
	/** One visible instance of each mesh for pipeline warm-up. */
	prime(x: number, y: number, z: number): void;
	dispose(): void;
}

export function createFeatureRig(paintMat: THREE.Material): FeatureRig {
	const chev = instanced(
		chevronGeometry(),
		paintMat,
		MAX_PADS * CHEVRONS,
		"pad-chevrons",
	);
	const bump = instanced(bumperGeometry(), paintMat, MAX_BUMPERS, "sweepers");
	bump.mesh.castShadow = true;
	const bp = bump.paint.array as Float32Array;
	for (let i = 0; i < MAX_BUMPERS; i++) BUMPER_COL.toArray(bp, i * 3);
	bump.paint.needsUpdate = true;
	const tram = instanced(tramGeometry(), paintMat, MAX_TRAMS, "trams");
	tram.mesh.castShadow = true;
	tram.mesh.receiveShadow = true;
	const group = new THREE.Group();
	group.name = "features";
	group.add(chev.mesh, bump.mesh, tram.mesh);

	let track: Track | null = null;
	const sweepers: TrackFeature[] = [];
	const trams: TrackFeature[] = [];
	const kfx: KartFx[] = Array.from({ length: MAX_KARTS }, () => ({
		trick: 0,
		slip: 0,
		pad: false,
		mud: 0,
		smoke: 0,
		spark: 0,
	}));
	let lastTime = 0;

	const setTrack = (t: Track) => {
		track = t;
		sweepers.length = 0;
		trams.length = 0;
		let pads = 0;
		for (const f of trackFeatures(t)) {
			if (f.kind === Feature.Tram && trams.length < MAX_TRAMS) trams.push(f);
			if (f.kind === Feature.Sweeper && sweepers.length < MAX_BUMPERS)
				sweepers.push(f);
			if (f.kind !== Feature.Pad || pads >= MAX_PADS) continue;
			for (let c = 0; c < CHEVRONS; c++) {
				const s = f.s + f.len * ((c + 0.75) / (CHEVRONS + 0.5));
				chev.mesh.setMatrixAt(
					pads * CHEVRONS + c,
					frame(t, s, f.lat, H_TOP, _m),
				);
			}
			pads++;
		}
		chev.mesh.count = pads * CHEVRONS;
		chev.mesh.instanceMatrix.needsUpdate = true;
		bump.mesh.count = sweepers.length;
		tram.mesh.count = trams.length;
		const tp = tram.paint.array as Float32Array;
		trams.forEach((f, k) => {
			const c = TRAM_COLS[
				(Math.round(f.s) + k) % TRAM_COLS.length
			] as THREE.Color;
			c.toArray(tp, k * 3);
		});
		tram.paint.needsUpdate = true;
		for (const k of kfx) {
			k.trick = 0;
			k.slip = 0;
			k.pad = false;
		}
	};

	const glow = (
		fx: Particles,
		x: number,
		y: number,
		z: number,
		vx: number,
		vy: number,
		vz: number,
		r: number,
		g: number,
		b: number,
		life: number,
	) =>
		fx.spawnGlow({
			x,
			y,
			z,
			vx,
			vy,
			vz,
			r,
			g,
			b,
			size: 0.07,
			life,
			stretch: 0.05,
			gravity: 5,
			drag: 2.5,
		});

	const kartFx = (
		fx: Particles,
		t: Track,
		k: KartState,
		s: KartFx,
		dt: number,
	) => {
		const sx = Math.sin(k.yaw);
		const cz = Math.cos(k.yaw);
		const spd = Math.hypot(k.vx, k.vz);
		const ground = k.air === 0;
		const surf = ground && k.branch === 0 ? surfaceAt(t, k.s, k.lateral) : 0;
		// Mud: brown clods off the rear wheels.
		if (surf === Feature.Mud && spd > 4) {
			s.mud += dt * 40 * fx.rate;
			while (s.mud >= 1) {
				s.mud -= 1;
				const e = Math.random() < 0.5 ? -1 : 1;
				fx.spawnPuff({
					x: k.x - sx * 1.1 - cz * e * 0.6,
					y: k.y + 0.25,
					z: k.z - cz * 1.1 + sx * e * 0.6,
					vx: -sx * 3 + (Math.random() - 0.5) * 2,
					vy: 2 + Math.random() * 2,
					vz: -cz * 3 + (Math.random() - 0.5) * 2,
					r: 0.42,
					g: 0.3,
					b: 0.18,
					size: 0.18 + Math.random() * 0.1,
					life: 0.45,
				});
			}
		} else s.mud = 0;
		// Sliding (oil or a bumper knock): tyre smoke.
		if (k.slip !== 0) {
			s.smoke += dt * 22 * fx.rate;
			while (s.smoke >= 1) {
				s.smoke -= 1;
				const dark = Math.random() < 0.4;
				fx.spawnPuff({
					x: k.x - sx * 0.9 + (Math.random() - 0.5),
					y: k.y + 0.2,
					z: k.z - cz * 0.9 + (Math.random() - 0.5),
					vx: (Math.random() - 0.5) * 1.5,
					vy: 0.8 + Math.random(),
					vz: (Math.random() - 0.5) * 1.5,
					r: dark ? 0.25 : 0.9,
					g: dark ? 0.2 : 0.9,
					b: dark ? 0.32 : 0.95,
					size: 0.25 + Math.random() * 0.15,
					life: 0.55,
				});
			}
		}
		// A fresh slide off a bumper: sparks.
		if (s.slip === 0 && k.slip !== 0 && surf !== Feature.Oil)
			for (let q = 0; q < 14; q++) {
				const a = Math.random() * Math.PI * 2;
				glow(
					fx,
					k.x,
					k.y + 0.5,
					k.z,
					Math.cos(a) * 5,
					2 + Math.random() * 3,
					Math.sin(a) * 5,
					3.2,
					1.5,
					0.35,
					0.4,
				);
			}
		// Onto a pad: a flash of streaks.
		const onPad = surf === Feature.Pad;
		if (onPad && !s.pad)
			for (let q = 0; q < 12; q++)
				glow(
					fx,
					k.x + (Math.random() - 0.5) * 1.6,
					k.y + 0.2 + Math.random() * 0.4,
					k.z + (Math.random() - 0.5) * 1.6,
					-sx * 9,
					1,
					-cz * 9,
					PAD_COL.r * 1.3,
					PAD_COL.g * 1.3,
					PAD_COL.b * 1.3,
					0.3,
				);
		// Trick: sparkles while spinning, a burst on a square landing.
		if (k.trick !== 0) {
			s.spark += dt * 30 * fx.rate;
			while (s.spark >= 1) {
				s.spark -= 1;
				const a = Math.random() * Math.PI * 2;
				glow(
					fx,
					k.x + Math.cos(a) * 1.1,
					k.y + 0.6,
					k.z + Math.sin(a) * 1.1,
					0,
					0.5,
					0,
					3,
					2.4,
					0.8,
					0.35,
				);
			}
		} else if (s.trick !== 0) {
			const clean = Math.abs(s.trick) % TRICK_SPIN_TICKS === 0;
			for (let q = 0; q < (clean ? 22 : 0); q++) {
				const a = (q / 22) * Math.PI * 2;
				glow(
					fx,
					k.x,
					k.y + 0.4,
					k.z,
					Math.cos(a) * 6,
					1.5,
					Math.sin(a) * 6,
					3.2,
					2.6,
					0.9,
					0.45,
				);
			}
			if (!clean)
				for (let q = 0; q < 6; q++)
					fx.spawnPuff({
						x: k.x + (Math.random() - 0.5) * 1.5,
						y: k.y + 0.2,
						z: k.z + (Math.random() - 0.5) * 1.5,
						vx: (Math.random() - 0.5) * 3,
						vy: 0.6,
						vz: (Math.random() - 0.5) * 3,
						r: 0.85,
						g: 0.8,
						b: 0.72,
						size: 0.3,
						life: 0.5,
					});
		}
		s.trick = k.trick;
		s.slip = k.slip;
		s.pad = onPad;
	};

	const update: FeatureRig["update"] = (frm, t, time, fx) => {
		const dt = Math.max(0, Math.min(0.1, time - lastTime));
		lastTime = time;
		if (t !== track) setTrack(t);
		// Chevrons: a light running forward along each pad.
		const ca = chev.paint.array as Float32Array;
		for (let i = 0; i < chev.mesh.count; i++) {
			const c = i % CHEVRONS;
			const w = 0.5 + 0.5 * Math.sin(time * 9 - c * 1.9);
			const v = 0.45 + 1.1 * w * w;
			ca[i * 3] = PAD_COL.r * v;
			ca[i * 3 + 1] = PAD_COL.g * v;
			ca[i * 3 + 2] = PAD_COL.b * v;
		}
		chev.paint.needsUpdate = true;
		// Bumpers on the interpolated sim tick (the title/garage clock otherwise).
		const tick = frm
			? frm.prev.tick + (frm.curr.tick - frm.prev.tick) * frm.alpha
			: time * TICK_RATE;
		for (let i = 0; i < sweepers.length; i++) {
			const f = sweepers[i] as TrackFeature;
			frame(t, f.s + SWEEP_RADIUS, sweeperLat(f, tick), 0, _m);
			bump.mesh.setMatrixAt(i, _m);
		}
		bump.mesh.instanceMatrix.needsUpdate = true;
		// Trams cross on the same clock (a pure function of the tick).
		for (let i = 0; i < trams.length; i++) {
			const f = trams[i] as TrackFeature;
			frame(t, f.s + f.len / 2, tramLat(f, tick), 0, _m);
			tram.mesh.setMatrixAt(i, _m);
		}
		if (trams.length) tram.mesh.instanceMatrix.needsUpdate = true;
		if (!fx || !frm) return;
		const ks = frm.curr.karts;
		for (let i = 0; i < ks.length && i < MAX_KARTS; i++)
			kartFx(fx, t, ks[i] as KartState, kfx[i] as KartFx, dt);
	};

	return {
		group,
		update,
		prime(x, y, z) {
			_m.makeTranslation(x, y + 1, z);
			for (const m of [chev.mesh, bump.mesh, tram.mesh]) {
				if (m.count === 0) m.count = 1;
				m.setMatrixAt(0, _m);
				m.instanceMatrix.needsUpdate = true;
			}
			track = null;
		},
		dispose() {
			for (const m of [chev.mesh, bump.mesh, tram.mesh]) {
				m.geometry.dispose();
				m.dispose();
			}
		},
	};
}
