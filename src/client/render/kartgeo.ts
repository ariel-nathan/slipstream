// Kart geometry with every cosmetic variant baked in. Each vertex carries a
// gate ("ksel" weights + "kopt" target/bit): the kart material collapses the
// vertices whose gate doesn't match the instance's looks (the same trick the
// foliage uses for its shape variants), so all 12 karts, whatever their body,
// helmet, decal, driver, number or wheels, stay one draw call each for bodies
// and wheels.
//
// Paint channels (U offset, read by the kart material): 0 palette colour,
// 1 primary paint, 2 accent, 3 helmet, 4 visor. Palette "paint" is white, so
// a channel on it shows the paint itself; darker texels shade it.
import * as THREE from "three/webgpu";
import type { Looks } from "../../net/looks.ts";
import { GeoBuilder, mat } from "./geom.ts";
import type { ColorName } from "./palette.ts";

export const REAR_R = 0.27;
export const FRONT_R = 0.23;
export const WHEELS: [number, number, number, number, boolean][] = [
	// x (left +), y (axle height), z (forward +), radius, front?
	[0.6, REAR_R, -0.62, REAR_R, false],
	[-0.6, REAR_R, -0.62, REAR_R, false],
	[0.56, FRONT_R, 0.66, FRONT_R, true],
	[-0.56, FRONT_R, 0.66, FRONT_R, true],
];
/** Tyre widths (the unit wheel is scaled to these along x). */
export const FRONT_W = 0.24;
export const REAR_W = 0.3;
/**
 * Render-only pose limits (radians / metres): front wheels steer, the body
 * leans into turns, pitches on boost / in the air and bobs, all relative to
 * the wheels. Body parts near a wheel must clear it across all of these.
 */
export const STEER_MAX = 0.42;
export const LEAN_MAX = 0.09;
export const PITCH_BOOST = -0.06;
export const PITCH_AIR = 0.05;
export const BOB = 0.012;

type Ch = 0 | 1 | 2 | 3 | 4;
const P: Ch = 1;
const A: Ch = 2;
const H: Ch = 3;
const V: Ch = 4;

/** Per-body effect anchors (kart space): exhaust exits and trail points. */
export interface BodyFx {
	exhaust: [number, number, number][];
	/** Flames leave the exhausts along this direction (kart space). */
	flameDir: [number, number, number];
	trail: [number, number, number][];
}

export const BODY_FX: BodyFx[] = [
	{
		exhaust: [
			[0.12, 0.46, -1.17],
			[-0.2, 0.46, -1.17],
		],
		flameDir: [0, 0, -1],
		trail: [
			[0.55, 0.86, -1.05],
			[-0.55, 0.86, -1.05],
		],
	},
	{
		exhaust: [[0, 0.42, -1.12]],
		flameDir: [0, 0, -1],
		trail: [
			[0.62, 0.42, -0.9],
			[-0.62, 0.42, -0.9],
		],
	},
	{
		exhaust: [
			[0.16, 0.36, -1.2],
			[-0.16, 0.36, -1.2],
		],
		flameDir: [0, 0, -1],
		trail: [
			[0.62, 1.12, -1.02],
			[-0.62, 1.12, -1.02],
		],
	},
	{
		exhaust: [
			[0.2, 1.0, -0.86],
			[-0.2, 1.0, -0.86],
		],
		flameDir: [0, 0.6, -0.8],
		trail: [
			[0.32, 1.34, -0.52],
			[-0.32, 1.34, -0.52],
		],
	},
];

interface Slot {
	name: string;
	range: number;
}

/** GeoBuilder that also records each vertex's gate. */
class Gated {
	readonly b = new GeoBuilder();
	private gates: number[] = [];
	private cur = [0, 0, 0, 0, 0, 0];
	constructor(private readonly slots: readonly Slot[]) {}

	/** Following parts show only when every slot in `cond` matches (and bit `bit` of the number mask is set). */
	set(cond: Record<string, number> = {}, bit = -1): this {
		let w = 1;
		let target = 0;
		const sel = [0, 0, 0, 0];
		this.slots.forEach((s, i) => {
			const v = cond[s.name];
			if (v === undefined) return;
			sel[i] = w;
			target += w * v;
			w *= s.range;
		});
		this.cur = [...sel, target, bit >= 0 ? 2 ** bit : 0];
		return this;
	}

