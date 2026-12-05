// Item pods, gusts and eddies: three instanced meshes on the shared kart
// paint material (per-instance colour, so no new shader program), placed from
// the sim's track-space state and interpolated between ticks. Also spawns
// their particles: gust trails and pops, eddy wisps, pod pickup bursts.
//
// Look (original): pods are slowly turning prisms in a white ring; a Gust is
// a pale ball of air wrapped in two spinning rings; an Eddy is a little
// whirlwind of three stacked, tilted rings.
import * as THREE from "three/webgpu";
import {
	deltaS,
	EDDY_LIFE,
	eddyLife,
	eddySize,
	emptyTrackSample,
	GUST_LIFE,
	Item,
	type ItemThing,
	MAX_ALL_THINGS,
	POD_HEIGHT,
	podSpots,
	sampleTrack,
	type Track,
	type World,
} from "../../sim/index.ts";
import { GeoBuilder, mat } from "./geom.ts";
import type { Particles } from "./particles.ts";

export interface ItemsFrame {
	prev: World;
	curr: World;
	alpha: number;
	/**
	 * Optional: which pods and eddies are visible (headlights rule at night);
	 * absent = all.
	 */
	see?: ((s: number, lat: number) => boolean) | null;
}

export interface ItemRig {
	group: THREE.Group;
	/** Draw the frame's items (null: hide everything). `time`: animation clock. */
	update(
		frame: ItemsFrame | null,
		track: Track,
		time: number,
		fx: Particles | null,
	): void;
	/** One visible instance of each mesh for pipeline warm-up. */
	prime(x: number, y: number, z: number): void;
	dispose(): void;
}

const MAX_PODS = 12;
/** Pod paint: a gentle shimmer between these (linear RGB-ish, kept bright). */
const POD_A = new THREE.Color(0x5fdcff);
const POD_B = new THREE.Color(0xb88cff);
const GUST_COL = new THREE.Color(0xbff3ff);
const EDDY_COL = new THREE.Color(0xa77bff);
/** Glow colours (HDR) for particles. */
const GUST_GLOW: [number, number, number] = [0.9, 2.4, 3.2];
const EDDY_GLOW: [number, number, number] = [1.8, 1.0, 3.2];
const POD_GLOW: [number, number, number] = [1.6, 2.6, 3.2];

function podGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	b.add(
		new THREE.OctahedronGeometry(0.5, 0),
		mat(0, 0, 0, 0, 0, 0, 1, 1.25, 1),
		"paint",
		{
			paint: 1,
		},
	);
	b.add(
		new THREE.TorusGeometry(0.74, 0.055, 4, 24),
		mat(0, 0, 0, Math.PI / 2, 0, 0),
		"white",
	);
	return b.build();
}

function gustGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	b.add(new THREE.IcosahedronGeometry(0.36, 1), mat(), "white", {
		flat: false,
	});
	b.add(
		new THREE.TorusGeometry(0.5, 0.06, 4, 18),
		mat(0, 0, 0, 0, Math.PI / 2, 0.5),
		"paint",
		{
			paint: 1,
		},
	);
	b.add(
		new THREE.TorusGeometry(0.5, 0.06, 4, 18),
		mat(0, 0, 0, 0, Math.PI / 2, -0.5),
		"paint",
		{
			paint: 1,
		},
	);
	return b.build();
}

function eddyGeometry(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	const rings: [number, number, number][] = [
		// radius, height, tilt
		[0.34, 0.25, 0.12],
		[0.56, 0.7, -0.16],
		[0.8, 1.2, 0.2],
	];
	for (const [r, y, tilt] of rings)
		b.add(
			new THREE.TorusGeometry(r, 0.08, 4, 20),
			mat(0, y, 0, Math.PI / 2 + tilt, 0, 0),
			"paint",
			{ paint: 1 },
		);
	b.add(new THREE.IcosahedronGeometry(0.16, 0), mat(0, 0.08, 0), "white");
	return b.build();
}

const _m = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);
const _c = new THREE.Color();
const S = emptyTrackSample();

