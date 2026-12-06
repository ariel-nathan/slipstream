// Environment set pieces built with the scenery (scenery.ts):
// - city: blocks of houses and shops along every street (two instanced
//   meshes, one draw each, per-instance wall paint on the shared "paint"
//   material) and a monument in the middle of the roundabout;
// - skyway: glowing hoops, some threading the road, some floating free (one
//   instanced mesh on an unlit emissive material, so they bloom).
// Everything is seeded from the track, so a track always looks the same.
import { attribute, clamp, mix, mrt, vec3, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";
import {
	emptyTrackSample,
	Feature,
	sampleTrack,
	trackFeatures,
} from "../../sim/index.ts";
import { GeoBuilder, mat } from "./geom.ts";
import type { Quality } from "./index.ts";
import type { Look } from "./looks.ts";
import { type Materials, WINDOW_SPREAD } from "./materials.ts";
import { palUV, TEXEL } from "./palette.ts";
import { rng } from "./rng.ts";
import type { Terrain } from "./terrain.ts";
import type { TrackInfo } from "./trackinfo.ts";

export interface SetPieces {
	objects: THREE.Object3D[];
	geometries: THREE.BufferGeometry[];
}

/** Raise the camera skyline over a disc (scenery.ts `block`). */
type Block = (x: number, z: number, rad: number, top: number) => void;
/** Spots the tree scatter keeps clear of (scenery.ts); buildings add theirs. */
type KeepOut = { x: number; z: number; r: number }[];

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();

/* ------------------------------------------------------------------------ */
/* City                                                                      */

/** Wall paints (sRGB): warm plaster, brick, stone and a few bright shops. */
const WALLS = [
	0xf2e2c4, 0xe9c9a4, 0xd98c6a, 0xc7705a, 0xf4d58a, 0xbfd3c1, 0xa9c4dc,
	0xe8b4b8, 0xd7d0c4, 0xf7efe2, 0xb98a72, 0x9fb7a5,
];
/** Clear pavement (m) between the road edge and a building's front. */
const PAVEMENT = 4;

let blockGeo: THREE.BufferGeometry | null = null;
let houseGeo: THREE.BufferGeometry | null = null;

/**
 * Windows: rows x columns of panes on all four faces of a unit box. Each
 * pane's UVs spread a little inside the glass texel (still sampling it, the
 * palette is nearest-filtered), so the building material knows where in the
 * pane a fragment is; `ids` gets a pane number (from 1) per new vertex.
 */
function windows(
	gb: GeoBuilder,
	rows: number[],
	cols: number[],
	ids: number[],
) {
	const pane = new THREE.PlaneGeometry(1, 1);
	const local = pane.toNonIndexed().getAttribute("uv");
	const [gu, gv] = palUV("glassBlue");
	const spread = 2 * WINDOW_SPREAD * TEXEL;
	let id = 0;
	for (let k = 0; k < 4; k++) {
		const a = (k * Math.PI) / 2;
		for (const y of rows)
			for (const x of cols) {
				const px = Math.cos(a) * x + Math.sin(a) * 0.505;
				const pz = -Math.sin(a) * x + Math.cos(a) * 0.505;
				while (ids.length < gb.vertexCount) ids.push(0);
				const v0 = gb.vertexCount;
				gb.add(pane, mat(px, y, pz, 0, a, 0, 0.17, 0.11, 1), "glassBlue");
				id++;
				for (let q = 0; q < gb.vertexCount - v0; q++) {
					gb.uv[(v0 + q) * 2] = gu + (local.getX(q) - 0.5) * spread;
					gb.uv[(v0 + q) * 2 + 1] = gv + (local.getY(q) - 0.5) * spread;
					ids.push(id);
				}
			}
	}
	pane.dispose();
}

/** Build `gb` with its window ids as the "win" attribute. */
function withWindows(gb: GeoBuilder, ids: number[]): THREE.BufferGeometry {
	while (ids.length < gb.vertexCount) ids.push(0);
	const g = gb.build();
	g.setAttribute("win", new THREE.Float32BufferAttribute(ids, 1));
	return g;
}

/** Flat-roofed block, 1 x 1 x 1 from y = 0 (scaled per instance). */
function getBlockGeo(): THREE.BufferGeometry {
	if (blockGeo) return blockGeo;
	const gb = new GeoBuilder();
	const ids: number[] = [];
	gb.add(new THREE.BoxGeometry(1, 1, 1), mat(0, 0.5, 0), "paint", { paint: 1 });
	gb.add(new THREE.BoxGeometry(1.03, 0.035, 1.03), mat(0, 1, 0), "roofDark");
	gb.add(new THREE.BoxGeometry(1.01, 0.1, 1.01), mat(0, 0.05, 0), "darkMetal");
	windows(gb, [0.3, 0.5, 0.7, 0.88], [-0.28, 0, 0.28], ids);
	blockGeo = withWindows(gb, ids);
	return blockGeo;
}

/** House with a pitched roof: walls to y = 1, ridge at 1.45 along X. */
function getHouseGeo(): THREE.BufferGeometry {
	if (houseGeo) return houseGeo;
	const gb = new GeoBuilder();
	const ids: number[] = [];
	gb.add(new THREE.BoxGeometry(1, 1, 1), mat(0, 0.5, 0), "paint", { paint: 1 });
	const roof = new THREE.CylinderGeometry(0.62, 0.62, 1.06, 3, 1);
	roof.rotateZ(Math.PI / 2);
	gb.add(roof, mat(0, 1.14, 0, 0, 0, 0, 1, 1, 0.92), "roof");
	gb.add(new THREE.BoxGeometry(0.2, 0.3, 0.12), mat(0, 0.15, 0.51), "woodDark");
	windows(gb, [0.45, 0.78], [-0.3, 0.3], ids);
	houseGeo = withWindows(gb, ids);
	return houseGeo;
}

interface Plot {
	x: number;
	z: number;
	r: number;
}

/**
 * Buildings along both sides of every street: fronts a pavement's width
 * from the kerb, side by side so they read as continuous frontages, a
 * second row behind on the higher tiers. Anything that would reach the
 * road (another street, a corner) is skipped.
 */
function cityBlocks(
	info: TrackInfo,
	terrain: Terrain,
	mats: Materials,
	quality: Quality,
	amount: number,
	block: Block,
	keepOut: KeepOut,
	out: SetPieces,
): void {
	const t = info.track;
	const n = t.count;
	const r = rng(t.seed * 17 + 11);
	const plots: Plot[] = [];
	const blocks: { m: THREE.Matrix4; c: number }[] = [];
	const houses: { m: THREE.Matrix4; c: number }[] = [];
	const rowsOut = quality === "low" ? 1 : 2;
	const stepM = (quality === "low" ? 15 : 11) / Math.max(0.2, amount);
	const step = Math.max(1, Math.round(stepM / t.spacing));
	const clear = (x: number, z: number, need: number) => {
		// The canal's quays keep a pavement too.
		if (info.canalEdge(x, z) < need) return false;
		const near = info.nearest(x, z, need + info.maxHalfWidth + 2);
		return !near || near.edge >= need;
	};
	// Tram lines: rails and stops out from the road on both sides.
	for (const f of trackFeatures(t)) {
		if (f.kind !== Feature.Tram) continue;
		const S = sampleTrack(t, f.s + f.len / 2, emptyTrackSample());
		const reach = f.amp + f.half + 3;
		for (let l = -reach; l <= reach; l += 3)
			keepOut.push({ x: S.x + S.rx * l, z: S.z + S.rz * l, r: 5 });
	}
	// Along the main road, then the alley (both sides of each).
	const alley = info.alley;
	const paths = [
		{ P: t.position, T: t.tangent, n, hw: (i: number) => info.halfWidth(i) },
		...(alley
			? [
					{
						P: alley.position,
						T: alley.tangent,
						n: alley.count,
						hw: () => alley.width / 2,
					},
				]
			: []),
	];
	for (const path of paths)
		for (let i = 0; i < path.n; i += step) {
			const tx0 = path.T[i * 3] as number;
			const tz0 = path.T[i * 3 + 2] as number;
			const tl = Math.hypot(tx0, tz0) || 1;
			const tx = tx0 / tl;
			const tz = tz0 / tl;
			const rx = -tz;
			const rz = tx;
			const cx = path.P[i * 3] as number;
			const cz = path.P[i * 3 + 2] as number;
			for (const side of [-1, 1]) {
				let back = path.hw(i) + PAVEMENT;
				for (let row = 0; row < rowsOut; row++) {
					const house = r() < (row === 0 ? 0.45 : 0.25);
					const w = 9 + r() * 6;
					const d = 8 + r() * 5;
					const h = house ? 6 + r() * 3 : 9 + r() * (row === 0 ? 14 : 22);
					const off = back + d / 2;
					back += d + 1.5;
					const x = cx + rx * side * off;
					const z = cz + rz * side * off;
					const rad = Math.min(w, d) * 0.48;
					if (plots.some((p) => Math.hypot(p.x - x, p.z - z) < p.r + rad))
						continue;
					if (keepOut.some((k) => Math.hypot(k.x - x, k.z - z) < k.r + rad))
						continue;
					// Centre and four corners all a pavement clear of any road.
					let ok = clear(x, z, PAVEMENT + d / 2 - 0.5);
					for (const [a, b] of [
						[-1, -1],
						[1, -1],
						[-1, 1],
						[1, 1],
					] as const) {
						if (!ok) break;
						ok = clear(
							x + tx * a * w * 0.5 + rx * b * d * 0.5,
							z + tz * a * w * 0.5 + rz * b * d * 0.5,
							PAVEMENT,
						);
					}
					if (!ok) continue;
					const lk = terrain.lake;
					if (lk && Math.hypot(x - lk.x, z - lk.z) < lk.r + rad + 4) continue;
					plots.push({ x, z, r: rad });
					keepOut.push({ x, z, r: Math.max(w, d) * 0.62 });
					const y = terrain.heightAt(x, z) - 0.3;
					_q.setFromAxisAngle(_up, Math.atan2(-tz, tx));
					_p.set(x, y, z);
					_s.set(w, h, d);
					const m = new THREE.Matrix4().compose(_p, _q, _s);
					const c = WALLS[Math.floor(r() * WALLS.length)] as number;
					(house ? houses : blocks).push({ m, c });
					block(x, z, Math.max(w, d) * 0.6, y + h * (house ? 1.45 : 1.04));
				}
			}
		}
	for (const [list, geo, name] of [
		[blocks, getBlockGeo(), "city-blocks"],
		[houses, getHouseGeo(), "city-houses"],
	] as const) {
		if (!list.length) continue;
		const g = geo.clone();
		const paint = new Float32Array(list.length * 3);
		list.forEach((b, k) => {
			_c.setHex(b.c, THREE.SRGBColorSpace);
			paint.set([_c.r, _c.g, _c.b], k * 3);
		});
		g.setAttribute("paint", new THREE.InstancedBufferAttribute(paint, 3));
		const im = new THREE.InstancedMesh(g, mats.building, list.length);
		list.forEach((b, k) => {
			im.setMatrixAt(k, b.m);
		});
		im.computeBoundingSphere();
		im.castShadow = true;
		im.receiveShadow = true;
		im.name = name;
		out.objects.push(im);
		out.geometries.push(g);
	}
}

/**
 * The roundabout (track.ts streetsPolygon): the tightest long same-way turn,
 * at least 140 degrees within 60 m. Its centre is where the inward normals
 * of the turn agree; null when the track has none.
 */
export function findRoundabout(
	info: TrackInfo,
): { x: number; z: number; r: number } | null {
	const t = info.track;
	const n = t.count;
	const win = Math.max(4, Math.round(60 / t.spacing));
	let best = 0;
	let at = -1;
	let sum = 0;
	for (let i = 0; i < win; i++)
		sum += (info.curvature[i] as number) * t.spacing;
	for (let i = 0; i < n; i++) {
		if (Math.abs(sum) > best) {
			best = Math.abs(sum);
			at = i;
		}
		sum +=
			((info.curvature[(i + win) % n] as number) -
				(info.curvature[i] as number)) *
			t.spacing;
	}
	if (best < 2.45 || at < 0) return null;
	// Inward normal: both signs tried, keep the one whose centres agree.
	let pick: { x: number; z: number; r: number; spread: number } | null = null;
	for (const sgn of [-1, 1]) {
		let sx = 0;
		let sz = 0;
		let sr = 0;
		let cnt = 0;
		const pts: [number, number][] = [];
		for (let k = 0; k < win; k++) {
			const i = (at + k) % n;
			const kk = Math.abs(info.curvature[i] as number);
			if (kk < 1 / 60) continue;
			const tx0 = t.tangent[i * 3] as number;
			const tz0 = t.tangent[i * 3 + 2] as number;
			const tl = Math.hypot(tx0, tz0) || 1;
			const R = 1 / kk;
			const x = info.px(i) + (-tz0 / tl) * sgn * R;
			const z = info.pz(i) + (tx0 / tl) * sgn * R;
			pts.push([x, z]);
			sx += x;
			sz += z;
			sr += R;
			cnt++;
		}
		if (cnt < 4) continue;
		const cx = sx / cnt;
		const cz = sz / cnt;
		let spread = 0;
		for (const [x, z] of pts) spread += Math.hypot(x - cx, z - cz);
		spread /= cnt;
		if (!pick || spread < pick.spread)
			pick = { x: cx, z: cz, r: sr / cnt, spread };
	}
	return pick && pick.spread < pick.r * 0.6 ? pick : null;
}

/** A fountain monument in the roundabout's island (one mesh). */
function monument(
	info: TrackInfo,
	terrain: Terrain,
	mats: Materials,
	block: Block,
	out: SetPieces,
): void {
	const ra = findRoundabout(info);
	if (!ra) return;
	const near = info.nearest(ra.x, ra.z, ra.r + info.maxHalfWidth + 4);
	const island = near ? near.edge - 1 : ra.r;
	if (island < 2.5) return;
	const y = terrain.heightAt(ra.x, ra.z);
	const gb = new GeoBuilder();
	const R = Math.min(island, 14);
	gb.add(
		new THREE.CylinderGeometry(R, R + 0.2, 0.4, 28),
		mat(0, 0.2, 0),
		"rockDark",
		{ flat: false },
	);
	gb.add(
		new THREE.CylinderGeometry(R - 0.5, R - 0.5, 0.42, 28),
		mat(0, 0.22, 0),
		"grass",
		{ flat: false },
	);
	const B = Math.min(R * 0.55, 5);
	gb.add(
		new THREE.CylinderGeometry(B, B + 0.2, 0.8, 20),
		mat(0, 0.5, 0),
		"rock",
		{ flat: false },
	);
	gb.add(
		new THREE.CylinderGeometry(B - 0.35, B - 0.35, 0.82, 20),
		mat(0, 0.52, 0),
		"water",
		{ flat: false },
	);
	gb.add(new THREE.CylinderGeometry(0.7, 0.9, 3.2, 8), mat(0, 2.2, 0), "rock");
	gb.add(
		new THREE.CylinderGeometry(1.6, 1.2, 0.35, 12),
		mat(0, 3.9, 0),
		"rockDark",
	);
	gb.add(
		new THREE.CylinderGeometry(0.35, 0.45, 2.6, 8),
		mat(0, 5.3, 0),
		"wall",
	);
	gb.add(
		new THREE.OctahedronGeometry(0.9, 0),
		mat(0, 7.2, 0, 0.3, 0.6, 0),
		"yellow",
	);
	const geo = gb.build();
	const mesh = new THREE.Mesh(geo, mats.world);
	mesh.position.set(ra.x, y - 0.1, ra.z);
	mesh.castShadow = true;
	mesh.receiveShadow = true;
	mesh.name = "roundabout-monument";
	block(ra.x, ra.z, 2, y + 8.2);
	out.objects.push(mesh);
	out.geometries.push(geo);
}

/* ------------------------------------------------------------------------ */
/* Skyway                                                                    */

/** Hoop colours (linear-ish neon), cycled. */
const HOOP_COLS = [0xff4fd8, 0x5ef0ff, 0xb57bff, 0xffd84f, 0x5effa8, 0xff7a4f];

let hoopMat: THREE.MeshBasicNodeMaterial | null = null;
/** Unlit and emissive (it blooms), colour per instance; shared, built once. */
function getHoopMat(): THREE.MeshBasicNodeMaterial {
	if (hoopMat) return hoopMat;
	const m = new THREE.MeshBasicNodeMaterial({ fog: true });
	m.name = "hoop-glow";
	const c = attribute("lcol", "vec4");
	m.colorNode = vec4(mix(vec3(0.1), c.rgb.mul(1.4), clamp(c.w, 0, 1)), 1);
	m.mrtNode = mrt({ emissive: vec4(c.rgb.mul(c.w), 1) });
	hoopMat = m;
	return m;
}

/** Glowing hoops: half around the road (it threads them), half floating free. */
function hoops(info: TrackInfo, count: number, out: SetPieces): void {
	const t = info.track;
	const n = t.count;
	const r = rng(t.seed * 23 + 5);
	const geo = new THREE.TorusGeometry(1, 0.07, 6, 40);
	const lcol = new Float32Array(count * 4);
	const mats4: THREE.Matrix4[] = [];
	const used: number[] = [];
	const start = (t.gates[0] ?? 0) / t.spacing;
	for (let k = 0; k < count * 6 && mats4.length < count; k++) {
		const i = Math.floor(r() * n);
		const ds =
			Math.min(Math.abs(i - start), n - Math.abs(i - start)) * t.spacing;
		if (ds < 60) continue;
		if (
			used.some(
				(u) => Math.min(Math.abs(u - i), n - Math.abs(u - i)) * t.spacing < 55,
			)
		)
			continue;
		used.push(i);
		const T = _p.fromArray(t.tangent, i * 3).clone();
		const N = new THREE.Vector3().fromArray(t.normal, i * 3);
		const Rt = new THREE.Vector3().fromArray(t.right, i * 3);
		const around = mats4.length % 2 === 0;
		const c = new THREE.Vector3(info.px(i), info.py(i), info.pz(i));
		let rad: number;
		if (around) {
			rad = info.halfWidth(i) + 4 + r() * 3;
			c.addScaledVector(N, rad * 0.35);
		} else {
			rad = 5 + r() * 9;
			const side = r() < 0.5 ? -1 : 1;
			c.addScaledVector(Rt, side * (info.halfWidth(i) + 30 + r() * 70));
			c.y += -15 + r() * 40;
			T.applyAxisAngle(_up, (r() - 0.5) * 1.2);
		}
		// Torus lies in XY: its axis (local Z) along the road tangent.
		_q.setFromUnitVectors(new THREE.Vector3(0, 0, 1), T.normalize());
		_s.set(rad, rad, rad);
		mats4.push(new THREE.Matrix4().compose(c, _q, _s));
		_c.setHex(
			HOOP_COLS[mats4.length % HOOP_COLS.length] as number,
			THREE.SRGBColorSpace,
		);
		lcol.set([_c.r, _c.g, _c.b, 1.6], (mats4.length - 1) * 4);
	}
	if (!mats4.length) {
		geo.dispose();
		return;
	}
	geo.setAttribute(
		"lcol",
		new THREE.InstancedBufferAttribute(lcol.subarray(0, mats4.length * 4), 4),
	);
	const im = new THREE.InstancedMesh(geo, getHoopMat(), mats4.length);
	mats4.forEach((m, k) => {
		im.setMatrixAt(k, m);
	});
	im.computeBoundingSphere();
	im.castShadow = false;
	im.receiveShadow = false;
	im.name = "hoops";
	out.objects.push(im);
	out.geometries.push(geo);
}

/** The set pieces of `look`'s environment (empty for the others). */
export function buildSetPieces(
	info: TrackInfo,
	terrain: Terrain,
	mats: Materials,
	quality: Quality,
	look: Look,
	block: Block,
	keepOut: KeepOut,
): SetPieces {
	const out: SetPieces = { objects: [], geometries: [] };
	const sc = look.scenery;
	if (sc.buildings) {
		monument(info, terrain, mats, block, out);
		cityBlocks(info, terrain, mats, quality, sc.buildings, block, keepOut, out);
	}
	if (sc.hoops) hoops(info, sc.hoops, out);
	return out;
}
