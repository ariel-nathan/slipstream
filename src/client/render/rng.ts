/** Small deterministic helpers (render side only; the sim has its own). */

/** mulberry32: fast seeded PRNG returning [0, 1). */
export function rng(seed: number): () => number {
	let a = (seed | 0) ^ 0x9e3779b9;
	return () => {
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Integer hash of two ints to [0, 1). */
export function hash2(x: number, y: number, seed: number): number {
	let h = (x | 0) * 374761393 + (y | 0) * 668265263 + (seed | 0) * 2147483647;
	h = (h ^ (h >>> 13)) * 1274126177;
	h ^= h >>> 16;
	return (h >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** 2D value noise in [0, 1). */
export function valueNoise(x: number, y: number, seed: number): number {
	const xi = Math.floor(x);
	const yi = Math.floor(y);
	const xf = smooth(x - xi);
	const yf = smooth(y - yi);
	const a = hash2(xi, yi, seed);
	const b = hash2(xi + 1, yi, seed);
	const c = hash2(xi, yi + 1, seed);
	const d = hash2(xi + 1, yi + 1, seed);
	return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
}

/** Fractal value noise in roughly [0, 1). */
export function fbm(x: number, y: number, seed: number, octaves = 4): number {
	let sum = 0;
	let amp = 0.5;
	let norm = 0;
	let f = 1;
	for (let o = 0; o < octaves; o++) {
		sum += valueNoise(x * f, y * f, seed + o * 1013) * amp;
		norm += amp;
		amp *= 0.5;
		f *= 2.03;
	}
	return sum / norm;
}

export const clamp = (v: number, lo: number, hi: number) =>
	v < lo ? lo : Math.min(v, hi);

export const smoothstep = (a: number, b: number, v: number) => {
	const t = clamp((v - a) / (b - a), 0, 1);
	return t * t * (3 - 2 * t);
};

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Frame-rate independent exponential smoothing factor. */
export const damp = (rate: number, dt: number) => 1 - Math.exp(-rate * dt);
