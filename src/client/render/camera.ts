// Chase camera (smooth, frame-rate independent, looks ahead along velocity,
// FOV kick on boost, drift swing, shake) and a slow cinematic orbit used when
// no kart is focused (title screen / attract mode).
import * as THREE from "three/webgpu";
import type { KartView, Track } from "../../sim/index.ts";
import { damp } from "./rng.ts";

const TAU = Math.PI * 2;
const wrap = (a: number) => {
	let d = a % TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return d;
};

export interface CameraInput {
	kart: KartView | undefined;
	velocity: THREE.Vector3 | undefined;
	/** Orbit target when no kart is focused. */
	orbitAt: THREE.Vector3;
	dt: number;
	calm: boolean;
	heightAt: (x: number, z: number) => number;
	/** Pulls a camera position back between the barriers (never look through walls). */
	keepInside?: (p: THREE.Vector3) => void;
	/** Tallest scenery near (x, z) (world Y, or -Infinity): the orbit stays above it. */
	skyline?: (x: number, z: number) => number;
}

export class ChaseCamera {
	readonly camera: THREE.PerspectiveCamera;
	private pos = new THREE.Vector3();
	private look = new THREE.Vector3();
	private yaw = 0;
	private fov = 62;
	private trauma = 0;
	private time = 0;
	private mode: "none" | "chase" | "orbit" = "none";
	private orbitA = 0;
	private lastKart = new THREE.Vector3();
	private wasBoost = false;
	private height = 0;
	private upBlend = new THREE.Vector3(0, 1, 0);
	/** 0..1 how much boost is currently showing (for post speed lines). */
	boostAmount = 0;

	constructor(aspect: number) {
		this.camera = new THREE.PerspectiveCamera(70, aspect, 0.15, 3000);
	}

	/** Someone else drove the camera: the next update starts afresh (no glide). */
	cut(): void {
		this.mode = "none";
		this.trauma = 0;
		this.boostAmount = 0;
	}

	update(inp: CameraInput): void {
		const dt = Math.min(inp.dt, 0.1);
		this.time += dt;
		const cam = this.camera;
		const k = inp.kart;
		if (!k) {
			this.orbit(inp, dt);
			return;
		}
		const v = inp.velocity;
		const speed = k.speed;
		// Heading: velocity direction when moving, else the kart's yaw.
		let heading = k.yaw;
		if (v && Math.hypot(v.x, v.z) > 3) heading = Math.atan2(v.x, v.z);
		// Blend toward the kart's facing a bit so drifts show the kart angle.
		heading = k.yaw + wrap(heading - k.yaw) * 0.6;
		const swing = -k.drift * 0.1;
		const target = heading + swing;
		const teleport =
			this.mode !== "chase" ||
			this.lastKart.distanceTo(_v.set(k.x, k.y, k.z)) > 25;
		this.lastKart.set(k.x, k.y, k.z);
		if (teleport) {
			this.yaw = target;
			this.mode = "chase";
		} else {
			this.yaw += wrap(target - this.yaw) * damp(5.5, dt);
		}
		// Close and fairly low with a narrow base FOV, so the driver reads.
		const dist = 5.0 + Math.min(speed, 40) * 0.035;
		const hgt = 1.85 + Math.min(speed, 40) * 0.008;
		const fx = Math.sin(this.yaw);
		const fz = Math.cos(this.yaw);
		// Banking: follow the road "up" partly.
		_up.set(k.upX, k.upY, k.upZ);
		if (teleport) this.upBlend.copy(_up);
		else this.upBlend.lerp(_up, damp(4, dt));
		const bx = this.upBlend.x * 0.35;
		const bz = this.upBlend.z * 0.35;
		const desired = _v.set(
			k.x - fx * dist + bx * hgt,
			0,
			k.z - fz * dist + bz * hgt,
		);
		// Height with its own smoothing so bumps do not jolt the view.
		const targetY = k.y + hgt;
		if (teleport) this.height = targetY;
		else this.height += (targetY - this.height) * damp(7, dt);
		desired.y = this.height;
		const ground = inp.heightAt(desired.x, desired.z) + 0.7;
		if (desired.y < ground) desired.y = ground;
		inp.keepInside?.(desired);
		if (teleport) this.pos.copy(desired);
		else this.pos.lerp(desired, damp(14, dt));
		inp.keepInside?.(this.pos);

		const ahead = 3.5 + Math.min(speed, 40) * 0.05;
		const lookT = _w.set(k.x + fx * ahead, k.y + 0.9, k.z + fz * ahead);
		if (teleport) this.look.copy(lookT);
		else this.look.lerp(lookT, damp(16, dt));

		// FOV: speed widening + boost kick (+8 degrees).
		const boostT = k.boosting ? 1 : 0;
		this.boostAmount +=
			(boostT - this.boostAmount) * damp(k.boosting ? 8 : 3, dt);
		const fovT = 62 + Math.min(speed / 40, 1) * 6 + this.boostAmount * 8;
		this.fov += (fovT - this.fov) * damp(6, dt);

		// Shake (trauma model), never in calm mode.
		if (k.bump > 1) this.trauma = Math.min(1, this.trauma + k.bump * 0.06);
		if (k.boosting && !this.wasBoost)
			this.trauma = Math.min(1, this.trauma + 0.35);
		this.wasBoost = k.boosting;
		this.trauma = Math.max(0, this.trauma - dt * 1.6);
		cam.position.copy(this.pos);
		if (!inp.calm && this.trauma > 0) {
			const s = this.trauma * this.trauma * 0.18;
			const t = this.time * 31;
			cam.position.x += (Math.sin(t * 1.3) + Math.sin(t * 2.9)) * 0.5 * s;
			cam.position.y += (Math.sin(t * 1.7 + 1) + Math.sin(t * 3.3)) * 0.5 * s;
			cam.position.z += (Math.sin(t * 1.1 + 2) + Math.sin(t * 2.3)) * 0.5 * s;
		}
		cam.up.set(bx * 0.4, 1, bz * 0.4).normalize();
		cam.lookAt(this.look);
		if (Math.abs(cam.fov - this.fov) > 0.01) {
			cam.fov = this.fov;
			cam.updateProjectionMatrix();
		}
	}