	add(
		geo: THREE.BufferGeometry,
		m: THREE.Matrix4,
		color: ColorName,
		ch: Ch = 0,
		flat = true,
	): this {
		this.b.add(geo, m, color, { channel: ch, flat });
		while (this.gates.length / 6 < this.b.vertexCount)
			this.gates.push(...this.cur);
		return this;
	}

	build(): THREE.BufferGeometry {
		const g = this.b.build();
		const ib = new THREE.InterleavedBuffer(new Float32Array(this.gates), 6);
		g.setAttribute("ksel", new THREE.InterleavedBufferAttribute(ib, 4, 0));
		g.setAttribute("kopt", new THREE.InterleavedBufferAttribute(ib, 2, 4));
		return g;
	}
}

const BODY_SLOTS: Slot[] = [
	{ name: "body", range: 4 },
	{ name: "helmet", range: 4 },
	{ name: "decal", range: 4 },
	{ name: "driver", range: 3 },
];
const WHEEL_SLOTS: Slot[] = [{ name: "wheel", range: 4 }];

/** A fresh matrix: `parent` then the local transform. */
function sub(
	parent: THREE.Matrix4,
	x = 0,
	y = 0,
	z = 0,
	rx = 0,
	ry = 0,
	rz = 0,
): THREE.Matrix4 {
	return new THREE.Matrix4().copy(parent).multiply(mat(x, y, z, rx, ry, rz));
}
const frame = (x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) =>
	new THREE.Matrix4().copy(mat(x, y, z, rx, ry, rz));
const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
const cyl = (r0: number, r1: number, h: number, seg = 6) =>
	new THREE.CylinderGeometry(r0, r1, h, seg);

/** Seven-segment bits (a b c d e f g) per digit. */
const SEGMENTS = [63, 6, 91, 79, 102, 109, 125, 7, 127, 111];
/** Number mask bits: 0-6 tens, 7-13 ones, 14-20 single centred digit, 21 plate. */
export function numberMask(n: number): number {
	if (n <= 0) return 0;
	const plate = 1 << 21;
	if (n < 10) return plate | ((SEGMENTS[n] ?? 0) << 14);
	return (
		plate |
		(SEGMENTS[Math.floor(n / 10) % 10] ?? 0) |
		((SEGMENTS[n % 10] ?? 0) << 7)
	);
}

/**
 * A number plate (white, local +z out of the surface, +x the reading
 * direction) with all its digit segments, each gated on its mask bit.
 */
function plate(g: Gated, body: number, f: THREE.Matrix4, w: number, h: number) {
	g.set({ body }, 21);
	g.add(box(w, h, 0.012), f, "white");
	const dh = h * 0.68;
	const dw = dh * 0.56;
	const t = dh * 0.15;
	const z = 0.0075;
	const digit = (cx: number, base: number) => {
		const segs: [number, number, number, number][] = [
			[cx, dh / 2 - t / 2, dw, t], // a
			[cx + dw / 2 - t / 2, dh / 4, t, dh / 2], // b
			[cx + dw / 2 - t / 2, -dh / 4, t, dh / 2], // c
			[cx, -dh / 2 + t / 2, dw, t], // d
			[cx - dw / 2 + t / 2, -dh / 4, t, dh / 2], // e
			[cx - dw / 2 + t / 2, dh / 4, t, dh / 2], // f
			[cx, 0, dw, t], // g
		];
		segs.forEach(([x, y, sw, sh], i) => {
			g.set({ body }, base + i);
			g.add(new THREE.PlaneGeometry(sw, sh), sub(f, x, y, z), "ink");
		});
	};
	const gap = dw * 0.62;
	digit(-gap, 0);
	digit(gap, 7);
	digit(0, 14);
	g.set();
}

/** Where decals go on a body: a frame (+y out of the surface) and its size. */
type Surface = [THREE.Matrix4, number, number];