function instanced(
	geo: THREE.BufferGeometry,
	material: THREE.Material,
	count: number,
	name: string,
): { mesh: THREE.InstancedMesh; paint: THREE.InstancedBufferAttribute } {
	const paint = new THREE.InstancedBufferAttribute(
		new Float32Array(count * 3).fill(1),
		3,
	);
	paint.setUsage(THREE.DynamicDrawUsage);
	geo.setAttribute("paint", paint);
	const mesh = new THREE.InstancedMesh(geo, material, count);
	mesh.name = name;
	mesh.castShadow = true;
	mesh.receiveShadow = false;
	mesh.frustumCulled = false;
	mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
	for (let i = 0; i < count; i++) mesh.setMatrixAt(i, _hide);
	return { mesh, paint };
}

/** Basis on the road at (s, lat), `h` metres up, facing along the track (dir = +-1). */
function place(
	track: Track,
	s: number,
	lat: number,
	h: number,
	out: THREE.Matrix4,
): THREE.Matrix4 {
	sampleTrack(track, s, S);
	_y.set(S.nx, S.ny, S.nz);
	_z.set(S.tx, S.ty, S.tz);
	_x.crossVectors(_y, _z);
	out.makeBasis(_x, _y, _z);
	out.setPosition(
		S.x + S.rx * lat + S.nx * h,
		S.y + S.ry * lat + S.ny * h,
		S.z + S.rz * lat + S.nz * h,
	);
	return out;
}

interface SlotFx {
	kind: number;
	x: number;
	y: number;
	z: number;
	vl: number;
	acc: number;
}

