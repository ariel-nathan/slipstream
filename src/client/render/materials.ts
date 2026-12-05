// Shared materials. Keep this list short: every distinct material is a shader
// program, and three builds those lazily (we warm them with compileAsync).
import {
	abs,
	attribute,
	cos,
	diffuseColor,
	dot,
	Fn,
	float,
	floor,
	hash,
	instanceIndex,
	mix,
	normalLocal,
	normalView,
	normalWorld,
	positionGeometry,
	positionLocal,
	positionViewDirection,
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
import { HIP, NECK, OP } from "./kartgeo.ts";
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
class KartMaterial extends THREE.MeshToonNodeMaterial {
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
		const white = vec3(1);
		rgb = rgb
			.add(white.mul(spot.mul(0.26)).mul(isF(1)))
			.add(
				mix(c, white, 0.35)
					.mul(spot.mul(0.55).add(sheen.mul(0.12)))
					.mul(isF(2)),
			)
			.add(white.mul(spot.mul(0.22).add(sheen.mul(0.08))).mul(isF(3)));
		return super.setupOutput(builder, vec4(rgb.add(tint.mul(rim)), o.a));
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

	const kart = new KartMaterial({ gradientMap: ramp });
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
		kart,
		foliage,
		viewPos,
		sway,
		crowd,
		flag,
		all: [world, paint, kart, foliage, crowd, flag],
	};
}
