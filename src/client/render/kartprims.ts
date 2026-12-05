// Rounded primitives for the karts (render/kartgeo.ts): soft blobs, bevelled
// boxes, tapered limbs, lofted hulls and lathed tyres. Each returns a plain
// geometry with its normals set (smooth unless noted), ready for GeoBuilder
// with flat = false.
import * as THREE from "three/webgpu";

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();

/**
 * Smooth normals across every vertex sharing a position (seams and poles
 * included), area weighted. Returns a non-indexed geometry.
 */
export function smooth(src: THREE.BufferGeometry): THREE.BufferGeometry {
	const g = src.index ? src.toNonIndexed() : src;
	if (g !== src) src.dispose();
	const p = g.getAttribute("position");
	const key = (i: number) =>
		`${Math.round(p.getX(i) * 1e4)},${Math.round(p.getY(i) * 1e4)},${Math.round(p.getZ(i) * 1e4)}`;
	const acc = new Map<string, THREE.Vector3>();
	for (let t = 0; t + 2 < p.count; t += 3) {
		_a.fromBufferAttribute(p, t);
		_b.fromBufferAttribute(p, t + 1).sub(_a);
		_c.fromBufferAttribute(p, t + 2).sub(_a);
		_b.cross(_c);
		for (let k = 0; k < 3; k++) {
			const id = key(t + k);
			const n = acc.get(id);
			if (n) n.add(_b);
			else acc.set(id, _b.clone());
		}
	}
	const out = new Float32Array(p.count * 3);
	for (let i = 0; i < p.count; i++) {
		const n = acc.get(key(i));
		_v.copy(n ?? _v.set(0, 1, 0)).normalize();
		out.set([_v.x, _v.y, _v.z], i * 3);
	}
	g.setAttribute("normal", new THREE.Float32BufferAttribute(out, 3));
	return g;
}

/**
 * A soft blob: a sphere whose coordinates are raised to `e` (1 = ellipsoid,
 * below 1 squarer, like a pebble or a toy car body) with radii rx, ry, rz.
 * `deform` may move each point (taper, bulge) before normals are computed.
 */
export function blob(
	rx: number,
	ry: number,
	rz: number,
	e = 1,
	ws = 16,
	hs = 10,
	deform?: (p: THREE.Vector3) => void,
): THREE.BufferGeometry {
	const g = new THREE.SphereGeometry(1, ws, hs);
	const p = g.getAttribute("position");
	const f = (c: number) => Math.sign(c) * Math.abs(c) ** e;
	for (let i = 0; i < p.count; i++) {
		_v.fromBufferAttribute(p, i);
		_v.set(f(_v.x) * rx, f(_v.y) * ry, f(_v.z) * rz);
		deform?.(_v);
		p.setXYZ(i, _v.x, _v.y, _v.z);
	}
	return smooth(g);
}

/**
 * Box with rounded edges and corners of radius `r` (`k` segments per
 * rounded edge; 1 is a soft bevel). Flat faces stay flat.
 */
export function rbox(
	w: number,
	h: number,
	d: number,
	r: number,
	k = 1,
): THREE.BufferGeometry {
	const s = 2 * k + 1;
	const g = new THREE.BoxGeometry(2, 2, 2, s, s, s);
	const p = g.getAttribute("position");
	const n = g.getAttribute("normal");
	const half = [w / 2, h / 2, d / 2];
	const rr = Math.min(r, ...half.map((x) => x * 0.999));
	const inner: number[] = [0, 0, 0];
	const off: number[] = [0, 0, 0];
	for (let i = 0; i < p.count; i++) {
		for (let ax = 0; ax < 3; ax++) {
			const c = p.getComponent(i, ax);
			const idx = Math.round(((c + 1) / 2) * s);
			const hh = (half[ax] as number) - rr;
			let t = 0;
			if (idx <= k) t = -(k - idx) / k;
			else t = (idx - (s - k)) / k;
			if (idx > k && idx < s - k) t = 0;
			inner[ax] = idx <= k ? -hh : hh;
			off[ax] = Math.tan((t * Math.PI) / 4);
		}
		_v.set(off[0] as number, off[1] as number, off[2] as number).normalize();
		p.setXYZ(
			i,
			(inner[0] as number) + _v.x * rr,
			(inner[1] as number) + _v.y * rr,
			(inner[2] as number) + _v.z * rr,
		);
		n.setXYZ(i, _v.x, _v.y, _v.z);
	}
	return g;
}

/**
 * Tapered capsule from `a` (radius ra) to `b` (radius rb): limbs, tubes,
 * exhaust pipes. `seg` around, `cap` rings per rounded end.
 */