export function createItems(paintMat: THREE.Material): ItemRig {
	const pods = instanced(podGeometry(), paintMat, MAX_PODS, "item-pods");
	const gusts = instanced(
		gustGeometry(),
		paintMat,
		MAX_ALL_THINGS,
		"item-gusts",
	);
	const eddies = instanced(
		eddyGeometry(),
		paintMat,
		MAX_ALL_THINGS,
		"item-eddies",
	);
	gusts.paint.array.set(
		Array.from({ length: MAX_ALL_THINGS }, () => [
			GUST_COL.r,
			GUST_COL.g,
			GUST_COL.b,
		]).flat(),
	);
	eddies.paint.array.set(
		Array.from({ length: MAX_ALL_THINGS }, () => [
			EDDY_COL.r,
			EDDY_COL.g,
			EDDY_COL.b,
		]).flat(),
	);
	gusts.paint.needsUpdate = true;
	eddies.paint.needsUpdate = true;
	const group = new THREE.Group();
	group.name = "items";
	group.add(pods.mesh, gusts.mesh, eddies.mesh);

	const podWas: number[] = new Array(MAX_PODS).fill(0);
	const slots: SlotFx[] = Array.from({ length: MAX_ALL_THINGS }, () => ({
		kind: 0,
		x: 0,
		y: 0,
		z: 0,
		vl: 0,
		acc: 0,
	}));
	let lastTime = 0;
	let shown = false;

	const hideAll = () => {
		for (const m of [pods.mesh, gusts.mesh, eddies.mesh]) {
			for (let i = 0; i < m.count; i++) m.setMatrixAt(i, _hide);
			m.instanceMatrix.needsUpdate = true;
		}
		for (const s of slots) s.kind = 0;
		podWas.fill(0);
		shown = false;
	};

	const burst = (
		fx: Particles,
		x: number,
		y: number,
		z: number,
		col: [number, number, number],
		count: number,
		speed: number,
	) => {
		for (let q = 0; q < count; q++) {
			const a = (q / count) * Math.PI * 2 + Math.random() * 0.4;
			const up = Math.random();
			fx.spawnGlow({
				x,
				y,
				z,
				vx: Math.cos(a) * speed * (0.6 + Math.random() * 0.6),
				vy: 1 + up * speed * 0.6,
				vz: Math.sin(a) * speed * (0.6 + Math.random() * 0.6),
				r: col[0],
				g: col[1],
				b: col[2],
				size: 0.06 + Math.random() * 0.04,
				life: 0.3 + Math.random() * 0.25,
				stretch: 0.05,
				gravity: 6,
				drag: 3,
			});
		}
	};
	const puffs = (
		fx: Particles,
		x: number,
		y: number,
		z: number,
		count: number,
		tint: THREE.Color,
	) => {
		for (let q = 0; q < count; q++) {
			const a = (q / count) * Math.PI * 2;
			fx.spawnPuff({
				x,
				y,
				z,
				vx: Math.cos(a) * 2.2,
				vy: 0.6 + Math.random(),
				vz: Math.sin(a) * 2.2,
				r: 0.85 + tint.r * 0.15,
				g: 0.85 + tint.g * 0.15,
				b: 0.85 + tint.b * 0.15,
				size: 0.2 + Math.random() * 0.1,
				life: 0.35 + Math.random() * 0.15,
			});
		}
	};

	const update: ItemRig["update"] = (frame, track, time, fx) => {
		const dt = Math.max(0, Math.min(0.1, time - lastTime));
		lastTime = time;
		const curr = frame?.curr;
		if (!frame || !curr?.items) {
			if (shown) hideAll();
			return;
		}
		shown = true;
		const { prev, alpha } = frame;

		// Pods.
		const spots = podSpots(track);
		const podCount = Math.min(MAX_PODS, spots.length, curr.pods.length);
		const pa = pods.paint.array as Float32Array;
		for (let i = 0; i < MAX_PODS; i++) {
			if (i >= podCount) {
				pods.mesh.setMatrixAt(i, _hide);
				continue;
			}
			const spot = spots[i] as (typeof spots)[number];
			const timer = curr.pods[i] as number;
			// Back in: grow with a little overshoot over the last 18 ticks.
			const grow = timer <= 0 ? 1 : timer < 18 ? 1 - timer / 18 : 0;
			const pop = grow < 1 ? grow * (1 + 0.35 * Math.sin(grow * Math.PI)) : 1;
			const bob = Math.sin(time * 2.4 + i * 1.3) * 0.1;
			place(track, spot.s, spot.lat, POD_HEIGHT + bob, _m);
			const e = _m.elements;
			if (fx && timer > 0 && (podWas[i] as number) === 0)
				burst(
					fx,
					e[12] as number,
					e[13] as number,
					e[14] as number,
					POD_GLOW,
					16,
					4,
				);
			podWas[i] = timer;
			if (pop <= 0.001 || (frame.see && !frame.see(spot.s, spot.lat))) {
				pods.mesh.setMatrixAt(i, _hide);
				continue;
			}
			_m.multiply(_r.makeRotationY(time * 1.1 + i * 0.7));
			_m.multiply(_r.makeRotationX(0.22));
			_m.multiply(_r.makeScale(pop, pop, pop));
			pods.mesh.setMatrixAt(i, _m);
			const w = 0.5 + 0.5 * Math.sin(time * 1.3 + i * 0.9);
			_c.copy(POD_A).lerp(POD_B, w);
			pa[i * 3] = _c.r;
			pa[i * 3 + 1] = _c.g;
			pa[i * 3 + 2] = _c.b;
		}
		pods.paint.needsUpdate = true;
		pods.mesh.instanceMatrix.needsUpdate = true;

		// Gusts and eddies.
		const L = track.length;
		for (let i = 0; i < MAX_ALL_THINGS; i++) {
			const t = curr.things[i] as ItemThing | undefined;
			const fxs = slots[i] as SlotFx;
			const kind = t?.kind ?? 0;
			if (fxs.kind !== 0 && kind !== fxs.kind && fx) {
				// Gone: hit something, ran out of bounces or time.
				if (fxs.kind === Item.Gust) {
					burst(fx, fxs.x, fxs.y, fxs.z, GUST_GLOW, 14, 5);
					puffs(fx, fxs.x, fxs.y, fxs.z, 5, GUST_COL);
				} else {
					burst(fx, fxs.x, fxs.y + 0.6, fxs.z, EDDY_GLOW, 12, 3.5);
					puffs(fx, fxs.x, fxs.y + 0.4, fxs.z, 6, EDDY_COL);
				}
			}
			if (!t || kind === 0) {
				fxs.kind = 0;
				gusts.mesh.setMatrixAt(i, _hide);
				eddies.mesh.setMatrixAt(i, _hide);
				continue;
			}
			let s = t.s;
			let lat = t.lat;
			const p = prev.things[i];
			if (p && p.kind === t.kind && p.age === t.age - 1) {
				s = p.s + deltaS(track, p.s, t.s) * alpha;
				lat = p.lat + (t.lat - p.lat) * alpha;
				if (s < 0) s += L;
			}
			const age = t.age + alpha;
			if (t.kind === Item.Gust) {
				eddies.mesh.setMatrixAt(i, _hide);
				const sIn = Math.min(1, age / 4);
				const sOut = Math.min(1, (GUST_LIFE - age) / 10);
				const sc = Math.max(0, Math.min(sIn, sOut));
				place(track, s, lat, 0.55 + Math.sin(age * 0.35) * 0.06, _m);
				const e = _m.elements;
				const x = e[12] as number;
				const y = e[13] as number;
				const z = e[14] as number;
				// Face the direction of flight, spin about it.
				const yaw = Math.atan2(t.vl, t.vs);
				_m.multiply(_r.makeRotationY(yaw));
				_m.multiply(_r.makeRotationZ(time * 14 + i));
				_m.multiply(_r.makeScale(sc, sc, sc));
				gusts.mesh.setMatrixAt(i, _m);
				if (fx) {
					// Air trail.
					fxs.acc += dt * 50 * fx.rate;
					const fwd = Math.sign(t.vs) || 1;
					while (fxs.acc >= 1) {
						fxs.acc -= 1;
						fx.spawnGlow({
							x: x + (Math.random() - 0.5) * 0.4,
							y: y + (Math.random() - 0.5) * 0.4,
							z: z + (Math.random() - 0.5) * 0.4,
							vx: -S.tx * fwd * 6,
							vy: 0.3,
							vz: -S.tz * fwd * 6,
							r: GUST_GLOW[0],
							g: GUST_GLOW[1],
							b: GUST_GLOW[2],
							size: 0.07,
							life: 0.22,
							stretch: 0.04,
							gravity: 0,
							drag: 4,
						});
					}
					// Wall bounce: a spark spray.
					if (fxs.kind === Item.Gust && Math.sign(t.vl) !== Math.sign(fxs.vl))
						burst(fx, x, y, z, [3.2, 2.6, 1.4], 8, 4);
				}
				fxs.x = x;
				fxs.y = y;
				fxs.z = z;
			} else {
				gusts.mesh.setMatrixAt(i, _hide);
				const sIn = Math.min(1, age / 10);
				// Item power: big eddies (bounces 2) are larger and last longer.
				const life = EDDY_LIFE * eddyLife(t.bounces);
				const sOut = Math.min(1, (life - age) / 30);
				const sc = Math.max(0, Math.min(sIn, sOut)) * eddySize(t.bounces);
				place(track, s, lat, 0.05, _m);
				const e = _m.elements;
				fxs.x = e[12] as number;
				fxs.y = e[13] as number;
				fxs.z = e[14] as number;
				if (frame.see && !frame.see(s, lat)) {
					eddies.mesh.setMatrixAt(i, _hide);
					fxs.kind = t.kind;
					continue;
				}
				_m.multiply(_r.makeRotationY(-time * 7 - i));
				_m.multiply(
					_r.makeScale(sc, sc * (1 + Math.sin(time * 5 + i) * 0.06), sc),
				);
				eddies.mesh.setMatrixAt(i, _m);
				if (fx) {
					fxs.acc += dt * 6 * fx.rate;
					while (fxs.acc >= 1) {
						fxs.acc -= 1;
						const a = Math.random() * Math.PI * 2;
						fx.spawnGlow({
							x: fxs.x + Math.cos(a) * 0.7,
							y: fxs.y + 0.2,
							z: fxs.z + Math.sin(a) * 0.7,
							vx: -Math.sin(a) * 2.5,
							vy: 2.2,
							vz: Math.cos(a) * 2.5,
							r: EDDY_GLOW[0],
							g: EDDY_GLOW[1],
							b: EDDY_GLOW[2],
							size: 0.05,
							life: 0.5,
							stretch: 0.05,
							gravity: 0,
							drag: 1.5,
						});
					}
				}
			}
			fxs.kind = t.kind;
			fxs.vl = t.vl;
		}
		gusts.mesh.instanceMatrix.needsUpdate = true;
		eddies.mesh.instanceMatrix.needsUpdate = true;
	};

	return {
		group,
		update,
		prime(x, y, z) {
			_m.makeTranslation(x, y + 1, z);
			pods.mesh.setMatrixAt(0, _m);
			gusts.mesh.setMatrixAt(0, _m);
			eddies.mesh.setMatrixAt(0, _m);
			for (const m of [pods.mesh, gusts.mesh, eddies.mesh])
				m.instanceMatrix.needsUpdate = true;
			shown = true;
		},
		dispose() {
			for (const m of [pods.mesh, gusts.mesh, eddies.mesh]) {
				m.geometry.dispose();
				m.dispose();
			}
		},
	};
}