/** Decal marks (accent) on a surface: 1 stripes, 2 slashes, 3 chevrons. */
function decals(g: Gated, body: number, surfaces: Surface[]) {
	const y = 0.008;
	const mark = (
		f: THREE.Matrix4,
		x: number,
		z: number,
		w: number,
		l: number,
		ry = 0,
	) => g.add(box(w, 0.012, l), sub(f, x, y, z, 0, ry), "paint", A);
	for (const [f, w, l] of surfaces) {
		g.set({ body, decal: 1 });
		for (const s of [-1, 1]) mark(f, s * w * 0.17, 0, w * 0.13, l * 0.96);
		const m = Math.min(w, l);
		g.set({ body, decal: 2 });
		for (const k of [-1, 0, 1])
			mark(f, 0, k * l * 0.24, m * 0.18, Math.min(w * 0.75, l * 0.5), 0.9);
		g.set({ body, decal: 3 });
		const c = Math.min(w * 0.25, l * 0.35);
		const len = Math.hypot(c, c * 0.7);
		for (const k of [0, 1]) {
			const tip = l * 0.35 - k * c * 0.9;
			for (const s of [-1, 1])
				mark(
					f,
					(s * c) / 2,
					tip - c * 0.35,
					c * 0.3,
					len,
					Math.atan2(-s * c, c * 0.7),
				);
		}
	}
	g.set();
}

function classic(g: Gated) {
	g.set({ body: 0 });
	for (const s of [-1, 1]) {
		g.add(box(0.26, 0.22, 0.62), mat(s * 0.5, 0.29, 0.02), "paint", P);
		g.add(box(0.2, 0.08, 0.5), mat(s * 0.5, 0.43, 0.02), "white");
	}
	const nose = frame(0, 0.29, 0.86, -0.18);
	g.add(box(0.62, 0.24, 0.55), nose, "paint", P);
	g.add(box(0.5, 0.26, 0.04), mat(0, 0.47, 0.73, -0.5, 0, 0), "white");
	g.add(box(1.25, 0.11, 0.16), mat(0, 0.2, 1.1), "paintShade", A);
	// Engine and exhausts.
	g.add(box(0.46, 0.32, 0.34), mat(0.12, 0.37, -0.78), "darkMetal");
	g.add(box(0.2, 0.14, 0.2), mat(0.12, 0.6, -0.78), "metal");
	for (const s of [-1, 1])
		g.add(
			cyl(0.055, 0.065, 0.36, 7),
			mat(s * 0.16 - 0.04, 0.44, -1.0, Math.PI / 2 - 0.25, 0, 0),
			"chrome",
		);
	// Rear bumper + spoiler.
	g.add(box(1.32, 0.12, 0.14), mat(0, 0.22, -1.04), "paintShade", A);
	for (const s of [-1, 1])
		g.add(box(0.05, 0.36, 0.08), mat(s * 0.36, 0.66, -0.98), "darkMetal");
	const wing = frame(0, 0.86, -1.0, 0.12);
	g.add(box(1.05, 0.05, 0.3), wing, "paint", P);
	for (const s of [-1, 1])
		g.add(box(0.04, 0.16, 0.34), mat(s * 0.54, 0.84, -1.0), "paint", A);
	for (const s of [-1, 1])
		plate(g, 0, frame(s * 0.632, 0.29, 0.02, 0, (s * Math.PI) / 2), 0.32, 0.17);
	decals(g, 0, [
		[sub(nose, 0, 0.12, 0), 0.62, 0.55],
		[sub(wing, 0, 0.025, 0), 1.05, 0.3],
	]);
}

