// Visuals for the race rules (src/sim/rules.ts), in one place so a rule's
// look goes when the rule does:
// - sparks: spinning cyan crystals over the road, a burst when taken;
// - neon lanes: glowing ribbons on the road (night, rules.neon) with
//   bright chevrons running forward;
// - night: track lamps (tracklights.ts) and kart lights (kartlights.ts);
// - headlights rule: which items the focused kart can see (`see`);
// - surge shield: two spinning cyan rings around the kart; item power
//   shoulder (Tailwind L3): the same rings in orange.
// Everything is emissive geometry on the two glow materials (glowmat.ts).
import * as THREE from "three/webgpu";
import {
	canSee,
	emptyTrackSample,
	isNight,
	type KartState,
	type KartView,
	MAX_KARTS,
	NEON_HALF,
	NEON_LENGTH,
	neonLanes,
	SPARK_HEIGHT,
	sampleTrack,
	shielded,
	sparkSpots,
	type Track,
	type World,
	wakeOf,
} from "../../sim/index.ts";
import { trackEnv } from "../theme.ts";
import { createGlowMaterials, glowInstances } from "./glowmat.ts";
import { type BodyFrameOf, createKartLights } from "./kartlights.ts";
import { LOOKS } from "./looks.ts";
import type { Particles } from "./particles.ts";
import { createTrackLights } from "./tracklights.ts";

export interface RulesFrame {
	/** The world being drawn (its rules, sparks, karts). */
	world: World;
	/** Night level 0..1 (duskLevel of the world). */
	night: number;
	/** Kart whose headlights decide what is visible (headlights rule), or null. */
	focus: KartState | null;
}

export interface RuleFx {
	group: THREE.Group;
	setTrack(track: Track): void;
	update(
		frame: RulesFrame | null,
		track: Track,
		karts: readonly KartView[],
		time: number,
		fx: Particles | null,
		/** The drawn kart bodies, so night lamps sit on each body's shape. */
		frameOf?: BodyFrameOf,
	): void;
	/**
	 * Item visibility for the focused kart under the headlights rule, for the
	 * item renderer; null = everything visible.
	 */
	see(
		frame: RulesFrame | null,
		track: Track,
	): ((s: number, lat: number) => boolean) | null;
	prime(x: number, y: number, z: number): void;
	dispose(): void;
}

const MAX_SPARK_SPOTS = 64;
const SPARK_COL = new THREE.Color(0.45, 1.0, 1.0);
const SPARK_GLOW: [number, number, number] = [1.2, 3.0, 3.4];
/** Neon ribbon: segments per lane. */
const LANE_SEGS = 24;
const LANE_A = new THREE.Color(1.0, 0.3, 0.85);
const LANE_B = new THREE.Color(0.3, 0.9, 1.0);
const SHIELD_COL = new THREE.Color(0.35, 0.95, 1.0);
const RAM_COL = new THREE.Color(1.0, 0.55, 0.15);

function sparkGeometry(): THREE.BufferGeometry {
	const g = new THREE.OctahedronGeometry(0.32, 0);
	g.scale(0.8, 1.35, 0.8);
	return g;
}

