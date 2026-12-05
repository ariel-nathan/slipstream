// Renderer: toon-shaded, ink-outlined world built entirely from the Track.
// Owns the three.js WebGPU renderer (falls back to WebGL2 automatically).
//
// Layout:
//   index.ts      contract + orchestration (this file)
//   post.ts       scene pass (MRT) -> ink outline -> bloom -> speed lines ->
//                 impact frame -> AA
//   impact.ts     impact frames + hitstop (render-only "punch" on big moments)
//   materials.ts  shared toon materials (palette driven)
//   palette.ts    one-texel-per-colour palette texture + kart paints
//   geom.ts       merge primitives into one palette-UV geometry
//   trackinfo.ts  spatial hash / curvature derived from the Track
//   trackmesh.ts  road ribbon shader, kerbs, barriers, gantry, pillars
//   terrain.ts    terrain that stays under the road, lake, ground shader
//   scenery.ts    instanced trees/rocks/bushes + landmarks
//   karts.ts      instanced karts + per-kart effects
//   particles.ts  CPU-simulated instanced glow / puff particles
//   camera.ts     chase + orbit camera
//   sky.ts        gradient dome, sun disc, flat clouds
import * as THREE from "three/webgpu";
import type { KartView, Track } from "../../sim/index.ts";
import { ChaseCamera } from "./camera.ts";
import { type ImpactKind, Impacts } from "./impact.ts";
import { createKarts, type KartEffect } from "./karts.ts";
import { createMaterials } from "./materials.ts";
import { createPalette, fillPalette, themeFromHue } from "./palette.ts";
import { Particles } from "./particles.ts";
import { createPost, type Post, type PostUniforms } from "./post.ts";
import { hash2 } from "./rng.ts";
import { createScenery, type Scenery } from "./scenery.ts";
import { createSky, SKY_RADIUS } from "./sky.ts";
import {
	createTerrain,
	createTerrainMaterials,
	type Terrain,
} from "./terrain.ts";
import { TrackInfo } from "./trackinfo.ts";
import {
	createRoadMaterial,
	createTrackMeshes,
	type TrackMeshes,
} from "./trackmesh.ts";

export type Quality = "low" | "high";

export interface RenderOptions {
	quality: Quality;
	/** Reduce flashing/shake (accessibility). */
	calm: boolean;
}

export interface RenderFrame {
	karts: readonly KartView[];
	/**
	 * Index into `karts` the camera follows. A negative value switches to a
	 * slow cinematic orbit (title screen / attract mode).
	 */
	focus: number;
	/** Seconds since last render call (for camera smoothing / effects only). */
	dt: number;
	/**
	 * Optional: index into `karts` to orbit around when `focus < 0`
	 * (e.g. the race leader). Without it the orbit circles the start line.
	 */
	leader?: number;
}

export type { ImpactKind } from "./impact.ts";
export type { KartEffect } from "./karts.ts";

export interface Renderer {
	render(frame: RenderFrame): void;
	/**
	 * Optional: a big moment for the focused kart (drift boost release, hard
	 * bump, finish). Plays a 1-2 frame ink "impact frame" plus a short
	 * render-only hitstop. Ignored in calm mode; rate-limited internally.
	 */
	impact?(kind: ImpactKind): void;
	/**
	 * Optional: a one-off cosmetic effect on kart `kart` (index into
	 * RenderFrame.karts): "perfectStart" spark fan, "stall" exhaust smoke.
	 */
	effect?(kind: KartEffect, kart: number): void;
	/** Replace the track (new race). */
	setTrack(track: Track): void;
	setOptions(opts: Partial<RenderOptions>): void;
	resize(width: number, height: number, pixelRatio: number): void;
	dispose(): void;
	/** Optional feature flags for the shell. orbit: focus < 0 gives a cinematic orbit. */
	capabilities?: { orbit: boolean };
}

/** CSS colour of kart `id`'s paint (matches the 3D karts; for HUD/minimap). */
export { kartColor } from "./colors.ts";

