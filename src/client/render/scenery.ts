// Seeded scenery: instanced trees/rocks/bushes in spatial tiles (so far tiles
// are frustum culled), plus a few landmarks: grandstand with a bouncing crowd,
// flag row, windmill and drifting hot-air balloons.
import * as THREE from "three/webgpu";
import { GeoBuilder, mat } from "./geom.ts";
import type { Quality } from "./index.ts";
import type { Materials } from "./materials.ts";
import { type ColorName, KART_PAINTS, palUV } from "./palette.ts";
import { fbm, hash2, rng } from "./rng.ts";
import type { Terrain } from "./terrain.ts";
import type { TrackInfo } from "./trackinfo.ts";

export interface Scenery {
	group: THREE.Group;
	update(time: number): void;
	/**
	 * Highest scenery point (world Y) within a few metres of (x, z), or -Infinity
	 * where there is nothing tall. Lets cameras keep clear of props and trees.
	 */
	skyline(x: number, z: number): number;
	dispose(): void;
}

interface Shapes {
	/** variant 0 = round tree, 1 = pine. */
	trees: THREE.BufferGeometry;
	/** variant 0 = bush, 1 = rock. */
	small: THREE.BufferGeometry;
	person: THREE.BufferGeometry;
	balloon: THREE.BufferGeometry;
}

let shapes: Shapes | null = null;

function jitter(geo: THREE.BufferGeometry, amt: number, seed: number) {
	const p = geo.getAttribute("position");
	const r = rng(seed);
	const map = new Map<string, [number, number, number]>();
	for (let i = 0; i < p.count; i++) {
		const k = `${p.getX(i).toFixed(3)},${p.getY(i).toFixed(3)},${p.getZ(i).toFixed(3)}`;
		let o = map.get(k);
		if (!o) {
			o = [(r() - 0.5) * amt, (r() - 0.5) * amt, (r() - 0.5) * amt];
			map.set(k, o);
		}
		p.setXYZ(i, p.getX(i) + o[0], p.getY(i) + o[1], p.getZ(i) + o[2]);
	}
	return geo;
}