function bubble(g: Gated) {
	g.set({ body: 1 });
	g.add(
		new THREE.SphereGeometry(1, 14, 8),
		mat(0, 0.34, 0.02, 0, 0, 0, 0.37, 0.29, 1.0),

		"paint",
		P,
	);
	// Round fenders over every wheel, clear of the tread when the body leans.
	for (const [x, y, z, r] of WHEELS)
		g.add(
			new THREE.SphereGeometry(1, 12, 4, 0, Math.PI * 2, 0, Math.PI / 2),
			mat(x * 0.94, y + 0.11, z, 0, 0, 0, 0.3, r * 1.35, r * 1.5),
			"paint",
			P,
		);
	// Bumpers, headlights, engine pod.
	g.add(
		cyl(0.07, 0.07, 0.86, 8),
		mat(0, 0.2, 1.0, 0, 0, Math.PI / 2),
		"paint",
		A,
	);
	g.add(
		cyl(0.07, 0.07, 0.8, 8),
		mat(0, 0.22, -0.98, 0, 0, Math.PI / 2),
		"paint",
		A,
	);
	for (const s of [-1, 1]) {
		g.add(
			new THREE.SphereGeometry(0.075, 8, 6),
			mat(s * 0.2, 0.43, 0.84),
			"white",
			0,
			false,
		);
		g.add(
			new THREE.SphereGeometry(0.035, 6, 4),
			mat(s * 0.2, 0.44, 0.905),
			"ink",
			0,
			false,
		);
	}
	g.add(
		new THREE.SphereGeometry(0.22, 10, 6),
		mat(0, 0.44, -0.82),
		"darkMetal",
	);
	g.add(
		cyl(0.06, 0.07, 0.3, 8),
		mat(0, 0.42, -1.0, Math.PI / 2, 0, 0),
		"chrome",
	);
	for (const s of [-1, 1])
		plate(
			g,
			1,
			frame(s * 0.374, 0.32, -0.04, 0, (s * Math.PI) / 2),
			0.28,
			0.15,
		);
	decals(g, 1, [[frame(0, 0.595, 0.52, 0.17), 0.5, 0.36]]);
}

/** Box whose top slopes down towards the front by `drop`. */
function wedgeBox(w: number, h: number, d: number, drop: number) {
	const geo = box(w, h, d);
	const p = geo.getAttribute("position");
	for (let i = 0; i < p.count; i++) {
		if (p.getY(i) <= 0) continue;
		const t = (p.getZ(i) + d / 2) / d;
		p.setY(i, p.getY(i) - drop * t);
	}
	return geo;
}

function wedge(g: Gated) {
	g.set({ body: 2 });
	g.add(wedgeBox(0.62, 0.3, 1.45, 0.2), mat(0, 0.3, 0.4), "paint", P);
	g.add(wedgeBox(0.5, 0.16, 0.5, 0.06), mat(0, 0.38, 0.25), "paint", V);
	for (const s of [-1, 1]) {
		g.add(box(0.12, 0.15, 0.62), mat(s * 0.47, 0.22, 0.02), "paint", P);
		g.add(box(0.13, 0.04, 0.62), mat(s * 0.47, 0.13, 0.02), "paint", A);
		g.add(box(0.12, 0.22, 0.72), mat(s * 0.33, 0.38, -0.32), "paint", P);
	}
	g.add(box(1.24, 0.04, 0.24), mat(0, 0.13, 1.12), "paint", A);
	// Engine, pipes, tall wing.
	g.add(box(0.5, 0.28, 0.4), mat(0, 0.34, -0.8), "darkMetal");
	for (const s of [-1, 1])
		g.add(
			cyl(0.05, 0.06, 0.3, 7),
			mat(s * 0.16, 0.36, -1.06, Math.PI / 2, 0, 0),
			"chrome",
		);
	g.add(box(1.3, 0.1, 0.12), mat(0, 0.2, -1.04), "darkMetal");
	for (const s of [-1, 1])
		g.add(
			box(0.05, 0.62, 0.1),
			mat(s * 0.22, 0.72, -0.98, -0.15, 0, 0),
			"paint",
			A,
		);
	const wing = frame(0, 1.06, -1.02, 0.1);
	g.add(box(1.22, 0.05, 0.34), wing, "paint", P);
	for (const s of [-1, 1])
		g.add(box(0.04, 0.3, 0.46), mat(s * 0.62, 1.02, -1.02), "paint", A);
	for (const s of [-1, 1])
		plate(g, 2, frame(s * 0.532, 0.22, 0.02, 0, (s * Math.PI) / 2), 0.28, 0.13);
	const top = frame(0, 0.291, 0.83, Math.atan2(0.2, 1.45));
	decals(g, 2, [
		[top, 0.62, 0.5],
		[sub(wing, 0, 0.025, 0), 1.2, 0.34],
	]);
}

