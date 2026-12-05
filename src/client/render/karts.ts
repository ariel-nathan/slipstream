// Procedural low-poly karts: one instanced body mesh (chassis + driver) and
// one instanced wheel mesh for all 12 karts. Paint comes from a per-instance
// attribute, so all karts share one material/program. Also drives the kart
// effects (sparks, smoke, flames, trails, bump puffs).
import * as THREE from "three/webgpu";
import type { KartView } from "../../sim/index.ts";
import { GeoBuilder, mat } from "./geom.ts";
import { KART_PAINTS } from "./palette.ts";
import type { Particles } from "./particles.ts";
import { damp } from "./rng.ts";

export const MAX_KARTS = 12;

const REAR_R = 0.27;
const FRONT_R = 0.23;
export const WHEELS: [number, number, number, number, boolean][] = [
	// x (left +), y (axle height), z (forward +), radius, front?
	[0.6, REAR_R, -0.62, REAR_R, false],
	[-0.6, REAR_R, -0.62, REAR_R, false],
	[0.56, FRONT_R, 0.66, FRONT_R, true],
	[-0.56, FRONT_R, 0.66, FRONT_R, true],
];

export function buildBody(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	// Chassis tray and frame.
	b.add(new THREE.BoxGeometry(0.95, 0.1, 1.85), mat(0, 0.15, 0), "darkMetal");
	b.add(
		new THREE.CylinderGeometry(0.04, 0.04, 1.3, 5),
		mat(0, REAR_R, -0.62, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	b.add(
		new THREE.CylinderGeometry(0.035, 0.035, 1.2, 5),
		mat(0, FRONT_R, 0.66, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	// Side pods (paint), chunky and rounded-looking.
	for (const s of [-1, 1]) {
		b.add(
			new THREE.BoxGeometry(0.26, 0.22, 0.86),
			mat(s * 0.5, 0.29, -0.02),
			"paint",
			{ paint: 1 },
		);
		b.add(
			new THREE.BoxGeometry(0.2, 0.08, 0.7),
			mat(s * 0.5, 0.43, -0.02),
			"white",
		);
	}
	// Nose cone + front bumper.
	b.add(
		new THREE.BoxGeometry(0.78, 0.24, 0.55),
		mat(0, 0.29, 0.86, -0.18, 0, 0),
		"paint",
		{ paint: 1 },
	);
	b.add(
		new THREE.BoxGeometry(0.5, 0.26, 0.04),
		mat(0, 0.47, 0.73, -0.5, 0, 0),
		"white",
	);
	b.add(
		new THREE.BoxGeometry(1.25, 0.11, 0.16),
		mat(0, 0.2, 1.1),
		"paintShade",
		{ paint: 1 },
	);
	// Seat.
	b.add(new THREE.BoxGeometry(0.48, 0.1, 0.44), mat(0, 0.27, -0.22), "seat");
	b.add(
		new THREE.BoxGeometry(0.5, 0.56, 0.1),
		mat(0, 0.52, -0.47, -0.25, 0, 0),
		"seat",
	);
	// Steering column + wheel.
	b.add(
		new THREE.CylinderGeometry(0.025, 0.025, 0.48, 5),
		mat(0, 0.45, 0.48, -0.85, 0, 0),
		"darkMetal",
	);
	b.add(
		new THREE.TorusGeometry(0.14, 0.03, 4, 10),
		mat(0, 0.64, 0.3, -0.55, 0, 0),
		"seat",
	);
	// Engine and exhausts.
	b.add(
		new THREE.BoxGeometry(0.46, 0.32, 0.34),
		mat(0.12, 0.37, -0.78),
		"darkMetal",
	);
	b.add(new THREE.BoxGeometry(0.2, 0.14, 0.2), mat(0.12, 0.6, -0.78), "metal");
	for (const s of [-1, 1]) {
		b.add(
			new THREE.CylinderGeometry(0.055, 0.065, 0.36, 7),
			mat(s * 0.16 - 0.04, 0.44, -1.0, Math.PI / 2 - 0.25, 0, 0),
			"chrome",
		);
	}
	// Rear bumper + spoiler.
	b.add(
		new THREE.BoxGeometry(1.32, 0.12, 0.14),
		mat(0, 0.22, -1.04),
		"paintShade",
		{ paint: 1 },
	);
	for (const s of [-1, 1])
		b.add(
			new THREE.BoxGeometry(0.05, 0.36, 0.08),
			mat(s * 0.36, 0.66, -0.98),
			"darkMetal",
		);
	b.add(
		new THREE.BoxGeometry(1.05, 0.05, 0.3),
		mat(0, 0.86, -1.0, 0.12, 0, 0),
		"paint",
		{ paint: 1 },
	);
	for (const s of [-1, 1])
		b.add(
			new THREE.BoxGeometry(0.04, 0.16, 0.34),
			mat(s * 0.54, 0.84, -1.0),
			"white",
		);
	// Driver: suit (secondary paint), arms, gloves, helmet (primary paint) + visor.
	b.add(
		new THREE.CylinderGeometry(0.17, 0.22, 0.5, 8),
		mat(0, 0.58, -0.25, -0.3, 0, 0),
		"paint",
		{ paint: 2 },
	);
	for (const s of [-1, 1]) {
		b.add(
			new THREE.CylinderGeometry(0.055, 0.06, 0.42, 6),
			mat(s * 0.17, 0.66, 0.0, -1.15, 0, s * 0.25),
			"paint",
			{ paint: 2 },
		);
		b.add(
			new THREE.IcosahedronGeometry(0.06, 0),
			mat(s * 0.12, 0.66, 0.24),
			"white",
		);
		b.add(
			new THREE.BoxGeometry(0.11, 0.1, 0.36),
			mat(s * 0.11, 0.3, 0.32, 0.2, 0, 0),
			"paint",
			{ paint: 2 },
		);
	}
	b.add(
		new THREE.CylinderGeometry(0.07, 0.08, 0.1, 6),
		mat(0, 0.86, -0.3),
		"skin",
	);
	b.add(
		new THREE.SphereGeometry(0.22, 14, 10),
		mat(0, 1.02, -0.27, 0, 0, 0, 1, 0.95, 1.05),
		"paint",
		{
			paint: 1,
			flat: false,
		},
	);
	b.add(
		new THREE.SphereGeometry(0.232, 12, 8, Math.PI / 2 - 1.0, 2.0, 1.0, 0.7),
		mat(0, 1.0, -0.265, 0, 0, 0, 1, 0.95, 1.05),
		"visor",
		{ flat: false },
	);
	b.add(
		new THREE.BoxGeometry(0.05, 0.03, 0.46),
		mat(0, 1.235, -0.28, 0.12, 0, 0),
		"white",
	);
	return b.build();
}

export function buildWheel(): THREE.BufferGeometry {
	const b = new GeoBuilder();
	b.add(
		new THREE.CylinderGeometry(1, 1, 1, 12),
		mat(0, 0, 0, 0, 0, Math.PI / 2),
		"tyre",
	);
	b.add(
		new THREE.CylinderGeometry(0.58, 0.58, 1.04, 8),
		mat(0, 0, 0, 0, 0, Math.PI / 2),
		"paint",
		{ paint: 1 },
	);
	b.add(
		new THREE.CylinderGeometry(0.22, 0.22, 1.1, 6),
		mat(0, 0, 0, 0, 0, Math.PI / 2),
		"chrome",
	);
	// Tread blocks so spinning reads at speed.
	for (let k = 0; k < 8; k++) {
		const a = (k / 8) * Math.PI * 2;
		b.add(
			new THREE.BoxGeometry(0.9, 0.16, 0.3),
			mat(0, Math.cos(a) * 0.98, Math.sin(a) * 0.98, a, 0, 0),
			"tyreSide",
		);
	}
	return b.build();
}

interface KartFx {
	spin: number;
	lean: number;
	pitch: number;
	driftYaw: number;
	px: number;
	py: number;
	pz: number;
	vx: number;
	vy: number;
	vz: number;
	init: boolean;
	wasAir: boolean;
	wasBoost: boolean;
	sparkAcc: number;
	smokeAcc: number;
	flameAcc: number;
	trailAcc: number;
	bumpCd: number;
	/** Seconds of stalled-engine smoke left. */
	stallT: number;
	stallAcc: number;
	/** A perfect-start burst is due next frame. */
	launch: boolean;
	/** Item knock seen last frame (0..1). */
	knock: number;
}

/** One-off kart effects requested by the shell. */
export type KartEffect = "perfectStart" | "stall";

export interface KartRig {
	group: THREE.Group;
	/** Smoothed world velocity of each kart (estimated from positions). */
	velocity(i: number): THREE.Vector3;
	update(
		karts: readonly KartView[],
		dt: number,
		time: number,
		fx: Particles | null,
		/**
		 * Visual animation time scale (hitstop slows wheels, bob, pose easing
		 * and emitters; poses and velocity always use the real frame).
		 */
		anim?: number,
	): void;
	/** Queue a one-off effect on kart `i` (spawned on the next update). */
	effect(i: number, kind: KartEffect): void;
	dispose(): void;
}

const _m = new THREE.Matrix4();
const _base = new THREE.Matrix4();
const _body = new THREE.Matrix4();
const _w = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _p = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);

const SPARK: [number, number, number][] = [
	[0, 0, 0],
	[0.35, 1.7, 3.2], // cyan
	[3.2, 1.6, 0.25], // amber
	[3.0, 0.35, 2.6], // magenta
];

export function createKarts(paintMat: THREE.Material): KartRig {
	const bodyGeo = buildBody();
	const wheelGeo = buildWheel();
	const bodyPaint = new Float32Array(MAX_KARTS * 3);
	const wheelPaint = new Float32Array(MAX_KARTS * 4 * 3);
	const c = new THREE.Color();
	for (let i = 0; i < MAX_KARTS; i++) {
		c.setHex(KART_PAINTS[i] as number, THREE.SRGBColorSpace);
		bodyPaint.set([c.r, c.g, c.b], i * 3);
		for (let w = 0; w < 4; w++)
			wheelPaint.set([c.r, c.g, c.b], (i * 4 + w) * 3);
	}
	bodyGeo.setAttribute(
		"paint",
		new THREE.InstancedBufferAttribute(bodyPaint, 3),
	);
	wheelGeo.setAttribute(
		"paint",
		new THREE.InstancedBufferAttribute(wheelPaint, 3),
	);
	const bodies = new THREE.InstancedMesh(bodyGeo, paintMat, MAX_KARTS);
	const wheels = new THREE.InstancedMesh(wheelGeo, paintMat, MAX_KARTS * 4);
	for (const m of [bodies, wheels]) {
		m.castShadow = true;
		m.receiveShadow = true;
		m.frustumCulled = false;
		m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
	}
	bodies.name = "kart-bodies";
	wheels.name = "kart-wheels";
	for (let i = 0; i < MAX_KARTS; i++) bodies.setMatrixAt(i, _hide);
	for (let i = 0; i < MAX_KARTS * 4; i++) wheels.setMatrixAt(i, _hide);

	const group = new THREE.Group();
	group.add(bodies, wheels);

	const state: KartFx[] = Array.from({ length: MAX_KARTS }, () => ({
		spin: 0,
		lean: 0,
		pitch: 0,
		driftYaw: 0,
		px: 0,
		py: 0,
		pz: 0,
		vx: 0,
		vy: 0,
		vz: 0,
		init: false,
		wasAir: false,
		wasBoost: false,
		sparkAcc: 0,
		smokeAcc: 0,
		flameAcc: 0,
		trailAcc: 0,
		bumpCd: 0,
		stallT: 0,
		stallAcc: 0,
		launch: false,
		knock: 0,
	}));
	const vel = Array.from({ length: MAX_KARTS }, () => new THREE.Vector3());
	const paintOf = (i: number) => {
		c.setHex(KART_PAINTS[i % MAX_KARTS] as number, THREE.SRGBColorSpace);
		return c;
	};

	const local = (m: THREE.Matrix4, x: number, y: number, z: number) =>
		_p.set(x, y, z).applyMatrix4(m);

	const update: KartRig["update"] = (karts, rdt, time, fx, anim = 1) => {
		const n = Math.min(karts.length, MAX_KARTS);
		const sdt = Math.max(rdt, 1e-4);
		const dt = rdt * anim;
		for (let i = 0; i < n; i++) {
			const k = karts[i] as KartView;
			const s = state[i] as KartFx;
			// Velocity estimate (teleports reset it).
			if (!s.init || Math.hypot(k.x - s.px, k.z - s.pz) > 25) {
				s.init = true;
				s.vx = Math.sin(k.yaw) * k.speed;
				s.vz = Math.cos(k.yaw) * k.speed;
				s.vy = 0;
			} else if (rdt > 0) {
				const a = damp(12, rdt);
				s.vx += ((k.x - s.px) / sdt - s.vx) * a;
				s.vy += ((k.y - s.py) / sdt - s.vy) * a;
				s.vz += ((k.z - s.pz) / sdt - s.vz) * a;
			}
			s.px = k.x;
			s.py = k.y;
			s.pz = k.z;
			(vel[i] as THREE.Vector3).set(s.vx, s.vy, s.vz);

			// Pose smoothing.
			const steerVis = Math.max(-1, Math.min(1, k.steer));
			s.lean +=
				(steerVis * 0.09 * Math.min(1, k.speed / 12) - s.lean) * damp(8, dt);
			s.driftYaw += (-k.drift * 0.38 - s.driftYaw) * damp(6, dt);
			const pitchT = k.boosting ? -0.06 : k.air ? 0.05 : 0;
			s.pitch += (pitchT - s.pitch) * damp(6, dt);
			s.spin = (s.spin + (k.speed / REAR_R) * dt) % (Math.PI * 2000);
			const bob =
				Math.sin(time * 17 + i * 1.7) * 0.012 * Math.min(1, k.speed / 8);

			// Basis: up from the sim, forward from yaw projected onto the up plane.
			_y.set(k.upX, k.upY, k.upZ).normalize();
			_z.set(Math.sin(k.yaw), 0, Math.cos(k.yaw));
			_z.addScaledVector(_y, -_z.dot(_y)).normalize();
			_x.crossVectors(_y, _z);
			_base.makeBasis(_x, _y, _z).setPosition(k.x, k.y, k.z);
			_base.multiply(_r.makeRotationY(s.driftYaw));
			// Item knock: one full spin, fast then settling (render-only; the
			// sim keeps the heading, so the kart always comes out facing ahead).
			if (k.knock > 0) {
				const u = 1 - k.knock;
				_base.multiply(_r.makeRotationY(Math.PI * 2 * (1 - (1 - u) ** 3)));
			}

			_body.copy(_base);
			_body.multiply(_m.makeTranslation(0, bob, 0));
			_body.multiply(_r.makeRotationZ(s.lean));
			_body.multiply(_r.makeRotationX(s.pitch));
			bodies.setMatrixAt(i, _body);

			for (let w = 0; w < 4; w++) {
				const [wx, wy, wz, rad, front] = WHEELS[w] as [
					number,
					number,
					number,
					number,
					boolean,
				];
				_w.copy(_base).multiply(_m.makeTranslation(wx, wy, wz));
				if (front) _w.multiply(_r.makeRotationY(-steerVis * 0.42));
				_w.multiply(_r.makeRotationX(s.spin * (REAR_R / rad)));
				const width = front ? 0.24 : 0.3;
				_w.multiply(_m.makeScale(width, rad, rad));
				wheels.setMatrixAt(i * 4 + w, _w);
			}

			if (!fx) continue;
			// ---- Effects
			const fwdX = _z.x;
			const fwdY = _z.y;
			const fwdZ = _z.z;
			const drifting = k.drift !== 0 && !k.air && k.speed > 4;
			if (drifting) {
				const lvl = Math.max(0, Math.min(3, k.driftLevel));
				// Tyre smoke: little white puffs off the rear wheels, kicked out
				// sideways and up so they clear the road and dissolve quickly.
				s.smokeAcc += dt * 14 * fx.rate;
				while (s.smokeAcc >= 1) {
					s.smokeAcc -= 1;
					const side = Math.random() < 0.65 ? -k.drift : k.drift;
					const p = local(_base, side * 0.68, 0.12, -0.66);
					const kick = 1.6 + Math.random() * 1.6;
					fx.spawnPuff({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx * 0.35 - fwdX * 1.5 + _x.x * side * kick,
						vy: 1.4 + Math.random() * 1.2,
						vz: s.vz * 0.35 - fwdZ * 1.5 + _x.z * side * kick,
						r: 1,
						g: 1,
						b: 1,
						size: 0.16 + Math.random() * 0.1,
						life: 0.32 + Math.random() * 0.16,
					});
				}
				if (lvl > 0) {
					const col = SPARK[lvl] as [number, number, number];
					s.sparkAcc += dt * (55 + lvl * 30) * fx.rate;
					while (s.sparkAcc >= 1) {
						s.sparkAcc -= 1;
						// Sparks fly from the outside rear wheel mostly.
						const side = Math.random() < 0.7 ? -k.drift : k.drift;
						const p = local(_base, side * 0.62, 0.04, -0.68);
						const sp = 3 + Math.random() * 4;
						fx.spawnGlow({
							x: p.x,
							y: p.y,
							z: p.z,
							vx: -fwdX * sp + _x.x * side * (Math.random() * 3) + s.vx * 0.6,
							vy: 1.5 + Math.random() * 3,
							vz: -fwdZ * sp + _x.z * side * (Math.random() * 3) + s.vz * 0.6,
							r: col[0],
							g: col[1],
							b: col[2],
							size: 0.055 + lvl * 0.015,
							life: 0.22 + Math.random() * 0.2,
							stretch: 0.06,
							gravity: 14,
							drag: 2,
						});
					}
				}
			}
			if (k.boosting) {
				s.flameAcc += dt * 70 * fx.rate;
				while (s.flameAcc >= 1) {
					s.flameAcc -= 1;
					const side = Math.random() < 0.5 ? 1 : -1;
					const p = local(_body, side * 0.16 - 0.04, 0.46, -1.17);
					const hot = Math.random();
					fx.spawnGlow({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx - fwdX * (5 + hot * 4) + (Math.random() - 0.5),
						vy: s.vy - fwdY * 5 + Math.random() * 0.6,
						vz: s.vz - fwdZ * (5 + hot * 4) + (Math.random() - 0.5),
						r: 3.5,
						g: 1.2 + hot * 1.4,
						b: 0.25 + hot * 0.4,
						size: 0.2 + Math.random() * 0.14,
						life: 0.1 + Math.random() * 0.08,
						stretch: 0.02,
						gravity: -2,
						drag: 1,
					});
				}
				// Speed trail ribbons from the spoiler tips (stay in the world).
				s.trailAcc += dt * 60 * fx.rate;
				const pc = paintOf(i);
				while (s.trailAcc >= 1) {
					s.trailAcc -= 1;
					for (let side = -1; side <= 1; side += 2) {
						const p = local(_body, side * 0.55, 0.86, -1.05);
						fx.spawnGlow({
							x: p.x,
							y: p.y,
							z: p.z,
							vx: s.vx * 0.05,
							vy: 0,
							vz: s.vz * 0.05,
							r: 0.6 + pc.r * 0.9,
							g: 0.6 + pc.g * 0.9,
							b: 0.6 + pc.b * 0.9,
							size: 0.035,
							life: 0.32,
							stretch: 0,
							gravity: 0,
							drag: 0,
						});
					}
				}
			}
			if (k.boosting && !s.wasBoost) {
				// Boost kick: a quick fan of puffs out of the exhausts.
				for (let q = 0; q < 6; q++) {
					const side = q % 2 ? 1 : -1;
					const p = local(_base, side * 0.25, 0.45, -1.15);
					const out = 1 + Math.random() * 2;
					fx.spawnPuff({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx * 0.4 - fwdX * 3 + _x.x * side * out,
						vy: 0.8 + Math.random() * 1.4,
						vz: s.vz * 0.4 - fwdZ * 3 + _x.z * side * out,
						r: 1,
						g: 0.96,
						b: 0.88,
						size: 0.16 + Math.random() * 0.06,
						life: 0.3 + Math.random() * 0.12,
					});
				}
			}
			s.wasBoost = k.boosting;
			if (s.stallT > 0) {
				// Stalled engine: grey coughs out of the exhausts.
				s.stallT -= rdt;
				s.stallAcc += dt * 26 * fx.rate;
				while (s.stallAcc >= 1) {
					s.stallAcc -= 1;
					const side = Math.random() < 0.5 ? 1 : -1;
					const p = local(_body, side * 0.16 - 0.04, 0.46, -1.17);
					const g = 0.42 + Math.random() * 0.12;
					fx.spawnPuff({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx * 0.3 - fwdX * 1.2 + (Math.random() - 0.5),
						vy: 1.1 + Math.random() * 1.1,
						vz: s.vz * 0.3 - fwdZ * 1.2 + (Math.random() - 0.5),
						r: g,
						g,
						b: g + 0.05,
						size: 0.17 + Math.random() * 0.12,
						life: 0.5 + Math.random() * 0.3,
					});
				}
			}
			if (s.launch) {
				// Perfect start: a bright fan of sparks out of the exhausts.
				s.launch = false;
				for (let q = 0; q < 22; q++) {
					const side = q % 2 ? 1 : -1;
					const p = local(_body, side * 0.16 - 0.04, 0.46, -1.17);
					const a = Math.random() * Math.PI * 2;
					const sp = 3 + Math.random() * 4;
					const hot = Math.random();
					fx.spawnGlow({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx * 0.5 - fwdX * sp + _x.x * Math.cos(a) * 2.5,
						vy: 1 + Math.abs(Math.sin(a)) * 3,
						vz: s.vz * 0.5 - fwdZ * sp + _x.z * Math.cos(a) * 2.5,
						r: 1.2 + hot * 2,
						g: 1.4 + hot,
						b: 3,
						size: 0.06 + Math.random() * 0.04,
						life: 0.3 + Math.random() * 0.25,
						stretch: 0.05,
						gravity: 10,
						drag: 2,
					});
				}
			}
			s.bumpCd = Math.max(0, s.bumpCd - dt);
			const landed = s.wasAir && !k.air;
			if ((k.bump > 1.5 && s.bumpCd <= 0) || landed) {
				s.bumpCd = 0.25;
				const strength = landed ? 0.8 : Math.min(2, k.bump / 4);
				// Dust ring: small puffs thrown outward that are gone in a blink.
				const cnt = Math.round(4 + strength * 3);
				for (let q = 0; q < cnt; q++) {
					const a = ((q + Math.random() * 0.5) / cnt) * Math.PI * 2;
					const ca = Math.cos(a);
					const sa = Math.sin(a);
					const p = local(_base, ca * 0.75, 0.15, sa * 0.95);
					const out = 3 + Math.random() * 1.5;
					fx.spawnPuff({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: (_x.x * ca + fwdX * sa) * out + s.vx * 0.5,
						vy: 0.8 + Math.random() * 1.2,
						vz: (_x.z * ca + fwdZ * sa) * out + s.vz * 0.5,
						r: 1,
						g: 0.95,
						b: 0.86,
						size: 0.16 + strength * 0.06,
						life: 0.3 + Math.random() * 0.12,
					});
				}
				if (!landed) {
					for (let q = 0; q < 8; q++) {
						const p = local(_base, 0, 0.4, 1.0);
						fx.spawnGlow({
							x: p.x,
							y: p.y,
							z: p.z,
							vx: (Math.random() - 0.5) * 8,
							vy: Math.random() * 5,
							vz: (Math.random() - 0.5) * 8,
							r: 3,
							g: 2.6,
							b: 1.4,
							size: 0.04,
							life: 0.25,
							stretch: 0.04,
							gravity: 12,
							drag: 2,
						});
					}
				}
			}
			s.wasAir = k.air;
			if (k.knock > s.knock + 0.5) {
				// Item hit: a ring of air puffs and a spray of pale sparks.
				for (let q = 0; q < 10; q++) {
					const a = (q / 10) * Math.PI * 2;
					const p = local(_base, Math.cos(a) * 0.8, 0.5, Math.sin(a) * 0.9);
					fx.spawnPuff({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: Math.cos(a) * 3.5 + s.vx * 0.4,
						vy: 1 + Math.random() * 1.5,
						vz: Math.sin(a) * 3.5 + s.vz * 0.4,
						r: 0.95,
						g: 0.97,
						b: 1,
						size: 0.2 + Math.random() * 0.08,
						life: 0.4 + Math.random() * 0.15,
					});
					fx.spawnGlow({
						x: p.x,
						y: p.y + 0.3,
						z: p.z,
						vx: (Math.random() - 0.5) * 9,
						vy: 2 + Math.random() * 4,
						vz: (Math.random() - 0.5) * 9,
						r: 2.2,
						g: 2.6,
						b: 3.2,
						size: 0.06,
						life: 0.4,
						stretch: 0.05,
						gravity: 10,
						drag: 2,
					});
				}
			}
			s.knock = k.knock;
		}
		for (let i = n; i < MAX_KARTS; i++) {
			bodies.setMatrixAt(i, _hide);
			for (let w = 0; w < 4; w++) wheels.setMatrixAt(i * 4 + w, _hide);
			(state[i] as KartFx).init = false;
		}
		bodies.instanceMatrix.needsUpdate = true;
		wheels.instanceMatrix.needsUpdate = true;
	};

	return {
		group,
		velocity: (i) => vel[Math.min(i, MAX_KARTS - 1)] as THREE.Vector3,
		update,
		effect(i, kind) {
			const s = state[i];
			if (!s) return;
			if (kind === "stall") s.stallT = 0.55;
			else s.launch = true;
		},
		dispose() {
			bodyGeo.dispose();
			wheelGeo.dispose();
			bodies.dispose();
			wheels.dispose();
		},
	};
}