/** Shared base shapes (built once, reused across tracks). */
function getShapes(): Shapes {
	if (shapes) return shapes;
	const round = new GeoBuilder()
		.add(
			new THREE.CylinderGeometry(0.22, 0.36, 2.6, 6),
			mat(0, 1.3, 0),
			"trunk",
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(2.0, 1), 0.35, 1),
			mat(0, 3.9, 0, 0, 0, 0, 1, 0.92, 1),
			"leaf0",
			{ paint: 2 },
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(1.35, 0), 0.2, 2),
			mat(1.15, 3.2, 0.35),
			"leaf0",
			{ paint: 2 },
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(1.25, 0), 0.2, 3),
			mat(-0.8, 4.9, -0.5),
			"leaf0",
			{ paint: 2 },
		)
		.build();
	const pine = new GeoBuilder()
		.add(new THREE.CylinderGeometry(0.2, 0.3, 2.2, 6), mat(0, 1.1, 0), "trunk")
		.add(new THREE.ConeGeometry(2.1, 2.9, 7), mat(0, 2.9, 0), "pine0")
		.add(
			new THREE.ConeGeometry(1.65, 2.5, 7),
			mat(0, 4.4, 0, 0, 0.4, 0),
			"pine0",
		)
		.add(
			new THREE.ConeGeometry(1.15, 2.1, 7),
			mat(0, 5.8, 0, 0, 0.8, 0),
			"pine1",
		)
		.build();
	const rock = new GeoBuilder()
		.add(
			jitter(new THREE.IcosahedronGeometry(1, 0), 0.45, 9),
			mat(0, 0.25, 0, 0, 0, 0, 1, 0.7, 1),
			"rock",
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(0.55, 0), 0.25, 10),
			mat(0.85, 0.1, 0.3),
			"rockDark",
		)
		.build();
	const bush = new GeoBuilder()
		.add(
			jitter(new THREE.IcosahedronGeometry(0.85, 0), 0.25, 4),
			mat(0, 0.5, 0),
			"leaf0",
			{
				paint: 2,
			},
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(0.6, 0), 0.2, 5),
			mat(0.7, 0.35, 0.2),
			"leaf0",
			{
				paint: 2,
			},
		)
		.add(
			jitter(new THREE.IcosahedronGeometry(0.55, 0), 0.2, 6),
			mat(-0.6, 0.35, -0.25),
			"leaf0",
			{
				paint: 2,
			},
		)
		.add(
			new THREE.IcosahedronGeometry(0.12, 0),
			mat(0.3, 1.25, 0.4),
			"bushFlower",
		)
		.add(
			new THREE.IcosahedronGeometry(0.12, 0),
			mat(-0.5, 0.95, 0.5),
			"bushFlower",
		)
		.add(
			new THREE.IcosahedronGeometry(0.12, 0),
			mat(0.9, 0.8, -0.3),
			"bushFlower",
		)
		.build();
	const person = new GeoBuilder()
		.add(
			new THREE.CylinderGeometry(0.2, 0.26, 0.62, 6),
			mat(0, 0.31, 0),
			"crowd0",
			{
				paint: 2,
			},
		)
		.add(new THREE.IcosahedronGeometry(0.17, 1), mat(0, 0.8, 0), "skin", {
			flat: false,
		})
		.build();
	// Balloon: lathe profile in 12 coloured gores (alternating paint / white).
	const prof: THREE.Vector2[] = [];
	for (let k = 0; k <= 12; k++) {
		const a = (k / 12) * Math.PI;
		const r = Math.sin(a) * (k < 8 ? 5 : 5 - (k - 8) * 0.6);
		prof.push(new THREE.Vector2(Math.max(0.6, r), -Math.cos(a) * 6));
	}
	prof[prof.length - 1] = new THREE.Vector2(0.01, 6);
	prof.reverse();
	const bb = new GeoBuilder();
	for (let g = 0; g < 12; g++) {
		bb.add(
			new THREE.LatheGeometry(
				prof,
				1,
				(g / 12) * Math.PI * 2,
				(Math.PI * 2) / 12,
			),
			mat(0, 9, 0),
			g % 2 ? "white" : "paint",
			{ paint: g % 2 ? 0 : 1, flat: false },
		);
	}
	bb.add(new THREE.BoxGeometry(1.4, 1.1, 1.4), mat(0, 0.55, 0), "basket");
	for (const [x, z] of [
		[0.6, 0.6],
		[-0.6, 0.6],
		[0.6, -0.6],
		[-0.6, -0.6],
	] as const) {
		bb.add(
			new THREE.CylinderGeometry(0.03, 0.03, 2.4, 3),
			mat(x, 2.2, z),
			"woodDark",
		);
	}
	shapes = {
		trees: combine([round, pine]),
		small: combine([bush, rock]),
		person,
		balloon: bb.build(),
	};
	return shapes;
}

/** Concatenate geometries, tagging each one's vertices with "variant" = index. */
function combine(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
	const names = ["position", "normal", "uv"] as const;
	const out = new THREE.BufferGeometry();
	let total = 0;
	for (const g of geos) total += g.getAttribute("position").count;
	for (const name of names) {
		const size = name === "uv" ? 2 : 3;
		const arr = new Float32Array(total * size);
		let o = 0;
		for (const g of geos) {
			const a = g.getAttribute(name).array as Float32Array;
			arr.set(a, o);
			o += a.length;
		}
		out.setAttribute(name, new THREE.BufferAttribute(arr, size));
	}
	const variant = new Float32Array(total);
	let o = 0;
	geos.forEach((g, i) => {
		const c = g.getAttribute("position").count;
		variant.fill(i, o, o + c);
		o += c;
		g.dispose();
	});
	out.setAttribute("variant", new THREE.BufferAttribute(variant, 1));
	out.computeBoundingSphere();
	return out;
}

