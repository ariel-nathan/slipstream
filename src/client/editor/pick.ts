/**
 * Picking against the sim's own track (no GPU read-back): a ray against the
 * road surface sample by sample, against a level plane, and the road sample
 * nearest a corner of the plan.
 */
import type { Track } from "../../sim/index.ts";
import type { Ray } from "./orbit.ts";

export interface RoadHit {
	/** Sample index and arc length (m from the start line). */
	i: number;
	s: number;
	/** Metres right of the centreline. */
	lat: number;
	x: number;
	y: number;
	z: number;
}

/** Where `ray` meets the level plane at height y (null: it doesn't, ahead). */
export function hitLevel(
	ray: Ray,
	y: number,
): { x: number; y: number; z: number } | null {
	if (Math.abs(ray.dy) < 1e-6) return null;
	const t = (y - ray.oy) / ray.dy;
	if (t <= 0) return null;
	return { x: ray.ox + ray.dx * t, y, z: ray.oz + ray.dz * t };
}

/**
 * Where `ray` meets a vertical plane through (x, z) facing the ray (for
 * dragging something up and down): the height there.
 */
export function hitUpright(ray: Ray, x: number, z: number): number | null {
	const nx = ray.dx;
	const nz = ray.dz;
	const nl = Math.hypot(nx, nz);
	if (nl < 1e-4) return null;
	const den = (ray.dx * nx + ray.dz * nz) / nl;
	if (Math.abs(den) < 1e-6) return null;
	const t = ((x - ray.ox) * nx + (z - ray.oz) * nz) / nl / den;
	if (t <= 0) return null;
	return ray.oy + ray.dy * t;
}

/**
 * The nearest point where `ray` meets the road (each sample's surface patch:
 * a spacing long, the road wide plus `margin` either side).
 */
export function hitRoad(t: Track, ray: Ray, margin = 0): RoadHit | null {
	const P = t.position;
	const N = t.normal;
	const T = t.tangent;
	const R = t.right;
	let best: RoadHit | null = null;
	let bestT = Number.POSITIVE_INFINITY;
	const half = t.spacing * 0.55;
	for (let i = 0; i < t.count; i++) {
		const o = i * 3;
		const nx = N[o] as number;
		const ny = N[o + 1] as number;
		const nz = N[o + 2] as number;
		const den = ray.dx * nx + ray.dy * ny + ray.dz * nz;
		if (Math.abs(den) < 1e-6) continue;
		const px = P[o] as number;
		const py = P[o + 1] as number;
		const pz = P[o + 2] as number;
		const d =
			((px - ray.ox) * nx + (py - ray.oy) * ny + (pz - ray.oz) * nz) / den;
		if (d <= 0 || d >= bestT) continue;
		const hx = ray.ox + ray.dx * d - px;
		const hy = ray.oy + ray.dy * d - py;
		const hz = ray.oz + ray.dz * d - pz;
		const along =
			hx * (T[o] as number) +
			hy * (T[o + 1] as number) +
			hz * (T[o + 2] as number);
		if (Math.abs(along) > half) continue;
		const lat =
			hx * (R[o] as number) +
			hy * (R[o + 1] as number) +
			hz * (R[o + 2] as number);
		if (Math.abs(lat) > (t.width[i] as number) / 2 + margin) continue;
		bestT = d;
		best = {
			i,
			s: (((i * t.spacing + along) % t.length) + t.length) % t.length,
			lat,
			x: px + hx,
			y: py + hy,
			z: pz + hz,
		};
	}
	return best;
}

/** Road sample nearest (x, z) in plan. */
export function nearestSample(t: Track, x: number, z: number): number {
	const P = t.position;
	let best = 0;
	let bestD = Number.POSITIVE_INFINITY;
	for (let i = 0; i < t.count; i++) {
		const dx = x - (P[i * 3] as number);
		const dz = z - (P[i * 3 + 2] as number);
		const d = dx * dx + dz * dz;
		if (d < bestD) {
			bestD = d;
			best = i;
		}
	}
	return best;
}

/** Sample index at arc length s (wrapped). */
export function sampleAt(t: Track, s: number): number {
	const u = ((s % t.length) + t.length) % t.length;
	return Math.min(t.count - 1, Math.floor(u / t.spacing));
}

/** World point `lat` m right of the centreline at sample i, `up` m above the road. */
export function roadPoint(
	t: Track,
	i: number,
	lat: number,
	up = 0,
): [number, number, number] {
	const o = i * 3;
	return [
		(t.position[o] as number) +
			(t.right[o] as number) * lat +
			(t.normal[o] as number) * up,
		(t.position[o + 1] as number) +
			(t.right[o + 1] as number) * lat +
			(t.normal[o + 1] as number) * up,
		(t.position[o + 2] as number) +
			(t.right[o + 2] as number) * lat +
			(t.normal[o + 2] as number) * up,
	];
}