function buggy(g: Gated) {
	g.set({ body: 3 });
	const tube = (
		ax: number,
		ay: number,
		az: number,
		bx: number,
		by: number,
		bz: number,
		ch: Ch = P,
		r = 0.032,
	) => {
		const a = new THREE.Vector3(ax, ay, az);
		const b = new THREE.Vector3(bx, by, bz);
		const len = a.distanceTo(b);
		const q = new THREE.Quaternion().setFromUnitVectors(
			new THREE.Vector3(0, 1, 0),
			b.clone().sub(a).normalize(),
		);
		const m = new THREE.Matrix4().compose(
			a.add(b).multiplyScalar(0.5),
			q,
			new THREE.Vector3(1, 1, 1),
		);
		g.add(cyl(r, r, len, 6), m, ch === 0 ? "darkMetal" : "paint", ch);
	};
	// Roll cage over the driver.
	for (const s of [-1, 1]) {
		tube(s * 0.32, 0.18, -0.52, s * 0.3, 1.32, -0.52);
		tube(s * 0.3, 1.32, -0.52, s * 0.36, 0.42, 0.42);
		tube(s * 0.4, 0.24, -0.26, s * 0.4, 0.24, 0.38, A, 0.04);
		tube(s * 0.32, 0.6, -0.52, s * 0.4, 0.24, -0.26);
	}
	tube(-0.3, 1.32, -0.52, 0.3, 1.32, -0.52);
	tube(-0.36, 0.42, 0.42, 0.36, 0.42, 0.42);
	// Nose panel (number board on its face) and bull bar.
	g.add(box(0.62, 0.24, 0.3), mat(0, 0.33, 0.88, -0.1, 0, 0), "paint", P);
	tube(-0.5, 0.17, 1.12, 0.5, 0.17, 1.12, A, 0.045);
	for (const s of [-1, 1])
		tube(s * 0.3, 0.17, 1.12, s * 0.28, 0.2, 0.86, A, 0.035);
	// Big open engine with upright stacks.
	g.add(box(0.58, 0.4, 0.42), mat(0, 0.4, -0.82), "darkMetal");
	g.add(box(0.36, 0.08, 0.3), mat(0, 0.64, -0.82), "metal");
	for (const s of [-1, 1])
		g.add(cyl(0.05, 0.06, 0.5, 7), mat(s * 0.2, 0.76, -0.86), "chrome");
	g.add(box(1.2, 0.1, 0.12), mat(0, 0.2, -1.06), "paint", A);
	plate(g, 3, frame(0, 0.34, 1.04, -0.1), 0.3, 0.17);
	decals(g, 3, [[frame(0, 0.455, 0.87, -0.1), 0.62, 0.3]]);
}

/** Driver suit / arms / legs, per build. */
function driver(g: Gated) {
	for (let d = 0; d < 3; d++) {
		g.set({ driver: d });
		const chunky = d === 1;
		g.add(
			chunky ? cyl(0.2, 0.26, 0.5, 6) : cyl(0.17, 0.22, 0.5, 8),
			mat(0, 0.58, -0.25, -0.3, 0, 0),
			"paint",
			A,
		);
		const arm = chunky ? 0.075 : 0.055;
		for (const s of [-1, 1]) {
			g.add(
				cyl(arm, arm + 0.005, 0.42, 6),
				mat(s * 0.17, 0.66, 0.0, -1.15, 0, s * 0.25),
				"paint",
				A,
			);
			if (chunky)
				g.add(
					box(0.16, 0.08, 0.2),
					mat(s * 0.2, 0.8, -0.3, -0.3, 0, s * 0.35),
					"paint",
					P,
				);
		}
		if (d === 2) {
			// Scarf: a collar and two tails streaming back.
			g.add(
				new THREE.TorusGeometry(0.1, 0.035, 4, 10),
				mat(0, 0.86, -0.29, Math.PI / 2 - 0.3, 0, 0),
				"paint",
				H,
			);
			g.add(
				box(0.1, 0.025, 0.34),
				mat(0.05, 0.84, -0.52, -0.5, 0.15, 0.1),
				"paint",
				H,
			);
			g.add(
				box(0.08, 0.025, 0.26),
				mat(-0.04, 0.8, -0.48, -0.75, -0.2, -0.1),
				"paint",
				H,
			);
		}
	}
	g.set();
	for (const s of [-1, 1]) {
		g.add(
			new THREE.IcosahedronGeometry(0.06, 0),
			mat(s * 0.12, 0.66, 0.24),
			"white",
		);
		g.add(
			box(0.11, 0.1, 0.36),
			mat(s * 0.11, 0.3, 0.32, 0.2, 0, 0),
			"paint",
			A,
		);
	}
	g.add(cyl(0.07, 0.08, 0.1, 6), mat(0, 0.86, -0.3), "skin");
}

