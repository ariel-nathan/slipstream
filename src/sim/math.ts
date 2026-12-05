/**
 * Deterministic math for the sim. Only + - * / and Math.sqrt (IEEE-exact),
 * plus Math.floor/abs/min/max/imul, so every platform computes bit-identical
 * results. Never use Math.sin/cos/atan2/exp/pow/random in src/sim (view.ts,
 * which is render-only, is the one exception).
 */

export const PI = Math.PI;
export const TAU = 2 * Math.PI;
export const HALF_PI = Math.PI / 2;

/** Sine. Range-reduced to [-pi/2, pi/2], then a degree-15 Taylor polynomial (error < 1e-11). */
export function sin(x: number): number {
	let r = x - Math.floor(x / TAU + 0.5) * TAU;
	if (r > HALF_PI) r = PI - r;
	else if (r < -HALF_PI) r = -PI - r;
	const r2 = r * r;
	return (
		r *
		(1 +
			r2 *
				(-1 / 6 +
					r2 *
						(1 / 120 +
							r2 *
								(-1 / 5040 +
									r2 *
										(1 / 362880 +
											r2 *
												(-1 / 39916800 +
													r2 * (1 / 6227020800 - r2 / 1307674368000)))))))
	);
}

export function cos(x: number): number {
	return sin(x + HALF_PI);
}

const TAN_PI_12 = 0.2679491924311227;
const SQRT3 = 1.7320508075688772;

/** atan for |t| <= 1. */
function atanUnit(t: number): number {
	let neg = false;
	if (t < 0) {
		neg = true;
		t = -t;
	}
	let off = 0;
	if (t > TAN_PI_12) {
		// atan(t) = pi/6 + atan((t*sqrt3 - 1) / (sqrt3 + t))
		t = (t * SQRT3 - 1) / (SQRT3 + t);
		off = PI / 6;
	}
	const t2 = t * t;
	const r =
		t *
		(1 +
			t2 *
				(-1 / 3 +
					t2 *
						(1 / 5 +
							t2 *
								(-1 / 7 +
									t2 *
										(1 / 9 +
											t2 *
												(-1 / 11 +
													t2 * (1 / 13 + t2 * (-1 / 15 + t2 / 17))))))));
	return neg ? -(off + r) : off + r;
}

export function atan(t: number): number {
	if (t > 1) return HALF_PI - atanUnit(1 / t);
	if (t < -1) return -HALF_PI - atanUnit(1 / t);
	return atanUnit(t);
}

/** atan2 with the usual quadrant conventions; atan2(0, 0) = 0. */
export function atan2(y: number, x: number): number {
	if (x === 0) {
		if (y > 0) return HALF_PI;
		if (y < 0) return -HALF_PI;
		return 0;
	}
	const ax = Math.abs(x);
	const ay = Math.abs(y);
	let a: number;
	if (ay <= ax) a = atanUnit(ay / ax);
	else a = HALF_PI - atanUnit(ax / ay);
	if (x < 0) a = PI - a;
	return y < 0 ? -a : a;
}

/** Wrap an angle to (-pi, pi]. */
export function wrapAngle(a: number): number {
	if (a > PI || a <= -PI) a -= Math.floor((a + PI) / TAU) * TAU;
	if (a <= -PI) a += TAU;
	return a;
}

export function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : Math.min(v, hi);
}

/** Positive modulo: result in [0, m). */
export function mod(a: number, m: number): number {
	const r = a - Math.floor(a / m) * m;
	return r >= m ? r - m : r;
}

/** Smooth 0..1 step for t in [0,1] (clamped). */
export function smoothstep(t: number): number {
	const c = t < 0 ? 0 : Math.min(t, 1);
	return c * c * (3 - 2 * c);
}

/** mulberry32: small fast seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Integer hash of up to three integers (stateless), as an unsigned 32-bit int. */
export function hashInt(a: number, b = 0, c = 0): number {
	let h = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h ^ (b | 0), 0xc2b2ae35);
	h ^= h >>> 16;
	h = Math.imul(h ^ (c | 0) ^ 0x27d4eb2f, 0x165667b1);
	h ^= h >>> 15;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	return h >>> 0;
}

/** Stateless hash of (a, b, c) to a float in [0, 1). */
export function hash01(a: number, b = 0, c = 0): number {
	return hashInt(a, b, c) / 4294967296;
}

/** Smooth 1D value noise in [0, 1) over continuous t, keyed by (b, c). */
export function valueNoise(t: number, b: number, c: number): number {
	const i = Math.floor(t);
	const f = t - i;
	const u = f * f * (3 - 2 * f);
	const n0 = hash01(i, b, c);
	const n1 = hash01(i + 1, b, c);
	return n0 + (n1 - n0) * u;
}
