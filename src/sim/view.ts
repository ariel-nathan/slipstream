import { TRICK_SPIN_TICKS } from "./features.ts";
import { HIT_SAFE_TICKS, HIT_TICKS } from "./items.ts";
import type { KartState, KartView } from "./types.ts";

const TAU = Math.PI * 2;

/**
 * An angle difference wrapped to about (-pi, pi] with %, for render-side
 * blending only (the sim wraps with math.ts wrapAngle).
 */
export function wrapViewAngle(d: number): number {
	d %= TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return d;
}

/** Blend angles a -> b the short way round (render-side, see wrapViewAngle). */
export function lerpAngle(a: number, b: number, t: number): number {
	return a + wrapViewAngle(b - a) * t;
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
	// Air trick: a flat spin, render-only (KartView.spin). Spin ticks are
	// interpolated; none once the kart is down.
	out.spin =
		b.trick === 0
			? 0
			: ((a.trick + (b.trick - a.trick) * t) / TRICK_SPIN_TICKS) * TAU;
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
		spin: 0,
		slipping: false,
	};
}
