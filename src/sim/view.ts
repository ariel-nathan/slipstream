import { HIT_SAFE_TICKS, HIT_TICKS } from "./items.ts";
import type { KartState, KartView } from "./types.ts";

const TAU = Math.PI * 2;
/** A trick's barrel roll lasts this many ticks (less than TRICK_MIN_AIR). */
const TRICK_ROLL_TICKS = 18;

function lerpAngle(a: number, b: number, t: number): number {
	let d = (b - a) % TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return a + d * t;
}

/** Blend two consecutive sim states into a render pose. alpha in [0,1]. */
export function interpolateKart(
	a: KartState,
	b: KartState,
	alpha: number,
	out: KartView,
): KartView {
	const t = alpha < 0 ? 0 : alpha > 1 ? 1 : alpha;
	out.id = b.id;
	out.x = a.x + (b.x - a.x) * t;
	out.y = a.y + (b.y - a.y) * t;
	out.z = a.z + (b.z - a.z) * t;
	out.yaw = lerpAngle(a.yaw, b.yaw, t);
	const ux = a.upX + (b.upX - a.upX) * t;
	const uy = a.upY + (b.upY - a.upY) * t;
	const uz = a.upZ + (b.upZ - a.upZ) * t;
	const ul = Math.hypot(ux, uy, uz) || 1;
	out.upX = ux / ul;
	out.upY = uy / ul;
	out.upZ = uz / ul;
	out.speed = Math.hypot(b.vx, b.vy, b.vz);
	out.steer = a.steer + (b.steer - a.steer) * t;
	out.drift = b.drift;
	out.driftLevel = b.driftLevel;
	out.boosting = b.boost > 0;
	out.air = b.air > 3;
	out.bump = b.bump;
	out.ghost = b.grace > 0;
	const hit = b.hit > 0 && a.hit > b.hit ? a.hit + (b.hit - a.hit) * t : b.hit;
	out.knock = Math.max(0, Math.min(1, (hit - HIT_SAFE_TICKS) / HIT_TICKS));
	out.slipping = b.slip !== 0;
	// Trick: one barrel roll about the direction of travel, render-only (the
	// sim's up vector is untouched, so the kart always lands upright).
	const tr =
		b.trick > 0 ? Math.min(1, (b.trick - 1 + t) / TRICK_ROLL_TICKS) : 0;
	out.trick = tr;
	if (tr > 0 && tr < 1) {
		const ang = tr * tr * (3 - 2 * tr) * TAU;
		// Axis: the heading projected onto the plane normal to up.
		let fx = Math.sin(out.yaw);
		let fy = 0;
		let fz = Math.cos(out.yaw);
		const d = fx * out.upX + fz * out.upZ;
		fx -= d * out.upX;
		fy -= d * out.upY;
		fz -= d * out.upZ;
		const fl = Math.hypot(fx, fy, fz) || 1;
		fx /= fl;
		fy /= fl;
		fz /= fl;
		// Rotating a vector perpendicular to the axis: u cos + (f x u) sin.
		const c = Math.cos(ang);
		const s = Math.sin(ang);
		const cx = fy * out.upZ - fz * out.upY;
		const cy = fz * out.upX - fx * out.upZ;
		const cz = fx * out.upY - fy * out.upX;
		out.upX = out.upX * c + cx * s;
		out.upY = out.upY * c + cy * s;
		out.upZ = out.upZ * c + cz * s;
	}
	return out;
}

export function emptyKartView(): KartView {
	return {
		id: 0,
		x: 0,
		y: 0,
		z: 0,
		yaw: 0,
		upX: 0,
		upY: 1,
		upZ: 0,
		speed: 0,
		steer: 0,
		drift: 0,
		driftLevel: 0,
		boosting: false,
		air: false,
		bump: 0,
		ghost: false,
		knock: 0,
		trick: 0,
		slipping: false,
	};
}
