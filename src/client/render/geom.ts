// Tiny mesh builder: merges primitives into one non-indexed geometry whose UVs
// point into the palette, so a whole model is one material and one draw call.
import * as THREE from "three/webgpu";
import { type ColorName, palUV } from "./palette.ts";

/** 0 = palette colour, 1 = primary paint (per-instance), 2 = secondary paint. */
export type Paint = 0 | 1 | 2;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();
const _n = new THREE.Matrix3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

/** Translation, Euler rotation (XYZ) and scale into a matrix (reused). */
export function mat(
	x = 0,
	y = 0,
	z = 0,
	rx = 0,
	ry = 0,
	rz = 0,
	sx = 1,
	sy = sx,
	sz = sx,
): THREE.Matrix4 {
	_e.set(rx, ry, rz);
	_q.setFromEuler(_e);
	_v.set(x, y, z);
	_s.set(sx, sy, sz);
	return _m.compose(_v, _q, _s);
}

export class GeoBuilder {
	pos: number[] = [];
	nrm: number[] = [];
	uv: number[] = [];

	/** Append a primitive. flat = faceted normals (low-poly look). */
	add(
		src: THREE.BufferGeometry,
		m: THREE.Matrix4,
		color: ColorName,
		opts: {
			flat?: boolean;
			paint?: Paint;
			colorOffset?: number;
			/** Whole-texture offset on U (kart paint channels, see karts.ts). */
			channel?: number;
		} = {},
	): this {
		const flat = opts.flat ?? true;
		const g = src.index ? src.toNonIndexed() : src.clone();
		g.applyMatrix4(m);
		if (flat) g.computeVertexNormals();
		const p = g.getAttribute("position");
		const n = g.getAttribute("normal");
		const [u, v] = palUV(color, opts.colorOffset ?? 0);
		const pu = u + (opts.paint === 1 ? 1 : 0) + (opts.channel ?? 0);
		const pv = v + (opts.paint === 2 ? 1 : 0);
		for (let i = 0; i < p.count; i++) {
			this.pos.push(p.getX(i), p.getY(i), p.getZ(i));
			this.nrm.push(n.getX(i), n.getY(i), n.getZ(i));
			this.uv.push(pu, pv);
		}
		g.dispose();
		src.dispose();
		return this;
	}

	/** One flat triangle (counter-clockwise = front). */
	tri(
		a: THREE.Vector3Like,
		b: THREE.Vector3Like,
		c: THREE.Vector3Like,
		color: ColorName,
		paint: Paint = 0,
	): this {
		_a.copy(a);
		_b.copy(b);
		_c.copy(c);
		const nx = _b.sub(_a);
		const ny = _c.sub(_a);
		const n = nx.cross(ny).normalize();
		const [u, v] = palUV(color);
		const pu = u + (paint === 1 ? 1 : 0);
		const pv = v + (paint === 2 ? 1 : 0);
		for (const p of [a, b, c]) {
			this.pos.push(p.x, p.y, p.z);
			this.nrm.push(n.x, n.y, n.z);
			this.uv.push(pu, pv);
		}
		return this;
	}

	quad(
		a: THREE.Vector3Like,
		b: THREE.Vector3Like,
		c: THREE.Vector3Like,
		d: THREE.Vector3Like,
		color: ColorName,
	): this {
		this.tri(a, b, c, color);
		this.tri(a, c, d, color);
		return this;
	}

	/** Quad whose front face points along `facing` (winding fixed up for you). */
	quadFacing(
		a: THREE.Vector3,
		b: THREE.Vector3,
		c: THREE.Vector3,
		d: THREE.Vector3,
		color: ColorName,
		facing: THREE.Vector3Like,
	): this {
		_a.copy(b).sub(a);
		_b.copy(c).sub(a);
		_a.cross(_b);
		if (_a.x * facing.x + _a.y * facing.y + _a.z * facing.z >= 0)
			return this.quad(a, b, c, d, color);
		return this.quad(a, d, c, b, color);
	}

	get vertexCount(): number {
		return this.pos.length / 3;
	}

	build(): THREE.BufferGeometry {
		const g = new THREE.BufferGeometry();
		g.setAttribute(
			"position",
			new THREE.Float32BufferAttribute(new Float32Array(this.pos), 3),
		);
		g.setAttribute(
			"normal",
			new THREE.Float32BufferAttribute(new Float32Array(this.nrm), 3),
		);
		g.setAttribute(
			"uv",
			new THREE.Float32BufferAttribute(new Float32Array(this.uv), 2),
		);
		g.computeBoundingSphere();
		g.computeBoundingBox();
		return g;
	}
}

/** Normal matrix helper for code that transforms normals by hand. */
export function normalMatrix(m: THREE.Matrix4): THREE.Matrix3 {
	return _n.getNormalMatrix(m);
}
