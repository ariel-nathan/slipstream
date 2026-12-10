// Renderer: toon-shaded, ink-outlined world built entirely from the Track.
// Owns the three.js WebGPU renderer (falls back to WebGL2 automatically).
//
// Layout:
//   index.ts      contract + orchestration (this file)
//   compile.ts    async pipeline compilation (no shader hitches)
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
//   items.ts      instanced item pods, gusts and eddies + their particles
//   citymesh.ts   city alley, canal quays and bridges, tram lines, chevrons
//   features.ts   track features: mud, oil, pads, sweepers, jump markings,
//                 warning signs + their particles
//   ghost.ts      translucent best-lap ghost kart (visual only)
//   particles.ts  CPU-simulated instanced glow / puff particles
//   camera.ts     chase + orbit camera
//   sky.ts        gradient dome, sun disc, flat clouds
import { fog } from "three/tsl";
import * as THREE from "three/webgpu";
import type { Looks } from "../../net/looks.ts";
import {
	type AlleyProjection,
	type KartView,
	projectAlley,
	type Track,
} from "../../sim/index.ts";
import type { Tier } from "../quality.ts";
import { trackEnv } from "../theme.ts";
import { ChaseCamera } from "./camera.ts";
import { buildCityMeshes, type CityMeshes } from "./citymesh.ts";
import { asyncPipelines } from "./compile.ts";
import { buildFeatureMesh, createFeatureRig } from "./features.ts";
import { createGhost, type GhostView } from "./ghost.ts";
import { type ImpactKind, Impacts } from "./impact.ts";
import { createItems, type ItemsFrame } from "./items.ts";
import { createKarts, type KartEffect } from "./karts.ts";
import { LOOKS, type Mood, withMood } from "./looks.ts";
import { CEL, celFogFactor, createMaterials } from "./materials.ts";
import { createNightLook } from "./nightlook.ts";
import { createPalette, fillPalette, themeColors } from "./palette.ts";
import { Particles } from "./particles.ts";
import { createPost, type Post, type PostUniforms } from "./post.ts";
import { hash2 } from "./rng.ts";
import { createRuleFx, type RulesFrame } from "./rulesfx.ts";
import { buildScenery, type Scenery } from "./scenery.ts";
import { createSunShadows } from "./shadows.ts";
import { createSky, SKY_RADIUS } from "./sky.ts";
import type { RenderStats } from "./stats.ts";
import {
	buildTerrain,
	createTerrainMaterials,
	type Terrain,
} from "./terrain.ts";
import { TrackInfo } from "./trackinfo.ts";
import {
	buildTrackMeshes,
	createRoadMaterial,
	type TrackMeshes,
} from "./trackmesh.ts";

export type Quality = Tier;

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
	/** Optional: sim worlds to draw item pods, gusts and eddies from. */
	items?: ItemsFrame;
	/** Optional: the best-lap ghost to draw this frame (null/absent = none). */
	ghost?: GhostView | null;
	/**
	 * Optional: place the camera here instead of the chase / orbit camera
	 * (replay broadcast shots). `focus` still names the kart for effects.
	 */
	camera?: CameraShot | null;
	/**
	 * Optional: cosmetic looks per kart (index as `karts`). Missing entries
	 * draw the classic kart in its id colour.
	 */
	looks?: readonly Looks[];
	/** Optional: karts whose drivers celebrate (index as `karts`). */
	cheer?: readonly boolean[];
	/**
	 * Optional: race rules visuals (sparks, neon lanes) and the night look
	 * (lamps, kart lights, moonlit sky). Absent = daylight, no rule visuals.
	 */
	rules?: RulesFrame | null;
}

/** A fixed camera pose for one frame: position, look-at point, FOV (degrees). */
export interface CameraShot {
	x: number;
	y: number;
	z: number;
	lx: number;
	ly: number;
	lz: number;
	fov: number;
	/** Extra clear air (m) before the haze starts, for far overviews. */
	clear?: number;
}

