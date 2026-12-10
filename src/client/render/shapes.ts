// Low-poly scenery shapes for every environment, built from primitives into
// palette-UV geometry (geom.ts). Trees and small props are combined in pairs
// per environment into one buffer with a draw range per shape, so every
// environment shares the foliage program and the vertex data.
import * as THREE from "three/webgpu";
import { GeoBuilder, indexed, mat } from "./geom.ts";
import type { Landmark, Look, SmallShape, TreeShape } from "./looks.ts";
import type { ColorName } from "./palette.ts";
import { rng } from "./rng.ts";

export function jitter(geo: THREE.BufferGeometry, amt: number, seed: number) {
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

const _ry = new THREE.Matrix4();
const _rx = new THREE.Matrix4();

/** Pitch about local X, then yaw about Y, then translate. */
function yawPitch(
	x: number,
	y: number,
	z: number,
	yaw: number,
	pitch: number,
): THREE.Matrix4 {
	return _ry
		.makeRotationY(yaw)
		.multiply(_rx.makeRotationX(pitch))
		.setPosition(x, y, z);
}

/** Leaf-tinted part: the foliage shader shifts it to one of 4 leaf texels. */
const LEAF = { paint: 2 } as const;

function conifer(
	tiers: [number, number, number][],
	trunk: [number, number, number],
	snow: boolean,
): THREE.BufferGeometry {
	const b = new GeoBuilder().add(
		new THREE.CylinderGeometry(trunk[0], trunk[1], trunk[2], 6),
		mat(0, trunk[2] / 2, 0),
		"trunk",
	);
	tiers.forEach(([r, h, y], k) => {
		const col: ColorName = k === tiers.length - 1 ? "pine1" : "pine0";
		b.add(new THREE.ConeGeometry(r, h, 7), mat(0, y, 0, 0, k * 0.4, 0), col);
		if (snow)
			b.add(
				new THREE.ConeGeometry(r * 0.62, h * 0.46, 7, 1, true),
				mat(0, y + h * 0.29, 0, 0, k * 0.4, 0),
				k % 2 ? "snowShade" : "snow",
			);
	});
	return b.build();
}

function treeShape(name: TreeShape): THREE.BufferGeometry {
	switch (name) {
		case "round":
			return new GeoBuilder()
				.add(
					new THREE.CylinderGeometry(0.22, 0.36, 2.6, 6),
					mat(0, 1.3, 0),
					"trunk",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(2.0, 1), 0.35, 1),
					mat(0, 3.9, 0, 0, 0, 0, 1, 0.92, 1),
					"leaf0",
					LEAF,
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(1.35, 0), 0.2, 2),
					mat(1.15, 3.2, 0.35),
					"leaf0",
					LEAF,
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(1.25, 0), 0.2, 3),
					mat(-0.8, 4.9, -0.5),
					"leaf0",
					LEAF,
				)
				.build();
		case "pine":
			return conifer(
				[
					[2.1, 2.9, 2.9],
					[1.65, 2.5, 4.4],
					[1.15, 2.1, 5.8],
				],
				[0.2, 0.3, 2.2],
				false,
			);
		case "snowPine":
			return conifer(
				[
					[2.1, 2.9, 2.9],
					[1.65, 2.5, 4.4],
					[1.15, 2.1, 5.8],
				],
				[0.2, 0.3, 2.2],
				true,
			);
		case "fir":
			return conifer(
				[
					[1.5, 2.4, 2.4],
					[1.22, 2.2, 3.8],
					[0.95, 2.0, 5.2],
					[0.66, 1.8, 6.5],
				],
				[0.17, 0.26, 1.6],
				true,
			);
		case "cactus": {
			// Saguaro: ribbed column with two arms (all leaf-tinted).
			const b = new GeoBuilder()
				.add(
					new THREE.CylinderGeometry(0.42, 0.5, 4.6, 8),
					mat(0, 2.3, 0),
					"leaf0",
					LEAF,
				)
				.add(
					new THREE.SphereGeometry(0.42, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2),
					mat(0, 4.6, 0),
					"leaf0",
					LEAF,
				);
			for (const [side, y, up] of [
				[1, 1.9, 1.5],
				[-1, 2.6, 1.1],
			] as const) {
				b.add(
					new THREE.CylinderGeometry(0.27, 0.27, 0.95, 7),
					mat(side * 0.7, y, 0, 0, 0, Math.PI / 2),
					"leaf0",
					LEAF,
				)
					.add(
						new THREE.CylinderGeometry(0.28, 0.3, up, 7),
						mat(side * 1.12, y + up / 2 - 0.1, 0),
						"leaf0",
						LEAF,
					)
					.add(
						new THREE.SphereGeometry(
							0.28,
							7,
							3,
							0,
							Math.PI * 2,
							0,
							Math.PI / 2,
						),
						mat(side * 1.12, y + up - 0.1, 0),
						"leaf0",
						LEAF,
					);
			}
			return b.build();
		}
		case "hoodoo":
			// Stacked sandstone spire with a dark cap rock.
			return new GeoBuilder()
				.add(
					jitter(new THREE.CylinderGeometry(1.1, 1.6, 2.4, 7), 0.25, 21),
					mat(0, 1.0, 0),
					"cliff1",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(1.05, 0), 0.3, 22),
					mat(0, 2.9, 0, 0, 0, 0, 1, 1.25, 1),
					"cliff0",
				)
				.add(
					jitter(new THREE.CylinderGeometry(0.7, 0.95, 1.9, 7), 0.2, 23),
					mat(0.1, 4.3, 0),
					"cliff2",
				)
				.add(
					jitter(new THREE.CylinderGeometry(0.55, 0.72, 1.2, 7), 0.15, 24),
					mat(0.15, 5.6, 0.05),
					"cliff0",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(1.15, 0), 0.3, 25),
					mat(0.15, 6.5, 0.05, 0, 0, 0, 1, 0.42, 1),
					"rockDark",
				)
				.build();
		case "palm": {
			// Leaning ringed trunk and a crown of drooping fronds.
			const b = new GeoBuilder();
			let x = 0;
			let y = 0;
			const SEG = 6;
			for (let k = 0; k < SEG; k++) {
				const lean = 0.05 + k * 0.045;
				const h = 1.25;
				const r0 = 0.32 - k * 0.018;
				b.add(
					new THREE.CylinderGeometry(r0 - 0.03, r0, h, 6, 1, true),
					mat(x + Math.sin(lean) * h * 0.5, y + h * 0.5, 0, 0, 0, -lean),
					k % 2 ? "trunk" : "woodDark",
				);
				x += Math.sin(lean) * h;
				y += Math.cos(lean) * h * 0.98;
			}
			const FRONDS = 8;
			for (let k = 0; k < FRONDS; k++) {
				const a = (k / FRONDS) * Math.PI * 2 + 0.3;
				const ca = Math.cos(a);
				const sa = Math.sin(a);
				// Inner half rises a little, outer half droops.
				b.add(
					new THREE.BoxGeometry(0.95, 0.08, 2.2),
					yawPitch(x + sa * 1.1, y + 0.15, ca * 1.1, a, -0.2),
					"leaf0",
					LEAF,
				);
				b.add(
					new THREE.BoxGeometry(0.75, 0.07, 2.0),
					yawPitch(x + sa * 2.9, y - 0.25, ca * 2.9, a, 0.6),
					"leaf0",
					LEAF,
				);
			}
			return b.build();
		}
	}
}