export function createRuleFx(): RuleFx {
	const mats = createGlowMaterials();
	const lights = createTrackLights(mats);
	/** Kart lights on by day too in some environments (Look.kartLights). */
	let kartLightFloor = 0;
	const kartLights = createKartLights(mats);
	const sparks = glowInstances(
		sparkGeometry(),
		mats.solid,
		MAX_SPARK_SPOTS,
		"sparks",
	);
	// Two rings per kart (shield / shoulder).
	const rings = glowInstances(
		new THREE.TorusGeometry(1.45, 0.05, 6, 40),
		mats.solid,
		MAX_KARTS * 2,
		"kart-rings",
	);
	const group = new THREE.Group();
	group.name = "rules-fx";
	group.add(lights.group, kartLights.group, sparks.mesh, rings.mesh);
	let ringsShown = false;

	let lanes: THREE.Mesh | null = null;
	let laneCol: THREE.BufferAttribute | null = null;
	const S = emptyTrackSample();
	const m = new THREE.Matrix4();
	const q = new THREE.Quaternion();
	const e = new THREE.Euler();
	const v = new THREE.Vector3();
	const v3 = new THREE.Vector3();
	const one = new THREE.Vector3(1, 1, 1);
	const hide = new THREE.Matrix4().makeScale(0, 0, 0);
	const sparkWas: number[] = [];
	const drafted: boolean[] = [];
	let sparksShown = false;

	/** Ribbons for every neon lane, as one mesh (rebuilt per track). */
	const buildLanes = (track: Track) => {
		if (lanes) {
			group.remove(lanes);
			lanes.geometry.dispose();
		}
		const all = neonLanes(track);
		const pos: number[] = [];
		const uvs: number[] = [];
		const idx: number[] = [];
		let base = 0;
		for (const l of all) {
			for (let i = 0; i <= LANE_SEGS; i++) {
				const s = l.s + (i / LANE_SEGS) * NEON_LENGTH;
				sampleTrack(track, s, S);
				for (const side of [-1, 1]) {
					const lat = l.lat + side * NEON_HALF * 0.75;
					pos.push(
						S.x + S.rx * lat + S.nx * 0.05,
						S.y + S.ry * lat + S.ny * 0.05,
						S.z + S.rz * lat + S.nz * 0.05,
					);
					uvs.push(side < 0 ? 0 : 1, i / LANE_SEGS);
				}
				if (i < LANE_SEGS) {
					const a = base + i * 2;
					idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
				}
			}
			base += (LANE_SEGS + 1) * 2;
		}
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
		g.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
		laneCol = new THREE.Float32BufferAttribute(new Float32Array(base * 4), 4);
		laneCol.setUsage(THREE.DynamicDrawUsage);
		g.setAttribute("lcol", laneCol);
		g.setIndex(idx);
		lanes = new THREE.Mesh(g, mats.solid);
		lanes.name = "neon-lanes";
		lanes.frustumCulled = false;
		lanes.visible = false;
		group.add(lanes);
	};

	/** Lane colours: pink to cyan along each lane, chevrons of brightness that run forward. */
	const paintLanes = (time: number) => {
		if (!laneCol) return;
		const a = laneCol.array as Float32Array;
		const verts = a.length / 4;
		const c = new THREE.Color();
		for (let vtx = 0; vtx < verts; vtx++) {
			const i = Math.floor(vtx / 2) % (LANE_SEGS + 1);
			const t = i / LANE_SEGS;
			c.copy(LANE_A).lerp(LANE_B, t);
			const run = 0.5 + 0.5 * Math.sin(t * 18 - time * 9);
			a.set([c.r, c.g, c.b, 1.6 + 1.6 * run], vtx * 4);
		}
		laneCol.needsUpdate = true;
	};

	const updateSparks = (
		w: World,
		track: Track,
		time: number,
		fx: Particles | null,
		see: ((s: number, lat: number) => boolean) | null,
	) => {
		const spots = sparkSpots(track);
		const n = Math.min(MAX_SPARK_SPOTS, spots.length, w.sparks.length);
		const la = sparks.lcol.array as Float32Array;
		for (let i = 0; i < MAX_SPARK_SPOTS; i++) {
			const t = i < n ? (w.sparks[i] as number) : 1;
			const sp = spots[i];
			if (i >= n || !sp || t > 0 || (see && !see(sp.s, sp.lat))) {
				if (i < n && sp && t > 0 && (sparkWas[i] ?? 0) === 0 && fx) {
					// Just taken: a little cyan burst.
					sampleTrack(track, sp.s, S);
					for (let j = 0; j < 8; j++) {
						const a = (j / 8) * Math.PI * 2;
						fx.spawnGlow({
							x: S.x + S.rx * sp.lat,
							y: S.y + SPARK_HEIGHT,
							z: S.z + S.rz * sp.lat,
							vx: Math.cos(a) * 4,
							vy: 2 + (j % 3),
							vz: Math.sin(a) * 4,
							r: SPARK_GLOW[0],
							g: SPARK_GLOW[1],
							b: SPARK_GLOW[2],
							size: 0.07,
							life: 0.35,
							stretch: 0.04,
							gravity: 6,
							drag: 3,
						});
					}
				}
				sparkWas[i] = i < n ? t : 0;
				sparks.mesh.setMatrixAt(i, hide);
				continue;
			}
			sparkWas[i] = 0;
			sampleTrack(track, sp.s, S);
			const bob = Math.sin(time * 3 + i * 0.9) * 0.12;
			v.set(
				S.x + S.rx * sp.lat + S.nx * (SPARK_HEIGHT + bob),
				S.y + S.ry * sp.lat + S.ny * (SPARK_HEIGHT + bob),
				S.z + S.rz * sp.lat + S.nz * (SPARK_HEIGHT + bob),
			);
			q.setFromEuler(e.set(0, time * 2.4 + i * 0.7, 0));
			sparks.mesh.setMatrixAt(i, m.compose(v, q, one));
			la.set([SPARK_COL.r, SPARK_COL.g, SPARK_COL.b, 2.4], i * 4);
		}
		sparks.mesh.instanceMatrix.needsUpdate = true;
		sparks.lcol.needsUpdate = true;
		sparksShown = true;
	};

	const hideSparks = () => {
		if (!sparksShown) return;
		for (let i = 0; i < MAX_SPARK_SPOTS; i++) sparks.mesh.setMatrixAt(i, hide);
		sparks.mesh.instanceMatrix.needsUpdate = true;
		sparkWas.length = 0;
		sparksShown = false;
	};

	const updateRings = (
		w: World | undefined,
		karts: readonly KartView[],
		time: number,
	) => {
		const on = !!w && (w.rules.surge || w.rules.power);
		if (!on && !ringsShown) return;
		const ra = rings.lcol.array as Float32Array;
		for (let i = 0; i < MAX_KARTS; i++) {
			const k = w?.karts[i];
			const v = karts[i];
			const shield = !!k && !!w?.rules.surge && shielded(k);
			const ram = !!k && k.ram > 0;
			if (!on || !k || !v || (!shield && !ram)) {
				rings.mesh.setMatrixAt(i * 2, hide);
				rings.mesh.setMatrixAt(i * 2 + 1, hide);
				continue;
			}
			const c = shield ? SHIELD_COL : RAM_COL;
			v3.set(v.x, v.y + 0.7, v.z);
			for (let j = 0; j < 2; j++) {
				e.set(
					Math.PI / 2 + (j ? 0.9 : -0.9) * Math.sin(time * 3 + i),
					time * (j ? 2.6 : -2.1),
					0,
					"YXZ",
				);
				q.setFromEuler(e);
				rings.mesh.setMatrixAt(i * 2 + j, m.compose(v3, q, one));
				ra.set([c.r, c.g, c.b, 2.2], (i * 2 + j) * 4);
			}
		}
		rings.mesh.instanceMatrix.needsUpdate = true;
		rings.lcol.needsUpdate = true;
		ringsShown = on;
	};

	const see: RuleFx["see"] = (frame, track) => {
		const k = frame?.focus;
		if (!frame || !k || !frame.world.rules.headlights) return null;
		const night = isNight(frame.world, track);
		if (!night) return null;
		return (s, lat) => canSee(frame.world.rules, true, track, k, s, lat);
	};

	return {
		group,
		setTrack(track) {
			lights.setTrack(track);
			kartLightFloor = LOOKS[trackEnv(track)].kartLights ?? 0;
			buildLanes(track);
			hideSparks();
		},
		update(frame, track, karts, time, fx, frameOf) {
			updateRings(frame?.world, karts, time);
			const level = frame?.night ?? 0;
			lights.update(level);
			const w = frame?.world;
			drafted.length = karts.length;
			drafted.fill(false);
			if (w?.rules.draft)
				for (const k of w.karts) {
					const ahead = k.draft > 0 ? wakeOf(w, k) : -1;
					if (ahead >= 0) drafted[ahead] = true;
				}
			kartLights.update(
				karts,
				Math.max(level, kartLightFloor),
				drafted,
				time,
				frameOf,
			);
			if (w?.rules.sparks && w.sparks.length)
				updateSparks(w, track, time, fx, see(frame, track));
			else hideSparks();
			const lanesOn = !!w?.rules.neon && level >= 1;
			if (lanes) {
				lanes.visible = lanesOn;
				if (lanesOn) paintLanes(time);
			}
		},
		see,
		prime(x, y, z) {
			lights.prime();
			kartLights.prime();
			if (lanes) lanes.visible = true;
			paintLanes(0);
			sparks.mesh.setMatrixAt(0, m.makeTranslation(x, y + 1, z));
			sparks.mesh.instanceMatrix.needsUpdate = true;
			rings.mesh.setMatrixAt(0, m.makeTranslation(x, y + 1, z));
			rings.mesh.instanceMatrix.needsUpdate = true;
			ringsShown = true;
			sparksShown = true;
		},
		dispose() {
			lights.dispose();
			kartLights.dispose();
			sparks.mesh.geometry.dispose();
			sparks.mesh.dispose();
			rings.mesh.geometry.dispose();
			rings.mesh.dispose();
			lanes?.geometry.dispose();
			mats.dispose();
		},
	};
}