export type { GhostView } from "./ghost.ts";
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
	/**
	 * Optional: extra objects drawn in the world, such as the track editor's
	 * handles and glows (null removes them). The caller owns and frees them.
	 */
	setOverlay?(object: THREE.Object3D | null): void;
	/**
	 * Optional: world Y a camera must stay above at (x, z) to clear the
	 * terrain and scenery of `track`; null while another track is shown.
	 */
	clearance?(track: Track, x: number, z: number): number | null;
	setOptions(opts: Partial<RenderOptions>): void;
	/**
	 * Optional: a new world or quality tier is being built or compiled (frames
	 * are held meanwhile, so frame times say nothing about the GPU).
	 */
	readonly busy?: boolean;
	resize(width: number, height: number, pixelRatio: number): void;
	dispose(): void;
	/** Optional: draw calls, triangles and GPU time of the last frame (?perf). */
	stats?(): RenderStats;
	/**
	 * Optional feature flags for the shell. orbit: focus < 0 gives a cinematic
	 * orbit. gpu: backend and adapter ("WebGPU · nvidia ampere"). software: the
	 * browser is rendering on the CPU (hardware acceleration off or blocked).
	 * webgpu: the backend in use is WebGPU (false: the WebGL 2 fallback).
	 */
	capabilities?: {
		orbit: boolean;
		gpu?: string;
		software?: boolean;
		webgpu?: boolean;
	};
}

/** CSS colour of kart `id`'s paint (matches the 3D karts; for HUD/minimap). */
export { kartColor } from "./colors.ts";

/** Particle budget per tier: glow capacity, puff capacity, emission rate. */
const PARTICLES: Record<Quality, [number, number, number]> = {
	low: [600, 160, 0.5],
	medium: [1200, 300, 0.75],
	high: [1800, 420, 1],
};

/** Boot stops waiting for its pipeline warm-up after this long (ms). */
const BOOT_WARM_MS = 4000;

