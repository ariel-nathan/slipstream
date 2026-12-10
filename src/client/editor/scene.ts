/**
 * What the editor draws into the 3D world (one group the renderer adds to its
 * scene): handles and gizmos (unlit, solid, a constant size on screen, so the
 * ink pass outlines them like everything else), and soft, edgeless glows laid
 * on the road: problems in red, the selected corner's stretch, a ghost of the
 * road being reshaped, snap guides. The glows add nothing to the normals, so
 * the ink pass never outlines them (see render/post.ts).
 */
import {
	attribute,
	clamp,
	dot,
	float,
	mrt,
	smoothstep,
	uniform,
	uv,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import type { Track } from "../../sim/index.ts";

export type Shape = "ball" | "cone" | "diamond";

/** One handle or gizmo: where, how big on screen (CSS px), what colour. */
export interface Marker {
	shape: Shape;
	x: number;
	y: number;
	z: number;
	/** Radius in CSS px (kept on screen whatever the distance). */
	px: number;
	color: number;
	/** 0..1 glow (blooms on Medium and High). */
	glow?: number;
	/** Flattened (width grips): vertical scale factor. */
	squash?: number;
	/** A thin stem down to this height (null: none). */
	stem?: number | null;
}

/** A soft spot on the ground or road. */
export interface Spot {
	x: number;
	y: number;
	z: number;
	/** Radius (m). */
	r: number;
	color: number;
	alpha: number;
}

/** A thin straight line between two points (control polygon, guides). */
export interface Beam {
	ax: number;
	ay: number;
	az: number;
	bx: number;
	by: number;
	bz: number;
	/** Thickness in CSS px. */
	px: number;
	color: number;
	alpha: number;
}

/** A soft band along the road from sample `from` to `to` (wrapping). */
export interface Band {
	from: number;
	to: number;
	color: number;
	alpha: number;
	/** Metres the band fades in and out over at its ends. */
	fade: number;
	/** How far past the road edges it reaches (m), negative: inside. */
	over: number;
}

const CAP = { ball: 96, cone: 4, diamond: 40, stem: 128, beam: 128, spot: 128 };

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

interface Pool {
	mesh: THREE.InstancedMesh;
	lcol: THREE.InstancedBufferAttribute;
	n: number;
}

function pool(
	geo: THREE.BufferGeometry,
	mat: THREE.Material,
	cap: number,
	name: string,
): Pool {
	const lcol = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
	lcol.setUsage(THREE.DynamicDrawUsage);
	geo.setAttribute("lcol", lcol);
	const mesh = new THREE.InstancedMesh(geo, mat, cap);
	mesh.name = name;
	mesh.frustumCulled = false;
	mesh.castShadow = false;
	mesh.receiveShadow = false;
	mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
	for (let i = 0; i < cap; i++) mesh.setMatrixAt(i, HIDE);
	return { mesh, lcol, n: 0 };
}

function begin(p: Pool): void {
	p.n = 0;
}

function put(p: Pool, m: THREE.Matrix4, color: number, w: number): void {
	if (p.n >= p.mesh.count) return;
	p.mesh.setMatrixAt(p.n, m);
	_c.setHex(color);
	p.lcol.setXYZW(p.n, _c.r, _c.g, _c.b, w);
	p.n++;
}

function end(p: Pool): void {
	for (let i = p.n; i < p.mesh.count; i++) p.mesh.setMatrixAt(i, HIDE);
	p.mesh.instanceMatrix.needsUpdate = true;
	p.lcol.needsUpdate = true;
}

/** Unlit, opaque, colour per instance; w adds glow. */
function solidMaterial(): THREE.MeshBasicNodeMaterial {
	const m = new THREE.MeshBasicNodeMaterial({ fog: false });
	m.name = "editor-solid";
	const c = attribute("lcol", "vec4");
	m.colorNode = vec4(c.rgb, 1);
	m.mrtNode = mrt({ emissive: vec4(c.rgb.mul(c.w), 1) });
	return m;
}

/** Transparent, no depth write, nothing into the normals (no ink line). */
function softBase(name: string): THREE.MeshBasicNodeMaterial {
	const m = new THREE.MeshBasicNodeMaterial({
		transparent: true,
		depthWrite: false,
		fog: false,
		side: THREE.DoubleSide,
	});
	m.name = name;
	return m;
}

export class EditorScene {
	readonly group = new THREE.Group();
	/** 0.75..1 breathing of the problem glow (1 = steady, for calm mode). */
	readonly pulse = uniform(1);
	private readonly balls: Pool;
	private readonly cones: Pool;
	private readonly diamonds: Pool;
	private readonly stems: Pool;
	private readonly beams: Pool;
	private readonly spots: Pool;
	private readonly bands: THREE.Mesh;
	private readonly ghost: THREE.Mesh;
	private readonly materials: THREE.Material[];

	constructor() {
		this.group.name = "editor";
		const solid = solidMaterial();

		const beam = softBase("editor-beam");
		{
			const c = attribute("lcol", "vec4");
			beam.colorNode = vec4(c.rgb, c.w);
			beam.mrtNode = mrt({
				normal: vec4(0, 0, 0, 0),
				emissive: vec4(c.rgb.mul(0.25), c.w),
			});
		}

		const spot = softBase("editor-spot");
		{
			const c = attribute("lcol", "vec4");
			const p = uv().mul(2).sub(1);
			// (1 - r^2)^2: full in the middle, zero with zero slope at the rim.
			const f = clamp(float(1).sub(dot(p, p)), 0, 1);
			const a = f.mul(f).mul(c.w);
			spot.colorNode = vec4(c.rgb, a);
			spot.mrtNode = mrt({
				normal: vec4(0, 0, 0, 0),
				emissive: vec4(c.rgb.mul(0.4), a),
			});
		}

		// Road bands: soft across (u) with a flat core; per-vertex colour and
		// alpha (the ends fade in the geometry). Problems breathe gently.
		const band = softBase("editor-band");
		{
			const c = attribute("gcol", "vec4");
			const u = uv().x;
			const across = smoothstep(0, 0.32, u).mul(smoothstep(1, 0.68, u));
			const breathe = uv().y.mul(this.pulse.sub(1)).add(1);
			const a = c.w.mul(across).mul(breathe);
			band.colorNode = vec4(c.rgb, a);
			band.mrtNode = mrt({
				normal: vec4(0, 0, 0, 0),
				emissive: vec4(c.rgb.mul(0.35), a),
			});
		}
		this.materials = [solid, beam, spot, band];

		const sphere = new THREE.SphereGeometry(1, 18, 12);
		this.balls = pool(sphere, solid, CAP.ball, "editor-balls");
		const cone = new THREE.ConeGeometry(1, 2, 16);
		this.cones = pool(cone, solid, CAP.cone, "editor-cones");
		const octa = new THREE.OctahedronGeometry(1, 0);
		this.diamonds = pool(octa, solid, CAP.diamond, "editor-diamonds");
		const stem = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
		stem.translate(0, 0.5, 0);
		this.stems = pool(stem, solid, CAP.stem, "editor-stems");
		const rod = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
		rod.translate(0, 0.5, 0);
		this.beams = pool(rod, beam, CAP.beam, "editor-beams");
		const disc = new THREE.CircleGeometry(1, 28);
		disc.rotateX(-Math.PI / 2);
		this.spots = pool(disc, spot, CAP.spot, "editor-spots");

		this.bands = new THREE.Mesh(new THREE.BufferGeometry(), band);
		this.bands.name = "editor-bands";
		this.bands.frustumCulled = false;
		this.bands.renderOrder = 2;
		this.ghost = new THREE.Mesh(new THREE.BufferGeometry(), band);
		this.ghost.name = "editor-ghost";
		this.ghost.frustumCulled = false;
		this.ghost.renderOrder = 1;
		this.ghost.visible = false;

		this.spots.mesh.renderOrder = 3;
		this.beams.mesh.renderOrder = 4;
		this.group.add(
			this.bands,
			this.ghost,
			this.spots.mesh,
			this.beams.mesh,
			this.stems.mesh,
			this.balls.mesh,
			this.cones.mesh,
			this.diamonds.mesh,
		);
	}

	/**
	 * Handles, stems, guides and spots for this frame. `eye` and `pxToM`
	 * (metres per CSS px at 1 m away) keep their size constant on screen.
	 */
	draw(
		markers: readonly Marker[],
		beams: readonly Beam[],
		spots: readonly Spot[],
		eye: readonly [number, number, number],
		pxToM: number,
	): void {
		for (const p of [this.balls, this.cones, this.diamonds, this.stems])
			begin(p);
		begin(this.beams);
		begin(this.spots);
		const [ex, ey, ez] = eye;
		const scaleAt = (x: number, y: number, z: number, px: number) =>
			Math.hypot(x - ex, y - ey, z - ez) * pxToM * px;
		for (const k of markers) {
			const r = scaleAt(k.x, k.y, k.z, k.px);
			const target =
				k.shape === "ball"
					? this.balls
					: k.shape === "cone"
						? this.cones
						: this.diamonds;
			_p.set(k.x, k.y, k.z);
			_s.set(r, r * (k.squash ?? 1), r);
			_q.identity();
			_m.compose(_p, _q, _s);
			put(target, _m, k.color, k.glow ?? 0);
			if (k.stem !== undefined && k.stem !== null && k.stem < k.y - r) {
				const w = scaleAt(k.x, k.y, k.z, 1.1);
				_p.set(k.x, k.stem, k.z);
				_s.set(w, k.y - r - k.stem, w);
				_m.compose(_p, _q, _s);
				put(this.stems, _m, k.color, 0);
			}
		}
		for (const b of beams) {
			_d.set(b.bx - b.ax, b.by - b.ay, b.bz - b.az);
			const len = _d.length();
			if (len < 0.01) continue;
			_d.multiplyScalar(1 / len);
			_q.setFromUnitVectors(_up, _d);
			const w = scaleAt(
				(b.ax + b.bx) / 2,
				(b.ay + b.by) / 2,
				(b.az + b.bz) / 2,
				b.px,
			);
			_p.set(b.ax, b.ay, b.az);
			_s.set(w, len, w);
			_m.compose(_p, _q, _s);
			put(this.beams, _m, b.color, b.alpha);
		}
		_q.identity();
		for (const s of spots) {
			_p.set(s.x, s.y, s.z);
			_s.set(s.r, 1, s.r);
			_m.compose(_p, _q, _s);
			put(this.spots, _m, s.color, s.alpha);
		}
		for (const p of [
			this.balls,
			this.cones,
			this.diamonds,
			this.stems,
			this.beams,
			this.spots,
		])
			end(p);
	}

	/** Soft bands on the road of `t` (problems, the selected stretch). */
	setBands(t: Track | null, bands: readonly Band[], lift: number): void {
		if (!t || bands.length === 0) {
			this.bands.visible = false;
			return;
		}
		const b = new RibbonBuilder();
		for (const band of bands) b.band(t, band, lift);
		swap(this.bands, b.geometry());
		this.bands.visible = true;
	}

	/** The road being reshaped, before the world catches up (null: hide). */
	setGhost(t: Track | null, lift: number): void {
		if (!t) {
			this.ghost.visible = false;
			return;
		}
		const b = new RibbonBuilder();
		b.band(
			t,
			{
				from: 0,
				to: t.count - 1,
				color: 0xe8f6ff,
				alpha: 0.42,
				fade: 0,
				over: 0.6,
			},
			lift,
			true,
		);
		swap(this.ghost, b.geometry());
		this.ghost.visible = true;
	}

	dispose(): void {
		for (const p of [
			this.balls,
			this.cones,
			this.diamonds,
			this.stems,
			this.beams,
			this.spots,
		]) {
			p.mesh.geometry.dispose();
			p.mesh.dispose();
		}
		this.bands.geometry.dispose();
		this.ghost.geometry.dispose();
		for (const m of this.materials) m.dispose();
	}
}

/** Strips along the road: position, uv (u across, v: 1 = breathes), gcol. */
class RibbonBuilder {
	private pos: number[] = [];
	private uvs: number[] = [];
	private col: number[] = [];
	private idx: number[] = [];

	band(t: Track, band: Band, lift: number, whole = false): void {
		const n = t.count;
		const span = whole ? n : ((band.to - band.from + n) % n) + 1;
		const step = span > 400 ? 2 : 1;
		_c.setHex(band.color);
		const breathe = band.color === PROBLEM ? 1 : 0;
		const fadeN = Math.max(1, band.fade / t.spacing);
		const base = this.pos.length / 3;
		let rows = 0;
		for (let k = 0; k <= span; k += step) {
			const kk = Math.min(k, span);
			const i = (band.from + kk) % n;
			const o = i * 3;
			const half = (t.width[i] as number) / 2 + band.over;
			const ux = (t.normal[o] as number) * lift;
			const uy = (t.normal[o + 1] as number) * lift;
			const uz = (t.normal[o + 2] as number) * lift;
			const px = (t.position[o] as number) + ux;
			const py = (t.position[o + 1] as number) + uy;
			const pz = (t.position[o + 2] as number) + uz;
			const rx = t.right[o] as number;
			const ry = t.right[o + 1] as number;
			const rz = t.right[o + 2] as number;
			const end = whole ? 1 : Math.min(1, kk / fadeN, (span - kk) / fadeN);
			const a = band.alpha * end * end * (3 - 2 * end);
			this.pos.push(
				px - rx * half,
				py - ry * half,
				pz - rz * half,
				px + rx * half,
				py + ry * half,
				pz + rz * half,
			);
			this.uvs.push(0, breathe, 1, breathe);
			this.col.push(_c.r, _c.g, _c.b, a, _c.r, _c.g, _c.b, a);
			rows++;
			if (kk === span) break;
		}
		for (let r = 0; r + 1 < rows; r++) {
			const a = base + r * 2;
			this.idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
		}
	}

	geometry(): THREE.BufferGeometry {
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
		g.setAttribute("uv", new THREE.Float32BufferAttribute(this.uvs, 2));
		g.setAttribute("gcol", new THREE.Float32BufferAttribute(this.col, 4));
		g.setIndex(this.idx);
		return g;
	}
}

/** Give `mesh` new geometry (freeing the old buffers). */
function swap(mesh: THREE.Mesh, g: THREE.BufferGeometry): void {
	const old = mesh.geometry;
	mesh.geometry = g;
	old.dispose();
}

/** The problem colour (its bands breathe). */
export const PROBLEM = 0xff4d6a;