function helmets(g: Gated) {
	const at = (sx = 1, sy = 0.95, sz = 1.05, y = 1.02) =>
		mat(0, y, -0.27, 0, 0, 0, sx, sy, sz);
	const shell = (r: number, y = 1.02) =>
		g.add(
			new THREE.SphereGeometry(r, 14, 10),
			at(1, 0.95, 1.05, y),
			"paint",
			H,
			false,
		);
	const visor = (r: number, y = 1.0) =>
		g.add(
			new THREE.SphereGeometry(r, 12, 8, Math.PI / 2 - 1.0, 2.0, 1.0, 0.7),
			mat(0, y, -0.265, 0, 0, 0, 1, 0.95, 1.05),
			"paint",
			V,
			false,
		);
	// 0 classic: stripe over the top.
	g.set({ helmet: 0 });
	shell(0.22);
	visor(0.232);
	g.add(box(0.05, 0.03, 0.46), mat(0, 1.235, -0.28, 0.12, 0, 0), "paint", A);
	// 1 crest: a fin front to back.
	g.set({ helmet: 1 });
	shell(0.22);
	visor(0.232);
	g.add(
		wedgeBox(0.035, 0.12, 0.42, -0.06),
		mat(0, 1.2, -0.3, 0.1, 0, 0),
		"paint",
		A,
	);
	// 2 bubble: a big dome with an antenna.
	g.set({ helmet: 2 });
	shell(0.255, 1.04);
	visor(0.267, 1.02);
	g.add(
		cyl(0.012, 0.012, 0.22, 4),
		mat(0.08, 1.36, -0.32, 0.3, 0, -0.25),
		"darkMetal",
	);
	g.add(
		new THREE.IcosahedronGeometry(0.04, 1),
		mat(0.11, 1.46, -0.36),
		"paint",
		A,
		false,
	);
	// 3 ears.
	g.set({ helmet: 3 });
	shell(0.22);
	visor(0.232);
	for (const s of [-1, 1]) {
		g.add(
			cyl(0.0, 0.07, 0.13, 6),
			mat(s * 0.13, 1.22, -0.29, 0, 0, s * -0.45),
			"paint",
			H,
		);
		g.add(
			cyl(0.0, 0.04, 0.08, 6),
			mat(s * 0.135, 1.215, -0.255, 0, 0, s * -0.45),
			"paint",
			A,
		);
	}
	g.set();
}