interface World {
	info: TrackInfo;
	terrain: Terrain;
	trackMeshes: TrackMeshes;
	scenery: Scenery;
	group: THREE.Group;
}

export async function createRenderer(
	canvas: HTMLCanvasElement,
	track: Track,
	opts: RenderOptions,
): Promise<Renderer> {
	const options: RenderOptions = { ...opts };
	const params =
		typeof location !== "undefined"
			? new URLSearchParams(location.search)
			: new URLSearchParams();
	const renderer = new THREE.WebGPURenderer({
		canvas,
		antialias: false,
		powerPreference: "high-performance",
		// ?webgl forces the WebGL2 fallback backend (for testing it).
		forceWebGL: params.has("webgl"),
	});
	await renderer.init();
	renderer.toneMapping = THREE.ACESFilmicToneMapping;
	renderer.toneMappingExposure = 1.0;
	renderer.shadowMap.enabled = true;
	renderer.shadowMap.type = THREE.PCFShadowMap;

	const scene = new THREE.Scene();
	scene.fog = new THREE.Fog(0xcfe9ff, 200, 1400);

	const palette = createPalette();
	const mats = createMaterials(palette);
	const terrainMats = createTerrainMaterials(mats.ramp);
	const roadMat = createRoadMaterial(mats.ramp);

	// Lights: one shadowed sun + sky/ground fill.
	const sun = new THREE.DirectionalLight(0xfff3df, 3.0);
	sun.castShadow = true;
	sun.shadow.bias = -0.0006;
	sun.shadow.normalBias = 0.04;
	const sunTarget = new THREE.Object3D();
	sun.target = sunTarget;
	scene.add(sun, sunTarget);
	const hemi = new THREE.HemisphereLight(0xcfe3ff, 0x8fae6a, 1.0);
	scene.add(hemi);
	const sunDir = new THREE.Vector3(0.4, 0.75, 0.3).normalize();

	const sky = createSky(sunDir);
	scene.add(sky.mesh);

	const chase = new ChaseCamera(1);
	const camera = chase.camera;
	camera.far = SKY_RADIUS * 1.2;
	camera.updateProjectionMatrix();

	const karts = createKarts(mats.paint);
	scene.add(karts.group);

	let particles = new Particles(1, 1);
	const makeParticles = () => {
		const high = options.quality === "high";
		scene.remove(particles.group);
		particles.dispose();
		particles = new Particles(high ? 1800 : 600, high ? 420 : 160);
		particles.rate = high ? 1 : 0.5;
		scene.add(particles.group);
	};
	makeParticles();

	const uniforms: PostUniforms = {
		thickness: { value: 1.2 },
		speedLines: { value: 0 },
		boil: { value: 1 },
		impact: { value: 0 },
		impactInvert: { value: 0 },
		flash: { value: 0 },
		impactSeed: { value: 0 },
	};
	const impacts = new Impacts();
	let post: Post = createPost(
		renderer,
		scene,
		camera,
		options.quality,
		uniforms,
	);

	let world: World | null = null;
	/** Last world build timings in ms (exposed on the ?rdebug hook). */
	let buildTimes = { terrain: 0, track: 0, scenery: 0 };
	let currentTrack = track;
	const orbitAt = new THREE.Vector3();

	const applyTheme = (t: Track) => {
		const theme = themeFromHue(t.theme.hue);
		fillPalette(palette, theme);
		terrainMats.setTheme(theme);
		// Sky: a gentle swing around a cheerful blue, warmer for autumn.
		const zen = new THREE.Color().setHSL(
			0.58 + (t.theme.hue - 0.5) * 0.05,
			0.75,
			0.56,
			THREE.SRGBColorSpace,
		);
		const hor = new THREE.Color().setHSL(
			theme.autumn ? 0.1 : 0.56,
			theme.autumn ? 0.7 : 0.8,
			0.88,
			THREE.SRGBColorSpace,
		);
		sky.setColors(zen, hor);
		(scene.fog as THREE.Fog).color.copy(hor);
		// Sun direction from the seed: always fairly high, varied azimuth.
		const az = hash2(t.seed, 7, 3) * Math.PI * 2;
		const el = 0.6 + hash2(t.seed, 11, 5) * 0.25;
		sunDir.set(
			Math.cos(az) * Math.cos(el),
			Math.sin(el),
			Math.sin(az) * Math.cos(el),
		);
		sky.sunDir.copy(sunDir);
	};

	/**
	 * The previous world is freed a couple of frames after the new one has
	 * drawn: disposing it first would release shader programs that the new
	 * world needs straight away, recompiling them (a hitch on every new track).
	 */
	let retired: { world: World; frames: number } | null = null;
	const disposeWorld = (w: World) => {
		w.trackMeshes.dispose();
		w.terrain.dispose();
		w.scenery.dispose();
	};
	const buildWorld = (t: Track) => {
		if (retired) disposeWorld(retired.world);
		retired = null;
		if (world) {
			scene.remove(world.group);
			retired = { world, frames: 2 };
		}
		applyTheme(t);
		const b0 = performance.now();
		const info = new TrackInfo(t);
		const terrain = createTerrain(info, terrainMats, options.quality);
		const b1 = performance.now();
		const trackMeshes = createTrackMeshes(
			info,
			roadMat,
			mats.world,
			terrain.heightAt,
		);
		const b2 = performance.now();
		const scenery = createScenery(info, terrain, mats, options.quality);
		buildTimes = {
			terrain: b1 - b0,
			track: b2 - b1,
			scenery: performance.now() - b2,
		};
		const group = new THREE.Group();
		group.name = "world";
		group.add(terrain.group, trackMeshes.group, scenery.group);
		scene.add(group);
		world = { info, terrain, trackMeshes, scenery, group };
		ChaseCamera.startOf(t, orbitAt);
		particles.clear();
	};

	const applyShadowQuality = () => {
		const high = options.quality === "high";
		const size = high ? 2048 : 1024;
		const half = high ? 60 : 42;
		if (sun.shadow.mapSize.x !== size) {
			sun.shadow.mapSize.set(size, size);
			sun.shadow.map?.dispose();
			sun.shadow.map = null;
		}
		const c = sun.shadow.camera;
		c.left = -half;
		c.right = half;
		c.top = half;
		c.bottom = -half;
		c.near = 1;
		c.far = 500;
		c.updateProjectionMatrix();
	};
	applyShadowQuality();
	buildWorld(track);

	// Shadow texel snapping: keeps shadows from shimmering as the camera moves.
	const lightBasis = new THREE.Matrix4();
	const lightInv = new THREE.Matrix4();
	const tmpV = new THREE.Vector3();
	const placeSun = (focus: THREE.Vector3) => {
		const half = sun.shadow.camera.right;
		const texel = (half * 2) / sun.shadow.mapSize.x;
		lightBasis.lookAt(sunDir, _zero, _yUp);
		lightInv.copy(lightBasis).invert();
		tmpV.copy(focus).applyMatrix4(lightInv);
		tmpV.x = Math.round(tmpV.x / texel) * texel;
		tmpV.y = Math.round(tmpV.y / texel) * texel;
		tmpV.applyMatrix4(lightBasis);
		sunTarget.position.copy(tmpV);
		sun.position.copy(tmpV).addScaledVector(sunDir, 200);
		sunTarget.updateMatrixWorld();
	};

	let width = 1;
	let height = 1;
	let pixelRatio = 1;
	const updateThickness = () => {
		const px = height * pixelRatio;
		uniforms.thickness.value = Math.max(1, (px / 1080) * 1.4);
	};
	/**
	 * Build every pipeline up front. compileAsync only builds what the camera
	 * can see, so frustum culling is lifted meanwhile: otherwise props that come
	 * into view later (windmill, far tiles) or effects that first appear
	 * mid-race would compile then and hitch.
	 */
	const precompile = async () => {
		particles.primeForCompile();
		const culled: THREE.Object3D[] = [];
		scene.traverse((o) => {
			if (o.frustumCulled) {
				o.frustumCulled = false;
				culled.push(o);
			}
		});
		try {
			await post.compile();
		} catch (e) {
			console.warn("[render] precompile failed", e);
		}
		for (const o of culled) o.frustumCulled = true;
		particles.clear();
	};
	karts.update([], 0, 0, null);
	camera.position.set(orbitAt.x + 30, orbitAt.y + 12, orbitAt.z + 30);
	camera.lookAt(orbitAt);
	placeSun(orbitAt);
	await precompile();

	// Dev-only inspection hook (?rdebug): renderer.info, scene, a camera
	// override { pos: [x,y,z], look: [x,y,z] } and `freeze` for screenshots.
	const debug: {
		cam?: { pos: number[]; look: number[] };
		/** Hold the current frame (effects, karts, camera) for inspection. */
		freeze?: boolean;
		/** Keep an impact frame / hitstop from ageing (for screenshots). */
		impactHold?: boolean;
	} | null =
		typeof location !== "undefined" && location.search.includes("rdebug")
			? {}
			: null;
	if (debug) {
		(globalThis as Record<string, unknown>).__slipstreamRender = Object.assign(
			debug,
			{
				renderer,
				scene,
				camera,
				sun,
				mats,
				uniforms,
				particles: () => particles,
				world: () => world,
				times: () => buildTimes,
				impacts,
			},
		);
	}

	// Keep the chase camera between the barriers and above the road surface.
	const keepInside = (p: THREE.Vector3) => {
		const w = world;
		if (!w) return;
		const near = w.info.nearest(p.x, p.z, 24);
		if (!near) return;
		const t = w.info.track;
		const i = near.i;
		const rx = t.right[i * 3] as number;
		const rz = t.right[i * 3 + 2] as number;
		const rl = Math.hypot(rx, rz) || 1;
		const dx = p.x - w.info.px(i);
		const dz = p.z - w.info.pz(i);
		const lat = (dx * rx + dz * rz) / rl;
		const lim = w.info.halfWidth(i) - 1.2;
		if (Math.abs(lat) > lim && Math.abs(lat) < lim + 6) {
			const push = Math.sign(lat) * lim - lat;
			p.x += (rx / rl) * push;
			p.z += (rz / rl) * push;
		}
		const roadY = w.info.py(i) + (t.right[i * 3 + 1] as number) * lat + 0.9;
		if (Math.abs(lat) < lim + 6 && p.y < roadY) p.y = roadY;
	};

	let time = 0;
	/** Visual animation clock (slows during hitstop; never drives poses). */
	let animTime = 0;
	const focusPos = new THREE.Vector3();
	return {
		capabilities: { orbit: true },
		render(frame) {
			const dt = Math.max(0, Math.min(frame.dt, 0.1));
			time += dt;
			const w = world;
			if (!w) return;
			if (debug?.freeze) {
				post.pipeline.render();
				return;
			}
			const k = frame.focus >= 0 ? frame.karts[frame.focus] : undefined;
			// Calm mode or no focused kart (title orbit): no impacts.
			if (options.calm || !k) impacts.clear();
			impacts.advance(debug?.impactHold ? 0 : dt);
			const adt = dt * impacts.animScale;
			animTime += adt;
			karts.update(frame.karts, dt, animTime, particles, impacts.animScale);
			particles.update(adt, camera.position);
			if (!k) {
				const lead =
					frame.leader !== undefined ? frame.karts[frame.leader] : undefined;
				if (lead) orbitAt.set(lead.x, lead.y, lead.z);
				else if (!packCentre(frame.karts, orbitAt))
					ChaseCamera.startOf(currentTrack, orbitAt);
			}
			chase.update({
				kart: k,
				velocity: k ? karts.velocity(frame.focus) : undefined,
				orbitAt,
				dt,
				calm: options.calm,
				heightAt: w.terrain.heightAt,
				keepInside,
				skyline: w.scenery.skyline,
			});
			if (k) impacts.applyCamera(camera, k);
			if (k) focusPos.set(k.x, k.y, k.z);
			else focusPos.copy(orbitAt);
			if (debug?.cam) {
				const [px = 0, py = 0, pz = 0] = debug.cam.pos;
				const [lx = 0, ly = 0, lz = 0] = debug.cam.look;
				camera.position.set(px, py, pz);
				camera.lookAt(lx, ly, lz);
				focusPos.set(lx, ly, lz);
			}
			sky.follow(camera);
			mats.viewPos.value.copy(camera.position);
			// Centre the shadow box a little ahead of the camera.
			tmpV.set(0, 0, -1).applyQuaternion(camera.quaternion);
			tmpV.y = 0;
			if (tmpV.lengthSq() > 1e-6) tmpV.normalize();
			focusPos.addScaledVector(tmpV, sun.shadow.camera.right * 0.45);
			placeSun(focusPos);
			w.scenery.update(time);
			uniforms.speedLines.value = options.calm ? 0 : chase.boostAmount;
			uniforms.boil.value = options.calm ? 0 : 1;
			impacts.applyPost(uniforms);
			post.pipeline.render();
			if (retired && --retired.frames <= 0) {
				disposeWorld(retired.world);
				retired = null;
			}
		},
		impact(kind) {
			if (options.calm) return;
			impacts.trigger(kind);
		},
		effect(kind, kart) {
			karts.effect(kart, kind);
		},
		setTrack(t) {
			currentTrack = t;
			impacts.clear();
			buildWorld(t);
		},
		setOptions(o) {
			const prevQ = options.quality;
			Object.assign(options, o);
			if (options.quality !== prevQ) {
				post.dispose();
				post = createPost(renderer, scene, camera, options.quality, uniforms);
				updateThickness();
				applyShadowQuality();
				makeParticles();
				buildWorld(currentTrack);
				void precompile();
			}
		},
		resize(wd, ht, pr) {
			width = Math.max(1, wd);
			height = Math.max(1, ht);
			pixelRatio = pr;
			renderer.setPixelRatio(pr);
			renderer.setSize(width, height, false);
			camera.aspect = width / height;
			camera.updateProjectionMatrix();
			updateThickness();
		},
		dispose() {
			if (world) disposeWorld(world);
			if (retired) disposeWorld(retired.world);
			post.dispose();
			karts.dispose();
			particles.dispose();
			sky.dispose();
			for (const m of mats.all) m.dispose();
			terrainMats.ground.dispose();
			terrainMats.water.dispose();
			roadMat.material.dispose();
			palette.dispose();
			mats.ramp.dispose();
			renderer.dispose();
		},
	};
}

