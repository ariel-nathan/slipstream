// Shared materials. Keep this list short: every distinct material is a shader
// program, and three builds those lazily (we warm them with compileAsync).
//
// LIGHTING MODEL. Every lit surface (props, terrain, road, foliage, crowd,
// flags, item pods, karts, ghost) uses CelLightingModel, so nothing looks
// pasted in:
//
//   colour = albedo * mix(shadow, lit, band(N.L) * castShadow)
//
// - Two bands, sharp terminator: `band` is a smoothstep only an anti-alias
//   width wide (fwidth of N.L, at least CEL.softness), at CEL.terminator.
// - Shadows shift hue instead of going black: the shadow side is albedo *
//   CEL.shadow, a per-environment tint (lavender-blue by day) at ~0.6-0.65x
//   the lit value. Cast and form shadows get exactly the same tint and value,
//   so they merge into one flat shape.
// - The lit side is albedo * the Mood's `lit` colour (~white: the palette
//   shows as authored). It arrives as the sun: the renderer sets the sun's
//   colour to (lit - shadow), linear, intensity 1 (applyMood in index.ts),
//   and the tint is the indirect term. Other lights (night lamps) add on top
//   through the same banded direct term.
// - CEL.fill: a tiny up-facing lift of the tint so shadowed forms still read
//   (replaces the hemisphere light).
//
// Use it: `new CelMaterial()` (a MeshToonNodeMaterial with this lighting
// model) or `toon(palette)` for a palette-UV material; set colorNode /
// positionNode / emissiveNode as usual, and don't override
// setupLightingModel. Rim light or extra shading belongs in colorNode (see
// celRim) or emissiveNode (feeds bloom), never a second lighting model. The CEL
// uniforms are shared by every material; the renderer writes them from the
// environment's Mood (looks.ts), so day/night variants change them in one go.
import {
	abs,
	attribute,
	diffuseColor,
	dot,
	Fn,
	float,
	floor,
	fwidth,
	hash,
	instanceIndex,
	max,
	mix,
	mrt,
	normalLocal,
	normalView,
	normalWorld,
	packNormalToRGB,
	positionGeometry,
	positionLocal,
	positionView,
	positionWorld,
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

/**
 * Shared cel-lighting and atmosphere uniforms (linear colours), written by
 * the renderer from the environment's Mood (applyMood in index.ts).
 */
export const CEL = {
	/** Shadow tint: shadowed albedo = albedo * shadow. */
	shadow: uniform(new THREE.Color(0.34, 0.35, 0.58)),
	/** Up-facing lift of the tint (0 = perfectly flat tint). */
	fill: uniform(0.06),
	/** N.L where the terminator sits. */
	terminator: uniform(0.04),
	/** Minimum anti-alias half-width of the terminator (in N.L). */
	softness: uniform(0.02),
	/** Fog (aerial perspective) colour: the horizon hue. */
	fogColor: uniform(new THREE.Color(0.75, 0.82, 0.95)),
	/** Fog starts this far from the camera (m). */
	fogStart: uniform(70),
	/** Exponential density per metre past fogStart. */
	fogDensity: uniform(0.004),
	/** Most fog a surface gets (far silhouettes stay faintly readable). */
	fogMax: uniform(0.92),
	/** Fog thins with height: by up to a third at this world Y (m). */
	fogHeight: uniform(260),
};

/** Banded sun term: 0 shadow side, 1 lit, an anti-alias ramp between. */
function band(ndl: THREE.Node<"float">): THREE.Node<"float"> {
	const w = max(fwidth(ndl), CEL.softness);
	return smoothstep(CEL.terminator.sub(w), CEL.terminator.add(w), ndl);
}

/**
 * Hook for rim light / finishes (kart RIM, PEARL...): a hard-edged cel rim
 * mask, 0 inside and 1 within `width` (0..1 of 1 - N.V) of the silhouette,
 * anti-aliased like the terminator. Mix it into colorNode so it is lit and
 * shadow-tinted like everything else:
 *   mat.colorNode = mix(base, RIM, celRim(0.25).mul(strength))
 * (emissiveNode would feed the bloom pass; keep that for real glow).
 */
export function celRim(
	width: number | THREE.Node<"float">,
): THREE.Node<"float"> {
	const ndv = dot(normalView, positionView.negate().normalize());
	const r = float(1).sub(ndv.max(0));
	const edge = float(1).sub(width);
	const w = max(fwidth(r), CEL.softness);
	return smoothstep(edge.sub(w), edge.add(w), r);
}

/** Two-band cel lighting with a tinted shadow floor (see the file header). */
export class CelLightingModel extends THREE.LightingModel {
	override direct(input: THREE.LightingModelDirectInput): void {
		const { lightDirection, lightColor, reflectedLight } = input as unknown as {
			lightDirection: THREE.Node<"vec3">;
			lightColor: THREE.Node<"vec3">;
			reflectedLight: { directDiffuse: THREE.Node<"vec3"> };
		};
		const lit = band(dot(normalView, lightDirection));
		reflectedLight.directDiffuse.addAssign(
			lightColor.mul(lit).mul(diffuseColor.rgb),
		);
	}

	override indirect(builder: THREE.NodeBuilder): void {
		const { reflectedLight } = builder.context as {
			reflectedLight: { indirectDiffuse: THREE.Node<"vec3"> };
		};
		const lift = normalWorld.y.max(0).mul(CEL.fill).add(1);
		reflectedLight.indirectDiffuse.addAssign(
			CEL.shadow.mul(lift).mul(diffuseColor.rgb),
		);
	}
}

/** MeshToonNodeMaterial lit by the shared CelLightingModel. */
export class CelMaterial extends THREE.MeshToonNodeMaterial {
	override setupLightingModel() {
		return new CelLightingModel() as unknown as ReturnType<
			THREE.MeshToonNodeMaterial["setupLightingModel"]
		>;
	}
}

/**
 * Scene fog factor (aerial perspective): exponential from CEL.fogStart,
 * capped at CEL.fogMax, thinner high up. Used as fog(CEL.fogColor, factor).
 */
export const celFogFactor = Fn(() => {
	const d = positionView.z.negate().sub(CEL.fogStart).max(0);
	const f = d.mul(CEL.fogDensity).negate().exp().oneMinus();
	const thin = smoothstep(0, CEL.fogHeight, positionWorld.y).mul(0.33);
	return f.mul(CEL.fogMax).mul(float(1).sub(thin));
});

/**
 * Value multiplier (~1 +- 5%) that breaks up flat plastic: a broad splotch
 * (~15 m) and a finer grain (~2 m) from nested sines in world space.
 * Smooth (no hash blocks to shimmer) and varies along every axis, so it needs
 * no triplanar blend. About a dozen ALU ops, no texture.
 */
export function surfaceGrain(): THREE.Node<"float"> {
	const p = positionWorld;
	const splotch = sin(p.x.mul(0.37).add(sin(p.z.mul(0.29)).mul(1.8)))
		.mul(
			sin(
				p.z
					.mul(0.41)
					.add(p.y.mul(0.33))
					.add(sin(p.x.mul(0.23))),
			),
		)
		.mul(0.035);
	const grain = sin(
		p.x
			.mul(3.1)
			.add(p.y.mul(2.3))
			.add(sin(p.z.mul(2.7))),
	)
		.mul(
			sin(
				p.z
					.mul(3.7)
					.sub(p.y.mul(1.9))
					.add(sin(p.x.mul(2.2))),
			),
		)
		.mul(0.02);
	return splotch.add(grain).add(1);
}

/** Legacy 2-band ramp texture (for anything left on MeshToonNodeMaterial). */
export function createRamp(): THREE.DataTexture {
	// 8 texels across [-1, 1]: shadow side, then lit (no mid band).
	const v = [160, 160, 160, 160, 255, 255, 255, 255];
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
	/** Balloons and item pods: palette with per-instance paint (attribute "paint"). */
	paint: THREE.MeshToonNodeMaterial;
	/**
	 * Kart bodies + wheels: per-instance looks. Vertices whose gate doesn't
	 * match the instance's looks collapse (render/kartgeo.ts); U offsets pick
	 * a paint channel: 1 primary, 2 accent, 3 helmet, 4 visor.
	 */
	kart: THREE.MeshToonNodeMaterial;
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

/** A cel-lit material that reads its colour from the palette by UV. */
export function toon(palette: THREE.Texture): CelMaterial {
	const m = new CelMaterial();
	m.colorNode = texture(palette, uv());
	return m;
}

export function createMaterials(palette: THREE.DataTexture): Materials {
	const ramp = createRamp();

	const world = toon(palette);
	world.name = "world";
	world.colorNode = texture(palette, uv()).mul(surfaceGrain());

	const paint = toon(palette);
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

	const kart = toon(palette);
	kart.name = "kart";
	kart.positionNode = Fn(() => {
		const look = attribute("klook", "vec4");
		const mask = attribute("kpaint", "vec4").w;
		const sel = attribute("ksel", "vec4");
		const opt = attribute("kopt", "vec2");
		const match = step(abs(dot(sel, look).sub(opt.x)), 0.5);
		// Number segments: bit opt.y (a power of two, 0 = none) of the mask.
		const bit = floor(mask.div(opt.y.max(1))).mod(2);
		const lit = mix(float(1), bit, step(0.5, opt.y));
		return positionLocal.mul(match.mul(lit));
	})();
	kart.colorNode = Fn(() => {
		const u = uv();
		const base = texture(palette, u).rgb;
		const ch = floor(u.x);
		const is = (k: number) => step(abs(ch.sub(k)), 0.5);
		const p = vec3(1)
			.mul(is(0))
			.add(attribute("kpaint", "vec4").xyz.mul(is(1)))
			.add(attribute("kaccent", "vec3").mul(is(2)))
			.add(attribute("khelm", "vec3").mul(is(3)))
			.add(attribute("kvisor", "vec3").mul(is(4)));
		return vec4(base.mul(p), 1);
	})();

	// Foliage: vertices above ~0.5 m sway; leaf texels are shifted to one of 4
	// consecutive leaf variants by an instance hash (trunks sit outside that range).
	const foliage = toon(palette);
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
	// Normal alpha 0 tells the ink pass this is foliage: lighter interior lines.
	foliage.mrtNode = mrt({ normal: vec4(packNormalToRGB(normalView), 0) });

	const crowd = toon(palette);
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

	const flag = toon(palette);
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
		kart,
		foliage,
		viewPos,
		sway,
		crowd,
		flag,
		all: [world, paint, kart, foliage, crowd, flag],
	};
}