/** Every body, helmet, driver, decal and number plate in one geometry. */
export function buildBody(): THREE.BufferGeometry {
	const g = new Gated(BODY_SLOTS);
	// Shared: chassis tray, axles, seat, steering.
	// Narrow enough that steered front wheels clear it.
	g.add(box(0.66, 0.1, 1.85), mat(0, 0.15, 0), "darkMetal");
	g.add(
		cyl(0.04, 0.04, 1.3, 5),
		mat(0, REAR_R, -0.62, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	g.add(
		cyl(0.035, 0.035, 1.2, 5),
		mat(0, FRONT_R, 0.66, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	g.add(box(0.48, 0.1, 0.44), mat(0, 0.27, -0.22), "seat");
	g.add(box(0.5, 0.56, 0.1), mat(0, 0.52, -0.47, -0.25, 0, 0), "seat");
	g.add(
		cyl(0.025, 0.025, 0.48, 5),
		mat(0, 0.45, 0.48, -0.85, 0, 0),
		"darkMetal",
	);
	g.add(
		new THREE.TorusGeometry(0.14, 0.03, 4, 10),
		mat(0, 0.64, 0.3, -0.55, 0, 0),
		"seat",
	);
	classic(g);
	bubble(g);
	wedge(g);
	buggy(g);
	driver(g);
	helmets(g);
	return g.build();
}

/** Unit wheel (radius 1, width 1 along x), all styles; scaled per instance. */
export function buildWheel(): THREE.BufferGeometry {
	const g = new Gated(WHEEL_SLOTS);
	const side = (r: number, w: number, color: ColorName, ch: Ch = 0, seg = 10) =>
		g.add(cyl(r, r, w, seg), mat(0, 0, 0, 0, 0, Math.PI / 2), color, ch);
	side(1, 1, "tyre", 0, 12);
	// 0 classic: paint rim, chrome hub, tread blocks.
	g.set({ wheel: 0 });
	side(0.58, 1.04, "paint", A, 8);
	side(0.22, 1.1, "chrome", 0, 6);
	for (let k = 0; k < 8; k++) {
		const a = (k / 8) * Math.PI * 2;
		g.add(
			box(0.9, 0.16, 0.3),
			mat(0, Math.cos(a) * 0.98, Math.sin(a) * 0.98, a),
			"tyreSide",
		);
	}
	// 1 disc: slick with a flat cap.
	g.set({ wheel: 1 });
	side(0.74, 1.05, "paint", A, 12);
	side(0.3, 1.1, "paint", P, 8);
	// 2 spokes.
	g.set({ wheel: 2 });
	side(0.66, 1.03, "darkMetal", 0, 12);
	for (let k = 0; k < 5; k++)
		g.add(box(1.07, 0.6, 0.12), mat(0, 0, 0, (k / 5) * Math.PI * 2), "chrome");
	side(0.2, 1.12, "paint", P, 8);
	// 3 chunky: big knobs.
	g.set({ wheel: 3 });
	side(0.5, 1.04, "paint", A, 6);
	side(0.18, 1.1, "darkMetal", 0, 6);
	for (let k = 0; k < 10; k++) {
		const a = (k / 10) * Math.PI * 2;
		g.add(
			box(1.02, 0.2, 0.3),
			mat(0, Math.cos(a) * 0.95, Math.sin(a) * 0.95, a),
			"tyreSide",
		);
	}
	g.set();
	return g.build();
}

/** Body gate vector (matches BODY_SLOTS) and wheel gate vector for `l`. */
export function bodyLook(l: Looks): [number, number, number, number] {
	return [l.body, l.helmet, l.decal, l.driver];
}
export function wheelLook(l: Looks): [number, number, number, number] {
	return [l.wheel, 0, 0, 0];
}

/** CPU twin of the kart material's gate: a plain geometry of what `look` shows. */
export function gatedCopy(
	geo: THREE.BufferGeometry,
	look: readonly number[],
	mask: number,
): THREE.BufferGeometry {
	const sel = geo.getAttribute("ksel");
	const opt = geo.getAttribute("kopt");
	const keep: number[] = [];
	for (let i = 0; i < sel.count; i++) {
		let d = -opt.getX(i);
		for (let k = 0; k < 4; k++) d += sel.getComponent(i, k) * (look[k] ?? 0);
		const bit = opt.getY(i);
		const on = bit === 0 || Math.floor(mask / bit) % 2 === 1;
		if (Math.abs(d) < 0.5 && on) keep.push(i);
	}
	const out = new THREE.BufferGeometry();
	for (const [name, size] of [
		["position", 3],
		["normal", 3],
		["uv", 2],
	] as const) {
		const a = geo.getAttribute(name);
		const data = new Float32Array(keep.length * size);
		keep.forEach((i, j) => {
			for (let c = 0; c < size; c++) data[j * size + c] = a.getComponent(i, c);
		});
		out.setAttribute(name, new THREE.Float32BufferAttribute(data, size));
	}
	return out;
}
