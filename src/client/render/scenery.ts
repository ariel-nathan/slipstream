// Seeded scenery: instanced trees/rocks/bushes in spatial tiles (so far tiles
// are frustum culled), plus a few landmarks: grandstand with a bouncing crowd,
// flag row, the environment's landmark and drifting hot-air balloons, and
// the environment's set pieces (setpieces.ts).
import * as THREE from "three/webgpu";
import { GeoBuilder, indexed, mat } from "./geom.ts";
import type { Quality } from "./index.ts";
import type { Look } from "./looks.ts";
import type { Materials } from "./materials.ts";
import { type ColorName, KART_PAINTS, palUV } from "./palette.ts";
import { fbm, hash2, rng } from "./rng.ts";
import { buildSetPieces } from "./setpieces.ts";
import { buildLandmark, scatterShapes, type Variant } from "./shapes.ts";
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
	person: THREE.BufferGeometry;
	balloon: THREE.BufferGeometry;
}

let shapes: Shapes | null = null;

/** Shared base shapes (built once, reused across tracks). */
function getShapes(): Shapes {
	if (shapes) return shapes;
	const person = indexed(
		new GeoBuilder()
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
			.build(),
	);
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
		person,
		balloon: bb.build(),
	};
	return shapes;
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
	look: Look,
): Generator<void, Scenery, void> {
	const sh = getShapes();
	const pair = scatterShapes(look);
	const sc = look.scenery;
	const t = info.track;
	const seed = t.seed;
	const r = rng(seed * 7 + 3);
	const group = new THREE.Group();
	group.name = "scenery";
	const disposables: THREE.BufferGeometry[] = [];
	/** Tile geometries that borrow the shared base attributes. */
	const tileGeos: THREE.BufferGeometry[] = [];
	const density = (0.35 + t.theme.scenery * 0.9) * sc.density;
	const low = quality === "low";
	const seaY = terrain.seaY;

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

	// --- Landmark (windmill, arch, chalet, lighthouse), 70-180 m from the road.
	// The lighthouse looks for a spot just above the waterline first.
	let mill: { x: number; z: number; y: number; face: number } | null = null;
	const shoreTries = seaY !== null && sc.landmark === "lighthouse" ? 160 : 0;
	for (let k = 0; k < 80 + shoreTries && !mill; k++) {
		const shore = k < shoreTries;
		const i = Math.floor(r() * n);
		const f = hframe(i);
		const side = r() < 0.5 ? -1 : 1;
		const off = shore ? 60 + r() * 200 : 70 + r() * 110;
		const x = info.px(i) + f.rx * side * off;
		const z = info.pz(i) + f.rz * side * off;
		const near = info.nearest(x, z, 60);
		if (near) continue;
		if (
			terrain.lake &&
			Math.hypot(x - terrain.lake.x, z - terrain.lake.z) < terrain.lake.r * 1.6
		)
			continue;
		if (seaY !== null) {
			const h = terrain.heightAt(x, z);
			if (h < seaY + 0.8 || (shore && h > seaY + 5)) continue;
		}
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

	// --- Environment set pieces (city blocks, skyway hoops; setpieces.ts).
	const pieces = buildSetPieces(
		info,
		terrain,
		mats,
		quality,
		look,
		block,
		keepOut,
	);
	for (const o of pieces.objects) group.add(o);
	disposables.push(...pieces.geometries);
	yield;

	// --- Scatter.
	const TILE = 360;
	// Tree slots 0/1 (round/pine in the meadow) and small slots 0/1 (bush/rock).
	type Kind = "tree0" | "tree1" | "small0" | "small1";
	const tiles = new Map<string, Record<Kind, THREE.Matrix4[]>>();
	const push = (kind: Kind, x: number, z: number, m: THREE.Matrix4) => {
		const key = `${Math.floor(x / TILE)},${Math.floor(z / TILE)}`;
		let tl = tiles.get(key);
		if (!tl) {
			tl = { tree0: [], tree1: [], small0: [], small1: [] };
			tiles.set(key, tl);
		}
		tl[kind].push(m.clone());
	};
	// A look with no scatter (density 0) skips the grid: its cell would be
	// infinite and every jittered position non-finite.
	const cell = (low ? 13 : 8.5) / Math.sqrt(density);
	const zEnd = density > 0 ? terrain.maxZ - 20 : -Infinity;
	const pineBias = fbm(seed * 0.37, 1.3, seed, 1);
	for (let z = terrain.minZ + 20; z < zEnd; z += cell) {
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
			if (info.canalEdge(jx, jz) < 6) continue;
			const y = terrain.heightAt(jx, jz);
			// Nothing under the sea; only rocks right on the shoreline.
			const wet = seaY !== null && y < seaY + 1.2;
			if (seaY !== null && y < seaY + 0.3) continue;
			const rot = pick * Math.PI * 2;
			let kind: Kind | null = null;
			let scale = 1;
			if (grove > sc.grove && edge > 14 && !wet) {
				const pine =
					fbm(jx * 0.004, jz * 0.004, seed + 9, 2) +
					(pineBias - 0.5) * 0.4 +
					sc.treeBias;
				kind = pine > 0.52 ? "tree1" : "tree0";
				scale = 0.8 + pick * 0.75;
			} else if (pick < 0.05 * density + 0.02 && edge > 11 && !wet) {
				kind = "tree0";
				scale = 1 + pick * 4;
			} else if (pick > sc.rock) {
				kind = "small1";
				scale = 0.6 + ((pick - sc.rock) / (1 - sc.rock)) * 1.8;
			} else if (pick > sc.bush && edge > 10 && !wet) {
				kind = "small0";
				scale = 0.7 + ((pick - sc.bush) / (sc.rock - sc.bush)) * 0.48;
			}
			if (!kind) continue;
			// Fewer objects far out (they are mostly silhouettes on hills).
			if (edge > 220 && pick > 0.55) continue;
			_q.setFromAxisAngle(_up, rot);
			const sy = kind === "small1" ? scale * (0.6 + pick * 0.5) : scale;
			_s.set(scale, sy, scale);
			_p.set(jx, y - 0.15, jz);
			_m.compose(_p, _q, _s);
			push(kind, jx, jz, _m);
			if (kind === "tree0" || kind === "tree1")
				block(jx, jz, 2.4 * scale + 1, y + sc.treeTop * scale);
		}
		yield;
	}
	const groups: [THREE.BufferGeometry, [Kind, number][], boolean, string][] = [
		[
			pair.trees,
			[
				["tree0", 0],
				["tree1", 1],
			],
			true,
			"trees",
		],
		[
			pair.small,
			[
				["small0", 0],
				["small1", 1],
			],
			false,
			"small",
		],
	];
	// One instanced mesh per tile and shape. The pair geometries hold both
	// shapes of a group back to back; each mesh draws only its shape's range
	// (the base attributes are referenced, not copied). "iid" numbers a tile's
	// instances as one mesh per group would: the foliage hash (leaf colour,
	// sway phase) stays the same for every tree.
	for (const tl of tiles.values()) {
		for (const [base, kinds, shadow, name] of groups) {
			let iid = 0;
			for (const [kind, v] of kinds) {
				const list = tl[kind];
				if (list.length === 0) continue;
				const range = (base.userData.variants as Variant[])[v] as Variant;
				const cap = Math.max(list.length, INSTANCE_CAPACITY);
				const g = new THREE.BufferGeometry();
				for (const a of ["position", "normal", "uv"]) {
					g.setAttribute(a, base.getAttribute(a));
				}
				g.setIndex(base.index);
				g.setDrawRange(range.start, range.count);
				const ids = new Float32Array(list.length);
				for (let k = 0; k < ids.length; k++) ids[k] = iid + k;
				iid += list.length;
				g.setAttribute("iid", new THREE.InstancedBufferAttribute(ids, 1));
				g.boundingSphere = range.sphere;
				tileGeos.push(g);
				const im = new THREE.InstancedMesh(g, mats.foliage, cap);
				im.count = list.length;
				list.forEach((m, k) => {
					im.setMatrixAt(k, m);
				});
				im.instanceMatrix.needsUpdate = true;
				im.computeBoundingSphere();
				im.castShadow = shadow;
				im.receiveShadow = true;
				im.name = `scatter-${name}`;
				group.add(im);
			}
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
		const base = new THREE.Matrix4().makeRotationY(mill.face);
		base.setPosition(mill.x, mill.y - 0.5, mill.z);
		const parts = buildLandmark(sc.landmark, props, base);
		block(mill.x, mill.z, parts.radius, mill.y + parts.top);
		if (parts.blades) {
			disposables.push(parts.blades.geo);
			blades = new THREE.Mesh(parts.blades.geo, mats.world);
			blades.position.copy(parts.blades.hub.applyMatrix4(base));
			blades.rotation.set(0, mill.face, 0, "YXZ");
			blades.castShadow = true;
			// Same shader variant as the other world props (no extra pipeline).
			blades.receiveShadow = true;
			blades.name = "windmill-blades";
			group.add(blades);
		}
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
	const BAL = sc.balloons;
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
				// Detach the borrowed index and attributes so only this tile's own
				// buffer is freed (the shapes are shared across tracks).
				g.setIndex(null);
				for (const a of ["position", "normal", "uv"]) g.deleteAttribute(a);
				g.dispose();
			}
			// The meshes themselves (InstancedMesh included) are disposed by the
			// renderer's disposeWorld, which walks the whole world group.
		},
	};
}