function smallShape(name: SmallShape): THREE.BufferGeometry {
	switch (name) {
		case "bush": {
			const b = new GeoBuilder()
				.add(
					jitter(new THREE.IcosahedronGeometry(0.85, 0), 0.25, 4),
					mat(0, 0.5, 0),
					"leaf0",
					LEAF,
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(0.6, 0), 0.2, 5),
					mat(0.7, 0.35, 0.2),
					"leaf0",
					LEAF,
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(0.55, 0), 0.2, 6),
					mat(-0.6, 0.35, -0.25),
					"leaf0",
					LEAF,
				);
			for (const [x, y, z] of [
				[0.3, 1.25, 0.4],
				[-0.5, 0.95, 0.5],
				[0.9, 0.8, -0.3],
			] as const)
				b.add(
					new THREE.IcosahedronGeometry(0.12, 0),
					mat(x, y, z),
					"bushFlower",
				);
			return b.build();
		}
		case "rock":
			return new GeoBuilder()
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
		case "snowRock":
			return new GeoBuilder()
				.add(
					jitter(new THREE.IcosahedronGeometry(1, 0), 0.45, 9),
					mat(0, 0.25, 0, 0, 0, 0, 1, 0.7, 1),
					"rock",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(0.82, 0), 0.25, 11),
					mat(0.05, 0.72, 0, 0, 0, 0, 1, 0.38, 1),
					"snow",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(0.55, 0), 0.25, 10),
					mat(0.85, 0.1, 0.3),
					"rockDark",
				)
				.build();
		case "snowbank":
			return new GeoBuilder()
				.add(
					jitter(new THREE.IcosahedronGeometry(1.1, 0), 0.35, 12),
					mat(0, 0.1, 0, 0, 0, 0, 1.6, 0.55, 1.05),
					"snow",
				)
				.add(
					jitter(new THREE.IcosahedronGeometry(0.75, 0), 0.25, 13),
					mat(1.2, 0.05, 0.35, 0, 0, 0, 1, 0.6, 1),
					"snowShade",
				)
				.build();
		case "grass": {
			// Beach grass: a tuft of thin blades.
			const b = new GeoBuilder();
			const r = rng(31);
			for (let k = 0; k < 8; k++) {
				const a = r() * Math.PI * 2;
				const d = 0.15 + r() * 0.35;
				b.add(
					new THREE.ConeGeometry(0.07, 0.9 + r() * 0.6, 3),
					mat(
						Math.sin(a) * d,
						0.5,
						Math.cos(a) * d,
						Math.cos(a) * 0.35,
						0,
						-Math.sin(a) * 0.35,
					),
					"leaf0",
					LEAF,
				);
			}
			return b.build();
		}
	}
}