interface World {
	track: Track;
	info: TrackInfo;
	terrain: Terrain;
	trackMeshes: TrackMeshes;
	scenery: Scenery;
	/** Static feature decals and signs (null: the track has none). */
	features: THREE.Mesh | null;
	/** City alley, canal, tram lines and corner chevrons (null: none). */
	city: CityMeshes | null;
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
		// ?gputime: GPU timestamp queries (renderer.resolveTimestampsAsync()).
		trackTimestamp: params.has("gputime"),
	});
	await renderer.init();
	// Boot milestones for the browser's performance timeline (cheap).
	performance.mark("slipstream:gpu");
	const pipelines = asyncPipelines(renderer);
	// Neutral curve: below ~0.76 colours pass through untouched, so creams,
	// pastels and accents keep their hue (ACES pushed them grey / orange).
	renderer.toneMapping = THREE.NeutralToneMapping;
	renderer.toneMappingExposure = 1.0;
	renderer.shadowMap.enabled = true;
	renderer.shadowMap.type = THREE.PCFShadowMap;

	const scene = new THREE.Scene();
	// Aerial perspective (CEL fog uniforms, set per environment by applyMood).
	(scene as { fogNode?: THREE.Node }).fogNode = fog(
		CEL.fogColor,
		celFogFactor(),
	);

	const palette = createPalette();
	const mats = createMaterials(palette);
	const terrainMats = createTerrainMaterials();
	const roadMat = createRoadMaterial();

	// Lights: one shadowed sun; the shadow tint is the cel model's indirect
	// term (materials.ts), so there is no hemisphere fill.
	const sun = new THREE.DirectionalLight(0xffffff, 1);
	sun.castShadow = true;
	sun.shadow.bias = -0.0006;
	sun.shadow.normalBias = 0.04;
	scene.add(sun, sun.target);
	const shadows = createSunShadows(sun);
	const sunDir = new THREE.Vector3(0.4, 0.75, 0.3).normalize();

	const sky = createSky(sunDir);
	scene.add(sky.mesh);
	const rulesFx = createRuleFx();
	scene.add(rulesFx.group);

	const chase = new ChaseCamera(1);
	const camera = chase.camera;
	camera.far = SKY_RADIUS * 1.2;
	camera.updateProjectionMatrix();

	const karts = createKarts(mats.kart);
	scene.add(karts.group);
	const items = createItems(mats.paint);
	scene.add(items.group);
	const featureRig = createFeatureRig(mats.paint);
	scene.add(featureRig.group);
	const ghost = createGhost(palette);
	scene.add(ghost.group);

	let particles = new Particles(1, 1);
	const makeParticles = () => {
		const [glow, puff, rate] = PARTICLES[options.quality];
		scene.remove(particles.group);
		particles.dispose();
		particles = new Particles(glow, puff);
		particles.rate = rate;
		scene.add(particles.group);
	};
	makeParticles();

	const uniforms: PostUniforms = {
		thickness: { value: 1.2 },
		speedLines: { value: 0 },
		impact: { value: 0 },
		impactInvert: { value: 0 },
		flash: { value: 0 },
		impactSeed: { value: 0 },
		ink: { value: new THREE.Color(0x1b3a4e) },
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
	/** The mood's haze start (a camera shot may push it out). */
	let fogStart = CEL.fogStart.value;

	/**
	 * Time-of-day look (looks.ts Mood): the cel light and shadow tint, fog,
	 * sky gradient, ink and exposure. Uniforms only, so a night variant can be
	 * applied at any time: applyMood(withMood(look, night)).
	 */
	const applyMood = (m: Mood) => {
		const shadow = _c.setHex(m.light.shadow);
		CEL.shadow.value.copy(shadow);
		// Lit = tint (indirect) + sun, so the sun carries lit - shadow.
		sun.color.setHex(m.light.lit).sub(shadow);
		CEL.lit.value.setHex(m.light.lit);
		sun.intensity = 1;
		CEL.fill.value = m.light.fill;
		CEL.terminator.value = m.light.terminator;
		CEL.softness.value = m.light.softness;
		renderer.toneMappingExposure = m.light.exposure;
		CEL.fogColor.value.setHex(m.fog.color);
		fogStart = m.fog.start;
		CEL.fogStart.value = fogStart;
		// 90% of the way to `max` by `dense` metres.
		CEL.fogDensity.value = Math.LN10 / Math.max(1, m.fog.dense - m.fog.start);
		CEL.fogMax.value = m.fog.max;
		CEL.fogHeight.value = m.fog.height;
		sky.setLook(m.sky);
		sky.setColors(_c.setHex(m.sky.zenith), _c2.setHex(m.sky.horizon));
		uniforms.ink.value.setHex(m.ink);
	};
	/** Night (race rules time of day): blends the day mood to NIGHT_LOOK. */
	const night = createNightLook(applyMood, (t) => sky.setNight(t));

	/**
	 * Environment look: palette, uniforms and lights only (the materials and
	 * their programs stay the same for every environment).
	 */
	const applyTheme = (t: Track) => {
		const env = trackEnv(t);
		const look = LOOKS[env];
		const meadow = env === "meadow";
		const theme = themeColors(t.theme.hue, look.palette, meadow);
		fillPalette(palette, theme);
		terrainMats.setTheme(theme, look);
		roadMat.setLook(look.road);
		sky.setSpace(look.space === true);
		mats.sway.value = look.scenery.sway;
		// Meadow sky: a gentle hue swing around the cyan, warmer in autumn.
		const mood = meadow
			? withMood(look, {
					sky: {
						zenith: _c
							.setHex(look.sky.zenith)
							.offsetHSL((t.theme.hue - 0.5) * 0.04, 0, 0)
							.getHex(),
						horizon: theme.autumn ? 0xf4e6cf : look.sky.horizon,
					},
				})
			: look;
		applyMood(mood);
		// Sun direction from the seed: varied azimuth, height per environment.
		const az = hash2(t.seed, 7, 3) * Math.PI * 2;
		const [el0, elSpan] = look.light.elevation;
		const el = el0 + hash2(t.seed, 11, 5) * elSpan;
		sunDir.set(
			Math.cos(az) * Math.cos(el),
			Math.sin(el),
			Math.sin(az) * Math.cos(el),
		);
		sky.sunDir.copy(sunDir);
		// Only the direction matters: the shadow cascades place themselves.
		sun.position.copy(sunDir).multiplyScalar(200);
		night.capture(mood, look.night);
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
		w.features?.geometry.dispose();
		w.city?.dispose();
		// geometry.dispose() frees only the vertex buffers: a mesh's render
		// objects (bind groups, uniform buffers, node state, and a strong ref
		// to the geometry's arrays) go only when the mesh or its material is
		// disposed, and the materials are shared. Object3D.dispose() fires the
		// object's "dispose" event that frees them (InstancedMesh also frees its
		// instance attributes; a second dispose finds no listeners left).
		w.group.traverse((o) => {
			o.dispose();
		});
	};
	/**
	 * The world is built in small steps (~100 ms of work in all): the frame
	 * shown before the switch stays up meanwhile, but no single frame blocks.
	 */
	function* buildWorld(t: Track): Generator<void, World, void> {
		const times = { terrain: 0, track: 0, scenery: 0 };
		buildTimes = times;
		const info = new TrackInfo(t);
		const look = LOOKS[trackEnv(t)];
		const terrain = yield* timed(
			buildTerrain(info, terrainMats, options.quality, look),
			(ms) => {
				times.terrain += ms;
			},
		);
		const trackMeshes = yield* timed(
			buildTrackMeshes(info, roadMat, mats.world, terrain.heightAt),
			(ms) => {
				times.track += ms;
			},
		);
		const city = yield* timed(
			buildCityMeshes(info, mats.world, terrain.heightAt),
			(ms) => {
				times.track += ms;
			},
		);
		const scenery = yield* timed(
			buildScenery(info, terrain, mats, options.quality, look),
			(ms) => {
				times.scenery += ms;
			},
		);
		yield;
		const features = buildFeatureMesh(t, mats.world);
		const group = new THREE.Group();
		group.name = "world";
		group.add(terrain.group, trackMeshes.group, scenery.group);
		if (features) group.add(features);
		if (city) group.add(city.group);
		return {
			track: t,
			info,
			terrain,
			trackMeshes,
			scenery,
			features,
			city,
			group,
		};
	}
	/** World under construction (replaces the shown one once built). */
	let building: Generator<void, World, void> | null = null;
	/** Built world waiting for the current warm-up to settle (see render). */
	let ready: World | null = null;
	/** Runs the build for up to `budget` ms; returns the world once done. */
	const stepBuild = (budget: number): World | null => {
		const end = performance.now() + budget;
		while (building) {
			const r = building.next();
			if (r.done) {
				building = null;
				return r.value;
			}
			if (performance.now() >= end) break;
		}
		return null;
	};
	const showWorld = (w: World) => {
		if (retired) disposeWorld(retired.world);
		retired = null;
		if (world) {
			scene.remove(world.group);
			retired = { world, frames: 2 };
		}
		applyTheme(w.track);
		rulesFx.setTrack(w.track);
		roadMat.setTrack(w.track.length, w.track.gates[0] ?? 0);
		scene.add(w.group);
		world = w;
		ChaseCamera.startOf(w.track, orbitAt);
		particles.clear();
	};

	const applyShadowQuality = () => {
		shadows.setQuality(options.quality);
	};
	applyShadowQuality();
	// Boot: build between macrotasks so the title screen stays responsive.
	building = buildWorld(track);
	for (;;) {
		const w = stepBuild(12);
		if (w) {
			showWorld(w);
			performance.mark("slipstream:world");
			break;
		}
		await yieldTask();
	}

	let width = 1;
	let height = 1;
	let pixelRatio = 1;
	const updateThickness = () => {
		const px = height * pixelRatio;
		uniforms.thickness.value = Math.max(1, (px / 1080) * 1.4);
	};
	/** Off-screen target for warm-up frames once the canvas is visible. */
	let warmTarget: THREE.RenderTarget | null = null;
	/**
	 * Build every pipeline before it is needed: compileAsync() for the scene
	 * pass, then whole frames (shadow pass + post chain) until a frame starts
	 * no new pipeline; they all compile asynchronously (compile.ts). Frustum
	 * culling is lifted meanwhile, so props that come into view later
	 * (windmill, far tiles) or effects that first appear mid-race are covered.
	 * `offscreen` renders the frames into a target instead of the canvas (the
	 * canvas is still hidden at boot, but not on a new track); the canvas
	 * output pass is then the only pipeline left, see `syncFrame`.
	 *
	 * `staged`: a new world, not shown yet (track switch). It is compiled out
	 * of sight: it replaces the shown world only in the warm-up's own
	 * off-screen frames, and the canvas frames in between keep drawing the
	 * shown world. The shared effects were primed by an earlier warm-up
	 * (priming them now would show them on screen).
	 */
	const warm = async (offscreen: boolean, staged?: World) => {
		const swap = (on: boolean) => {
			if (!staged) return;
			staged.group.visible = on;
			if (world) world.group.visible = !on;
		};
		if (!staged) {
			particles.primeForCompile();
			items.prime(orbitAt.x, orbitAt.y, orbitAt.z);
			featureRig.prime(orbitAt.x, orbitAt.y, orbitAt.z);
			rulesFx.prime(orbitAt.x, orbitAt.y, orbitAt.z);
			ghost.prime();
		}
		const culled: THREE.Object3D[] = [];
		(staged?.group ?? scene).traverse((o) => {
			if (o.frustumCulled) {
				o.frustumCulled = false;
				culled.push(o);
			}
		});
		try {
			// compileAsync() leaves the scene pass's target and MRT set on the
			// renderer until it ends, so the canvas frames drawn meanwhile (staged)
			// would go wrong: a staged world is compiled by the frames below
			// alone. Each takes the scene as it is when called.
			if (!staged) await post.compile();
			if (offscreen) warmTarget ??= new THREE.RenderTarget(16, 16);
			for (let i = 0; i < 6; i++) {
				const started = pipelines.started;
				if (offscreen) renderer.setRenderTarget(warmTarget);
				swap(true);
				post.pipeline.render();
				swap(false);
				if (offscreen) renderer.setRenderTarget(null);
				await pipelines.settled();
				if (pipelines.started === started) break;
			}
		} catch (e) {
			swap(false);
			console.warn("[render] precompile failed", e);
		}
		for (const o of culled) o.frustumCulled = true;
		if (!staged) {
			particles.clear();
			ghost.group.visible = false;
		}
	};
	/** Pending warm-up after a world / quality switch (frames hold meanwhile). */
	let warming: Promise<void> | null = null;
	/**
	 * New track: the built world, compiling out of sight (`warm` with
	 * `staged`) while the shown world keeps drawing. `stale`: replaced by a
	 * newer track meanwhile; freed once its warm-up ends.
	 */
	let staged: { world: World; done: boolean; stale: boolean } | null = null;
	const stage = (w: World) => {
		w.group.visible = false;
		scene.add(w.group);
		const s = { world: w, done: false, stale: false };
		staged = s;
		const p = warm(true, w).finally(() => {
			s.done = true;
			if (warming === p) {
				warming = null;
				applyQuality();
			}
		});
		warming = p;
	};
	/**
	 * A quality switch rebuilds the post chain and the world: the last frame
	 * holds until both are built and compiled (the old world can't be drawn
	 * with a post chain that isn't compiled yet).
	 */
	let holdView = false;
	/** Stop holding frames after this time even if a compile is still out. */
	let holdUntil = 0;
	/**
	 * The first frame after an off-screen warm-up creates its (small) canvas
	 * output pipeline synchronously: drawn asynchronously, that frame would
	 * come out blank.
	 */
	let syncFrame = false;
	/**
	 * The quality tier asked for. Nothing that a warm-up is compiling (post
	 * chain, particles, world) may be freed while it runs: its pipeline would
	 * never settle (WebGL polls a deleted program forever) and the warm-up
	 * with it. A switch asked for meanwhile waits for the warm-up to end, and
	 * only the last one asked for is applied (rapid clicks: one rebuild).
	 */
	let wantQuality = options.quality;
	const applyQuality = () => {
		if (warming || wantQuality === options.quality) return;
		options.quality = wantQuality;
		post.dispose();
		post = createPost(renderer, scene, camera, options.quality, uniforms);
		updateThickness();
		applyShadowQuality();
		makeParticles();
		if (ready) disposeWorld(ready);
		ready = null;
		holdView = true;
		building = buildWorld(currentTrack);
	};
	const startWarm = () => {
		holdUntil = performance.now() + 2000;
		const w = warm(true).finally(() => {
			if (warming === w) {
				warming = null;
				syncFrame = true;
				applyQuality();
			}
		});
		warming = w;
	};
	karts.update([], 0, 0, null);
	camera.position.set(orbitAt.x + 30, orbitAt.y + 12, orbitAt.z + 30);
	camera.lookAt(orbitAt);
	// The boot warm-up waits on the compiles, and the WebGL backend polls for
	// those from requestAnimationFrame, which a hidden tab never runs: boot
	// goes on after a while regardless, with the warm-up finishing behind it
	// (counted as busy, but no frames held).
	const bootWarm = warm(false);
	const bootTimedOut = await Promise.race([
		bootWarm.then(() => false),
		new Promise<boolean>((r) => setTimeout(() => r(true), BOOT_WARM_MS)),
	]);
	performance.mark("slipstream:warm");
	if (bootTimedOut) {
		warming = bootWarm;
		holdUntil = 0;
		void bootWarm.finally(() => {
			if (warming === bootWarm) {
				warming = null;
				applyQuality();
			}
		});
	}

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
				post: () => post,
				THREE,
				world: () => world,
				times: () => buildTimes,
				impacts,
			},
		);
	}

	// Keep the chase camera between the barriers and above the road surface
	// (the city alley's walls too: inside either road is fine).
	const camAlley: AlleyProjection = {
		u: 0,
		lateral: 0,
		height: 0,
		beyond: false,
	};
	const keepInside = (p: THREE.Vector3) => {
		const w = world;
		if (!w) return;
		const near = w.info.nearest(p.x, p.z, 24);
		if (!near) return;
		const t = w.info.track;
		const i = near.i;
		const mainLat = (k: number) => {
			const rx = t.right[k * 3] as number;
			const rz = t.right[k * 3 + 2] as number;
			const rl = Math.hypot(rx, rz) || 1;
			return ((p.x - w.info.px(k)) * rx + (p.z - w.info.pz(k)) * rz) / rl;
		};
		const alley = w.info.alley;
		let P = t.position;
		let R = t.right;
		let k = i;
		let lim = w.info.halfWidth(i) - 1.2;
		let other = false;
		if (alley && near.alley && near.ai !== undefined) {
			P = alley.position;
			R = alley.right;
			k = near.ai;
			lim = alley.width / 2 - 1;
			other = Math.abs(mainLat(i)) < w.info.halfWidth(i) - 1.2;
		} else if (alley) {
			projectAlley(alley, p.x, p.y, p.z, camAlley);
			other =
				!camAlley.beyond && Math.abs(camAlley.lateral) < alley.width / 2 - 1;
		}
		const rx = R[k * 3] as number;
		const rz = R[k * 3 + 2] as number;
		const rl = Math.hypot(rx, rz) || 1;
		const dx = p.x - (P[k * 3] as number);
		const dz = p.z - (P[k * 3 + 2] as number);
		const lat = (dx * rx + dz * rz) / rl;
		if (!other && Math.abs(lat) > lim && Math.abs(lat) < lim + 6) {
			const push = Math.sign(lat) * lim - lat;
			p.x += (rx / rl) * push;
			p.z += (rz / rl) * push;
		}
		const roadY =
			(P[k * 3 + 1] as number) + (R[k * 3 + 1] as number) * lat + 0.9;
		if (Math.abs(lat) < lim + 6 && p.y < roadY) p.y = roadY;
	};

	/** GPU time of a recent frame (?gputime: timestamp queries). */
	let gpuMs = Number.NaN;
	let resolving = false;
	const timeGpu = params.has("gputime")
		? () => {
				if (resolving) return;
				resolving = true;
				renderer
					.resolveTimestampsAsync()
					.then((ms) => {
						if (typeof ms === "number") gpuMs = ms;
					})
					.catch(() => {})
					.finally(() => {
						resolving = false;
					});
			}
		: null;

	let overlay: THREE.Object3D | null = null;
	let time = 0;
	/** Visual animation clock (slows during hitstop; never drives poses). */
	let animTime = 0;
	return {
		capabilities: { orbit: true, ...describeGpu(renderer) },
		stats: () => ({
			drawCalls: renderer.info.render.drawCalls,
			triangles: renderer.info.render.triangles,
			gpuMs,
		}),
		get busy() {
			return (
				building !== null ||
				ready !== null ||
				staged !== null ||
				warming !== null ||
				wantQuality !== options.quality
			);
		},
		render(frame) {
			const dt = Math.max(0, Math.min(frame.dt, 0.1));
			time += dt;
			// New world: built a slice per frame, then compiled out of sight
			// (`stage`); the shown world keeps drawing, camera moving, until the
			// swap. Quality: the last frame holds until both are ready.
			if (building) {
				const built = stepBuild(10);
				if (built) ready = built;
				else if (holdView) return;
			}
			// Showing or staging a world waits for a warm-up still in flight
			// (it may be compiling the shown world's pipelines).
			if (ready && !warming) {
				if (holdView) {
					holdView = false;
					showWorld(ready);
					startWarm();
				} else stage(ready);
				ready = null;
			}
			if (staged?.done) {
				const s = staged;
				staged = null;
				if (s.stale) {
					scene.remove(s.world.group);
					disposeWorld(s.world);
				} else {
					s.world.group.visible = true;
					showWorld(s.world);
				}
			}
			if (holdView && ready) return;
			if (warming && !staged && performance.now() < holdUntil) return;
			const w = world;
			if (!w) return;
			/**
			 * The next world is on its way: the frame's karts, items and rules
			 * belong to it, so they keep their last pose; only the camera moves
			 * (a shot or the orbit; the chase camera waits).
			 */
			const pending = building !== null || ready !== null || staged !== null;
			if (debug?.freeze) {
				post.pipeline.render();
				timeGpu?.();
				return;
			}
			const k = frame.focus >= 0 ? frame.karts[frame.focus] : undefined;
			// Calm mode or no focused kart (title orbit): no impacts.
			if (options.calm || !k || pending) impacts.clear();
			impacts.advance(debug?.impactHold ? 0 : dt);
			const adt = dt * impacts.animScale;
			animTime += adt;
			if (!pending) {
				karts.update(
					frame.karts,
					dt,
					animTime,
					particles,
					impacts.animScale,
					frame.looks,
					frame.cheer,
				);
				const rules = frame.rules ?? null;
				night.apply(rules?.night ?? 0);
				mats.night.value = rules?.night ?? 0;
				terrainMats.night.value = rules?.night ?? 0;
				rulesFx.update(
					rules,
					w.track,
					frame.karts,
					animTime,
					particles,
					karts.frame,
				);
				const see = rulesFx.see(rules, w.track);
				items.update(
					frame.items && see ? { ...frame.items, see } : (frame.items ?? null),
					w.track,
					animTime,
					particles,
				);
				featureRig.update(frame.items ?? null, w.track, animTime, particles);
			}
			particles.update(adt, camera.position);
			// While pending the orbit stays where it is (the karts are elsewhere).
			if (!k && !pending) {
				const lead =
					frame.leader !== undefined ? frame.karts[frame.leader] : undefined;
				if (lead) orbitAt.set(lead.x, lead.y, lead.z);
				else if (!packCentre(frame.karts, orbitAt))
					ChaseCamera.startOf(currentTrack, orbitAt);
			}
			const shot = frame.camera;
			CEL.fogStart.value = fogStart + (shot?.clear ?? 0);
			if (shot) {
				chase.cut();
				const ground = w.terrain.heightAt(shot.x, shot.z) + 0.5;
				camera.position.set(shot.x, Math.max(shot.y, ground), shot.z);
				camera.up.set(0, 1, 0);
				camera.lookAt(shot.lx, shot.ly, shot.lz);
				if (Math.abs(camera.fov - shot.fov) > 0.01) {
					camera.fov = shot.fov;
					camera.updateProjectionMatrix();
				}
			} else if (!(pending && k))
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
			if (k && !shot && !pending) impacts.applyCamera(camera, k);
			if (debug?.cam) {
				const [px = 0, py = 0, pz = 0] = debug.cam.pos;
				const [lx = 0, ly = 0, lz = 0] = debug.cam.look;
				camera.position.set(px, py, pz);
				camera.lookAt(lx, ly, lz);
			}
			if (!pending) ghost.update(frame.ghost ?? null, k, camera.position, dt);
			sky.follow(camera);
			mats.viewPos.value.copy(camera.position);
			shadows.update(camera);
			w.scenery.update(time);
			uniforms.speedLines.value = options.calm ? 0 : chase.boostAmount;
			impacts.applyPost(uniforms);
			pipelines.sync = syncFrame;
			post.pipeline.render();
			pipelines.sync = false;
			syncFrame = false;
			timeGpu?.();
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
		clearance(t, x, z) {
			const w = world;
			if (!w || w.track !== t) return null;
			return Math.max(w.terrain.heightAt(x, z), w.scenery.skyline(x, z));
		},
		setTrack(t) {
			currentTrack = t;
			impacts.clear();
			if (ready) disposeWorld(ready);
			ready = null;
			// A staged world may still be compiling: freed once that ends.
			if (staged) staged.stale = true;
			building = buildWorld(t);
		},
		setOverlay(o) {
			if (overlay) scene.remove(overlay);
			overlay = o;
			if (o) scene.add(o);
		},
		setOptions(o) {
			const { quality, ...rest } = o;
			Object.assign(options, rest);
			if (quality !== undefined) wantQuality = quality;
			applyQuality();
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
			building = null;
			warmTarget?.dispose();
			if (ready) disposeWorld(ready);
			ready = null;
			if (staged) disposeWorld(staged.world);
			staged = null;
			if (world) disposeWorld(world);
			if (retired) disposeWorld(retired.world);
			post.dispose();
			karts.dispose();
			items.dispose();
			featureRig.dispose();
			rulesFx.dispose();
			ghost.dispose();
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
const _c = new THREE.Color();
const _c2 = new THREE.Color();
const _pk = new THREE.Vector3();

/** Passes a generator through, adding up the time spent in each step. */
function* timed<T>(
	gen: Generator<void, T, void>,
	add: (ms: number) => void,
): Generator<void, T, void> {
	for (;;) {
		const t0 = performance.now();
		const r = gen.next();
		add(performance.now() - t0);
		if (r.done) return r.value;
		yield;
	}
}

/**
 * Yields to the event loop for a moment (a message, not a timer: timers are
 * throttled to 1/s in a background tab, which would stretch the boot build).
 */
function yieldTask(): Promise<void> {
	return new Promise((resolve) => {
		const ch = new MessageChannel();
		ch.port1.onmessage = () => {
			ch.port1.close();
			resolve();
		};
		ch.port2.postMessage(null);
	});
}

/**
 * Which backend and GPU we ended up on, for the FPS overlay. Slow frame rates
 * are usually the browser, not the game: WebGPU off (WebGL2 fallback) or no
 * hardware acceleration at all (a CPU renderer such as SwiftShader).
 */
function describeGpu(renderer: THREE.WebGPURenderer): {
	gpu: string;
	software: boolean;
	webgpu: boolean;
} {
	const backend = renderer.backend as unknown as {
		isWebGPUBackend?: boolean;
		device?: GPUDevice & { adapterInfo?: GPUAdapterInfo };
		gl?: WebGL2RenderingContext;
	};
	let name = "";
	let software = false;
	if (backend.isWebGPUBackend) {
		const info = backend.device?.adapterInfo;
		name =
			[info?.vendor, info?.architecture].filter(Boolean).join(" ") ||
			info?.description ||
			"";
		software =
			(info as { isFallbackAdapter?: boolean } | undefined)
				?.isFallbackAdapter === true;
	} else if (backend.gl) {
		const gl = backend.gl;
		const ext = gl.getExtension("WEBGL_debug_renderer_info");
		name = String(
			gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? "",
		);
	}
	if (/swiftshader|llvmpipe|basic render driver|software/i.test(name))
		software = true;
	const api = backend.isWebGPUBackend ? "WebGPU" : "WebGL2";
	const gpu = `${api}${name ? ` · ${name}` : ""}${software ? " (software)" : ""}`;
	if (software)
		console.warn(
			`slipstream: rendering in software (${gpu}). Turn on hardware acceleration in your browser settings.`,
		);
	return { gpu, software, webgpu: backend.isWebGPUBackend === true };
}
