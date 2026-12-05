// Two small materials for the race-rule and night visuals (sparks, neon
// lanes, track lamps, kart lights). Both read a vec4 attribute "lcol": rgb
// colour and w = emissive strength (what the bloom pass picks up), per
// vertex or per instance. No lighting, no shadows: cheap on phones.
//
// - solid: opaque, unlit. Lamp posts (w = 0), bulbs, sparks, lanes.
// - pool: additive, soft. Fake light on the road: lamp pools and headlight
//   cones. Falloff is radial from uv (0.5, 0): length(2u - 1, v) = 1 at the rim.
import {
	attribute,
	clamp,
	Fn,
	length,
	mix,
	mrt,
	normalView,
	packNormalToRGB,
	smoothstep,
	uv,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";

export interface GlowMaterials {
	solid: THREE.MeshBasicNodeMaterial;
	pool: THREE.MeshBasicNodeMaterial;
	dispose(): void;
}

export function createGlowMaterials(): GlowMaterials {
	const solid = new THREE.MeshBasicNodeMaterial({ fog: true });
	solid.name = "rules-glow";
	const c = attribute("lcol", "vec4");
	// Emissive parts read brighter than 1 so tone mapping keeps them hot;
	// w below 1 fades toward an unlit dark grey (lamps off at dusk / day).
	solid.colorNode = vec4(
		mix(vec3(0.1, 0.1, 0.12), c.rgb.mul(c.w.mul(0.5).add(1)), clamp(c.w, 0, 1)),
		1,
	);
	solid.mrtNode = mrt({ emissive: vec4(c.rgb.mul(c.w), 1) });

	const pool = new THREE.MeshBasicNodeMaterial({
		transparent: true,
		depthWrite: false,
		blending: THREE.AdditiveBlending,
		fog: false,
		side: THREE.DoubleSide,
	});
	pool.name = "rules-pool";
	const pc = attribute("lcol", "vec4");
	const fall = Fn(() => {
		const u = uv();
		const r = length(vec2(u.x.mul(2).sub(1), u.y));
		return smoothstep(1, 0.15, r);
	})();
	pool.colorNode = vec4(pc.rgb.mul(pc.w).mul(fall), fall);
	pool.mrtNode = mrt({
		emissive: vec4(pc.rgb.mul(pc.w).mul(fall).mul(0.25), fall),
		// The normal target is overwritten, not blended: write the pool's own
		// (up-facing) normal, which matches the road / ground under it, so the
		// ink pass draws no ring at the disc's rim.
		normal: vec4(packNormalToRGB(normalView), 1),
	});

	return {
		solid,
		pool,
		dispose() {
			solid.dispose();
			pool.dispose();
		},
	};
}

/** An instanced mesh on `material` with a per-instance "lcol" (hidden until placed). */
export function glowInstances(
	geo: THREE.BufferGeometry,
	material: THREE.Material,
	count: number,
	name: string,
): { mesh: THREE.InstancedMesh; lcol: THREE.InstancedBufferAttribute } {
	const lcol = new THREE.InstancedBufferAttribute(
		new Float32Array(count * 4),
		4,
	);
	lcol.setUsage(THREE.DynamicDrawUsage);
	geo.setAttribute("lcol", lcol);
	const mesh = new THREE.InstancedMesh(geo, material, count);
	mesh.name = name;
	mesh.castShadow = false;
	mesh.receiveShadow = false;
	mesh.frustumCulled = false;
	mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
	const hide = new THREE.Matrix4().makeScale(0, 0, 0);
	for (let i = 0; i < count; i++) mesh.setMatrixAt(i, hide);
	return { mesh, lcol };
}

/** A flat soft pool on the XZ plane: radius 1 (scale it), uv as glowmat expects. */
export function poolDisc(segments = 20): THREE.BufferGeometry {
	const pos: number[] = [0, 0, 0];
	const uvs: number[] = [0.5, 0];
	for (let i = 0; i <= segments; i++) {
		const a = (i / segments) * Math.PI * 2;
		const x = Math.cos(a);
		const z = Math.sin(a);
		pos.push(x, 0, z);
		uvs.push(0.5 + 0.5 * x, z);
	}
	const idx: number[] = [];
	for (let i = 1; i <= segments; i++) idx.push(0, i + 1, i);
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	g.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
	g.setIndex(idx);
	return g;
}

/**
 * A headlight cone on the road: a trapezoid from width `near` at z = 0 to
 * `far` at z = 1 (scale z for length), soft toward the far end and sides.
 */
export function poolCone(near = 0.18, far = 0.5): THREE.BufferGeometry {
	const g = new THREE.BufferGeometry();
	g.setAttribute(
		"position",
		new THREE.Float32BufferAttribute(
			[-near, 0, 0, near, 0, 0, -far, 0, 1, far, 0, 1],
			3,
		),
	);
	g.setAttribute(
		"uv",
		new THREE.Float32BufferAttribute([0.2, 0, 0.8, 0, 0, 1, 1, 1], 2),
	);
	g.setIndex([0, 2, 1, 1, 2, 3]);
	return g;
}