/** Where shape `i` of a combined geometry sits: its draw range and bounds. */
export interface Variant {
	start: number;
	count: number;
	sphere: THREE.Sphere;
}

/**
 * Concatenate geometries into one indexed buffer (geom.ts `indexed`);
 * userData.variants holds each shape's draw range, so each shape is drawn on
 * its own.
 */
export function combine(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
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
	const variants: Variant[] = [];
	let o = 0;
	for (const g of geos) {
		const c = g.getAttribute("position").count;
		g.computeBoundingSphere();
		variants.push({
			start: o,
			count: c,
			sphere: (g.boundingSphere as THREE.Sphere).clone(),
		});
		o += c;
		g.dispose();
	}
	out.computeBoundingSphere();
	const result = indexed(out);
	out.dispose();
	result.userData.variants = variants;
	return result;
}

const pairs = new Map<string, THREE.BufferGeometry>();

/** The environment's tree pair and small-prop pair (built once, then shared). */
export function scatterShapes(look: Look): {
	trees: THREE.BufferGeometry;
	small: THREE.BufferGeometry;
} {
	const get = (key: string, build: () => THREE.BufferGeometry[]) => {
		let g = pairs.get(key);
		if (!g) {
			g = combine(build());
			pairs.set(key, g);
		}
		return g;
	};
	const [t0, t1] = look.scenery.trees;
	const [s0, s1] = look.scenery.small;
	return {
		trees: get(`t:${t0}/${t1}`, () => [treeShape(t0), treeShape(t1)]),
		small: get(`s:${s0}/${s1}`, () => [smallShape(s0), smallShape(s1)]),
	};
}

/** Triangular prism along X: base `width` (z) on y = 0, apex `height` up. */
function prism(length: number, width: number, height: number) {
	const g = new THREE.BufferGeometry();
	const hx = length / 2;
	const hz = width / 2;
	// Two end triangles and three side quads, as a non-indexed list.
	const A = [-hx, 0, -hz];
	const B = [-hx, 0, hz];
	const C = [-hx, height, 0];
	const D = [hx, 0, -hz];
	const E = [hx, 0, hz];
	const F = [hx, height, 0];
	const tris = [
		[A, B, C],
		[D, F, E],
		[B, E, F],
		[B, F, C],
		[A, C, F],
		[A, F, D],
		[A, D, E],
		[A, E, B],
	];
	g.setAttribute(
		"position",
		new THREE.Float32BufferAttribute(tris.flat(2) as number[], 3),
	);
	g.computeVertexNormals();
	return g;
}

