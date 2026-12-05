// Procedural low-poly karts: one instanced body mesh (chassis + driver) and
// one instanced wheel mesh for all 12 karts. Looks (shape variants and
// paints) come from per-instance data, so all karts share one material and
// program (render/kartgeo.ts). Also drives the kart effects (sparks, smoke,
// flames, trails, bump puffs).
import * as THREE from "three/webgpu";
import {
	DEFAULT_LOOKS,
	type Looks,
	PAINTS,
	sameLooks,
	TRAILS,
	VISORS,
} from "../../net/looks.ts";
import type { KartView } from "../../sim/index.ts";
import {
	BOB,
	BODY_FX,
	type BodyFx,
	bodyLook,
	buildBody,
	buildWheel,
	FACE,
	FRONT_W,
	LEAN_MAX,
	numberMask,
	PITCH_AIR,
	PITCH_BOOST,
	REAR_R,
	REAR_W,
	STEER_MAX,
	WHEELS,
	wheelLook,
} from "./kartgeo.ts";
import type { Particles } from "./particles.ts";
import { damp } from "./rng.ts";

export const MAX_KARTS = 12;
/**
 * Floats per instance: look gate, primary + number mask, accent + seat
 * bounce, helmet, visor + screen-face expression, the pose (kanim, kanim2;
 * see materials.ts), then the pattern colour + pattern / finishes (kpat).
 */
const STRIDE = 32;
/** Pose offsets in the instance buffer. */
const BOUNCE = 11;
const ANIM = 20;
const EXPR = 19;
/** Driver pose limits (radians): torso lean into turns, head turn. */
const DRIVER_LEAN = 0.1;
const HEAD_TURN = 0.45;
/** Head turn when looking back over the shoulder after an item hit. */
const LOOK_BACK = 1.9;

/** Looks shown when the shell passes none: the classic kart in its id colour. */
const FALLBACK: Looks[] = Array.from({ length: MAX_KARTS }, (_, i) => ({
	...DEFAULT_LOOKS,
	paint: i % 12,
	helmetPaint: i % 12,
	number: 0,
	decal: 0,
}));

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
	// ---- Driver pose (render only)
	head: number;
	dlean: number;
	armR: number;
	armL: number;
	look: number;
	/** Seconds to the next blink, and into the current one (-1 = none). */
	blinkIn: number;
	blinkT: number;
	/** Whip sway spring: angles (x, z) and their rates. */
	swX: number;
	swZ: number;
	swVX: number;
	swVZ: number;
	/** Seconds of looking back after an item hit, and to which side. */
	hitT: number;
	hitSide: number;
	/** Seconds since the kart finished (-1 = racing). */
	cheerT: number;
	/** Air-trick spin seen last frame (radians, 0 = none). */
	prevSpin: number;
	prevSpeed: number;
	prevSteer: number;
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
		/** Looks per kart (index as `karts`); missing = classic kart in its id colour. */
		looks?: readonly Looks[],
		/** Karts whose drivers celebrate (finished the race). */
		cheer?: readonly boolean[],
	): void;
	/** Queue a one-off effect on kart `i` (spawned on the next update). */
	effect(i: number, kind: KartEffect): void;
	/**
	 * Kart `i`'s body as drawn this frame (drift, knock and trick spins,
	 * lean, pitch and bob included) into `out`, and its body's anchors: for
	 * things that sit on the kart, like the night lamps.
	 */
	frame(i: number, out: THREE.Matrix4): BodyFx;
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

/** One interleaved instance buffer holding every per-kart look attribute. */
function lookBuffer(geo: THREE.BufferGeometry, count: number) {
	const buf = new THREE.InstancedInterleavedBuffer(
		new Float32Array(count * STRIDE),
		STRIDE,
	);
	buf.setUsage(THREE.DynamicDrawUsage);
	const at = (name: string, size: number, offset: number) =>
		geo.setAttribute(
			name,
			new THREE.InterleavedBufferAttribute(buf, size, offset),
		);
	at("klook", 4, 0);
	at("kpaint", 4, 4);
	at("kaccent", 4, 8);
	at("khelm", 3, 12);
	at("kvisor", 4, 16);
	at("kanim", 4, 20);
	at("kanim2", 4, 24);
	at("kpat", 4, 28);
	return buf;
}

