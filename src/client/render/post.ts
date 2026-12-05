// Post chain: scene pass (MRT colour/normal/emissive/depth) -> ink outline ->
// emissive bloom -> boost speed lines -> tone map + sRGB -> impact frame ->
// SMAA / FXAA.
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { fxaa } from "three/addons/tsl/display/FXAANode.js";
import { smaa } from "three/addons/tsl/display/SMAANode.js";
import {
	abs,
	atan,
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
	mx_noise_float,
	normalView,
	output,
	packNormalToRGB,
	pass,
	perspectiveDepthToViewZ,
	renderOutput,
	screenSize,
	screenUV,
	smoothstep,
	time,
	uniform,
	unpackRGBToNormal,
	vec2,
	vec3,
} from "three/tsl";
import * as THREE from "three/webgpu";
import type { Quality } from "./index.ts";

export interface PostUniforms {
	/** Outline thickness in pixels (scaled with resolution by the caller). */
	thickness: { value: number };
	/** 0..1 speed-line strength (boost). */
	speedLines: { value: number };
	/** 1 = animated line boil, 0 = steady (calm mode). */
	boil: { value: number };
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
}

export interface Post {
	pipeline: THREE.RenderPipeline;
	/** Precompile the scene pass pipelines (call before the first frame). */
	compile(): Promise<void>;
	uniforms: PostUniforms;
	dispose(): void;
}

export function createPost(
	renderer: THREE.WebGPURenderer,
	scene: THREE.Scene,
	camera: THREE.PerspectiveCamera,
	quality: Quality,
	uniforms: PostUniforms,
): Post {
	const high = quality === "high";
	const scenePass = pass(scene, camera, { samples: 0 });
	scenePass.setMRT(
		mrt({
			output,
			normal: packNormalToRGB(normalView),
			emissive,
		}),
	);
	const normalTex = scenePass.getTexture("normal");
	normalTex.type = THREE.UnsignedByteType;
	const emissiveTex = scenePass.getTexture("emissive");
	emissiveTex.type = THREE.HalfFloatType;

	const colorNode = scenePass.getTextureNode("output");
	const normalNode = scenePass.getTextureNode("normal");
	const depthNode = scenePass.getTextureNode("depth");
	const near = uniform(camera.near);
	const far = uniform(camera.far);
	const uThick = uniform(uniforms.thickness.value);
	const uSpeed = uniform(0);
	const uBoil = uniform(1);
	const uImpact = uniform(uniforms.impact.value);
	const uInvert = uniform(uniforms.impactInvert.value);
	const uFlash = uniform(uniforms.flash.value);
	const uSeed = uniform(uniforms.impactSeed.value);
	// Keep the shared uniform objects pointing at the node uniforms.
	uniforms.thickness = uThick;
	uniforms.speedLines = uSpeed;
	uniforms.boil = uBoil;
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
		// Hand-drawn wobble: thickness varies along the line, boiling ~5x/s.
		// It settles with distance: on small far silhouettes (trees on the
		// hills) a boiling line reads as the objects themselves jittering.
		const step = floor(time.mul(5)).mul(uBoil);
		const px = screenUV.mul(screenSize);
		const wob = mx_noise_float(vec3(px.mul(0.035), step.mul(7.13)));
		const wobAmt = smoothstep(90, 25, dist).mul(0.45);
		// Impact frames draw the ink with a fatter brush.
		const punch = uImpact.mul(1.3).add(uFlash.mul(0.7)).add(1);
		const thick = uThick.mul(wob.mul(wobAmt).add(1.0)).mul(punch);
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

		const nc = nrm(uv0);
		const nd = min(
			min(dot(nc, nrm(uv0.sub(ox))), dot(nc, nrm(uv0.add(ox)))),
			min(dot(nc, nrm(uv0.sub(oy))), dot(nc, nrm(uv0.add(oy)))),
		);
		const normalEdge = smoothstep(0.55, 0.3, nd);

		const fade = smoothstep(high ? 260 : 140, high ? 40 : 25, dist);
		const edge = max(depthEdge, normalEdge.mul(0.85)).mul(fade);
		// Soft impact: the lines flash a hot warm white for a frame.
		const ink = mix(vec3(0.045, 0.035, 0.09), vec3(2.4, 2.1, 1.6), uFlash);
		return mix(col, ink, edge.mul(0.92));
	})();

	let hdr = outlined;
	if (high) {
		const glow = bloom(scenePass.getTextureNode("emissive"), 1.1, 0.45, 0);
		hdr = outlined.add(glow.rgb);
	}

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
	const finalNode = high ? smaa(impacted) : fxaa(impacted);

	const pipeline = new THREE.RenderPipeline(renderer);
	pipeline.outputColorTransform = false;
	pipeline.outputNode = finalNode;

	return {
		pipeline,
		uniforms,
		compile: () => scenePass.compileAsync(renderer),
		dispose() {
			pipeline.dispose();
			scenePass.dispose();
		},
	};
}