export function limb(
	a: THREE.Vector3Like,
	b: THREE.Vector3Like,
	ra: number,
	rb: number,
	seg = 8,
	cap = 3,
): THREE.BufferGeometry {
	const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
	const pts: THREE.Vector2[] = [];
	for (let i = 0; i <= cap; i++) {
		const t = (-Math.PI / 2) * (1 - i / cap);
		pts.push(new THREE.Vector2(Math.cos(t) * ra, Math.sin(t) * ra));
	}
	for (let i = 0; i <= cap; i++) {
		const t = (Math.PI / 2) * (i / cap);
		pts.push(new THREE.Vector2(Math.cos(t) * rb, len + Math.sin(t) * rb));
	}
	pts[0]?.setX(0);
	pts[pts.length - 1]?.setX(0);
	const g = smooth(new THREE.LatheGeometry(pts, seg));
	const dir = _v.set(b.x - a.x, b.y - a.y, b.z - a.z).normalize();
	const q = new THREE.Quaternion().setFromUnitVectors(
		new THREE.Vector3(0, 1, 0),
		dir,
	);
	g.applyMatrix4(
		new THREE.Matrix4().compose(
			new THREE.Vector3(a.x, a.y, a.z),
			q,
			new THREE.Vector3(1, 1, 1),
		),
	);
	return g;
}

/**
 * A hull lofted through cross-sections (each a closed loop of [x, y] points,
 * the same count in every section, counter-clockwise seen from +z) at
 * increasing z, with flat end caps. Faces point outward; normals are faceted
 * (pass flat = true) or smoothed with `smooth()`.
 */
export function loft(
	sections: { z: number; pts: [number, number][] }[],
): THREE.BufferGeometry {
	const pos: number[] = [];
	const push = (
		x0: number,
		y0: number,
		z0: number,
		x1: number,
		y1: number,
		z1: number,
		x2: number,
		y2: number,
		z2: number,
		out: THREE.Vector3,
	) => {
		_a.set(x1 - x0, y1 - y0, z1 - z0);
		_b.set(x2 - x0, y2 - y0, z2 - z0);
		_a.cross(_b);
		const cx = (x0 + x1 + x2) / 3 - out.x;
		const cy = (y0 + y1 + y2) / 3 - out.y;
		const cz = (z0 + z1 + z2) / 3 - out.z;
		if (_a.x * cx + _a.y * cy + _a.z * cz >= 0)
			pos.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
		else pos.push(x0, y0, z0, x2, y2, z2, x1, y1, z1);
	};
	const centre = (s: { z: number; pts: [number, number][] }) => {
		let x = 0;
		let y = 0;
		for (const [px, py] of s.pts) {
			x += px;
			y += py;
		}
		return new THREE.Vector3(x / s.pts.length, y / s.pts.length, s.z);
	};
	for (let si = 0; si + 1 < sections.length; si++) {
		const s0 = sections[si] as { z: number; pts: [number, number][] };
		const s1 = sections[si + 1] as { z: number; pts: [number, number][] };
		const mid = centre(s0).add(centre(s1)).multiplyScalar(0.5);
		const n = s0.pts.length;
		for (let i = 0; i < n; i++) {
			const [ax, ay] = s0.pts[i] as [number, number];
			const [bx, by] = s0.pts[(i + 1) % n] as [number, number];
			const [cx, cy] = s1.pts[(i + 1) % n] as [number, number];
			const [dx, dy] = s1.pts[i] as [number, number];
			push(ax, ay, s0.z, bx, by, s0.z, cx, cy, s1.z, mid);
			push(ax, ay, s0.z, cx, cy, s1.z, dx, dy, s1.z, mid);
		}
	}
	for (const [s, dz] of [
		[sections[0], -1],
		[sections[sections.length - 1], 1],
	] as const) {
		if (!s) continue;
		const c = centre(s);
		const out = c.clone().setZ(c.z - dz);
		const n = s.pts.length;
		for (let i = 0; i < n; i++) {
			const [ax, ay] = s.pts[i] as [number, number];
			const [bx, by] = s.pts[(i + 1) % n] as [number, number];
			push(c.x, c.y, s.z, ax, ay, s.z, bx, by, s.z, out);
		}
	}
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	g.computeVertexNormals();
	return g;
}

/** A closed loop of `n` points around a rounded rectangle (half sizes, corner radius). */
export function roundRect(
	hw: number,
	hh: number,
	r: number,
	n = 4,
	cx = 0,
	cy = 0,
): [number, number][] {
	const out: [number, number][] = [];
	const rr = Math.min(r, hw, hh);
	const corners: [number, number, number][] = [
		[hw - rr, hh - rr, 0],
		[-(hw - rr), hh - rr, Math.PI / 2],
		[-(hw - rr), -(hh - rr), Math.PI],
		[hw - rr, -(hh - rr), (3 * Math.PI) / 2],
	];
	for (const [x, y, a0] of corners)
		for (let i = 0; i < n; i++) {
			const a = a0 + ((Math.PI / 2) * i) / (n - 1);
			out.push([cx + x + Math.cos(a) * rr, cy + y + Math.sin(a) * rr]);
		}
	return out;
}

/**
 * Surface of revolution about the x axis (wheels): `profile` is [radius, x]
 * pairs from the inner rim round to the other side. Smooth normals.
 */
export function wheelLathe(
	profile: [number, number][],
	seg: number,
): THREE.BufferGeometry {
	const g = new THREE.LatheGeometry(
		profile.map(([r, x]) => new THREE.Vector2(r, x)),
		seg,
	);
	// Lathe axis is +y; turn it onto +x.
	g.applyMatrix4(new THREE.Matrix4().makeRotationZ(-Math.PI / 2));
	return smooth(g);
}
