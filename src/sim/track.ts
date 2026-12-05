// STUB (owned by the sim agent, to be replaced): a flat seeded loop.
import type { Track, TrackProjection, TrackSample } from "./types.ts";

export function generateTrack(seed: number): Track {
	const spacing = 1;
	const pts: [number, number][] = [];
	const n = 12;
	for (let i = 0; i < n; i++) {
		const a = (i / n) * Math.PI * 2;
		const r = 120 + 30 * Math.sin(a * 3 + seed);
		pts.push([Math.sin(a) * r, Math.cos(a) * r * 0.7]);
	}
	// Dense polyline via Catmull-Rom, then resample by arc length.
	const dense: [number, number][] = [];
	for (let i = 0; i < n; i++) {
		const p0 = pts[(i - 1 + n) % n] as [number, number];
		const p1 = pts[i] as [number, number];
		const p2 = pts[(i + 1) % n] as [number, number];
		const p3 = pts[(i + 2) % n] as [number, number];
		for (let k = 0; k < 64; k++) {
			const t = k / 64;
			const t2 = t * t;
			const t3 = t2 * t;
			const f = (a: number, b: number, c: number, d: number) =>
				0.5 *
				(2 * b +
					(-a + c) * t +
					(2 * a - 5 * b + 4 * c - d) * t2 +
					(-a + 3 * b - 3 * c + d) * t3);
			dense.push([
				f(p0[0], p1[0], p2[0], p3[0]),
				f(p0[1], p1[1], p2[1], p3[1]),
			]);
		}
	}
	let length = 0;
	const cum = [0];
	for (let i = 0; i < dense.length; i++) {
		const a = dense[i] as [number, number];
		const b = dense[(i + 1) % dense.length] as [number, number];
		length += Math.hypot(b[0] - a[0], b[1] - a[1]);
		cum.push(length);
	}
	const count = Math.floor(length / spacing);
	const position = new Float64Array(count * 3);
	const tangent = new Float64Array(count * 3);
	const normal = new Float64Array(count * 3);
	const right = new Float64Array(count * 3);
	const width = new Float64Array(count).fill(16);
	let j = 0;
	for (let i = 0; i < count; i++) {
		const s = (i * length) / count;
		while ((cum[j + 1] as number) < s) j++;
		const a = dense[j % dense.length] as [number, number];
		const b = dense[(j + 1) % dense.length] as [number, number];
		const t =
			(s - (cum[j] as number)) / ((cum[j + 1] as number) - (cum[j] as number));
		position[i * 3] = a[0] + (b[0] - a[0]) * t;
		position[i * 3 + 2] = a[1] + (b[1] - a[1]) * t;
	}
	for (let i = 0; i < count; i++) {
		const nx = (i + 1) % count;
		const pv = (i - 1 + count) % count;
		let tx = (position[nx * 3] as number) - (position[pv * 3] as number);
		let tz =
			(position[nx * 3 + 2] as number) - (position[pv * 3 + 2] as number);
		const l = Math.hypot(tx, tz);
		tx /= l;
		tz /= l;
		tangent[i * 3] = tx;
		tangent[i * 3 + 2] = tz;
		normal[i * 3 + 1] = 1;
		// right = tangent x up
		right[i * 3] = -tz;
		right[i * 3 + 2] = tx;
	}
	const realLength = (length / count) * count;
	return {
		seed,
		length: realLength,
		count,
		spacing: realLength / count,
		position,
		tangent,
		normal,
		right,
		width,
		gates: Array.from({ length: 12 }, (_, i) => (i * realLength) / 12),
		theme: { hue: (seed % 360) / 360, scenery: 0.5, name: `Loop ${seed}` },
	};
}

export function sampleTrack(
	track: Track,
	s: number,
	out: TrackSample,
): TrackSample {
	const L = track.length;
	const u = (((s % L) + L) % L) / track.spacing;
	const i0 = Math.floor(u) % track.count;
	const i1 = (i0 + 1) % track.count;
	const t = u - Math.floor(u);
	const v = (arr: Float64Array, k: number) =>
		(arr[i0 * 3 + k] as number) +
		((arr[i1 * 3 + k] as number) - (arr[i0 * 3 + k] as number)) * t;
	out.x = v(track.position, 0);
	out.y = v(track.position, 1);
	out.z = v(track.position, 2);
	out.tx = v(track.tangent, 0);
	out.ty = v(track.tangent, 1);
	out.tz = v(track.tangent, 2);
	out.nx = v(track.normal, 0);
	out.ny = v(track.normal, 1);
	out.nz = v(track.normal, 2);
	out.rx = v(track.right, 0);
	out.ry = v(track.right, 1);
	out.rz = v(track.right, 2);
	out.width =
		(track.width[i0] as number) +
		((track.width[i1] as number) - (track.width[i0] as number)) * t;
	return out;
}

export function projectToTrack(
	track: Track,
	x: number,
	y: number,
	z: number,
	hintS = -1,
): TrackProjection {
	let best = 0;
	let bestD = Number.POSITIVE_INFINITY;
	const scan = (i: number) => {
		const k = ((i % track.count) + track.count) % track.count;
		const dx = x - (track.position[k * 3] as number);
		const dz = z - (track.position[k * 3 + 2] as number);
		const d = dx * dx + dz * dz;
		if (d < bestD) {
			bestD = d;
			best = k;
		}
	};
	if (hintS >= 0) {
		const c = Math.round(hintS / track.spacing);
		for (let i = c - 40; i <= c + 40; i++) scan(i);
	} else {
		for (let i = 0; i < track.count; i++) scan(i);
	}
	const dx = x - (track.position[best * 3] as number);
	const dy = y - (track.position[best * 3 + 1] as number);
	const dz = z - (track.position[best * 3 + 2] as number);
	return {
		s: best * track.spacing,
		lateral:
			dx * (track.right[best * 3] as number) +
			dz * (track.right[best * 3 + 2] as number),
		height: dy,
	};
}