/**
 * Centre of the biggest bunch of karts (the kart with the most neighbours
 * within 22 m, averaged with them), so the title orbit frames the pack on the
 * grid and keeps following the main group once the attract race spreads out.
 */
function packCentre(karts: readonly KartView[], out: THREE.Vector3): boolean {
	let best = -1;
	let bestN = -1;
	let prevN = -1;
	for (let i = 0; i < karts.length; i++) {
		const a = karts[i] as KartView;
		let cnt = 0;
		for (const b of karts) {
			const dx = a.x - b.x;
			const dz = a.z - b.z;
			if (dx * dx + dz * dz < 22 * 22) cnt++;
		}
		if (i === packPrev) prevN = cnt;
		if (cnt > bestN) {
			bestN = cnt;
			best = i;
		}
	}
	// Hysteresis: only switch groups for a clearly bigger one (no ping-pong).
	if (prevN >= 0 && prevN >= bestN - 1) {
		best = packPrev;
		bestN = prevN;
	}
	packPrev = best;
	const c = karts[best];
	if (!c) return false;
	out.set(0, 0, 0);
	for (const b of karts) {
		const dx = c.x - b.x;
		const dz = c.z - b.z;
		if (dx * dx + dz * dz < 22 * 22) out.add(_pk.set(b.x, b.y, b.z));
	}
	out.multiplyScalar(1 / bestN);
	return true;
}
let packPrev = -1;
const _pk = new THREE.Vector3();
const _zero = new THREE.Vector3();
const _yUp = new THREE.Vector3(0, 1, 0);