/** What a landmark adds besides its static geometry. */
export interface LandmarkParts {
	/** Spinning windmill blades (separate mesh), in landmark-local space. */
	blades?: { geo: THREE.BufferGeometry; hub: THREE.Vector3 };
	/** Footprint radius and height (camera skyline). */
	radius: number;
	top: number;
}

/**
 * Adds a landmark's static parts to `props`, placed by `base` (landmark-local
 * +Z faces the road).
 */
export function buildLandmark(
	kind: Landmark,
	props: GeoBuilder,
	base: THREE.Matrix4,
): LandmarkParts {
	const L = (
		g: THREE.BufferGeometry,
		m: THREE.Matrix4,
		c: ColorName,
		flat = true,
	) => props.add(g, m.premultiply(base), c, { flat });
	switch (kind) {
		case "windmill": {
			L(new THREE.CylinderGeometry(2.3, 3.4, 12, 8), mat(0, 6, 0), "wall");
			L(
				new THREE.CylinderGeometry(3.5, 3.6, 0.6, 8),
				mat(0, 0.3, 0),
				"rockDark",
			);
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
			return {
				blades: { geo: bb.build(), hub: new THREE.Vector3(0, 11.6, 3.7) },
				radius: 10,
				top: 20,
			};
		}
		case "arch": {
			// A natural sandstone arch on two chunky feet, plus fallen boulders.
			L(
				jitter(new THREE.TorusGeometry(12, 3, 6, 18, Math.PI), 0.5, 41),
				mat(0, 0.5, 0, 0, 0, 0, 1, 1.05, 1),
				"cliff0",
			);
			for (const sx of [-1, 1]) {
				L(
					jitter(new THREE.CylinderGeometry(3.4, 4.6, 4, 7), 0.5, 42 + sx),
					mat(sx * 12, 0.6, 0),
					"cliff1",
				);
				L(
					jitter(new THREE.IcosahedronGeometry(1.8, 0), 0.5, 45 + sx),
					mat(sx * 7, 0.3, 4.5, 0, 0, 0, 1, 0.7, 1),
					"rock",
				);
			}
			L(
				jitter(new THREE.CylinderGeometry(2.6, 3.4, 1.2, 7), 0.4, 47),
				mat(0, 15.4, 0, 0, 0, 0, 1, 1, 0.9),
				"cliff2",
			);
			return { radius: 17, top: 17 };
		}
		case "chalet": {
			// Timber chalet with a snowy roof and warm windows.
			L(new THREE.BoxGeometry(9.4, 1.2, 7.4), mat(0, 0.3, 0), "rockDark");
			L(new THREE.BoxGeometry(9, 4.4, 7), mat(0, 3.1, 0), "wood");
			// Gable: a triangular prism along x (apex up), 7 m wide, 3.4 m tall.
			L(prism(9, 7, 3.4), mat(0, 5.3, 0), "woodDark");
			for (const sz of [-1, 1]) {
				L(
					new THREE.BoxGeometry(10, 0.4, 5.6),
					mat(0, 6.9, sz * 2.14, sz * 0.77, 0, 0),
					"roof",
				);
				L(
					new THREE.BoxGeometry(9.8, 0.3, 5.3),
					mat(0, 7.14, sz * 2.33, sz * 0.77, 0, 0),
					"snow",
				);
			}
			for (const x of [-2.8, 0, 2.8]) {
				if (x === 0) {
					L(
						new THREE.BoxGeometry(1.3, 2.3, 0.2),
						mat(0, 2.05, 3.55),
						"woodDark",
					);
					continue;
				}
				L(new THREE.BoxGeometry(1.2, 1.1, 0.2), mat(x, 3.1, 3.55), "windowLit");
			}
			L(new THREE.BoxGeometry(1.1, 0.9, 0.2), mat(0, 6.4, 3.55), "windowLit");
			L(new THREE.BoxGeometry(9.6, 0.25, 1.4), mat(0, 4.9, 4.2), "woodDark");
			L(new THREE.BoxGeometry(0.9, 2.4, 0.9), mat(2.6, 8.7, -1.4), "rockDark");
			L(new THREE.BoxGeometry(1.0, 0.25, 1.0), mat(2.6, 9.95, -1.4), "snow");
			return { radius: 8, top: 11 };
		}
		case "lighthouse": {
			// Red and white tower, gallery and lamp room, keeper's hut.
			L(
				new THREE.CylinderGeometry(3.4, 3.9, 1.4, 10),
				mat(0, 0.4, 0),
				"rockDark",
			);
			const BANDS = 5;
			const h = 3.3;
			for (let k = 0; k < BANDS; k++) {
				const r0 = 2.5 - k * 0.17;
				L(
					new THREE.CylinderGeometry(r0 - 0.17, r0, h, 12),
					mat(0, 1.1 + h * (k + 0.5), 0),
					k % 2 ? "red" : "white",
				);
			}
			const top = 1.1 + h * BANDS;
			L(
				new THREE.CylinderGeometry(2.3, 2.3, 0.35, 12),
				mat(0, top + 0.15, 0),
				"darkMetal",
			);
			L(
				new THREE.CylinderGeometry(1.25, 1.25, 1.8, 10),
				mat(0, top + 1.2, 0),
				"windowLit",
			);
			L(new THREE.ConeGeometry(1.6, 1.7, 10), mat(0, top + 2.95, 0), "red");
			L(new THREE.BoxGeometry(4, 3, 3.4), mat(4.6, 1.5, -1), "wall");
			L(prism(4.4, 3.9, 1.5), mat(4.6, 3, -1), "roof");
			return { radius: 7, top: top + 4 };
		}
		case "clocktower": {
			// Town clock tower: stone plinth, brick shaft, lit clock faces on
			// all four sides, an open belfry and a pointed roof.
			L(new THREE.BoxGeometry(6, 1.2, 6), mat(0, 0.6, 0), "rockDark");
			L(new THREE.BoxGeometry(4.4, 14, 4.4), mat(0, 8, 0), "wall");
			for (const y of [4.5, 9.5])
				L(new THREE.BoxGeometry(4.7, 0.4, 4.7), mat(0, y, 0), "roofDark");
			for (let k = 0; k < 4; k++) {
				const a = (k * Math.PI) / 2;
				const face = mat(Math.sin(a) * 2.25, 12.6, Math.cos(a) * 2.25, 0, a, 0);
				L(
					new THREE.CylinderGeometry(1.4, 1.4, 0.2, 16).rotateX(Math.PI / 2),
					face,
					"windowLit",
					false,
				);
				L(
					new THREE.BoxGeometry(0.16, 1.0, 0.1),
					mat(Math.sin(a) * 2.4, 12.9, Math.cos(a) * 2.4, 0, a, 0),
					"ink",
				);
				L(
					new THREE.BoxGeometry(0.7, 0.14, 0.1),
					mat(
						Math.sin(a) * 2.4 + Math.cos(a) * 0.3,
						12.6,
						Math.cos(a) * 2.4 - Math.sin(a) * 0.3,
						0,
						a,
						0,
					),
					"ink",
				);
				L(
					new THREE.BoxGeometry(1.2, 2.2, 0.2),
					mat(Math.sin(a) * 2.25, 2.4, Math.cos(a) * 2.25, 0, a, 0),
					"woodDark",
				);
			}
			for (const [x, z] of [
				[-1.9, -1.9],
				[1.9, -1.9],
				[-1.9, 1.9],
				[1.9, 1.9],
			] as const)
				L(new THREE.BoxGeometry(0.6, 3, 0.6), mat(x, 16.5, z), "wall");
			L(new THREE.BoxGeometry(4.8, 0.5, 4.8), mat(0, 18.2, 0), "roofDark");
			L(
				new THREE.ConeGeometry(3.6, 5.5, 4).rotateY(Math.PI / 4),
				mat(0, 21.2, 0),
				"roof",
			);
			L(new THREE.SphereGeometry(0.35, 8, 6), mat(0, 24.1, 0), "yellow", false);
			return { radius: 5, top: 24.5 };
		}
		case "none":
			return { radius: 0, top: 0 };
	}
}
