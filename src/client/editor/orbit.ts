/**
 * The editor's camera: it orbits a target point on the ground (yaw, pitch,
 * distance), eases toward where it is asked to go, and turns screen points
 * into rays (and world points into screen points) with the same projection
 * the renderer uses for the CameraShot it hands over.
 */
import type { CameraShot } from "../render/index.ts";

export interface Ray {
	ox: number;
	oy: number;
	oz: number;
	dx: number;
	dy: number;
	dz: number;
}

export interface OrbitView {
	x: number;
	y: number;
	z: number;
	yaw: number;
	pitch: number;
	dist: number;
}

const FOV = 46;
export const PITCH_MIN = 0.14;
/** Top-down (a hair under 90 degrees, so "up" on screen stays defined). */
export const PITCH_TOP = 1.5605;
const DIST_MIN = 14;
const DIST_MAX = 1800;
/** Easing rate toward the goal (1/s). */
const EASE = 14;

const wrap = (a: number) => {
	const t = Math.PI * 2;
	return ((((a + Math.PI) % t) + t) % t) - Math.PI;
};

export class OrbitCamera {
	/** Where the camera is going (input moves this)... */
	readonly goal: OrbitView = {
		x: 0,
		y: 0,
		z: 0,
		yaw: 0.6,
		pitch: 0.75,
		dist: 700,
	};
	/** ...and where it is (eases toward the goal every frame). */
	readonly cur: OrbitView = { ...this.goal };
	readonly fov = FOV;
	/** Viewport size (CSS px) the shot is projected on. */
	width = 1;
	height = 1;
	/** Screen x (CSS px) the target appears at: the centre of the free area. */
	private centreX = 0.5;
	/** Camera position and basis (from `cur`, refreshed by update / snap). */
	private px = 0;
	private py = 0;
	private pz = 0;
	private fx = 0;
	private fy = 0;
	private fz = 0;
	private rx = 0;
	private rz = 0;
	private ux = 0;
	private uy = 0;
	private uz = 0;

	constructor() {
		this.basis();
	}

	setViewport(w: number, h: number, freeLeft: number, freeRight: number) {
		this.width = Math.max(1, w);
		this.height = Math.max(1, h);
		this.centreX = (freeLeft + freeRight) / 2 / this.width;
	}

	/** Ease toward the goal; true while still moving. */
	update(dt: number): boolean {
		const k = 1 - Math.exp(-EASE * Math.min(0.1, dt));
		const c = this.cur;
		const g = this.goal;
		c.x += (g.x - c.x) * k;
		c.y += (g.y - c.y) * k;
		c.z += (g.z - c.z) * k;
		c.yaw += wrap(g.yaw - c.yaw) * k;
		c.pitch += (g.pitch - c.pitch) * k;
		c.dist *= (g.dist / c.dist) ** k;
		this.basis();
		return (
			Math.abs(g.x - c.x) + Math.abs(g.z - c.z) + Math.abs(g.y - c.y) >
				0.01 * c.dist ||
			Math.abs(wrap(g.yaw - c.yaw)) > 0.001 ||
			Math.abs(g.pitch - c.pitch) > 0.001 ||
			Math.abs(g.dist / c.dist - 1) > 0.001
		);
	}

	/** Jump to the goal (no easing). */
	snap(): void {
		Object.assign(this.cur, this.goal);
		this.basis();
	}

	private basis(): void {
		const c = this.cur;
		const cp = Math.cos(c.pitch);
		// Offset from the target to the camera.
		const ox = Math.sin(c.yaw) * cp;
		const oy = Math.sin(c.pitch);
		const oz = Math.cos(c.yaw) * cp;
		this.fx = -ox;
		this.fy = -oy;
		this.fz = -oz;
		// right = forward x up(0,1,0), up = right x forward
		const rl = Math.hypot(this.fz, this.fx) || 1;
		this.rx = -this.fz / rl;
		this.rz = this.fx / rl;
		this.ux = -this.rz * this.fy;
		this.uy = this.rz * this.fx - this.rx * this.fz;
		this.uz = this.rx * this.fy;
		// The target sits at centreX on screen: shift the eye sideways.
		const tanH =
			Math.tan((this.fov * Math.PI) / 360) * (this.width / this.height);
		const shift = (0.5 - this.centreX) * 2 * tanH * c.dist;
		this.px = c.x + ox * c.dist + this.rx * shift;
		this.py = c.y + oy * c.dist;
		this.pz = c.z + oz * c.dist + this.rz * shift;
	}

	/** The pose for the renderer (it looks along the forward axis). */
	shot(): CameraShot {
		return {
			x: this.px,
			y: this.py,
			z: this.pz,
			lx: this.px + this.fx * 10,
			ly: this.py + this.fy * 10,
			lz: this.pz + this.fz * 10,
			fov: this.fov,
			// The haze starts past the point looked at, so a whole loop stays clear.
			clear: this.cur.dist * 1.5,
		};
	}

