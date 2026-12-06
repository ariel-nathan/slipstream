// Rolling terrain that always sits below the road: noise hills blended toward
// the road's (low-edge) height near the track, a ring of taller hills far out,
// and an optional lake. Toon grass shading is procedural in the shader.
import {
	attribute,
	cameraPosition,
	dot,
	Fn,
	float,
	floor,
	fract,
	hash,
	length,
	max,
	mix,
	mx_noise_float,
	normalize,
	normalWorld,
	positionWorld,
	pow,
	smoothstep,
	step,
	time,
	uniform,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import type { Quality } from "./index.ts";
import type { Look } from "./looks.ts";
import { CelMaterial } from "./materials.ts";
import { type ThemeColors, themedColor } from "./palette.ts";
import { clamp, fbm, rng, smoothstep as sstep } from "./rng.ts";
import type { TrackInfo } from "./trackinfo.ts";

export interface Lake {
	x: number;
	z: number;
	r: number;
	y: number;
}

export interface Terrain {
	group: THREE.Group;
	heightAt(x: number, z: number): number;
	lake: Lake | null;
	/** Sea level on the coast (land below it is under water), else null. */
	seaY: number | null;
	minX: number;
	maxX: number;
	minZ: number;
	maxZ: number;
	dispose(): void;
}

export interface TerrainMaterials {
	ground: THREE.MeshToonNodeMaterial;
	water: THREE.MeshBasicNodeMaterial;
	setTheme(theme: ThemeColors, look: Look): void;
}

export function createTerrainMaterials(): TerrainMaterials {
	// Every theme colour is a uniform: one ground program for all environments.
	const uGrass = uniform(new THREE.Color(0x6cc456));
	const uGrassDark = uniform(new THREE.Color(0x52ad4b));
	const uWorn = uniform(new THREE.Color(0x9fd36a));
	const sand = uniform(new THREE.Color(0xf0dba2));
	const dirt = uniform(new THREE.Color(0xb98a5c));
	const rock = uniform(new THREE.Color(0x9aa0aa));
	const uFlowers = uniform(1);
	const uStripes = uniform(1);
	const uStrata = uniform(0);
	const uDeep = uniform(new THREE.Color(0x2f8fd6));
	const uShallow = uniform(new THREE.Color(0x7fe0f0));

	const ground = new CelMaterial();
	ground.name = "ground";
	ground.colorNode = Fn(() => {
		const wp = positionWorld;
		const t = attribute("terr", "vec2");
		const n1 = mx_noise_float(vec3(wp.x.mul(0.011), wp.z.mul(0.011), 0.3));
		const n1b = mx_noise_float(vec3(wp.x.mul(0.05), wp.z.mul(0.05), 1.7));
		const patch = smoothstep(0.02, 0.06, n1.add(n1b.mul(0.25)));
		const g = mix(uGrass, uGrassDark, patch).toVar();
		// Mid-scale toon patches: sunny yellow-green and cooler clumps.
		const n3 = mx_noise_float(vec3(wp.x.mul(0.045), wp.z.mul(0.045), 2.9));
		g.assign(mix(g, g.mul(vec3(1.1, 1.06, 0.8)), step(0.32, n3).mul(0.6)));
		g.assign(mix(g, g.mul(vec3(0.86, 0.94, 0.98)), step(n3, -0.36).mul(0.7)));
		// Mowed stripes near the track (runoff zone), lighter and tidy.
		const stripe = step(0.5, fract(wp.x.add(wp.z).mul(0.07)));
		const near = t.x;
		g.assign(
			mix(g, mix(uWorn, uGrass, stripe.mul(uStripes.mul(0.5))), near.mul(0.75)),
		);
		// Steep slopes show dirt, very steep rock (banded into strata on mesas).
		const up = normalWorld.y;
		g.assign(mix(g, dirt, smoothstep(0.82, 0.74, up)));
		const band = fract(wp.y.mul(0.31).add(n1b.mul(0.6)));
		const shade = mix(
			mix(float(0.84), float(1), step(0.33, band)),
			float(1.14),
			step(0.62, band),
		);
		const strata = mix(float(1), shade, uStrata);
		g.assign(mix(g, rock.mul(strata), smoothstep(0.66, 0.58, up)));
		// Lake shore sand.
		g.assign(mix(g, sand, t.y));
		// Tiny flowers sprinkled in the grass close to the camera.
		const cell = floor(wp.xz.mul(1.6));
		const hv = hash(cell.x.add(cell.y.mul(157.0)));
		const fl = step(0.985, hv).mul(
			step(length(fract(wp.xz.mul(1.6)).sub(0.5)), 0.22),
		);
		const camD = length(cameraPosition.xz.sub(wp.xz));
		const flowerMask = fl
			.mul(uFlowers)
			.mul(smoothstep(60, 20, camD))
			.mul(float(1).sub(t.x))
			.mul(float(1).sub(t.y))
			.mul(step(0.85, up));
		const fc = mix(vec3(1, 0.95, 0.5), vec3(1, 0.6, 0.85), step(0.9925, hv));
		g.assign(mix(g, fc, flowerMask));
		// Grass tufts: little darker dabs near the camera give scale and speed.
		const tc = floor(wp.xz.mul(3.2));
		const th = hash(tc.x.mul(3.1).add(tc.y.mul(91.7)));
		const tuft = step(0.8, th)
			.mul(step(length(fract(wp.xz.mul(3.2)).sub(0.5).mul(vec2(1, 2.4))), 0.3))
			.mul(smoothstep(45, 15, camD))
			.mul(step(0.8, up))
			.mul(float(1).sub(t.y));
		g.assign(mix(g, g.mul(0.8), tuft));
		// Subtle mottling so big flats are not dead.
		const m = mx_noise_float(vec3(wp.x.mul(0.23), wp.z.mul(0.23), 4.1));
		return vec4(g.mul(m.mul(0.05).add(1)), 1);
	})();

	const water = new THREE.MeshBasicNodeMaterial();
	water.name = "water";
	water.colorNode = Fn(() => {
		const wp = positionWorld;
		const v = normalize(cameraPosition.sub(wp));
		const fres = pow(float(1).sub(max(dot(v, vec3(0, 1, 0)), 0)), 3);
		const base = mix(uDeep, uShallow, fres.mul(0.8));
		const n = mx_noise_float(
			vec3(wp.x.mul(0.09), wp.z.mul(0.09), time.mul(0.25)),
		);
		const n2 = mx_noise_float(
			vec3(wp.x.mul(0.21), wp.z.mul(0.21), time.mul(0.4).add(3)),
		);
		const ripple = smoothstep(0.38, 0.42, n.add(n2.mul(0.35)));
		return vec4(mix(base, vec3(0.92, 0.98, 1), ripple.mul(0.7)), 1);
	})();

	return {
		ground,
		water,
		setTheme(theme, look) {
			const gr = look.ground;
			uGrass.value.copy(themedColor("grass", theme));
			uGrassDark.value.copy(themedColor("grassDark", theme));
			if (gr.worn !== undefined) uWorn.value.setHex(gr.worn);
			else
				uWorn.value
					.copy(themedColor("grass", theme))
					.lerp(new THREE.Color(1, 1, 0.75), 0.18);
			if (theme.autumn) {
				uGrass.value.lerp(new THREE.Color(0x9fbf45), 0.4);
				uGrassDark.value.lerp(new THREE.Color(0x8aa63e), 0.4);
			}
			sand.value.setHex(gr.sand);
			dirt.value.setHex(gr.dirt);
			rock.value.setHex(gr.rock);
			uFlowers.value = gr.flowers;
			uStripes.value = gr.stripes;
			uStrata.value = gr.strata;
			uDeep.value.setHex(look.water.deep);
			uShallow.value.setHex(look.water.shallow);
		},
	};
}

/** Height function building block before the road/lake shaping. */
function naturalHeight(
	x: number,
	z: number,
	seed: number,
	far: number,
	base: number,
	tp: Look["terrain"],
	peakScale = 1,
): number {
	const nearCalm = 0.35 + 0.65 * sstep(15, 160, far);
	const hills = (fbm(x * 0.0045, z * 0.0045, seed, 4) - 0.5) * 2 * tp.hills;
	const bumps = (fbm(x * 0.02, z * 0.02, seed + 77, 3) - 0.5) * 2 * tp.bumps;
	const ring = sstep(tp.ring[0], tp.ring[1], far) * peakScale;
	const n = fbm(x * 0.0032, z * 0.0032, seed + 999, 4);
	let peaks: number;
	if (tp.terrace > 0) {
		// Mesas: plateaus with cliff sides, stepped into ledges.
		const top = sstep(0.4, 0.52, n) * (0.55 + 0.45 * sstep(0.52, 0.7, n));
		const f = (ring * top * tp.peaks) / tp.terrace;
		const i = Math.floor(f);
		peaks = (i + sstep(0.72, 1, f - i)) * tp.terrace;
	} else peaks = ring * (0.45 + n * 0.9) * tp.peaks;
	return base + (hills + bumps) * nearCalm + peaks;
}

/** Terrain grid per tier: margin around the track (m), cell size (m), cap. */
const TERRAIN_GRID: Record<Quality, [number, number, number]> = {
	low: [380, 8, 220],
	medium: [450, 6, 320],
	high: [520, 4.5, 420],
};

/**
 * Builds the terrain in small steps (a generator: every `yield` is a point
 * where the caller may hand the main thread back), so a new track never
 * blocks a frame for the ~50 ms the full grid takes.
 */
export function* buildTerrain(
	info: TrackInfo,
	mats: TerrainMaterials,
	quality: Quality,
	look: Look,
): Generator<void, Terrain, void> {
	const seed = info.track.seed;
	const tp = look.terrain;
	// Grid margin (draw distance), cell size and cell cap per quality tier.
	const [margin, res, cap] = TERRAIN_GRID[quality];
	const minX = info.minX - margin;
	const maxX = info.maxX + margin;
	const minZ = info.minZ - margin;
	const maxZ = info.maxZ + margin;
	const sx = maxX - minX;
	const sz = maxZ - minZ;
	const nx = clamp(Math.round(sx / res), 32, cap);
	const nz = clamp(Math.round(sz / res), 32, cap);
	// The coast sits a little higher so inland hollows stay dry.
	// Skyway: the ground is a dim far-off landscape well below the road.
	const drop = tp.drop ?? 0;
	const base = info.minY + (tp.sea ? 2 : 0) - drop;

	// Coast: the sea fills the map beyond a shoreline on one side of the track.
	let sea: {
		y: number;
		dx: number;
		dz: number;
		cx: number;
		cz: number;
		shore: number;
	} | null = null;
	if (tp.sea) {
		const a = rng(seed * 13 + 5)() * Math.PI * 2;
		const dx = Math.cos(a);
		const dz = Math.sin(a);
		const cx = (info.minX + info.maxX) / 2;
		const cz = (info.minZ + info.maxZ) / 2;
		let reach = -Infinity;
		for (let k = 0; k < info.count; k += 4)
			reach = Math.max(reach, (info.px(k) - cx) * dx + (info.pz(k) - cz) * dz);
		sea = { y: info.minY - 2.5, dx, dz, cx, cz, shore: reach + 55 };
	}
	/** Signed distance past the shoreline (> 0 = out at sea), or -Infinity. */
	const seaward = (x: number, z: number) =>
		sea ? (x - sea.cx) * sea.dx + (z - sea.cz) * sea.dz - sea.shore : -Infinity;

	// Coarse distance-to-track field for far-field shaping.
	const CN = 64;
	const coarse = new Float32Array(CN * CN);
	const stride = Math.max(1, Math.round(6 / info.track.spacing));
	for (let j = 0; j < CN; j++) {
		for (let i = 0; i < CN; i++) {
			const x = minX + (i / (CN - 1)) * sx;
			const z = minZ + (j / (CN - 1)) * sz;
			let best = Infinity;
			for (let k = 0; k < info.count; k += stride) {
				const dx = x - info.px(k);
				const dz = z - info.pz(k);
				const d = dx * dx + dz * dz;
				if (d < best) best = d;
			}
			coarse[j * CN + i] = Math.sqrt(best);
		}
		if ((j & 7) === 7) yield;
	}
	const farDist = (x: number, z: number) => {
		const fx = clamp(((x - minX) / sx) * (CN - 1), 0, CN - 1.001);
		const fz = clamp(((z - minZ) / sz) * (CN - 1), 0, CN - 1.001);
		const i = Math.floor(fx);
		const j = Math.floor(fz);
		const tx = fx - i;
		const tz = fz - j;
		const a = coarse[j * CN + i] as number;
		const b = coarse[j * CN + i + 1] as number;
		const c = coarse[(j + 1) * CN + i] as number;
		const d = coarse[(j + 1) * CN + i + 1] as number;
		return a + (b - a) * tx + (c - a) * tz + (a - b - c + d) * tx * tz;
	};

	// Lake: somewhere in the mid distance, away from the road.
	const r = rng(seed * 31 + 7);
	let lake: Lake | null = null;
	for (let tries = 0; tries < (tp.lake ? 150 : 0) && !lake; tries++) {
		if ((tries & 7) === 7) yield;
		const x = minX + margin * 0.6 + r() * (sx - margin * 1.2);
		const z = minZ + margin * 0.6 + r() * (sz - margin * 1.2);
		const fd = farDist(x, z);
		const rad = 26 + r() * 34;
		if (fd - rad * 2.2 < 30 || fd > 320) continue;
		let low = Infinity;
		let high = -Infinity;
		for (let a = 0; a < 24; a++) {
			for (const rr of [0, rad * 0.6, rad, rad * 1.4, rad * 2]) {
				const px = x + Math.cos((a / 24) * Math.PI * 2) * rr;
				const pz = z + Math.sin((a / 24) * Math.PI * 2) * rr;
				const h = naturalHeight(px, pz, seed, farDist(px, pz), base, tp);
				low = Math.min(low, h);
				high = Math.max(high, h);
			}
		}
		// Only in fairly flat ground, so the beach does not cut cliffs.
		if (high - low > 6) continue;
		lake = { x, z, r: rad, y: low - 0.5 };
	}

	const vx = nx + 1;
	const vz = nz + 1;
	const heights = new Float32Array(vx * vz);
	const pos = new Float32Array(vx * vz * 3);
	const terr = new Float32Array(vx * vz * 2);
	const inf = { y: 0, w: 0, edge: 0 };
	for (let j = 0; j < vz; j++) {
		for (let i = 0; i < vx; i++) {
			const x = minX + (i / nx) * sx;
			const z = minZ + (j / nz) * sz;
			const fd = farDist(x, z);
			const sw = seaward(x, z);
			// No mountains on the seaward side; the land shelves into the water.
			let h = naturalHeight(x, z, seed, fd, base, tp, 1 - sstep(-320, -60, sw));
			if (sea && sw > -70) {
				const f = sstep(-70, 150, sw);
				h += (sea.y - 8 - h) * f;
			}
			let near = 0;
			if (drop === 0 && fd < 80 + info.maxHalfWidth) {
				info.roadInfluence(x, z, 4, 46, inf);
				if (inf.w > 0) {
					const target = inf.y - 0.45;
					h = h + (target - h) * inf.w;
					if (inf.edge < 4) h = Math.min(h, target);
				}
				near = 1 - sstep(2, 26, inf.edge);
			}
			let sand = 0;
			if (lake) {
				const d = Math.hypot(x - lake.x, z - lake.z);
				const t = d / lake.r;
				if (t < 1) {
					const bowl = lake.y - 0.4 - 3.2 * (1 - t * t);
					h = Math.min(h, bowl);
				} else if (t < 2.2) {
					// Gentle beach: pull the surroundings down toward the waterline.
					const shore = lake.y + 0.25 + (t - 1) * 0.6;
					if (h > shore) h = shore + (h - shore) * sstep(1, 2.2, t);
				}
				if (t < 1.8) {
					sand = (1 - sstep(0.8, 1.8, h - lake.y)) * (1 - sstep(1.4, 1.8, t));
				}
			}
			if (sea) sand = Math.max(sand, 1 - sstep(sea.y + 0.8, sea.y + 2.6, h));
			const k = j * vx + i;
			heights[k] = h;
			pos[k * 3] = x;
			pos[k * 3 + 1] = h;
			pos[k * 3 + 2] = z;
			terr[k * 2] = near;
			terr[k * 2 + 1] = sand;
		}
		yield;
	}
	// Interpolation between grid vertices can still rise above the road where
	// it is banked or dips between them (mostly on the coarse low grid): push
	// down the corners of any cell whose surface pokes above the road.
	{
		const t = info.track;
		const step = 0.5;
		const cellAt = (x: number, z: number) => {
			const fx = clamp(((x - minX) / sx) * nx, 0, nx - 0.001);
			const fz = clamp(((z - minZ) / sz) * nz, 0, nz - 0.001);
			return Math.floor(fz) * vx + Math.floor(fx);
		};
		for (let pass = drop > 0 ? 3 : 0; pass < 3; pass++) {
			for (let i = 0; i < info.count; i++) {
				const hw = info.halfWidth(i) + 1.5;
				const rx = t.right[i * 3] as number;
				const ry = t.right[i * 3 + 1] as number;
				const rz = t.right[i * 3 + 2] as number;
				for (let lat = -hw; lat <= hw; lat += step) {
					const x = info.px(i) + rx * lat;
					const z = info.pz(i) + rz * lat;
					const limit = info.py(i) + ry * lat - 0.15;
					if (heightAtGrid(x, z) <= limit) continue;
					const a = cellAt(x, z);
					for (const k of [a, a + 1, a + vx, a + vx + 1]) {
						if ((heights[k] as number) > limit) heights[k] = limit;
					}
				}
				if ((i & 127) === 127) yield;
			}
		}
		for (let k = 0; k < vx * vz; k++) pos[k * 3 + 1] = heights[k] as number;
	}

	const idx = new Uint32Array(nx * nz * 6);
	let o = 0;
	for (let j = 0; j < nz; j++) {
		for (let i = 0; i < nx; i++) {
			const a = j * vx + i;
			const b = a + 1;
			const c = a + vx;
			const d = c + 1;
			idx[o++] = a;
			idx[o++] = c;
			idx[o++] = b;
			idx[o++] = b;
			idx[o++] = c;
			idx[o++] = d;
		}
		if ((j & 31) === 31) yield;
	}
	// Same as BufferGeometry.computeVertexNormals() (area-weighted face
	// normals, summed per vertex in index order), but in steps.
	const nrm = new Float32Array(vx * vz * 3);
	const faces = idx.length / 3;
	const facesPerStep = nx * 2 * 8;
	for (let f0 = 0; f0 < faces; f0 += facesPerStep) {
		const f1 = Math.min(faces, f0 + facesPerStep);
		for (let f = f0; f < f1; f++) {
			const a = (idx[f * 3] as number) * 3;
			const b = (idx[f * 3 + 1] as number) * 3;
			const c = (idx[f * 3 + 2] as number) * 3;
			const bx = pos[b] as number;
			const by = pos[b + 1] as number;
			const bz = pos[b + 2] as number;
			const cbx = (pos[c] as number) - bx;
			const cby = (pos[c + 1] as number) - by;
			const cbz = (pos[c + 2] as number) - bz;
			const abx = (pos[a] as number) - bx;
			const aby = (pos[a + 1] as number) - by;
			const abz = (pos[a + 2] as number) - bz;
			const fx = cby * abz - cbz * aby;
			const fy = cbz * abx - cbx * abz;
			const fz = cbx * aby - cby * abx;
			for (const v of [a, b, c]) {
				nrm[v] = (nrm[v] as number) + fx;
				nrm[v + 1] = (nrm[v + 1] as number) + fy;
				nrm[v + 2] = (nrm[v + 2] as number) + fz;
			}
		}
		yield;
	}
	for (let k = 0; k < nrm.length; k += 3) {
		const x = nrm[k] as number;
		const y = nrm[k + 1] as number;
		const z = nrm[k + 2] as number;
		const inv = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
		nrm[k] = x * inv;
		nrm[k + 1] = y * inv;
		nrm[k + 2] = z * inv;
	}
	yield;
	const geo = new THREE.BufferGeometry();
	geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
	geo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
	geo.setAttribute("terr", new THREE.BufferAttribute(terr, 2));
	geo.setIndex(new THREE.BufferAttribute(idx, 1));
	geo.computeBoundingSphere();

	const group = new THREE.Group();
	group.name = "terrain";
	const mesh = new THREE.Mesh(geo, mats.ground);
	mesh.receiveShadow = true;
	mesh.name = "ground";
	group.add(mesh);

	let waterGeo: THREE.BufferGeometry | null = null;
	if (lake) {
		waterGeo = new THREE.CircleGeometry(lake.r * 1.25, 48);
		waterGeo.rotateX(-Math.PI / 2);
		const w = new THREE.Mesh(waterGeo, mats.water);
		w.position.set(lake.x, lake.y, lake.z);
		w.name = "lake";
		group.add(w);
	} else if (sea) {
		// Out to the fog; the land covers it inland.
		waterGeo = new THREE.CircleGeometry(1900, 64);
		waterGeo.rotateX(-Math.PI / 2);
		const w = new THREE.Mesh(waterGeo, mats.water);
		w.position.set(sea.cx, sea.y, sea.cz);
		w.name = "sea";
		group.add(w);
	}

	const heightAt = heightAtGrid;
	function heightAtGrid(x: number, z: number): number {
		const fx = clamp(((x - minX) / sx) * nx, 0, nx - 0.001);
		const fz = clamp(((z - minZ) / sz) * nz, 0, nz - 0.001);
		const i = Math.floor(fx);
		const j = Math.floor(fz);
		const tx = fx - i;
		const tz = fz - j;
		const a = heights[j * vx + i] as number;
		const b = heights[j * vx + i + 1] as number;
		const c = heights[(j + 1) * vx + i] as number;
		const d = heights[(j + 1) * vx + i + 1] as number;
		// Matches the triangle split (a, c, b) / (b, c, d).
		if (tx + tz <= 1) return a + (b - a) * tx + (c - a) * tz;
		return d + (c - d) * (1 - tx) + (b - d) * (1 - tz);
	}

	return {
		group,
		heightAt,
		lake,
		seaY: sea ? sea.y : null,
		minX,
		maxX,
		minZ,
		maxZ,
		dispose() {
			geo.dispose();
			waterGeo?.dispose();
		},
	};
}
