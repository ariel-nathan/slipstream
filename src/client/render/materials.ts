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
// celRim) or emissiveNode (feeds bloom), never a second lighting model; terms
// added after lighting (KartMaterial's rim and paint highlights) scale by
// CEL.lit so they follow day and night. The CEL
// uniforms are shared by every material; the renderer writes them from the
// environment's Mood (looks.ts), so day/night variants change them in one go.
import {
	abs,
	attribute,
	cos,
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
	positionViewDirection,
	positionWorld,
	sin,
	smoothstep,
	step,
	texture,
	time,
	uniform,
	uv,
	varying,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import { HIP, NECK, OP } from "./kartgeo.ts";
import { palUV, TEXEL } from "./palette.ts";

/**
 * Shared cel-lighting and atmosphere uniforms (linear colours), written by
 * the renderer from the environment's Mood (applyMood in index.ts).
 */
export const CEL = {
	/** Shadow tint: shadowed albedo = albedo * shadow. */
	shadow: uniform(new THREE.Color(0.34, 0.35, 0.58)),
	/**
	 * Lit colour (the Mood's light.lit): for terms added after lighting, such
	 * as the kart rim and paint highlights, so they follow day / night.
	 */
	lit: uniform(new THREE.Color(1, 1, 1)),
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

/** Window panes' UVs spread this many texels each way from the texel centre (setpieces.ts). */
export const WINDOW_SPREAD = 0.4;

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
	/**
	 * City buildings: `paint`, plus window panes (see setpieces.ts windowPanes)
	 * that light up as night falls, each pane glowing from its middle and
	 * fading out before its edges.
	 */
	building: THREE.MeshToonNodeMaterial;
	/** Night level 0..1 (the world's duskLevel): lights the windows. */
	night: { value: number };
	all: THREE.Material[];
}

type Vec3Node = THREE.Node<"vec3">;
type FloatNode = THREE.Node<"float">;
/** Rotations of a vector node about the kart's axes (radians). */
const rotX = (v: Vec3Node, a: FloatNode) =>
	vec3(
		v.x,
		v.y.mul(cos(a)).sub(v.z.mul(sin(a))),
		v.y.mul(sin(a)).add(v.z.mul(cos(a))),
	);
const rotY = (v: Vec3Node, a: FloatNode) =>
	vec3(
		v.x.mul(cos(a)).add(v.z.mul(sin(a))),
		v.y,
		v.z.mul(cos(a)).sub(v.x.mul(sin(a))),
	);
const rotZ = (v: Vec3Node, a: FloatNode) =>
	vec3(
		v.x.mul(cos(a)).sub(v.y.mul(sin(a))),
		v.x.mul(sin(a)).add(v.y.mul(cos(a))),
		v.z,
	);

/**
 * Kart material: the toon look plus the driver's pose (kart space, before
 * the instance transform; see the part codes in kartgeo.ts) and a soft rim
 * light that keeps dark karts readable against the asphalt. The pose only
 * shows in the main pass: shadows use the rest pose, which nobody notices.
 */
class KartMaterial extends CelMaterial {
	override setupPosition(
		builder: Parameters<THREE.MeshToonNodeMaterial["setupPosition"]>[0],
	) {
		// Per vertex: pivot + part code. Per instance: kanim (head yaw,
		// torso lean, right / left arm raise), kanim2 (look, blink, whip
		// sway x / z), kaccent.w (bounce in the seat), kvisor.w (screen-face
		// expression).
		const part = attribute("kpart", "vec4");
		const a1 = attribute("kanim", "vec4");
		const a2 = attribute("kanim2", "vec4");
		const bounce = attribute("kaccent", "vec4").w;
		const expr = attribute("kvisor", "vec4").w;
		const group = floor(part.w.add(0.5).div(16));
		const op = part.w.sub(group.mul(16));
		const is = (k: number) => step(abs(op.sub(k)), 0.5);
		const pv = part.xyz;
		// Screen faces: an expression shows only while it is the instance's.
		const face = step(OP.face - 0.5, op);
		const shown = float(1).sub(
			face.mul(step(0.5, abs(op.sub(OP.face).sub(expr)))),
		);
		let p: Vec3Node = positionLocal.sub(pv).mul(shown);
		let n: Vec3Node = normalLocal;
		// Eyes close about their own centre; pupils glance sideways.
		const eye = is(OP.lid)
			.add(is(OP.pupil))
			.add(is(OP.bigPupil))
			.add(is(OP.face));
		p = vec3(p.x, p.y.mul(float(1).sub(a2.y.mul(0.92).mul(eye))), p.z);
		const glance = is(OP.pupil).mul(0.016).add(is(OP.bigPupil).mul(0.032));
		p = p.add(vec3(a2.x.mul(glance), 0, 0));
		// Arms swing up about the shoulder and wave.
		const raise = is(OP.armL).mul(a1.w).add(is(OP.armR).mul(a1.z));
		const side = is(OP.armL).sub(is(OP.armR));
		const ph = hash(instanceIndex.add(3)).mul(6.283);
		const wave = sin(time.mul(11).add(ph)).mul(0.28).add(0.42);
		const up = raise.mul(-2.0);
		const out = side.mul(raise).mul(wave).negate();
		p = rotZ(rotX(p, up), out);
		n = rotZ(rotX(n, up), out);
		// Whips sway with the kart's spring.
		const whip = is(OP.whip);
		p = rotZ(rotX(p, a2.z.mul(whip)), a2.w.mul(whip));
		n = rotZ(rotX(n, a2.z.mul(whip)), a2.w.mul(whip));
		// Scarf tails flutter more towards their ends.
		const d = p.length().mul(is(OP.flutter));
		const t = time.add(ph);
		p = p.add(
			vec3(
				sin(t.mul(17).add(d.mul(22))).mul(0.06),
				sin(t.mul(13).add(d.mul(16))).mul(0.045),
				0,
			).mul(d),
		);
		p = p.add(pv);
		// Head turns about the neck, the whole driver leans about the hip.
		const neck = vec3(...NECK);
		const hip = vec3(...HIP);
		const yaw = a1.x.mul(step(1.5, group));
		p = rotY(p.sub(neck), yaw).add(neck);
		n = rotY(n, yaw);
		const torso = step(0.5, group);
		const lean = a1.y.mul(torso);
		p = rotZ(p.sub(hip), lean)
			.add(hip)
			.add(vec3(0, bounce.mul(torso), 0));
		n = rotZ(n, lean);
		positionLocal.assign(p);
		normalLocal.assign(n);
		return super.setupPosition(builder);
	}

	override setupOutput(
		builder: Parameters<THREE.MeshToonNodeMaterial["setupOutput"]>[0],
		outputNode: Parameters<THREE.MeshToonNodeMaterial["setupOutput"]>[1],
	) {
		// Paint finish of this texel: primary paint and accent have their own
		// (kpat.w = pattern + 4 * finish + 16 * accent finish), helmet and
		// visor are gloss, palette parts (tyres, metal, suit) get no
		// highlight (-1). 0 matte, 1 gloss, 2 metallic, 3 pearl.
		const ch = floor(uv().x);
		// Rounded: the interpolated instance value can land a hair below.
		const code = floor(attribute("kpat", "vec4").w.add(0.5));
		const accentF = floor(code.div(16));
		const primaryF = floor(code.div(4)).sub(accentF.mul(4));
		const onCh = (k: number) => step(abs(ch.sub(k)), 0.5);
		const fin = mix(
			mix(mix(float(1), float(-1), onCh(0)), primaryF, onCh(1)),
			accentF,
			onCh(2),
		);
		const isF = (k: number) => step(abs(fin.sub(k)), 0.5);
		const c = diffuseColor.rgb;
		const o = (outputNode as THREE.Node<"vec4">).toVar();
		// Rim: a thin band on edges facing away from the camera, stronger on
		// upward faces (sky light), tinted by the surface colour; matte
		// surfaces get less of it.
		const fres = float(1).sub(dot(normalView, positionViewDirection).max(0));
		const rim = smoothstep(0.62, 0.9, fres)
			.mul(normalWorld.y.mul(0.35).add(0.65))
			.mul(RIM)
			.mul(float(1).sub(isF(0).mul(0.6)));
		const tint = mix(vec3(1), c, 0.6);
		// A soft-edged toon highlight from a key light up and to the left of the
		// camera: white on gloss, paint-tinted on metal, soft on pearl.
		const hl = dot(normalView, KEY);
		const spot = smoothstep(0.94, 0.965, hl);
		const sheen = smoothstep(0.55, 0.75, hl);
		let rgb: Vec3Node = o.rgb;
		// Metallic: darker where it faces you, bright at the edges.
		rgb = rgb.mul(mix(float(1), mix(float(0.62), float(1.35), fres), isF(2)));
		// Pearl: a cool, milky sheen creeping in at grazing angles.
		rgb = rgb.add(PEARL.sub(c).mul(fres.mul(fres).mul(0.45)).mul(isF(3)));
		// Highlights and rim take the light's colour (white by day, moonlight at night).
		const white = CEL.lit;
		rgb = rgb
			.add(white.mul(spot.mul(0.26)).mul(isF(1)))
			.add(
				mix(c, white, 0.35)
					.mul(spot.mul(0.55).add(sheen.mul(0.12)))
					.mul(isF(2)),
			)
			.add(white.mul(spot.mul(0.22).add(sheen.mul(0.08))).mul(isF(3)));
		return super.setupOutput(
			builder,
			vec4(rgb.add(tint.mul(CEL.lit).mul(rim)), o.a),
		);
	}
}

/** Rim light strength (linear, added to the lit colour). */
const RIM = 0.32;
/** Screen-face glow (emissive, so it blooms). */
const GLOW = 1.3;

/** Key light direction for paint highlights (view space). */
const KEY = vec3(-0.35, 0.55, 0.76).normalize();
/** Pearl sheen colour (linear). */
const PEARL = vec3(0.86, 0.84, 1.0);

/**
 * Primary paint with its two-tone pattern, laid out in kart space (rest
 * pose): 1 split (rear and top in the second colour, on a slant), 2 fade
 * (front to back), 3 a stripe down the middle.
 */
function primaryPaint(): Vec3Node {
	const k = attribute("kpat", "vec4");
	const w = floor(k.w.add(0.5));
	const pat = w.sub(floor(w.div(4)).mul(4));
	const q = positionGeometry;
	const isP = (n: number) => step(abs(pat.sub(n)), 0.5);
	const split = step(0, q.y.sub(0.42).mul(0.7).sub(q.z.mul(0.9)).add(0.05));
	const fade = smoothstep(0.75, -0.9, q.z);
	const stripe = step(q.x.abs(), 0.085);
	const m = split
		.mul(isP(1))
		.add(fade.mul(isP(2)))
		.add(stripe.mul(isP(3)));
	return mix(attribute("kpaint", "vec4").xyz, k.xyz, m);
}

/** The visor tint at full brightness: the screen helmet's face colour. */
function screenGlow(): Vec3Node {
	const v = attribute("kvisor", "vec4").xyz;
	return v.div(v.x.max(v.y).max(v.z).max(0.001));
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

	const night = uniform(0);
	const building = toon(palette);
	building.name = "building";
	building.colorNode = paint.colorNode;
	building.emissiveNode = Fn(() => {
		// Pane-local position from the sub-texel UV spread (-1..1 across).
		const [gu, gv] = palUV("glassBlue");
		const d = uv()
			.sub(vec2(gu, gv))
			.div(TEXEL * WINDOW_SPREAD);
		const a = abs(d);
		const inPane = step(a.x.max(a.y), 1.2);
		// Rounded-square glow: full in the middle, gone by the frame.
		const r = a.x
			.mul(a.x)
			.mul(a.x)
			.mul(a.x)
			.add(a.y.mul(a.y).mul(a.y).mul(a.y))
			.pow(0.25);
		const fall = float(1).sub(smoothstep(0.35, 1, r));
		// Each pane switches on at its own dusk level, gradually.
		const id = attribute("win", "float");
		const h = hash(id.mul(97.31).add(float(instanceIndex).mul(13.7)));
		const on = smoothstep(0.25, 0.4, h).mul(
			smoothstep(h.mul(0.5).add(0.1), h.mul(0.5).add(0.3), night),
		);
		const warm = vec3(1.0, 0.62, 0.24).mul(
			mix(1.4, 2.2, hash(id.add(float(instanceIndex)))),
		);
		return warm.mul(fall.mul(on).mul(inPane).mul(step(0.5, id)));
	})();

	const kart = new KartMaterial();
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
			.add(primaryPaint().mul(is(1)))
			.add(attribute("kaccent", "vec4").xyz.mul(is(2)))
			.add(attribute("khelm", "vec3").mul(is(3)))
			.add(attribute("kvisor", "vec4").xyz.mul(is(4)))
			.add(screenGlow().mul(is(5)));
		return vec4(base.mul(p), 1);
	})();
	kart.emissiveNode = Fn(() => {
		const on = step(abs(floor(uv().x).sub(5)), 0.5);
		return screenGlow().mul(on.mul(GLOW));
	})();

	// Foliage: vertices above ~0.5 m sway; leaf texels are shifted to one of 4
	// consecutive leaf variants by an instance hash (trunks sit outside that range).
	// The hash is of "iid", the instance's number within its scenery tile
	// (scenery.ts): each shape draws as its own mesh, so the instance index
	// alone would renumber them. An integer varying, so it reaches the
	// fragment stage exact (flat).
	const foliage = toon(palette);
	foliage.name = "foliage";
	const h = hash(
		varying(attribute("iid", "float").toUint(), "vFoliageId").add(17),
	);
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
		return p.add(vec3(s, 0, s.mul(0.6)));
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
		building,
		night,
		all: [world, paint, kart, foliage, crowd, flag, building],
	};
}