	/** Ray through screen point (sx, sy) in CSS px. */
	ray(sx: number, sy: number): Ray {
		const tanV = Math.tan((this.fov * Math.PI) / 360);
		const tanH = tanV * (this.width / this.height);
		const nx = (sx / this.width) * 2 - 1;
		const ny = 1 - (sy / this.height) * 2;
		let dx = this.fx + this.rx * nx * tanH + this.ux * ny * tanV;
		let dy = this.fy + this.uy * ny * tanV;
		let dz = this.fz + this.rz * nx * tanH + this.uz * ny * tanV;
		const l = Math.hypot(dx, dy, dz) || 1;
		dx /= l;
		dy /= l;
		dz /= l;
		return { ox: this.px, oy: this.py, oz: this.pz, dx, dy, dz };
	}

	/** Screen point (CSS px) of a world point, null behind the camera. */
	project(x: number, y: number, z: number): [number, number] | null {
		const vx = x - this.px;
		const vy = y - this.py;
		const vz = z - this.pz;
		const d = vx * this.fx + vy * this.fy + vz * this.fz;
		if (d < 0.5) return null;
		const tanV = Math.tan((this.fov * Math.PI) / 360);
		const tanH = tanV * (this.width / this.height);
		const sx = (vx * this.rx + vz * this.rz) / (d * tanH);
		const sy = (vx * this.ux + vy * this.uy + vz * this.uz) / (d * tanV);
		return [((sx + 1) / 2) * this.width, ((1 - sy) / 2) * this.height];
	}

	/** World metres per CSS px at the target's depth. */
	get metresPerPx(): number {
		return (
			(2 * this.cur.dist * Math.tan((this.fov * Math.PI) / 360)) / this.height
		);
	}

	get eye(): [number, number, number] {
		return [this.px, this.py, this.pz];
	}

	orbit(dyaw: number, dpitch: number): void {
		const g = this.goal;
		g.yaw = wrap(g.yaw + dyaw);
		g.pitch = Math.max(PITCH_MIN, Math.min(PITCH_TOP, g.pitch + dpitch));
	}

	/** Zoom by `f` (<1 closer) keeping world point `at` where it is on screen. */
	zoom(f: number, at?: { x: number; y: number; z: number }): void {
		const g = this.goal;
		const next = Math.max(DIST_MIN, Math.min(DIST_MAX, g.dist * f));
		const k = next / g.dist;
		if (at) {
			g.x = at.x + (g.x - at.x) * k;
			g.y = at.y + (g.y - at.y) * k;
			g.z = at.z + (g.z - at.z) * k;
		}
		g.dist = next;
	}

	/** Slide the target along the ground by a screen drag (CSS px). */
	pan(dxPx: number, dyPx: number): void {
		const g = this.goal;
		const m = (2 * g.dist * Math.tan((this.fov * Math.PI) / 360)) / this.height;
		// Screen right and screen up, flattened onto the ground.
		const fl = Math.hypot(this.fx, this.fz) || 1;
		const upx = this.fx / fl;
		const upz = this.fz / fl;
		// Looking straight down, screen up is the camera's up vector.
		const top = g.pitch > 1.2;
		const ux = top ? this.ux : upx;
		const uz = top ? this.uz : upz;
		const ul = Math.hypot(ux, uz) || 1;
		g.x -= (this.rx * dxPx - (ux / ul) * dyPx) * m;
		g.z -= (this.rz * dxPx - (uz / ul) * dyPx) * m;
	}

	/** Ground directions (unit x, z) for screen right and screen up. */
	screenAxes(): { rx: number; rz: number; ux: number; uz: number } {
		const fl = Math.hypot(this.fx, this.fz);
		const top = this.cur.pitch > 1.2 || fl < 1e-3;
		const ux = top ? this.ux : this.fx / fl;
		const uz = top ? this.uz : this.fz / fl;
		const ul = Math.hypot(ux, uz) || 1;
		return { rx: this.rx, rz: this.rz, ux: ux / ul, uz: uz / ul };
	}

	/** Aim at a box (x0..x1, z0..z1 at height y) so it fills the free area. */
	frame(
		x0: number,
		x1: number,
		z0: number,
		z1: number,
		y: number,
		freeW: number,
	): void {
		const g = this.goal;
		g.x = (x0 + x1) / 2;
		g.y = y;
		g.z = (z0 + z1) / 2;
		const r = Math.max(60, Math.hypot(x1 - x0, z1 - z0) / 2);
		const tanV = Math.tan((this.fov * Math.PI) / 360);
		const tanH = tanV * (Math.max(1, freeW) / this.height);
		const fit = r / Math.min(tanV, tanH);
		// Tilted views see the box foreshortened: a little closer is enough.
		g.dist = Math.max(
			DIST_MIN,
			Math.min(DIST_MAX, fit * (0.85 + 0.25 * Math.sin(g.pitch))),
		);
	}
}
