// Shared materials. Keep this list short: every distinct material is a shader
// program, and three builds those lazily (we warm them with compileAsync).
import {
	attribute,
	Fn,
	float,
	hash,
	instanceIndex,
	mix,
	normalLocal,
	positionGeometry,
	positionLocal,
	sin,
	smoothstep,
	step,
	texture,
	time,
	uniform,
	uv,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import { TEXEL } from "./palette.ts";

/** 3-band toon ramp, sampled with dot(N, L) * 0.5 + 0.5. */
export function createRamp(): THREE.DataTexture {
	// 8 texels across [-1, 1]: shadow side, a narrow mid band, then lit.
	const v = [70, 70, 70, 70, 150, 225, 255, 255];
	const data = new Uint8Array(v.length * 4);
	v.forEach((x, i) => {
		data.set([x, x, x, 255], i * 4);
	});
	const t = new THREE.DataTexture(data, v.length, 1, THREE.RGBAFormat);
	t.magFilter = THREE.NearestFilter;
	t.minFilter = THREE.NearestFilter;
	t.generateMipmaps = false;
	t.needsUpdate = true;
	return t;
}

export interface Materials {
	palette: THREE.DataTexture;
	ramp: THREE.DataTexture;
	/** Static props: palette colour only. */
	world: THREE.MeshToonNodeMaterial;
	/** Kart bodies + wheels: palette with per-instance paint (attribute "paint"). */
	paint: THREE.MeshToonNodeMaterial;
	/** Instanced foliage: wind sway in the vertex stage + per-instance leaf tint. */
	foliage: THREE.MeshToonNodeMaterial;
	/** Main view camera position (drives the foliage sway distance fade). */
	viewPos: { value: THREE.Vector3 };
	/** Foliage wind sway multiplier (per environment). */
	sway: { value: number };
	/** Crowd blobs: bob up and down, per-instance shirt colour. */
	crowd: THREE.MeshToonNodeMaterial;
	/** Flags: cloth wave. */
	flag: THREE.MeshToonNodeMaterial;
	all: THREE.Material[];
}

function toon(
	palette: THREE.DataTexture,
	ramp: THREE.DataTexture,
): THREE.MeshToonNodeMaterial {
	const m = new THREE.MeshToonNodeMaterial({ gradientMap: ramp });
	m.colorNode = texture(palette, uv());
	return m;
}

export function createMaterials(palette: THREE.DataTexture): Materials {
	const ramp = createRamp();

	const world = toon(palette, ramp);
	world.name = "world";

	const paint = toon(palette, ramp);
	paint.name = "paint";
	paint.colorNode = Fn(() => {
		const u = uv();
		const base = texture(palette, u).rgb;
		const p = attribute("paint", "vec3");
		const primary = step(1.0, u.x);
		const secondary = step(1.0, u.y);
		// Secondary (driver suit): near-white overalls with a hint of the paint.
		const p2 = p.mul(0.3).add(vec3(0.62, 0.62, 0.66));
		const c = mix(base, base.mul(p), primary);
		return vec4(mix(c, base.mul(p2), secondary), 1);
	})();

	// Foliage: vertices above ~0.5 m sway; leaf texels are shifted to one of 4
	// consecutive leaf variants by an instance hash (trunks sit outside that range).
	const foliage = toon(palette, ramp);
	foliage.name = "foliage";
	const h = hash(instanceIndex.add(17));
	// Main camera position (not the shadow camera's) so shadows sway in step.
	const viewPos = uniform(new THREE.Vector3());
	/** Per-environment sway amount (0 for rock spires and cacti). */
	const sway = uniform(1);
	foliage.positionNode = Fn(() => {
		// NB: three applies the instance matrix *before* positionNode, so
		// positionLocal here is already in world space (the tile meshes sit at
		// the origin). Height within the tree must come from the raw geometry,
		// otherwise trees on hills sway by metres.
		const p = positionLocal;
		const k = positionGeometry.y.max(0).mul(0.09).pow(2);
		const ph = h.mul(6.283);
		const w = sin(time.mul(1.3).add(ph))
			.mul(0.6)
			.add(sin(time.mul(2.9).add(ph.mul(2))).mul(0.25));
		// Gentle near-field sway only: far trees are a few pixels wide and any
		// sub-pixel motion reads as shimmer.
		const near = smoothstep(110, 45, p.sub(viewPos).length());
		const s = w.mul(k).mul(near).mul(sway);
		// Several shapes share one geometry; collapse those that are not this
		// instance's kind (one draw call per tile instead of one per shape).
		const keep = step(
			attribute("variant", "float").sub(attribute("kind", "float")).abs(),
			0.5,
		);
		return p.add(vec3(s, 0, s.mul(0.6))).mul(keep);
	})();
	foliage.colorNode = Fn(() => {
		const u = uv();
		// Only vertices flagged with uv.y > 1 (secondary-paint bit) get the variant shift.
		const isLeaf = step(1.0, u.y);
		const shift = h.mul(4).floor().mul(TEXEL).mul(isLeaf);
		return texture(palette, u.add(vec2(shift, 0)));
	})();

	const crowd = toon(palette, ramp);
	crowd.name = "crowd";
	const hc = hash(instanceIndex.add(5));
	crowd.positionNode = Fn(() => {
		const jump = sin(time.mul(float(7).add(hc.mul(4))).add(hc.mul(40)))
			.max(0)
			.mul(0.18);
		return positionLocal.add(vec3(0, jump, 0));
	})();
	crowd.colorNode = Fn(() => {
		const u = uv();
		const isShirt = step(1.0, u.y);
		const shift = hc.mul(8).floor().mul(TEXEL).mul(isShirt);
		return texture(palette, u.add(vec2(shift, 0)));
	})();

	const flag = toon(palette, ramp);
	flag.name = "flag";
	flag.side = THREE.DoubleSide;
	flag.positionNode = Fn(() => {
		// uv.y > 1 marks cloth; "flagw" is 0 at the pole and 1 at the free end.
		const isCloth = step(1.0, uv().y);
		const p = positionLocal;
		const w = attribute("flagw", "float");
		const ph = p.x.add(p.z).mul(0.37);
		const wave = sin(time.mul(7).sub(w.mul(5)).add(p.y.mul(0.8)).add(ph))
			.mul(w.mul(0.38))
			.mul(isCloth);
		return p.add(normalLocal.mul(wave));
	})();

	return {
		palette,
		ramp,
		world,
		paint,
		foliage,
		viewPos,
		sway,
		crowd,
		flag,
		all: [world, paint, foliage, crowd, flag],
	};
}