export function createKarts(kartMat: THREE.Material): KartRig {
	const bodyGeo = buildBody();
	const wheelGeo = buildWheel();
	const bodyBuf = lookBuffer(bodyGeo, MAX_KARTS);
	const wheelBuf = lookBuffer(wheelGeo, MAX_KARTS * 4);
	const c = new THREE.Color();
	/** Looks applied to each instance (copies), and per-kart derived data. */
	const applied: (Looks | null)[] = new Array(MAX_KARTS).fill(null);
	const trailRgb = Array.from({ length: MAX_KARTS }, () => new THREE.Color());
	const bodyFx: BodyFx[] = Array.from(
		{ length: MAX_KARTS },
		() => BODY_FX[0] as BodyFx,
	);
	const rgb = (hex: number, out: Float32Array, o: number) => {
		c.setHex(hex, THREE.SRGBColorSpace);
		out[o] = c.r;
		out[o + 1] = c.g;
		out[o + 2] = c.b;
	};
	const write = (
		out: Float32Array,
		o: number,
		look: readonly number[],
		l: Looks,
		wheel: boolean,
	) => {
		out.set(look, o);
		rgb(PAINTS[l.paint] ?? 0xffffff, out, o + 4);
		out[o + 7] = numberMask(l.number);
		rgb(PAINTS[l.accent] ?? 0xffffff, out, o + 8);
		rgb(PAINTS[l.helmetPaint] ?? 0xffffff, out, o + 12);
		rgb(VISORS[l.visor] ?? 0x1f2a4d, out, o + 16);
		rgb(PAINTS[l.paint2] ?? 0xffffff, out, o + 28);
		// Patterns are laid out in kart space: bodies only.
		out[o + 31] = (wheel ? 0 : l.pattern) + 4 * l.finish + 16 * l.accentFinish;
	};
	const applyLooks = (i: number, l: Looks) => {
		const prev = applied[i];
		if (prev && sameLooks(prev, l)) return;
		applied[i] = { ...l };
		write(bodyBuf.array as Float32Array, i * STRIDE, bodyLook(l), l, false);
		const wl = wheelLook(l);
		for (let w = 0; w < 4; w++)
			write(wheelBuf.array as Float32Array, (i * 4 + w) * STRIDE, wl, l, true);
		bodyBuf.needsUpdate = true;
		wheelBuf.needsUpdate = true;
		const t = TRAILS[l.trail] ?? -1;
		trailRgb[i]?.setHex(
			t < 0 ? (PAINTS[l.paint] ?? 0xffffff) : t,
			THREE.SRGBColorSpace,
		);
		bodyFx[i] = BODY_FX[l.body] ?? (BODY_FX[0] as BodyFx);
	};
	for (let i = 0; i < MAX_KARTS; i++) applyLooks(i, FALLBACK[i] as Looks);
	const bodies = new THREE.InstancedMesh(bodyGeo, kartMat, MAX_KARTS);
	const wheels = new THREE.InstancedMesh(wheelGeo, kartMat, MAX_KARTS * 4);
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
		head: 0,
		dlean: 0,
		armR: 0,
		armL: 0,
		look: 0,
		blinkIn: 1 + Math.random() * 3,
		blinkT: -1,
		swX: 0,
		swZ: 0,
		swVX: 0,
		swVZ: 0,
		hitT: 0,
		hitSide: 1,
		cheerT: -1,
		prevSpin: 0,
		prevSpeed: 0,
		prevSteer: 0,
	}));
	const vel = Array.from({ length: MAX_KARTS }, () => new THREE.Vector3());

	const local = (m: THREE.Matrix4, x: number, y: number, z: number) =>
		_p.set(x, y, z).applyMatrix4(m);
	/** A random exhaust exit of kart `i` (world space, from `m`). */
	const exhaust = (i: number, m: THREE.Matrix4) => {
		const list = (bodyFx[i] as BodyFx).exhaust;
		const e = list[Math.floor(Math.random() * list.length)] ?? [0, 0.46, -1.17];
		return local(m, e[0], e[1], e[2]);
	};

	const bodyArr = bodyBuf.array as Float32Array;
	/** Driver pose, eyes and whip sway for kart `i` into its instance data. */
	const pose = (
		i: number,
		k: KartView,
		s: KartFx,
		dt: number,
		time: number,
		steerVis: number,
		cheer: boolean,
	) => {
		const sp = Math.min(1, k.speed / 12);
		// Celebrating after the finish: arms up, waving, bouncing.
		if (cheer) s.cheerT = s.cheerT < 0 ? 0 : s.cheerT + dt;
		else s.cheerT = -1;
		const c = s.cheerT >= 0 ? Math.min(1, s.cheerT * 3) : 0;
		// Item hit: look back over the shoulder for a moment.
		if (k.knock > s.knock + 0.5) {
			s.hitT = 1.3;
			s.hitSide = Math.random() < 0.5 ? -1 : 1;
		}
		s.hitT = Math.max(0, s.hitT - dt);
		// Air trick: the head lags the spin (spotting, like a dancer) and the
		// landing kicks the whip and wobbles the driver.
		const spin = k.spin;
		const spinRate =
			spin && dt > 0
				? Math.max(-30, Math.min(30, (spin - s.prevSpin) / dt))
				: 0;
		const landed = spin === 0 && s.prevSpin !== 0;
		s.prevSpin = spin;
		const drift = k.drift * 0.35;
		let headT = (steerVis * HEAD_TURN + drift * 0.6) * (0.4 + 0.6 * sp);
		if (spin) headT = Math.max(-1, Math.min(1, -spinRate * 0.08));
		if (s.hitT > 0) headT = s.hitSide * LOOK_BACK;
		else if (c > 0) headT = Math.sin(time * 2.6 + i) * 0.5;
		s.head += (headT - s.head) * damp(s.hitT > 0 ? 9 : 6, dt);
		const leanT = (steerVis + drift) * DRIVER_LEAN * (0.3 + 0.7 * sp);
		s.dlean += (leanT * (1 - c) - s.dlean) * damp(7, dt);
		s.armR += (c - s.armR) * damp(8, dt);
		const pump = c * (0.55 + 0.45 * Math.sin(time * 7 + i));
		s.armL += (pump - s.armL) * damp(10, dt);
		const lookT =
			s.hitT > 0
				? s.hitSide
				: Math.max(-1, Math.min(1, steerVis * 1.3 + drift));
		s.look += (lookT - s.look) * damp(10, dt);
		// Blinks every few seconds (a quick close and open).
		s.blinkIn -= dt;
		if (s.blinkIn <= 0 && s.blinkT < 0) {
			s.blinkT = 0;
			s.blinkIn = 1.6 + Math.random() * 3.4;
		}
		let blink = 0;
		if (s.blinkT >= 0) {
			s.blinkT += dt;
			blink = Math.max(0, 1 - Math.abs(s.blinkT / 0.07 - 1));
			if (s.blinkT > 0.14) s.blinkT = -1;
		}
		if (s.hitT > 0.9) blink = 1; // squeezed shut at the hit
		// Whip sway: a springy pendulum kicked by acceleration and steering.
		if (dt > 0) {
			const acc = (k.speed - s.prevSpeed) / dt;
			const turn = (steerVis - s.prevSteer) / dt;
			s.swVX += (-acc * 0.012 - s.swX * 90 - s.swVX * 5) * dt;
			s.swVZ +=
				(turn * 0.25 -
					spinRate * 0.4 -
					steerVis * sp * 6 -
					s.swZ * 90 -
					s.swVZ * 5) *
				dt;
			if (k.bump > 0.5) s.swVX += Math.min(3, k.bump * 0.3);
			if (landed) {
				s.swVX += 2.5;
				s.dlean += (i % 2 ? 1 : -1) * 0.12;
			}
			s.swX = Math.max(-0.6, Math.min(0.6, s.swX + s.swVX * dt));
			s.swZ = Math.max(-0.6, Math.min(0.6, s.swZ + s.swVZ * dt));
		}
		s.prevSpeed = k.speed;
		s.prevSteer = steerVis;
		const bob = Math.sin(time * 17 + i * 1.7) * BOB * sp;
		const hop = c * Math.abs(Math.sin(time * 6 + i)) * 0.07;
		// Screen face: hurt after a hit, happy at the finish, focused when
		// boosting or deep in a drift.
		let expr: number = FACE.neutral;
		if (s.hitT > 0) expr = FACE.hurt;
		else if (c > 0 || spin) expr = FACE.happy;
		else if (k.boosting || k.driftLevel >= 2) expr = FACE.focus;
		const o = i * STRIDE;
		bodyArr[o + EXPR] = expr;
		bodyArr[o + BOUNCE] = hop + bob * 0.8;
		bodyArr[o + ANIM] = s.head;
		bodyArr[o + ANIM + 1] = s.dlean;
		bodyArr[o + ANIM + 2] = s.armR;
		bodyArr[o + ANIM + 3] = s.armL;
		bodyArr[o + ANIM + 4] = s.look;
		bodyArr[o + ANIM + 5] = blink;
		bodyArr[o + ANIM + 6] = s.swX + Math.sin(time * 9 + i) * 0.03 * sp;
		bodyArr[o + ANIM + 7] = s.swZ;
	};

	const update: KartRig["update"] = (
		karts,
		rdt,
		time,
		fx,
		anim = 1,
		looks,
		cheer,
	) => {
		const n = Math.min(karts.length, MAX_KARTS);
		const sdt = Math.max(rdt, 1e-4);
		const dt = rdt * anim;
		for (let i = 0; i < n; i++) {
			const k = karts[i] as KartView;
			const s = state[i] as KartFx;
			applyLooks(i, looks?.[i] ?? (FALLBACK[i] as Looks));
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
				(steerVis * LEAN_MAX * Math.min(1, k.speed / 12) - s.lean) *
				damp(8, dt);
			s.driftYaw += (-k.drift * 0.38 - s.driftYaw) * damp(6, dt);
			const pitchT = k.boosting ? PITCH_BOOST : k.air ? PITCH_AIR : 0;
			s.pitch += (pitchT - s.pitch) * damp(6, dt);
			s.spin = (s.spin + (k.speed / REAR_R) * dt) % (Math.PI * 2000);
			const bob =
				Math.sin(time * 17 + i * 1.7) * BOB * Math.min(1, k.speed / 8);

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
			// Air trick: a flat spin off a jump (render-only yaw offset).
			const spin = k.spin;
			if (spin) _base.multiply(_r.makeRotationY(spin));

			_body.copy(_base);
			_body.multiply(_m.makeTranslation(0, bob, 0));
			_body.multiply(_r.makeRotationZ(s.lean));
			_body.multiply(_r.makeRotationX(s.pitch));
			bodies.setMatrixAt(i, _body);
			pose(i, k, s, dt, time, steerVis, cheer?.[i] === true);

			for (let w = 0; w < 4; w++) {
				const [wx, wy, wz, rad, front] = WHEELS[w] as [
					number,
					number,
					number,
					number,
					boolean,
				];
				_w.copy(_base).multiply(_m.makeTranslation(wx, wy, wz));
				if (front) _w.multiply(_r.makeRotationY(-steerVis * STEER_MAX));
				_w.multiply(_r.makeRotationX(s.spin * (REAR_R / rad)));
				const width = front ? FRONT_W : REAR_W;
				_w.multiply(_m.makeScale(width, rad, rad));
				wheels.setMatrixAt(i * 4 + w, _w);
			}

			if (!fx) continue;
			// ---- Effects
			const fwdX = _z.x;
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
				const [fdx, fdy, fdz] = (bodyFx[i] as BodyFx).flameDir;
				const dirX = _x.x * fdx + _y.x * fdy + _z.x * fdz;
				const dirY = _x.y * fdx + _y.y * fdy + _z.y * fdz;
				const dirZ = _x.z * fdx + _y.z * fdy + _z.z * fdz;
				while (s.flameAcc >= 1) {
					s.flameAcc -= 1;
					const p = exhaust(i, _body);
					const hot = Math.random();
					fx.spawnGlow({
						x: p.x,
						y: p.y,
						z: p.z,
						vx: s.vx + dirX * (5 + hot * 4) + (Math.random() - 0.5),
						vy: s.vy + dirY * 5 + Math.random() * 0.6,
						vz: s.vz + dirZ * (5 + hot * 4) + (Math.random() - 0.5),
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
				const pc = trailRgb[i] as THREE.Color;
				while (s.trailAcc >= 1) {
					s.trailAcc -= 1;
					for (const [tx, ty, tz] of (bodyFx[i] as BodyFx).trail) {
						const p = local(_body, tx, ty, tz);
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
					const p = exhaust(i, _body);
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
					const p = exhaust(i, _body);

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
		if (n > 0) bodyBuf.needsUpdate = true;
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
		frame(i, out) {
			const k = Math.min(i, MAX_KARTS - 1);
			bodies.getMatrixAt(k, out);
			return bodyFx[k] as BodyFx;
		},
		dispose() {
			bodyGeo.dispose();
			wheelGeo.dispose();
			bodies.dispose();
			wheels.dispose();
		},
	};
}