/**
 * Instanced capacity floor. Below the uniform-buffer limit (64 KB = 1024
 * matrices) three bakes the instance count into the shader, so every tile
 * with a different count became its own program (and new tracks compiled
 * fresh ones). Past it, instance matrices are vertex attributes and one
 * program serves every count; `mesh.count` limits what is drawn.
 */
const INSTANCE_CAPACITY = 1025;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

/** Builds the scenery in steps (see buildTerrain). */
export function* buildScenery(
	info: TrackInfo,
	terrain: Terrain,
	mats: Materials,
	quality: Quality,
): Generator<void, Scenery, void> {
	const sh = getShapes();
	const t = info.track;
	const seed = t.seed;
	const r = rng(seed * 7 + 3);
	const group = new THREE.Group();
	group.name = "scenery";
	const disposables: THREE.BufferGeometry[] = [];
	/** Tile geometries that borrow the shared base attributes. */
	const tileGeos: THREE.BufferGeometry[] = [];
	const density = 0.35 + t.theme.scenery * 0.9;
	const low = quality === "low";

	// --- Landmark anchors (start straight) so scatter can keep clear of them.
	const s0 = t.gates[0] ?? 0;
	const n = t.count;
	const idxAt = (s: number) => ((Math.round(s / t.spacing) % n) + n) % n;
	const hframe = (i: number) => {
		const tx = t.tangent[i * 3] as number;
		const tz = t.tangent[i * 3 + 2] as number;
		const l = Math.hypot(tx, tz) || 1;
		return { tx: tx / l, tz: tz / l, rx: -tz / l, rz: tx / l };
	};
	// Stand on the outside of the start area (opposite to local curvature sign).
	const gi = idxAt(s0 + 22);
	let curvSum = 0;
	for (let k = -60; k <= 60; k++)
		curvSum += info.curvature[idxAt(s0 + k)] as number;
	const standSide = curvSum > 0 ? -1 : 1;
	const fr = hframe(gi);
	const standOff = info.halfWidth(gi) + 11;
	const standX = info.px(gi) + fr.rx * standSide * standOff;
	const standZ = info.pz(gi) + fr.rz * standSide * standOff;
	const keepOut: { x: number; z: number; r: number }[] = [
		{ x: standX, z: standZ, r: 30 },
	];

	// --- Windmill on a hill, 80-220 m from the road.
	let mill: { x: number; z: number; y: number; face: number } | null = null;
	for (let k = 0; k < 80 && !mill; k++) {
		const i = Math.floor(r() * n);
		const f = hframe(i);
		const side = r() < 0.5 ? -1 : 1;
		const off = 70 + r() * 110;
		const x = info.px(i) + f.rx * side * off;
		const z = info.pz(i) + f.rz * side * off;
		const near = info.nearest(x, z, 60);
		if (near) continue;
		if (
			terrain.lake &&
			Math.hypot(x - terrain.lake.x, z - terrain.lake.z) < terrain.lake.r * 1.6
		)
			continue;
		mill = {
			x,
			z,
			y: terrain.heightAt(x, z),
			face: Math.atan2(info.px(i) - x, info.pz(i) - z),
		};
		keepOut.push({ x, z, r: 12 });
	}

	yield;
	// --- Skyline: coarse grid of the tallest thing in each cell (camera clearance).
	const SKY_CELL = 4;
	const skyX0 = terrain.minX;
	const skyZ0 = terrain.minZ;
	const skyW = Math.max(1, Math.ceil((terrain.maxX - terrain.minX) / SKY_CELL));
	const skyH = Math.max(1, Math.ceil((terrain.maxZ - terrain.minZ) / SKY_CELL));
	const sky = new Float32Array(skyW * skyH).fill(-Infinity);
	/** Raise the skyline to `top` over a disc of radius `rad` around (x, z). */
	const block = (x: number, z: number, rad: number, top: number) => {
		const i0 = Math.max(0, Math.floor((x - rad - skyX0) / SKY_CELL));
		const i1 = Math.min(skyW - 1, Math.floor((x + rad - skyX0) / SKY_CELL));
		const j0 = Math.max(0, Math.floor((z - rad - skyZ0) / SKY_CELL));
		const j1 = Math.min(skyH - 1, Math.floor((z + rad - skyZ0) / SKY_CELL));
		for (let j = j0; j <= j1; j++) {
			for (let i = i0; i <= i1; i++) {
				const k = j * skyW + i;
				if ((sky[k] as number) < top) sky[k] = top;
			}
		}
	};
	const skyline = (x: number, z: number) => {
		const i = Math.floor((x - skyX0) / SKY_CELL);
		const j = Math.floor((z - skyZ0) / SKY_CELL);
		if (i < 0 || j < 0 || i >= skyW || j >= skyH) return -Infinity;
		return sky[j * skyW + i] as number;
	};

	// --- Scatter.
	const TILE = 360;
	type Kind = "round" | "pine" | "rock" | "bush";
	const tiles = new Map<string, Record<Kind, THREE.Matrix4[]>>();
	const push = (kind: Kind, x: number, z: number, m: THREE.Matrix4) => {
		const key = `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
		let tl = tiles.get(key);
		if (!tl) {
			tl = { round: [], pine: [], rock: [], bush: [] };
			tiles.set(key, tl);
		}
		tl[kind].push(m.clone());
	};
	const cell = (low ? 13 : 8.5) / Math.sqrt(density);
	const pineBias = fbm(seed * 0.37, 1.3, seed, 1);
	for (let z = terrain.minZ + 20; z < terrain.maxZ - 20; z += cell) {
		for (let x = terrain.minX + 20; x < terrain.maxX - 20; x += cell) {
			const jx =
				x + (hash2(Math.round(x), Math.round(z), seed) - 0.5) * cell * 0.9;
			const jz =
				z + (hash2(Math.round(z), Math.round(x), seed + 1) - 0.5) * cell * 0.9;
			const grove = fbm(jx * 0.009, jz * 0.009, seed + 5, 3);
			const pick = hash2(Math.round(jx * 3), Math.round(jz * 3), seed + 2);
			const near = info.nearest(jx, jz, 40);
			const edge = near ? near.edge : 99;
			if (edge < 9) continue;
			let skip = false;
			for (const k of keepOut) {
				if (Math.hypot(jx - k.x, jz - k.z) < k.r) skip = true;
			}
			if (skip) continue;
			const lk = terrain.lake;
			if (lk && Math.hypot(jx - lk.x, jz - lk.z) < lk.r * 1.9) continue;
			const y = terrain.heightAt(jx, jz);
			const rot = pick * Math.PI * 2;
			let kind: Kind | null = null;
			let scale = 1;
			if (grove > 0.53 && edge > 14) {
				const pine =
					fbm(jx * 0.004, jz * 0.004, seed + 9, 2) + (pineBias - 0.5) * 0.4;
				kind = pine > 0.52 ? "pine" : "round";
				scale = 0.8 + pick * 0.75;
			} else if (pick < 0.05 * density + 0.02 && edge > 11) {
				kind = "round";
				scale = 1 + pick * 4;
			} else if (pick > 0.94) {
				kind = "rock";
				scale = 0.6 + (pick - 0.94) * 30;
			} else if (pick > 0.86 && edge > 10) {
				kind = "bush";
				scale = 0.7 + (pick - 0.86) * 6;
			}
			if (!kind) continue;
			// Fewer objects far out (they are mostly silhouettes on hills).
			if (edge > 220 && pick > 0.55) continue;
			_q.setFromAxisAngle(_up, rot);
			const sy = kind === "rock" ? scale * (0.6 + pick * 0.5) : scale;
			_s.set(scale, sy, scale);
			_p.set(jx, y - 0.15, jz);
			_m.compose(_p, _q, _s);
			push(kind, jx, jz, _m);
			if (kind === "round" || kind === "pine")
				block(jx, jz, 2.4 * scale + 1, y + 7.2 * scale);
		}
		yield;
	}
	// One instanced mesh per tile and group (trees / small stuff). The shared
	// base attributes are referenced, not copied; only "kind" is per tile.
	const groups: [THREE.BufferGeometry, [Kind, number][], boolean, string][] = [
		[
			sh.trees,
			[
				["round", 0],
				["pine", 1],
			],
			true,
			"trees",
		],
		[
			sh.small,
			[
				["bush", 0],
				["rock", 1],
			],
			false,
			"small",
		],
	];
	for (const tl of tiles.values()) {
		for (const [base, kinds, shadow, name] of groups) {
			const mats4: THREE.Matrix4[] = [];
			const kindVals: number[] = [];
			for (const [kind, v] of kinds) {
				for (const m of tl[kind]) {
					mats4.push(m);
					kindVals.push(v);
				}
			}
			if (mats4.length === 0) continue;
			const cap = Math.max(mats4.length, INSTANCE_CAPACITY);
			const g = new THREE.BufferGeometry();
			for (const a of ["position", "normal", "uv", "variant"]) {
				g.setAttribute(a, base.getAttribute(a));
			}
			const kindArr = new Float32Array(cap);
			kindArr.set(kindVals);
			g.setAttribute("kind", new THREE.InstancedBufferAttribute(kindArr, 1));
			g.boundingSphere = base.boundingSphere;
			tileGeos.push(g);
			const im = new THREE.InstancedMesh(g, mats.foliage, cap);
			im.count = mats4.length;
			mats4.forEach((m, k) => {
				im.setMatrixAt(k, m);
			});
			im.instanceMatrix.needsUpdate = true;
			im.computeBoundingSphere();
			im.castShadow = shadow;
			im.receiveShadow = true;
			im.name = `scatter-${name}`;
			group.add(im);
		}
		yield;
	}

	yield;
	// --- Grandstand with crowd.
	const stand = new GeoBuilder();
	const standLen = 34;
	const tiers = 6;
	const standY = Math.max(terrain.heightAt(standX, standZ), info.py(gi) - 0.3);
	for (let k = 0; k < tiers; k++) {
		stand.add(
			new THREE.BoxGeometry(standLen, 0.8, 1.25),
			mat(0, 0.4 + k * 0.8, -k * 1.25 - 0.62),
			k % 2 ? "stand" : "offWhite",
		);
		stand.add(
			new THREE.BoxGeometry(standLen, 0.18, 0.5),
			mat(0, 0.8 + k * 0.8 + 0.09, -k * 1.25 - 0.95),
			"standSeat",
		);
	}
	// Solid base so the stand never floats on sloped ground.
	stand.add(
		new THREE.BoxGeometry(standLen + 0.6, 6, tiers * 1.25),
		mat(0, -3, -tiers * 0.625),
		"darkMetal",
	);
	stand.add(
		new THREE.BoxGeometry(standLen + 0.6, 6.5, 0.4),
		mat(0, 3.25, -tiers * 1.25 - 0.2),
		"wall",
	);
	for (let k = 0; k <= 4; k++) {
		const x = -standLen / 2 + (k / 4) * standLen;
		stand.add(
			new THREE.BoxGeometry(0.3, 4, 0.3),
			mat(x, 6.8, -tiers * 1.25 - 0.1),
			"metal",
		);
		stand.add(
			new THREE.BoxGeometry(0.25, 2.8, 0.25),
			mat(x, 7.6, -0.4),
			"metal",
		);
	}
	stand.add(
		new THREE.BoxGeometry(standLen + 2, 0.35, tiers * 1.25 + 2),
		mat(0, 9.0, -tiers * 0.625, 0.12, 0, 0),
		"roof",
	);
	// Striped awning edge.
	for (let k = 0; k < 18; k++) {
		const x = -standLen / 2 - 1 + (k + 0.5) * ((standLen + 2) / 18);
		stand.add(
			new THREE.BoxGeometry((standLen + 2) / 18, 0.6, 0.08),
			mat(x, 8.55, 1.05, 0.12, 0, 0),
			k % 2 ? "white" : "roof",
		);
	}
	const standGeo = stand.build();
	disposables.push(standGeo);
	const standMesh = new THREE.Mesh(standGeo, mats.world);
	const zAxis = new THREE.Vector3(-fr.rx * standSide, 0, -fr.rz * standSide);
	const xAxis = new THREE.Vector3().crossVectors(_up, zAxis);
	const standM = new THREE.Matrix4().makeBasis(xAxis, _up, zAxis);
	standM.setPosition(standX, standY, standZ);
	standMesh.matrixAutoUpdate = false;
	standMesh.matrix.copy(standM);
	standMesh.castShadow = true;
	standMesh.receiveShadow = true;
	standMesh.name = "grandstand";
	group.add(standMesh);
	// Roof footprint (it overhangs the front by ~2 m): a row of discs.
	for (let x = -standLen / 2 - 1; x <= standLen / 2 + 1; x += 2) {
		for (const zz of [1.5, -tiers * 0.625, -tiers * 1.25 - 1]) {
			_p.set(x, 0, zz).applyMatrix4(standM);
			block(_p.x, _p.z, 2.5, standY + 10);
		}
	}

	const people: THREE.Matrix4[] = [];
	const rp = rng(seed + 404);
	for (let k = 0; k < tiers; k++) {
		for (
			let x = -standLen / 2 + 0.6;
			x < standLen / 2 - 0.4;
			x += low ? 1.3 : 0.85
		) {
			if (rp() < 0.18) continue;
			_m.makeTranslation(
				x + (rp() - 0.5) * 0.3,
				0.8 + k * 0.8,
				-k * 1.25 - 0.45,
			);
			people.push(_m.clone().premultiply(standM));
		}
	}
	const crowd = new THREE.InstancedMesh(
		sh.person,
		mats.crowd,
		Math.max(INSTANCE_CAPACITY, people.length),
	);
	people.forEach((m, k) => {
		crowd.setMatrixAt(k, m);
	});
	crowd.count = people.length;
	crowd.computeBoundingSphere();
	crowd.castShadow = false;
	crowd.receiveShadow = true;
	crowd.name = "crowd";
	group.add(crowd);

	yield;
	// --- Flag row on the other side of the start straight.
	const poles: { x: number; y: number; z: number }[] = [];
	const fpos: number[] = [];
	const fnrm: number[] = [];
	const fuv: number[] = [];
	const fw: number[] = [];
	const pushV = (
		x: number,
		y: number,
		z: number,
		nx: number,
		ny: number,
		nz: number,
		col: ColorName,
		cloth: boolean,
		w: number,
	) => {
		const [u, vv] = palUV(col);
		fpos.push(x, y, z);
		fnrm.push(nx, ny, nz);
		fuv.push(u, vv + (cloth ? 1 : 0));
		fw.push(w);
	};
	const flagCols: ColorName[] = [
		"flag0",
		"flag1",
		"flag2",
		"flag3",
		"flag4",
		"flag5",
	];
	let fk = 0;
	for (let ds = -34; ds <= 40; ds += 8.5) {
		const i = idxAt(s0 + ds);
		const f = hframe(i);
		const off = info.halfWidth(i) + 3.2;
		const bx = info.px(i) - f.rx * standSide * off;
		const bz = info.pz(i) - f.rz * standSide * off;
		const by = Math.min(terrain.heightAt(bx, bz), info.py(i));
		// Pole (a thin box) from the world-material builder below.
		poles.push({ x: bx, y: by, z: bz });
		const col = flagCols[fk++ % flagCols.length] as ColorName;
		const W = 2.0;
		const Hh = 1.2;
		const SEG = 8;
		const top = by + 6.2;
		for (let sgm = 0; sgm < SEG; sgm++) {
			const w0 = sgm / SEG;
			const w1 = (sgm + 1) / SEG;
			const x0 = bx - f.tx * W * w0;
			const z0 = bz - f.tz * W * w0;
			const x1 = bx - f.tx * W * w1;
			const z1 = bz - f.tz * W * w1;
			const nx = f.rx;
			const nz = f.rz;
			const tri = (
				a: [number, number, number, number],
				b: [number, number, number, number],
				c: [number, number, number, number],
			) => {
				for (const p of [a, b, c])
					pushV(p[0], p[1], p[2], nx, 0, nz, col, true, p[3]);
			};
			const A: [number, number, number, number] = [x0, top, z0, w0];
			const B: [number, number, number, number] = [x1, top, z1, w1];
			const C: [number, number, number, number] = [x1, top - Hh, z1, w1];
			const D: [number, number, number, number] = [x0, top - Hh, z0, w0];
			tri(A, B, C);
			tri(A, C, D);
		}
	}
	const flagGeo = new THREE.BufferGeometry();
	flagGeo.setAttribute("position", new THREE.Float32BufferAttribute(fpos, 3));
	flagGeo.setAttribute("normal", new THREE.Float32BufferAttribute(fnrm, 3));
	flagGeo.setAttribute("uv", new THREE.Float32BufferAttribute(fuv, 2));
	flagGeo.setAttribute("flagw", new THREE.Float32BufferAttribute(fw, 1));
	flagGeo.computeBoundingSphere();
	disposables.push(flagGeo);
	const flags = new THREE.Mesh(flagGeo, mats.flag);
	flags.castShadow = true;
	flags.receiveShadow = true;
	flags.name = "flags";
	group.add(flags);

	yield;
	// --- Static landmark props (poles, windmill tower).
	const props = new GeoBuilder();
	for (const p of poles) {
		props.add(
			new THREE.CylinderGeometry(0.07, 0.09, 6.6, 6),
			mat(p.x, p.y + 3.1, p.z),
			"metal",
		);
		props.add(
			new THREE.SphereGeometry(0.14, 8, 6),
			mat(p.x, p.y + 6.45, p.z),
			"yellow",
			{
				flat: false,
			},
		);
	}
	for (const p of poles) block(p.x, p.z, 1.5, p.y + 6.7);
	poles.length = 0;
	let blades: THREE.Mesh | null = null;
	if (mill) {
		block(mill.x, mill.z, 10, mill.y + 20);
		const base = new THREE.Matrix4().makeRotationY(mill.face);
		base.setPosition(mill.x, mill.y - 0.5, mill.z);
		const L = (
			g: THREE.BufferGeometry,
			m: THREE.Matrix4,
			c: ColorName,
			flat = true,
		) => props.add(g, m.premultiply(base), c, { flat });
		L(new THREE.CylinderGeometry(2.3, 3.4, 12, 8), mat(0, 6, 0), "wall");
		L(new THREE.CylinderGeometry(3.5, 3.6, 0.6, 8), mat(0, 0.3, 0), "rockDark");
		L(new THREE.ConeGeometry(3.0, 3.6, 8), mat(0, 13.8, 0), "roof");
		L(new THREE.BoxGeometry(1.3, 2.2, 0.4), mat(0, 1.1, 3.25), "woodDark");
		for (const y of [5, 8.5])
			L(
				new THREE.BoxGeometry(0.9, 1.1, 0.3),
				mat(0, y, 2.85 - (y - 5) * 0.1),
				"glassBlue",
			);
		L(
			new THREE.CylinderGeometry(0.35, 0.35, 2.2, 8),
			mat(0, 11.6, 2.6, Math.PI / 2, 0, 0),
			"darkMetal",
		);
		const bb = new GeoBuilder();
		bb.add(
			new THREE.CylinderGeometry(0.55, 0.55, 0.6, 8),
			mat(0, 0, 0, Math.PI / 2, 0, 0),
			"red",
		);
		for (let k = 0; k < 4; k++) {
			const a = (k / 4) * Math.PI * 2;
			const ca = Math.cos(a);
			const sa = Math.sin(a);
			bb.add(
				new THREE.BoxGeometry(0.22, 7.5, 0.18),
				mat(-sa * 3.9, ca * 3.9, 0, 0, 0, a),
				"woodDark",
			);
			bb.add(
				new THREE.BoxGeometry(1.5, 6.2, 0.08),
				mat(-sa * 4.4 + ca * 0.75, ca * 4.4 + sa * 0.75, 0.05, 0, 0, a),
				"offWhite",
			);
		}
		const bladeGeo = bb.build();
		disposables.push(bladeGeo);
		blades = new THREE.Mesh(bladeGeo, mats.world);
		const hub = new THREE.Vector3(0, 11.6, 3.7).applyMatrix4(base);
		blades.position.copy(hub);
		blades.rotation.set(0, mill.face, 0, "YXZ");
		blades.castShadow = true;
		// Same shader variant as the other world props (no extra pipeline).
		blades.receiveShadow = true;
		blades.name = "windmill-blades";
		group.add(blades);
	}
	const propGeo = props.build();
	disposables.push(propGeo);
	const propMesh = new THREE.Mesh(propGeo, mats.world);
	propMesh.castShadow = true;
	propMesh.receiveShadow = true;
	propMesh.name = "landmarks";
	group.add(propMesh);

	yield;
	// --- Hot-air balloons drifting over the course.
	const BAL = 3;
	const balGeo = sh.balloon.clone();
	const paint = new Float32Array(BAL * 3);
	const c = new THREE.Color();
	const balloons: {
		x: number;
		z: number;
		y: number;
		ph: number;
		rad: number;
	}[] = [];
	const cx = (info.minX + info.maxX) / 2;
	const cz = (info.minZ + info.maxZ) / 2;
	for (let k = 0; k < BAL; k++) {
		c.setHex(
			KART_PAINTS[(seed + k * 4) % KART_PAINTS.length] as number,
			THREE.SRGBColorSpace,
		);
		paint.set([c.r, c.g, c.b], k * 3);
		balloons.push({
			x: cx + (r() - 0.5) * (info.maxX - info.minX),
			z: cz + (r() - 0.5) * (info.maxZ - info.minZ),
			y: info.maxY + 45 + r() * 50,
			ph: r() * 10,
			rad: 30 + r() * 60,
		});
	}
	balGeo.setAttribute("paint", new THREE.InstancedBufferAttribute(paint, 3));
	disposables.push(balGeo);
	const balloonMesh = new THREE.InstancedMesh(balGeo, mats.paint, BAL);
	balloonMesh.castShadow = true;
	balloonMesh.receiveShadow = true;
	balloonMesh.frustumCulled = false;
	balloonMesh.name = "balloons";
	group.add(balloonMesh);

	const update = (time: number) => {
		if (blades) blades.rotation.z = time * 0.6;
		for (let k = 0; k < BAL; k++) {
			const b = balloons[k];
			if (!b) continue;
			const a = time * 0.01 + b.ph;
			_p.set(
				b.x + Math.cos(a) * b.rad,
				b.y + Math.sin(time * 0.3 + b.ph) * 1.5,
				b.z + Math.sin(a) * b.rad,
			);
			_q.setFromAxisAngle(_up, a * 0.5);
			_s.set(1, 1, 1);
			_m.compose(_p, _q, _s);
			balloonMesh.setMatrixAt(k, _m);
		}
		balloonMesh.instanceMatrix.needsUpdate = true;
	};
	update(0);

	// Start gantry pillars (built with the track meshes): 7.3 m tall.
	{
		const g0 = idxAt(s0);
		const f = hframe(g0);
		const off = info.halfWidth(g0) + 1;
		for (const sd of [-1, 1])
			block(
				info.px(g0) + f.rx * sd * off,
				info.pz(g0) + f.rz * sd * off,
				1.5,
				info.py(g0) + 7.4,
			);
	}

	return {
		group,
		update,
		skyline,
		dispose() {
			for (const g of disposables) g.dispose();
			for (const g of tileGeos) {
				// Detach borrowed attributes so only this tile's own buffer is freed.
				for (const a of ["position", "normal", "uv", "variant"])
					g.deleteAttribute(a);
				g.dispose();
			}
			group.traverse((o) => {
				if (o instanceof THREE.InstancedMesh) o.dispose();
			});
		},
	};
}
