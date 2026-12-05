// Post chain: scene pass (MRT colour/normal/emissive/depth) -> ink outline ->
// emissive bloom -> boost speed lines -> tone map + sRGB -> impact frame ->
// SMAA / FXAA.
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { fxaa } from "three/addons/tsl/display/FXAANode.js";
import { smaa } from "three/addons/tsl/display/SMAANode.js";
import {
	abs,
	atan,
	convertToTexture,
	dot,
	emissive,
	Fn,
	float,
	floor,
	fract,
	hash,
	length,
	max,
	min,
	mix,
	mrt,
	normalView,
	output,
	packNormalToRGB,
	pass,
	perspectiveDepthToViewZ,
	renderOutput,
	screenSize,
	screenUV,
	sin,
	smoothstep,
	time,
	uniform,
	unpackRGBToNormal,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import type { Quality } from "./index.ts";

export interface PostUniforms {
	/** Outline thickness in pixels (scaled with resolution by the caller). */
	thickness: { value: number };
	/** 0..1 speed-line strength (boost). */
	speedLines: { value: number };
	/**
	 * 0..1 strength of the comic "impact frame": the image collapses to two
	 * tones (paper + ink) with thick lines and radial speed lines.
	 */
	impact: { value: number };
	/** 1 = negative impact frame (ink fill, paper lines), 0 = positive. */
	impactInvert: { value: number };
	/** 0..1 soft impact: ink lines flash bright and thicken, slight posterise. */
	flash: { value: number };
	/** Per-impact seed so every impact frame gets its own speed-line pattern. */
	impactSeed: { value: number };
	/** Ink outline colour (linear; the environment's Mood sets it). */
	ink: { value: THREE.Color };
}

export interface Post {
	pipeline: THREE.RenderPipeline;
	/** Precompile the scene pass pipelines (call before the first frame). */
	compile(): Promise<void>;
	uniforms: PostUniforms;
	dispose(): void;
}

type MRT = ReturnType<typeof mrt>;
/**
 * One MRT layout per renderer and variant, shared by every Post. Render
 * contexts (and with them the scene's render objects) are keyed by the MRT
 * node: a new one per quality switch would leave a full set of render objects
 * behind for every mesh that outlives the switch (karts, sky, items).
 */
const MRTS = new WeakMap<THREE.WebGPURenderer, { low?: MRT; full?: MRT }>();
function sceneMRT(renderer: THREE.WebGPURenderer, low: boolean): MRT {
	let m = MRTS.get(renderer);
	if (!m) {
		m = {};
		MRTS.set(renderer, m);
	}
	const key = low ? "low" : "full";
	const have = m[key];
	if (have) return have;
	const made = mrt(
		low
			? { output, normal: vec4(packNormalToRGB(normalView), 1) }
			: {
					output,
					normal: vec4(packNormalToRGB(normalView), 1),
					emissive,
				},
	);
	// By default only `output` blends; the other targets are overwritten, so
	// an additive sprite or light pool would stamp its quad into the normals
	// (and the ink pass would outline it). Let them follow each material's
	// blending: opaque materials still overwrite, additive ones that write 0
	// leave the normals alone, and a transparent one that wants to overwrite
	// writes alpha 1 there (see the smoke puffs).
	const own = new THREE.BlendMode(THREE.MaterialBlending);
	made.setBlendMode("normal", own);
	if (!low) made.setBlendMode("emissive", own);
	m[key] = made;
	return made;
}

export function createPost(
	renderer: THREE.WebGPURenderer,
	scene: THREE.Scene,
	camera: THREE.PerspectiveCamera,
	quality: Quality,
	uniforms: PostUniforms,
): Post {
	const high = quality === "high";
	const low = quality === "low";
	const scenePass = pass(scene, camera, { samples: 0 });
	// Low has no bloom, so it skips the emissive target (bandwidth on phones).
	scenePass.setMRT(sceneMRT(renderer, low));
	const normalTex = scenePass.getTexture("normal");
	normalTex.type = THREE.UnsignedByteType;
	if (!low) scenePass.getTexture("emissive").type = THREE.HalfFloatType;

	const colorNode = scenePass.getTextureNode("output");
	const normalNode = scenePass.getTextureNode("normal");
	const depthNode = scenePass.getTextureNode("depth");
	const near = uniform(camera.near);
	const far = uniform(camera.far);
	const uThick = uniform(uniforms.thickness.value);
	const uSpeed = uniform(0);
	const uImpact = uniform(uniforms.impact.value);
	const uInvert = uniform(uniforms.impactInvert.value);
	const uFlash = uniform(uniforms.flash.value);
	const uSeed = uniform(uniforms.impactSeed.value);
	const uInk = uniform(uniforms.ink.value);
	// Keep the shared uniform objects pointing at the node uniforms.
	uniforms.ink = uInk;
	uniforms.thickness = uThick;
	uniforms.speedLines = uSpeed;
	uniforms.impact = uImpact;
	uniforms.impactInvert = uInvert;
	uniforms.flash = uFlash;
	uniforms.impactSeed = uSeed;

	type UV = Parameters<typeof depthNode.sample>[0];
	const invZ = (uvn: UV) =>
		float(1).div(
			perspectiveDepthToViewZ(depthNode.sample(uvn).r, near, far).negate(),
		);
	const nrm = (uvn: UV) => unpackRGBToNormal(normalNode.sample(uvn).rgb);

	const outlined = Fn(() => {
		const uv0 = screenUV;
		const col = colorNode.sample(uv0).rgb.toVar();
		const zc = invZ(uv0);
		const dist = float(1).div(zc);
		// Steady lines: impact frames draw the ink with a fatter brush.
		const punch = uImpact.mul(1.3).add(uFlash.mul(0.7)).add(1);
		// Hand-drawn wobble: +-30% line weight from a smooth, screen-fixed
		// interference of sines (~6 swells per screen height, no flicker).
		const sp = uv0.mul(vec2(screenSize.x.div(screenSize.y), 1)).mul(40);
		const wobble = sin(sp.x.add(sin(sp.y.mul(0.83)).mul(1.7)))
			.mul(sin(sp.y.mul(1.27).add(sin(sp.x.mul(0.61)).mul(1.9))))
			.mul(0.3)
			.add(1);
		const thick = uThick.mul(punch).mul(wobble);
		const texel = vec2(1).div(screenSize).mul(thick);
		const ox = vec2(texel.x, 0);
		const oy = vec2(0, texel.y);

		const zl = invZ(uv0.sub(ox));
		const zr = invZ(uv0.add(ox));
		const zd = invZ(uv0.sub(oy));
		const zu = invZ(uv0.add(oy));
		// Laplacian of 1/z is ~0 on planes; negative where this pixel is nearer
		// than its surroundings (draw the line on the near object).
		const lap = min(zl.add(zr).sub(zc.mul(2)), zd.add(zu).sub(zc.mul(2)));
		const depthEdge = smoothstep(0.06, 0.16, lap.negate().div(zc));

		const ns = normalNode.sample(uv0);
		const nc = unpackRGBToNormal(ns.rgb);
		// Normal alpha 0 marks foliage: its interior creases get a light touch.
		const crease = mix(0.22, 0.85, ns.a);
		const nd = min(
			min(dot(nc, nrm(uv0.sub(ox))), dot(nc, nrm(uv0.add(ox)))),
			min(dot(nc, nrm(uv0.sub(oy))), dot(nc, nrm(uv0.add(oy)))),
		);
		const normalEdge = smoothstep(0.55, 0.3, nd);

		const fade = smoothstep(
			high ? 260 : low ? 140 : 200,
			high ? 40 : low ? 25 : 32,
			dist,
		);
		const edge = max(depthEdge, normalEdge.mul(crease)).mul(fade);
		// Soft impact: the lines flash a hot warm white for a frame.
		const ink = mix(uInk, vec3(2.4, 2.1, 1.6), uFlash);
		return mix(col, ink, edge.mul(0.92));
	})();

	let hdr = outlined;
	// Bloom from Medium up; Low skips it (a full mip chain of extra passes).
	const glow = low
		? null
		: bloom(scenePass.getTextureNode("emissive"), 1.1, 0.45, 0);
	if (glow) hdr = outlined.add(glow.rgb);

	const withLines = Fn(() => {
		const c = vec2(
			screenUV.x.sub(0.5).mul(screenSize.x.div(screenSize.y)),
			screenUV.y.sub(0.5),
		);
		const r = length(c);
		const a = atan(c.y, c.x);
		const cell = floor(a.mul(38).add(floor(time.mul(14)).mul(3.7)));
		const hsh = hash(cell);
		const thin = abs(fract(a.mul(38)).sub(0.5))
			.mul(2)
			.oneMinus();
		const line = smoothstep(0.9, 1.0, hsh).mul(smoothstep(0.5, 0.95, thin));
		const mask = smoothstep(0.32, 0.75, r).mul(line).mul(uSpeed);
		return mix(hdr, vec3(1.3, 1.35, 1.5), mask.mul(0.4));
	})();

	const mapped = renderOutput(withLines);

	// Impact frame (display-referred, after tone mapping): posterise to paper
	// and ink, add radial ink speed lines, optionally as a negative. Uniform
	// driven, so it is part of the one precompiled pipeline (no hitch).
	const impacted = Fn(() => {
		const c = mapped.toVar();
		const rgb = c.rgb;
		const lum = dot(rgb, vec3(0.299, 0.587, 0.114));
		const paper = vec3(0.97, 0.95, 0.9);
		const inkC = vec3(0.05, 0.04, 0.1);
		const tone = smoothstep(0.27, 0.31, lum);
		const p = vec2(
			screenUV.x.sub(0.5).mul(screenSize.x.div(screenSize.y)),
			screenUV.y.sub(0.52),
		);
		const r = length(p);
		const a = atan(p.y, p.x);
		const rays = a.mul(64);
		const rh = hash(floor(rays).add(uSeed.mul(97.0)));
		const across = abs(fract(rays).sub(0.5)).mul(2).oneMinus();
		const reach = mix(0.62, 0.3, rh);
		const ray = smoothstep(0.55, 0.95, rh)
			.mul(smoothstep(0.35, 0.9, across))
			.mul(smoothstep(reach, reach.add(0.18), r));
		// Ink is 1 where the frame should be ink-black.
		const ink = max(tone.oneMinus(), ray);
		const two = mix(paper, inkC, mix(ink, ink.oneMinus(), uInvert));
		// Soft impact: a gentle 5-level posterise.
		const post4 = floor(rgb.mul(5).add(0.5)).div(5);
		const soft = mix(rgb, post4, uFlash.mul(0.45));
		c.rgb.assign(mix(soft, two, uImpact));
		return c;
	})();
	// The AA input is rendered to a texture of its own (kept to dispose it).
	const aaInput = convertToTexture(impacted);
	const finalNode = high ? smaa(aaInput) : fxaa(aaInput);

	const pipeline = new THREE.RenderPipeline(renderer);
	pipeline.outputColorTransform = false;
	pipeline.outputNode = finalNode;

	return {
		pipeline,
		uniforms,
		compile: () => scenePass.compileAsync(renderer),
		dispose() {
			// Each node that owns render targets or quad materials: the bloom
			// mip chain, the AA input texture and SMAA's edge / weight targets.
			pipeline.dispose();
			finalNode.dispose();
			aaInput.dispose();
			glow?.dispose();
			scenePass.dispose();
		},
	};
}
