// Two small materials for the race-rule and night visuals (sparks, neon
// lanes, track lamps, kart lights). Both read a vec4 attribute "lcol": rgb
// colour and w = emissive strength (what the bloom pass picks up), per
// vertex or per instance. No lighting, no shadows: cheap on phones.
//
// - solid: opaque, unlit. Lamp posts (w = 0), bulbs, sparks, lanes.
// - pool / cone: additive, soft. Fake light on the road: lamp pools and
//   headlight cones. Falloff is radial from uv (0.5, 0): length(2u - 1, v) = 1
//   at the rim.
import {
	attribute,
	clamp,
	dot,
	Fn,
	float,
	mix,
	mrt,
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
	/** `pool` that also fades in from its near end (headlight cones). */
	cone: THREE.MeshBasicNodeMaterial;
	/**
	 * Additive light ribbons (tail-light trails): per-vertex lcol, w is the
	 * brightness and fades the ribbon out (0 = nothing drawn there).
	 */
	trail: THREE.MeshBasicNodeMaterial;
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

	const pool = poolMaterial("rules-pool", false);
	const cone = poolMaterial("rules-cone", true);

	const trail = new THREE.MeshBasicNodeMaterial({
		transparent: true,
		depthWrite: false,
		blending: THREE.AdditiveBlending,
		fog: true,
		side: THREE.DoubleSide,
	});
	trail.name = "rules-trail";
	const tc = attribute("lcol", "vec4");
	const tl = tc.rgb.mul(tc.w);
	trail.colorNode = vec4(tl, 1);
	// Adds to the glow; adds nothing to the normals (no ink, see post.ts).
	trail.mrtNode = mrt({
		emissive: vec4(tl, 1),
		normal: vec4(0, 0, 0, 0),
	});

	return {
		solid,
		pool,
		cone,
		trail,
		dispose() {
			solid.dispose();
			pool.dispose();
			cone.dispose();
			trail.dispose();
		},
	};
}

/**
 * Additive fake light that must not touch the normals, or the ink pass
 * outlines the pool's mesh (see sceneMRT in post.ts).
 * Falloff (1 - r^2)^2 has no edge: zero with zero slope at the rim.
 * `cone`: a headlight beam on poolCone's trapezoid instead: soft across the
 * beam (relative to its width at that distance), fading in from the kart's
 * nose and out toward the far end.
 */
function poolMaterial(
	name: string,
	cone: boolean,
): THREE.MeshBasicNodeMaterial {
	const m = new THREE.MeshBasicNodeMaterial({
		transparent: true,
		depthWrite: false,
		blending: THREE.AdditiveBlending,
		fog: false,
		side: THREE.DoubleSide,
	});
	m.name = name;
	const pc = attribute("lcol", "vec4");
	const fall = Fn(() => {
		const u = uv();
		if (cone) {
			// Half width in u at distance v (poolCone's linear uv map).
			const near = CONE_NEAR / (2 * CONE_FAR);
			const hw = mix(float(near), float(0.5), u.y);
			const t = u.x.sub(0.5).abs().div(hw);
			const side = clamp(float(1).sub(t.mul(t)), 0, 1);
			const along = clamp(float(1).sub(u.y.mul(u.y)), 0, 1);
			return side
				.mul(side)
				.mul(along.mul(along))
				.mul(smoothstep(0, 0.15, u.y));
		}
		const p = vec2(u.x.mul(2).sub(1), u.y);
		const f = clamp(float(1).sub(dot(p, p)), 0, 1);
		return f.mul(f);
	})();
	const light = pc.rgb.mul(pc.w).mul(fall);
	m.colorNode = vec4(light, fall);
	// The scene pass blends these targets by the material's blending
	// (post.ts), so this adds to the glow and adds nothing to the normals.
	m.mrtNode = mrt({
		emissive: vec4(light.mul(0.25), 1),
		normal: vec4(0, 0, 0, 0),
	});
	return m;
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

/** poolCone's half widths at its near (z = 0) and far (z = 1) ends. */
const CONE_NEAR = 0.05;
const CONE_FAR = 0.5;

/**
 * A headlight cone on the road: a trapezoid from width `near` at z = 0 to
 * `far` at z = 1 (scale z for length), soft toward the far end and sides.
 */
export function poolCone(): THREE.BufferGeometry {
	const near = CONE_NEAR;
	const far = CONE_FAR;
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
		// u = 0.5 + x / (2 far): one linear map over both triangles, no crease.
		new THREE.Float32BufferAttribute(
			[0.5 - near / (2 * far), 0, 0.5 + near / (2 * far), 0, 0, 1, 1, 1],
			2,
		),
	);
	g.setIndex([0, 2, 1, 1, 2, 3]);
	return g;
}