	private orbit(inp: CameraInput, dt: number): void {
		const cam = this.camera;
		const c = inp.orbitAt;
		const first = this.mode !== "orbit";
		this.mode = "orbit";
		this.orbitA += dt * 0.09;
		const r = 30 + Math.sin(this.time * 0.13) * 6;
		const h = 14 + Math.sin(this.time * 0.21) * 3;
		const desired = _v.set(
			c.x + Math.sin(this.orbitA) * r,
			c.y + h,
			c.z + Math.cos(this.orbitA) * r,
		);
		const g = inp.heightAt(desired.x, desired.z) + 2;
		if (desired.y < g) desired.y = g;
		// Keep the line of sight to the pack above any scenery on the way
		// (grandstand roof, trees, gantry, windmill), not just the camera spot.
		const sl = inp.skyline;
		if (sl) {
			const lookY = c.y + 1;
			for (let k = 0; k < 6; k++) {
				const t = k * 0.12;
				const top =
					sl(
						desired.x + (c.x - desired.x) * t,
						desired.z + (c.z - desired.z) * t,
					) + 1.2;
				if (top === -Infinity) continue;
				const need = (top - lookY * t) / (1 - t);
				if (desired.y < need) desired.y = need;
			}
		}
		if (first) {
			this.pos.copy(desired);
			this.look.copy(c);
		} else {
			this.pos.lerp(desired, damp(2, dt));
			this.look.lerp(c, damp(2, dt));
		}
		// Hard clearance at the camera itself (the smoothing must never sink it
		// into a roof or canopy).
		if (sl) {
			const top = Math.max(
				sl(this.pos.x, this.pos.z),
				inp.heightAt(this.pos.x, this.pos.z) + 1,
			);
			if (this.pos.y < top + 1) this.pos.y = top + 1;
		}
		this.boostAmount += (0 - this.boostAmount) * damp(3, dt);
		cam.position.copy(this.pos);
		cam.up.set(0, 1, 0);
		// Aim a little left of the pack so it sits right of centre, clear of
		// the title panel on the left of the screen.
		const dx = this.look.x - this.pos.x;
		const dz = this.look.z - this.pos.z;
		const bias = 0.17;
		cam.lookAt(
			this.look.x + dz * bias,
			this.look.y + 1,
			this.look.z - dx * bias,
		);
		if (Math.abs(cam.fov - 55) > 0.01) {
			cam.fov = 55;
			this.fov = 55;
			cam.updateProjectionMatrix();
		}
	}

	/** Default orbit focus: the start/finish line. */
	static startOf(track: Track, out: THREE.Vector3): THREE.Vector3 {
		const s0 = track.gates[0] ?? 0;
		const i =
			((Math.round(s0 / track.spacing) % track.count) + track.count) %
			track.count;
		return out.set(
			track.position[i * 3] as number,
			track.position[i * 3 + 1] as number,
			track.position[i * 3 + 2] as number,
		);
	}
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _up = new THREE.Vector3();
