// Kart geometry with every cosmetic variant baked in. Each vertex carries a
// gate ("ksel" weights + "kopt" target/bit): the kart material collapses the
// vertices whose gate doesn't match the instance's looks (the same trick the
// foliage uses for its shape variants), so all 12 karts, whatever their body,
// helmet, decal, driver, number or wheels, stay one draw call each for bodies
// and wheels.
//
// Each vertex also carries a pose part ("kpart": pivot + code). The kart
// material moves the driver's torso, head, arms, eyes and the karts' whips
// from per-instance animation values (karts.ts), still in the same draw.
//
// Paint channels (U offset, read by the kart material): 0 palette colour,
// 1 primary paint, 2 accent, 3 helmet, 4 visor, 5 screen glow (the visor
// tint at full brightness, emissive: the screen helmet's face). Palette "paint" is white, so
// a channel on it shows the paint itself; darker texels shade it.
//
// Style: chunky rounded forms with smooth normals (they take the toon ramp as
// clean cel bands), flat facets only where a hard edge reads better (the
// wedge), big heads with expressive eyes on the visor, colour blocking in
// paint / accent / white / dark metal.
import * as THREE from "three/webgpu";
import type { Looks } from "../../net/looks.ts";
import { GeoBuilder, mat } from "./geom.ts";
import { blob, limb, loft, rbox, roundRect, wheelLathe } from "./kartprims.ts";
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

/**
 * Driver pose pivots (kart space): the torso leans about the hip, the head
 * turns about the neck. The material reads these (materials.ts).
 */
export const HIP: [number, number, number] = [0, 0.36, -0.3];
export const NECK: [number, number, number] = [0, 0.88, -0.3];
/**
 * Pose part codes: op + 16 * group. Group 1 leans with the torso, group 2
 * also turns with the head. Ops act about the part's own pivot first.
 */
export const OP = {
	none: 0,
	/** Arms: raised by the left / right arm channel (celebrating). */
	armL: 1,
	armR: 2,
	/** Eye whites: close when blinking. */
	lid: 3,
	/** Visor pupils: blink and look left / right. */
	pupil: 4,
	/** Whips, antennas, flags: swing with the kart's sway spring. */
	whip: 5,
	/** Scarf tails: flutter in the wind. */
	flutter: 6,
	/** Big body eyes' pupils (bubble kart): blink and look further. */
	bigPupil: 7,
	/**
	 * Screen-face expressions: each shows only while the instance's
	 * expression matches (FACE); the neutral eyes also blink.
	 */
	face: 8,
	faceHappy: 9,
	faceHurt: 10,
	faceFocus: 11,
} as const;
/** Screen-face expressions (kvisor.w): op = OP.face + expression. */
export const FACE = { neutral: 0, happy: 1, hurt: 2, focus: 3 } as const;
export const GROUP = { body: 0, torso: 1, head: 2 } as const;
/** The seat back (shared by every body): box size, centre, tilt about x. */
export const SEAT_BACK = {
	size: [0.52, 0.56, 0.1] as [number, number, number],
	at: [0, 0.52, -0.5] as [number, number, number],
	tilt: -0.25,
};

type Ch = 0 | 1 | 2 | 3 | 4 | 5;
const P: Ch = 1;
const A: Ch = 2;
const H: Ch = 3;
const V: Ch = 4;
const GLOW: Ch = 5;

/** Per-body effect anchors (kart space): exhaust exits and trail points. */
export interface BodyFx {
	exhaust: [number, number, number][];
	/** Flames leave the exhausts along this direction (kart space). */
	flameDir: [number, number, number];
	trail: [number, number, number][];
	/**
	 * Night lamps (kart space, mirrored in x): head and tail lamp centres,
	 * and the lamp size (1 = the default lamp box).
	 */
	head: [number, number, number];
	tail: [number, number, number];
	lamp: number;
}

export const BODY_FX: BodyFx[] = [
	{
		exhaust: [
			[0.15, 0.5, -1.17],
			[-0.15, 0.5, -1.17],
		],
		flameDir: [0, 0.25, -0.97],
		trail: [
			[0.56, 1.02, -1.22],
			[-0.56, 1.02, -1.22],
		],
		// Side pod fronts; the rear bumper's ends.
		head: [0.5, 0.32, 0.335],
		tail: [0.5, 0.22, -1.12],
		lamp: 0.65,
	},
	{
		exhaust: [[0, 0.43, -1.17]],
		flameDir: [0, 0.1, -1],
		trail: [
			[0.56, 0.55, -0.95],
			[-0.56, 0.55, -0.95],
		],
		// On the front bumper; over the modelled tail lights.
		head: [0.28, 0.2, 1.07],
		tail: [0.11, 0.5, -0.97],
		lamp: 0.5,
	},
	{
		exhaust: [
			[0.16, 0.33, -1.22],
			[-0.16, 0.33, -1.22],
		],
		flameDir: [0, 0, -1],
		trail: [
			[0.62, 1.16, -1.24],
			[-0.62, 1.16, -1.24],
		],
		// The nose's light slits; the diffuser's ends.
		head: [0.15, 0.2, 1.06],
		tail: [0.5, 0.2, -1.105],
		lamp: 0.55,
	},
	{
		exhaust: [
			[0.2, 1.06, -0.9],
			[-0.2, 1.06, -0.9],
		],
		flameDir: [0, 0.6, -0.8],
		trail: [
			[0.4, 1.46, -0.6],
			[-0.4, 1.46, -0.6],
		],
		// The light bar's round lamps; the rear bumper's ends.
		head: [0.16, 1.58, -0.52],
		tail: [0.45, 0.2, -1.105],
		lamp: 0.65,
	},
];

interface Slot {
	name: string;
	range: number;
}

/** Floats per vertex in the gate buffer: ksel 4, kopt 2, kpart 4. */
const GATE = 10;

/** GeoBuilder that also records each vertex's gate and pose part. */
class Gated {
	readonly b = new GeoBuilder();
	private gates: number[] = [];
	private cur = [0, 0, 0, 0, 0, 0];
	private pose = [0, 0, 0, 0];
	constructor(private readonly slots: readonly Slot[]) {}

	/**
	 * Following parts show only when every slot in `cond` matches (and bit
	 * `bit` of the number mask is set). Resets the pose part to static.
	 */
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
		this.pose = [0, 0, 0, 0];
		return this;
	}

	/** Following parts move as pose part `op` of `group`, about `pivot`. */
	part(
		group: number,
		op: number = OP.none,
		pivot: readonly number[] = [0, 0, 0],
	): this {
		this.pose = [pivot[0] ?? 0, pivot[1] ?? 0, pivot[2] ?? 0, op + 16 * group];
		return this;
	}

	add(
		geo: THREE.BufferGeometry,
		m: THREE.Matrix4,
		color: ColorName,
		ch: Ch = 0,
		flat = false,
	): this {
		this.b.add(geo, m, color, { channel: ch, flat });
		while (this.gates.length / GATE < this.b.vertexCount)
			this.gates.push(...this.cur, ...this.pose);
		return this;
	}

	/** The current pose part (to come back to after a sub-part). */
	save(): number[] {
		return [...this.pose];
	}
	restore(pose: number[]): this {
		this.pose = [...pose];
		return this;
	}

	/** Indexed geometry (identical vertices shared: fewer vertex shader runs). */
	build(): THREE.BufferGeometry {
		const { pos, nrm, uv } = this.b;
		const n = pos.length / 3;
		const ids = new Map<string, number>();
		const index: number[] = [];
		const oPos: number[] = [];
		const oNrm: number[] = [];
		const oUv: number[] = [];
		const oGate: number[] = [];
		const q = (x: number) => Math.round(x * 1e5);
		for (let i = 0; i < n; i++) {
			const key = [
				...pos.slice(i * 3, i * 3 + 3).map(q),
				...nrm.slice(i * 3, i * 3 + 3).map((x) => Math.round(x * 1e3)),
				...uv.slice(i * 2, i * 2 + 2).map(q),
				...this.gates.slice(i * GATE, i * GATE + GATE).map(q),
			].join(",");
			let id = ids.get(key);
			if (id === undefined) {
				id = oPos.length / 3;
				ids.set(key, id);
				oPos.push(...pos.slice(i * 3, i * 3 + 3));
				oNrm.push(...nrm.slice(i * 3, i * 3 + 3));
				oUv.push(...uv.slice(i * 2, i * 2 + 2));
				oGate.push(...this.gates.slice(i * GATE, i * GATE + GATE));
			}
			index.push(id);
		}
		const g = new THREE.BufferGeometry();
		g.setAttribute("position", new THREE.Float32BufferAttribute(oPos, 3));
		g.setAttribute("normal", new THREE.Float32BufferAttribute(oNrm, 3));
		g.setAttribute("uv", new THREE.Float32BufferAttribute(oUv, 2));
		const ib = new THREE.InterleavedBuffer(new Float32Array(oGate), GATE);
		g.setAttribute("ksel", new THREE.InterleavedBufferAttribute(ib, 4, 0));
		g.setAttribute("kopt", new THREE.InterleavedBufferAttribute(ib, 2, 4));
		g.setAttribute("kpart", new THREE.InterleavedBufferAttribute(ib, 4, 6));
		g.setIndex(index);
		g.computeBoundingSphere();
		return g;
	}
}

const BODY_SLOTS: Slot[] = [
	{ name: "body", range: 4 },
	{ name: "helmet", range: 5 },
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
const I = new THREE.Matrix4();
const box = (w: number, h: number, d: number) => new THREE.BoxGeometry(w, h, d);
const cyl = (r0: number, r1: number, h: number, seg = 8) =>
	new THREE.CylinderGeometry(r0, r1, h, seg);
const sphere = (r: number, ws = 10, hs = 7) =>
	new THREE.SphereGeometry(r, ws, hs);
const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
/** Matrix at `p` whose +z axis points along `dir` (decals, eyes on curves). */
function facing(p: THREE.Vector3, dir: THREE.Vector3): THREE.Matrix4 {
	const z = dir.clone().normalize();
	const x = new THREE.Vector3(0, 1, 0).cross(z).normalize();
	const y = z.clone().cross(x);
	return new THREE.Matrix4().makeBasis(x, y, z).setPosition(p);
}

/** A thin rounded-rectangle plate (w x h, t thick along z), faceted. */
function slab(
	w: number,
	h: number,
	t: number,
	r: number,
): THREE.BufferGeometry {
	const pts = roundRect(w / 2, h / 2, r, 3);
	return loft([
		{ z: -t / 2, pts },
		{ z: t / 2, pts },
	]);
}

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
	g.add(slab(w, h, 0.014, 0.03), f, "white", 0, true);
	const dh = h * 0.66;
	const dw = dh * 0.56;
	const t = dh * 0.16;
	const z = 0.0085;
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
	) => g.add(box(w, 0.014, l), sub(f, x, y, z, 0, ry), "paint", A, true);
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

/** Chrome exhaust from `a` to `b` with a flared tip and a dark mouth. */
function pipe(
	g: Gated,
	a: THREE.Vector3,
	b: THREE.Vector3,
	r: number,
	flare = 1.3,
) {
	g.add(limb(a, b, r, r * flare, 7, 2), I, "chrome");
	const dir = b.clone().sub(a).normalize();
	g.add(
		new THREE.CircleGeometry(r * flare * 0.72, 8),
		facing(b.clone().addScaledVector(dir, r * flare * 0.72), dir),
		"ink",
	);
}

/** A whip antenna with a ball (or pennant) that sways with the kart. */
function whip(
	g: Gated,
	base: THREE.Vector3,
	tip: THREE.Vector3,
	top: "ball" | "flag",
	group: number = GROUP.body,
) {
	g.part(group, OP.whip, base.toArray());
	g.add(limb(base, tip, 0.014, 0.01, 4, 1), I, "darkMetal");
	if (top === "ball")
		g.add(sphere(0.045, 7, 5), mat(tip.x, tip.y, tip.z), "paint", A);
	else {
		// Pennant: a triangle streaming back from the top of the whip.
		const d = tip.clone().sub(base).normalize();
		const a = tip.clone().addScaledVector(d, -0.02);
		const b = tip.clone().addScaledVector(d, -0.2);
		const c = tip
			.clone()
			.addScaledVector(d, -0.1)
			.add(v3(0, -0.02, -0.26));
		const pts = [a, b, c];
		const geo = new THREE.BufferGeometry().setFromPoints([
			...pts,
			pts[0] as THREE.Vector3,
			pts[2] as THREE.Vector3,
			pts[1] as THREE.Vector3,
		]);
		geo.computeVertexNormals();
		g.add(geo, I, "paint", A, true);
	}
}

// ---------------------------------------------------------------- Bodies

/** Classic: a tidy open-wheel racer with side pods, a nose cone and a big wing. */
function classic(g: Gated) {
	g.set({ body: 0 });
	// Side pods between the wheels, a white flash along the top.
	for (const s of [-1, 1]) {
		g.add(rbox(0.27, 0.25, 0.6, 0.08), mat(s * 0.5, 0.3, 0.02), "paint", P);
		g.add(box(0.2, 0.05, 0.5), mat(s * 0.5, 0.415, 0.02), "white", 0, true);
		g.add(box(0.06, 0.16, 0.3), mat(s * 0.39, 0.32, 0.12), "darkMetal");
	}
	// Nose cone: lofted, dipping towards the front wing.
	const nose = loft([
		{ z: 0.22, pts: roundRect(0.3, 0.15, 0.09, 3, 0, 0.32) },
		{ z: 0.55, pts: roundRect(0.28, 0.135, 0.09, 3, 0, 0.31) },
		{ z: 0.85, pts: roundRect(0.24, 0.1, 0.08, 3, 0, 0.27) },
		{ z: 1.06, pts: roundRect(0.18, 0.07, 0.06, 3, 0, 0.23) },
	]);
	g.add(nose, I, "paint", P, true);
	// Cowl over the driver's legs and a little windscreen.
	g.add(
		blob(0.21, 0.13, 0.3, 0.75, 14, 8),
		mat(0, 0.43, 0.42, -0.12, 0, 0),
		"paint",
		P,
	);
	g.add(
		slab(0.3, 0.1, 0.02, 0.04),
		mat(0, 0.555, 0.56, -1.0, 0, 0),
		"glassBlue",
	);
	// Front wing with end plates.
	g.add(rbox(1.26, 0.07, 0.2, 0.03), mat(0, 0.17, 1.12), "paint", A);
	for (const s of [-1, 1])
		g.add(box(0.04, 0.15, 0.26), mat(s * 0.63, 0.21, 1.12), "paint", P, true);
	// Engine, air box and up-swept exhausts.
	g.add(rbox(0.44, 0.3, 0.36, 0.06), mat(0, 0.38, -0.78), "darkMetal");
	g.add(box(0.26, 0.12, 0.24), mat(0, 0.58, -0.76), "metal", 0, true);
	g.add(blob(0.11, 0.1, 0.11, 0.8, 10, 6), mat(0, 0.69, -0.74), "paint", A);
	for (const s of [-1, 1])
		pipe(g, v3(s * 0.12, 0.42, -0.92), v3(s * 0.15, 0.5, -1.13), 0.05);
	// Rear bumper.
	g.add(rbox(1.3, 0.11, 0.15, 0.05), mat(0, 0.22, -1.04), "paint", A);
	// Rear wing on two struts, tall end plates.
	for (const s of [-1, 1])
		g.add(
			limb(
				v3(s * 0.26, 0.5, -0.9),
				v3(s * 0.3, 0.88, -1.04),
				0.025,
				0.025,
				5,
				1,
			),
			I,
			"darkMetal",
		);
	const wing = frame(0, 0.9, -1.06, 0.14);
	g.add(rbox(1.08, 0.06, 0.32, 0.025), wing, "paint", P);
	for (const s of [-1, 1]) {
		const plateGeo = loft([
			{
				z: -0.02,
				pts: [
					[-0.16, -0.12],
					[0.16, -0.1],
					[0.2, 0.08],
					[-0.14, 0.12],
				],
			},
			{
				z: 0.02,
				pts: [
					[-0.16, -0.12],
					[0.16, -0.1],
					[0.2, 0.08],
					[-0.14, 0.12],
				],
			},
		]);
		g.add(
			plateGeo,
			frame(s * 0.56, 0.9, -1.08, 0, -Math.PI / 2),
			"paint",
			A,
			true,
		);
	}
	for (const s of [-1, 1])
		plate(
			g,
			0,
			frame(s * 0.6355, 0.29, 0.02, 0, (s * Math.PI) / 2),
			0.32,
			0.15,
		);
	decals(g, 0, [
		[frame(0, 0.355, 0.9, 0.32), 0.32, 0.28],
		[sub(wing, 0, 0.03, 0), 1.05, 0.3],
	]);
}

/** Bubble: a round, friendly toy car with frog eyes, cheeks and a grin. */
function bubble(g: Gated) {
	g.set({ body: 1 });
	// Egg-shaped shell, a touch taller at the back.
	g.add(
		blob(0.4, 0.3, 1.0, 0.92, 22, 12, (p) => {
			p.y *= 1 - p.z * 0.1;
			p.x *= 1 - 0.13 * Math.exp(-(((p.z - 0.6) / 0.28) ** 2));
			if (p.y < -0.2) p.y = -0.2 + (p.y + 0.2) * 0.4;
		}),
		mat(0, 0.36, 0.02),
		"paint",
		P,
	);
	// Round fenders over every wheel, clear of the tread when the body leans.
	for (const [x, y, z, r] of WHEELS)
		g.add(
			new THREE.SphereGeometry(1, 14, 4, 0, Math.PI * 2, 0, Math.PI / 2),
			mat(x * 0.94, y + 0.11, z, 0, 0, 0, 0.3, r * 1.35, r * 1.5),
			"paint",
			P,
		);
	// Frog eyes on the hood: a socket in body paint, the eyeball peeping out.
	for (const s of [-1, 1]) {
		const c = v3(s * 0.17, 0.62, 0.6);
		g.add(sphere(0.105, 10, 6), mat(c.x, c.y - 0.01, c.z - 0.02), "paint", P);
		g.part(GROUP.body, OP.lid, c.toArray());
		g.add(sphere(0.1, 10, 7), mat(c.x, c.y, c.z + 0.025), "white");
		g.part(GROUP.body, OP.bigPupil, c.toArray());
		g.add(
			blob(0.05, 0.06, 0.03, 1, 8, 5),
			mat(c.x - s * 0.005, c.y, c.z + 0.115),
			"ink",
		);
		g.add(
			sphere(0.016, 4, 3),
			mat(c.x + 0.015, c.y + 0.025, c.z + 0.14),
			"white",
		);
		g.set({ body: 1 });
	}
	// Cheeks and a grin across the front.
	for (const s of [-1, 1])
		g.add(
			blob(0.07, 0.045, 0.02, 1, 7, 4),
			facing(v3(s * 0.24, 0.37, 0.78), v3(s * 0.89, 0.06, 0.45)),
			"bushFlower",
		);
	g.add(
		new THREE.TorusGeometry(0.09, 0.018, 5, 12, Math.PI),
		mat(0, 0.36, 1.0, 0.46, 0, Math.PI),
		"ink",
	);
	// Bumpers, tail lights, engine pod and a fat exhaust.
	g.add(
		limb(v3(-0.42, 0.2, 1.0), v3(0.42, 0.2, 1.0), 0.065, 0.065, 7, 2),
		I,
		"paint",
		A,
	);
	g.add(
		limb(v3(-0.4, 0.22, -0.98), v3(0.4, 0.22, -0.98), 0.065, 0.065, 7, 2),
		I,
		"paint",
		A,
	);
	for (const s of [-1, 1])
		g.add(
			blob(0.05, 0.035, 0.02, 1, 6, 4),
			facing(v3(s * 0.11, 0.5, -0.955), v3(s * 0.5, 0.14, -0.85)),
			"red",
		);
	g.add(blob(0.2, 0.16, 0.18, 0.85, 12, 8), mat(0, 0.48, -0.8), "darkMetal");
	g.add(box(0.22, 0.05, 0.16), mat(0, 0.64, -0.8), "metal", 0, true);
	pipe(g, v3(0, 0.4, -0.92), v3(0, 0.43, -1.13), 0.065, 1.25);
	// A stubby antenna with a ball, for wobbling.
	whip(g, v3(0.24, 0.5, -0.68), v3(0.26, 1.06, -0.8), "ball");
	g.set();
	for (const s of [-1, 1])
		plate(
			g,
			1,
			frame(s * 0.399, 0.33, -0.08, 0, (s * Math.PI) / 2),
			0.24,
			0.13,
		);
	decals(g, 1, [[frame(0, 0.655, 0.18, 0.04), 0.4, 0.3]]);
}

/** Section of a chamfered prism (flat-shaded hulls). */
function chamfer(
	hw: number,
	top: number,
	bot: number,
	ch: number,
): [number, number][] {
	return [
		[hw, bot + ch * 0.5],
		[hw, top - ch],
		[hw - ch, top],
		[-(hw - ch), top],
		[-hw, top - ch],
		[-hw, bot + ch * 0.5],
		[-(hw - ch * 0.5), bot],
		[hw - ch * 0.5, bot],
	];
}

/** A flat plate from a convex side profile ([z, y] points), `t` thick in x. */
function fin(pts: [number, number][], t: number): THREE.BufferGeometry {
	// Lofted along local z (the thickness), then turned so z becomes x.
	const g = loft([
		{ z: -t / 2, pts: pts.map(([z, y]) => [z, y]) },
		{ z: t / 2, pts: pts.map(([z, y]) => [z, y]) },
	]);
	g.applyMatrix4(new THREE.Matrix4().makeRotationY(-Math.PI / 2));
	return g;
}

/** Wedge: low, sharp and faceted, with a canopy and a tall swept wing. */
function wedge(g: Gated) {
	g.set({ body: 2 });
	g.add(
		loft([
			{ z: -0.5, pts: chamfer(0.3, 0.5, 0.12, 0.08) },
			{ z: 0.05, pts: chamfer(0.31, 0.47, 0.12, 0.08) },
			{ z: 0.6, pts: chamfer(0.27, 0.34, 0.12, 0.07) },
			{ z: 1.18, pts: chamfer(0.19, 0.19, 0.12, 0.04) },
		]),
		I,
		"paint",
		P,
		true,
	);
	// Canopy in front of the driver (visor tint), and a dark intake.
	g.add(
		loft([
			{ z: 0.02, pts: chamfer(0.22, 0.62, 0.42, 0.06) },
			{ z: 0.24, pts: chamfer(0.2, 0.56, 0.42, 0.06) },
			{ z: 0.5, pts: chamfer(0.14, 0.42, 0.36, 0.03) },
		]),
		I,
		"paint",
		V,
		true,
	);
	// Head light slits at the nose.
	for (const s of [-1, 1])
		g.add(
			box(0.12, 0.025, 0.12),
			mat(s * 0.15, 0.2, 1.04, 0.22, s * -0.3, 0),
			"windowLit",
			0,
			true,
		);
	// Side pods with an accent skirt and an air scoop.
	for (const s of [-1, 1]) {
		g.add(
			loft([
				{ z: -0.3, pts: chamfer(0.075, 0.36, 0.12, 0.04) },
				{ z: 0.36, pts: chamfer(0.075, 0.28, 0.12, 0.04) },
			]),
			mat(s * 0.47, 0, 0),
			"paint",
			P,
			true,
		);
		g.add(box(0.16, 0.04, 0.64), mat(s * 0.47, 0.13, 0.03), "paint", A, true);
		g.add(
			box(0.1, 0.1, 0.03),
			mat(s * 0.47, 0.27, 0.355, -0.6, 0, 0),
			"darkMetal",
			0,
			true,
		);
	}
	// Front splitter.
	g.add(
		loft([
			{ z: 1.0, pts: chamfer(0.62, 0.16, 0.11, 0.02) },
			{ z: 1.24, pts: chamfer(0.56, 0.14, 0.11, 0.02) },
		]),
		I,
		"paint",
		A,
		true,
	);
	// Engine, angled pipes, rear diffuser.
	g.add(rbox(0.48, 0.26, 0.4, 0.04), mat(0, 0.33, -0.78), "darkMetal");
	for (const s of [-1, 1])
		pipe(g, v3(s * 0.14, 0.34, -0.96), v3(s * 0.16, 0.33, -1.18), 0.045, 1.2);
	g.add(rbox(1.3, 0.1, 0.12, 0.03), mat(0, 0.2, -1.04), "darkMetal", 0, true);
	// Swept twin struts, a tall wing and big angled end plates.
	for (const s of [-1, 1])
		g.add(
			fin(
				[
					[-0.75, 0.42],
					[-0.95, 0.42],
					[-1.08, 1.04],
					[-0.98, 1.04],
				],
				0.04,
			),
			mat(s * 0.2, 0, 0),
			"paint",
			A,
			true,
		);
	const wing = frame(0, 1.08, -1.06, 0.1);
	g.add(
		loft([
			{ z: -0.18, pts: chamfer(0.62, 0.025, -0.025, 0.02) },
			{ z: 0.16, pts: chamfer(0.62, 0.02, -0.02, 0.015) },
		]),
		wing,
		"paint",
		P,
		true,
	);
	for (const s of [-1, 1])
		g.add(
			fin(
				[
					[-0.82, 0.92],
					[-1.28, 0.94],
					[-1.26, 1.18],
					[-0.94, 1.16],
				],
				0.04,
			),
			mat(s * 0.62, 0, 0),
			"paint",
			A,
			true,
		);
	for (const s of [-1, 1])
		plate(
			g,
			2,
			frame(s * 0.546, 0.23, 0.03, 0, (s * Math.PI) / 2, 0),
			0.28,
			0.12,
		);
	const top = frame(0, 0.275, 0.86, Math.atan2(0.15, 0.58));
	decals(g, 2, [
		[top, 0.36, 0.4],
		[sub(wing, 0, 0.026, 0), 1.18, 0.32],
	]);
}

/** Buggy: a roll cage with a light bar, bull bar, spare tyre and a whip flag. */
function buggy(g: Gated) {
	g.set({ body: 3 });
	const tube = (a: THREE.Vector3, b: THREE.Vector3, ch: Ch = P, r = 0.034) =>
		g.add(limb(a, b, r, r, 5, 1), I, ch === 0 ? "darkMetal" : "paint", ch);
	const top = (s: number) => v3(s * 0.42, 1.45, -0.6);
	// Roll cage over the driver.
	for (const s of [-1, 1]) {
		tube(v3(s * 0.33, 0.18, -0.56), top(s));
		tube(top(s), v3(s * 0.36, 0.48, 0.38));
		tube(v3(s * 0.4, 0.24, -0.26), v3(s * 0.4, 0.24, 0.38), A, 0.042);
		tube(v3(s * 0.34, 0.62, -0.57), v3(s * 0.4, 0.24, -0.26));
		g.add(sphere(0.05, 7, 5), mat(s * 0.36, 0.48, 0.38), "paint", A);
	}
	tube(top(-1), top(1));
	tube(v3(-0.36, 0.48, 0.38), v3(0.36, 0.48, 0.38));
	// Light bar on the hoop: two big round lamps.
	g.add(box(0.56, 0.06, 0.08), mat(0, 1.5, -0.6), "darkMetal", 0, true);
	for (const s of [-1, 1]) {
		g.add(
			cyl(0.075, 0.065, 0.08, 10),
			mat(s * 0.16, 1.58, -0.58, Math.PI / 2, 0, 0),
			"darkMetal",
		);
		g.add(
			new THREE.CircleGeometry(0.062, 10),
			mat(s * 0.16, 1.58, -0.538),
			"windowLit",
		);
	}
	// Nose: a rounded skid box (number board on its face) and a bull bar.
	g.add(
		rbox(0.6, 0.24, 0.34, 0.08, 2),
		mat(0, 0.34, 0.88, -0.12, 0, 0),
		"paint",
		P,
	);
	tube(v3(-0.48, 0.18, 1.13), v3(0.48, 0.18, 1.13), A, 0.048);
	tube(v3(-0.4, 0.18, 1.13), v3(-0.4, 0.5, 1.1), A, 0.04);
	tube(v3(0.4, 0.18, 1.13), v3(0.4, 0.5, 1.1), A, 0.04);
	tube(v3(-0.4, 0.5, 1.1), v3(0.4, 0.5, 1.1), A, 0.04);
	for (const s of [-1, 1])
		tube(v3(s * 0.28, 0.18, 1.13), v3(s * 0.26, 0.22, 0.86), A, 0.035);
	// Big open engine with upright stacks.
	g.add(rbox(0.56, 0.4, 0.42, 0.06), mat(0, 0.4, -0.82), "darkMetal");
	g.add(box(0.36, 0.1, 0.3), mat(0, 0.64, -0.82), "metal", 0, true);
	for (const s of [-1, 1])
		pipe(g, v3(s * 0.2, 0.55, -0.88), v3(s * 0.2, 1.02, -0.9), 0.05, 1.2);
	// Spare tyre on the back.
	g.add(
		wheelLathe(
			[
				[0.55, -0.5],
				[0.9, -0.5],
				[1, -0.3],
				[1, 0.3],
				[0.9, 0.5],
				[0.55, 0.5],
			],
			14,
		),
		mat(0, 0.56, -1.13, 0, Math.PI / 2, 0, 0.13, 0.2, 0.2),
		"tyre",
	);
	g.add(
		cyl(0.11, 0.11, 0.1, 10),
		mat(0, 0.56, -1.13, Math.PI / 2, 0, 0),
		"paint",
		A,
	);
	g.add(rbox(1.2, 0.1, 0.12, 0.04), mat(0, 0.2, -1.04), "paint", A);
	// Whip with a pennant off the cage.
	whip(g, v3(-0.42, 1.47, -0.6), v3(-0.45, 1.98, -0.65), "flag");
	g.set();
	plate(g, 3, frame(0, 0.36, 1.055, -0.12), 0.3, 0.16);
	decals(g, 3, [[frame(0, 0.461, 0.86, -0.12), 0.5, 0.28]]);
}

// ---------------------------------------------------------------- Driver

const SHOULDER = (s: number, w: number) => v3(s * w, 0.77, -0.27);
const HAND = (s: number) => v3(s * 0.135, 0.665, 0.25);

/** Driver suit / arms per build, plus the shared gloves, legs and neck. */
function driver(g: Gated) {
	const builds = [
		// torso radii, arm radius, shoulder half width
		{ r: [0.19, 0.25, 0.15], arm: 0.058, sw: 0.18 },
		{ r: [0.245, 0.25, 0.19], arm: 0.075, sw: 0.215 },
		{ r: [0.16, 0.25, 0.13], arm: 0.05, sw: 0.16 },
	];
	builds.forEach((b, d) => {
		const [rx = 0, ry = 0, rz = 0] = b.r;
		g.set({ driver: d }).part(GROUP.torso);
		g.add(
			blob(rx, ry, rz, 0.85, 14, 9, (p) => {
				// Narrower waist, fuller chest (a belly on the chunky build).
				const t = p.y / ry;
				const k = d === 1 ? 1 + 0.08 * (1 - t * t) : 1 - 0.1 * (1 - t) * 0.5;
				p.x *= k;
				if (d === 1 && p.z > 0) p.z *= 1 + 0.12 * (1 - t * t);
			}),
			mat(0, 0.6, -0.3, -0.24, 0, 0),
			"paint",
			A,
		);
		// White collar and a dark belt: colour blocking on the suit.
		g.add(
			new THREE.TorusGeometry(rx * 0.55, 0.03, 4, 10),
			mat(0, 0.82, -0.36, Math.PI / 2 - 0.24, 0, 0),
			"white",
		);
		g.add(
			new THREE.TorusGeometry(rx * 0.98, 0.028, 3, 10),
			mat(0, 0.44, -0.27, Math.PI / 2 - 0.24, 0, 0),
			"seat",
		);
		// Chest panel.
		g.add(
			blob(rx * 0.36, 0.08, 0.02, 0.6, 8, 5),
			mat(0, 0.66, -0.3 + rz * 0.92, -0.24, 0, 0),
			"white",
		);
		for (const s of [-1, 1]) {
			g.part(
				GROUP.torso,
				s > 0 ? OP.armL : OP.armR,
				SHOULDER(s, b.sw).toArray(),
			);
			const sh = SHOULDER(s, b.sw);
			const elbow = v3(s * (b.sw + 0.08), 0.6, -0.05);
			g.add(limb(sh, elbow, b.arm * 1.1, b.arm, 6, 1), I, "paint", A);
			g.add(limb(elbow, HAND(s), b.arm, b.arm * 0.9, 6, 1), I, "paint", A);
			if (d === 1)
				g.add(
					blob(0.1, 0.07, 0.11, 0.7, 8, 5),
					mat(sh.x, sh.y + 0.03, sh.z, 0, 0, s * -0.35),
					"paint",
					P,
				);
			// Glove with a cuff.
			const hand = HAND(s);
			const gr = d === 1 ? 0.085 : 0.072;
			g.add(
				blob(gr, gr * 0.9, gr, 1, 8, 6),
				mat(hand.x, hand.y, hand.z),
				"white",
			);
			g.add(
				cyl(gr * 0.9, gr * 0.85, 0.05, 6),
				mat(
					hand.x - (hand.x - elbow.x) * 0.15,
					hand.y + (elbow.y - hand.y) * 0.15,
					hand.z - (hand.z - elbow.z) * 0.15,
					-1.3,
					0,
					s * 0.35,
				),
				"paint",
				H,
			);
		}
		if (d === 2) {
			// Scarf: a collar and two tails streaming back over the seat back
			// (clear of it at full flutter and lean: test/kartgeo.test.ts).
			g.part(GROUP.torso);
			g.add(
				new THREE.TorusGeometry(0.105, 0.04, 5, 10),
				mat(0, 0.855, -0.31, Math.PI / 2 - 0.3, 0, 0),
				"paint",
				H,
			);
			const root = v3(0.02, 0.86, -0.41);
			g.part(GROUP.torso, OP.flutter, root.toArray());
			g.add(
				new THREE.BoxGeometry(0.1, 0.022, 0.42, 1, 1, 6),
				mat(0.06, 0.865, -0.605, -0.15, 0.18, 0.1),
				"paint",
				H,
			);
			g.add(
				new THREE.BoxGeometry(0.08, 0.022, 0.32, 1, 1, 5),
				mat(-0.04, 0.87, -0.57, -0.22, -0.22, -0.1),
				"paint",
				H,
			);
		}
	});
	// Shared: legs, shoes, neck.
	g.set();
	for (const s of [-1, 1]) {
		const hip = v3(s * 0.1, 0.33, -0.16);
		const knee = v3(s * 0.12, 0.44, 0.2);
		const foot = v3(s * 0.12, 0.3, 0.48);
		g.add(limb(hip, knee, 0.075, 0.065, 5, 1), I, "paint", A);
		g.add(limb(knee, foot, 0.065, 0.055, 5, 1), I, "paint", A);
		g.add(
			blob(0.06, 0.055, 0.09, 0.8, 6, 4),
			mat(foot.x, foot.y, foot.z + 0.04),
			"seat",
		);
	}
	g.part(GROUP.head, OP.none, NECK);
	g.add(cyl(0.065, 0.075, 0.12, 10), mat(0, 0.88, -0.31), "skin");
	g.set();
}

// ---------------------------------------------------------------- Helmets

/** Helmet centre and the shell squash (sy, sz). */
const HC = v3(0, 1.11, -0.29);
const SY = 0.95;
const SZ = 1.05;

/** Point on a helmet shell of radius r at yaw (left +) and theta (from the top). */
function onShell(r: number, yaw: number, theta: number, c = HC): THREE.Vector3 {
	return v3(
		Math.sin(theta) * Math.sin(yaw) * r,
		Math.cos(theta) * r * SY,
		Math.sin(theta) * Math.cos(yaw) * r * SZ,
	).add(c);
}

/** Shell, visor and a pair of cartoon eyes behind the visor. */
function head(
	g: Gated,
	r: number,
	visorTall: number,
	visorWide: number,
	c = HC,
) {
	g.add(
		new THREE.SphereGeometry(r, 18, 12),
		mat(c.x, c.y, c.z, 0, 0, 0, 1, SY, SZ),
		"paint",
		H,
	);
	const t0 = 1.32 - visorTall / 2;
	g.add(
		new THREE.SphereGeometry(
			r + 0.008,
			16,
			4,
			Math.PI / 2 - visorWide,
			visorWide * 2,
			t0,
			visorTall,
		),
		mat(c.x, c.y, c.z, 0, 0, 0, 1, SY, SZ),
		"paint",
		V,
	);
	// Eyes: whites blink, pupils blink and glance into turns.
	const pose = g.save();
	for (const s of [-1, 1]) {
		const yaw = s * 0.36;
		const theta = 1.36;
		const p = onShell(r + 0.016, yaw, theta, c);
		const n = p.clone().sub(c).normalize();
		const f = facing(p, n);
		g.part(GROUP.head, OP.lid, p.toArray());
		g.add(blob(r * 0.2, r * 0.27, 0.02, 1, 8, 6), f, "white");
		g.part(GROUP.head, OP.pupil, p.toArray());
		g.add(
			blob(r * 0.1, r * 0.145, 0.015, 1, 7, 5),
			sub(f, s * 0.004, -0.004, 0.012),
			"ink",
		);
		g.add(sphere(r * 0.032, 4, 3), sub(f, r * 0.04, r * 0.06, 0.024), "white");
	}
	g.restore(pose);
}

function helmets(g: Gated) {
	// 0 classic: a stripe over the top and a chin bar.
	g.set({ helmet: 0 }).part(GROUP.head, OP.none, NECK);
	const R = 0.255;
	head(g, R, 0.62, 0.95);
	for (const [a0, len] of [
		[Math.PI / 2 - 0.13, 0.26],
		[(3 * Math.PI) / 2 - 0.13, 0.26],
	] as const)
		g.add(
			new THREE.SphereGeometry(
				R + 0.007,
				3,
				8,
				a0,
				len,
				0,
				a0 < Math.PI ? 0.96 : 1.9,
			),
			mat(HC.x, HC.y, HC.z, 0, 0, 0, 1, SY, SZ),
			"paint",
			A,
		);
	g.add(
		blob(0.13, 0.05, 0.06, 0.8, 8, 5),
		mat(HC.x, HC.y - R * 0.68, HC.z + R * 0.78, 0.35, 0, 0),
		"paint",
		H,
	);
	// 1 crest: a swept fin front to back.
	g.set({ helmet: 1 }).part(GROUP.head, OP.none, NECK);
	head(g, R, 0.58, 0.95);
	g.add(
		fin(
			[
				[0.17, 0.12],
				[0.04, 0.27],
				[-0.2, 0.33],
				[-0.34, 0.2],
				[-0.18, 0.12],
			],
			0.035,
		),
		mat(HC.x, HC.y, HC.z),
		"paint",
		A,
		true,
	);
	// 2 bubble: a big round dome with a ball antenna.
	g.set({ helmet: 2 }).part(GROUP.head, OP.none, NECK);
	const RB = 0.29;
	const HB = HC.clone().add(v3(0, 0.03, 0));
	head(g, RB, 0.9, 1.15, HB);
	const base = onShell(RB, 0.4, 0.5, HB);
	whip(g, base, base.clone().add(v3(0.06, 0.24, -0.06)), "ball", GROUP.head);
	// 3 ears: two round-tipped ears with an accent lining.
	g.set({ helmet: 3 }).part(GROUP.head, OP.none, NECK);
	head(g, R, 0.62, 0.95);
	for (const s of [-1, 1]) {
		const base = onShell(R - 0.02, s * 0.5, 0.62);
		const tip = base.clone().add(v3(s * 0.07, 0.15, -0.01));
		g.add(limb(base, tip, 0.075, 0.018, 7, 2), I, "paint", H);
		g.add(
			limb(
				base.clone().add(v3(0, 0.01, 0.035)),
				tip.clone().add(v3(-s * 0.012, -0.03, 0.03)),
				0.045,
				0.01,
				6,
				2,
			),
			I,
			"paint",
			A,
		);
	}
	screen(g);
	g.set();
}

/**
 * 4 screen: a rounded, flat-fronted shell with a dark screen in an accent
 * bezel, round ear pods, and a glowing face that changes with the moment
 * (neutral eyes that blink, ^ ^ when celebrating, > < when hit, narrowed
 * eyes when boosting or drifting hard).
 */
function screen(g: Gated) {
	g.set({ helmet: 4 }).part(GROUP.head, OP.none, NECK);
	const c = HC.clone().add(v3(0, 0.01, 0));
	const FRONT = 0.19;
	g.add(
		blob(0.265, 0.25, 0.27, 0.78, 18, 12, (p) => {
			if (p.z > FRONT) p.z = FRONT + (p.z - FRONT) * 0.2;
		}),
		mat(c.x, c.y, c.z),
		"paint",
		H,
	);
	const z = c.z + FRONT + 0.014;
	g.add(slab(0.4, 0.27, 0.02, 0.1), mat(c.x, c.y - 0.01, z), "paint", A, true);
	g.add(
		slab(0.35, 0.22, 0.02, 0.08),
		mat(c.x, c.y - 0.01, z + 0.008),
		"ink",
		0,
		true,
	);
	for (const s of [-1, 1]) {
		g.add(
			cyl(0.075, 0.075, 0.07, 12),
			mat(c.x + s * 0.255, c.y - 0.01, c.z - 0.01, 0, 0, Math.PI / 2),
			"paint",
			A,
		);
		g.add(
			cyl(0.04, 0.04, 0.08, 8),
			mat(c.x + s * 0.27, c.y - 0.01, c.z - 0.01, 0, 0, Math.PI / 2),
			"darkMetal",
		);
	}
	// The face, just proud of the screen.
	const fz = z + 0.02;
	const fy = c.y + 0.005;
	const bar = (len: number, t: number) => slab(len, t, 0.006, t / 2);
	for (const s of [-1, 1]) {
		const x = c.x + s * 0.075;
		g.part(GROUP.head, OP.face, [x, fy, fz]);
		g.add(slab(0.05, 0.08, 0.006, 0.024), mat(x, fy, fz), "paint", GLOW, true);
		// ^ ^
		g.part(GROUP.head, OP.faceHappy, [x, fy, fz]);
		for (const k of [-1, 1])
			g.add(
				bar(0.05, 0.018),
				mat(x + k * 0.016, fy, fz, 0, 0, -k * 0.75),
				"paint",
				GLOW,
				true,
			);
		// > < (pointing at each other)
		g.part(GROUP.head, OP.faceHurt, [x, fy, fz]);
		for (const k of [-1, 1])
			g.add(
				bar(0.05, 0.018),
				mat(x, fy + k * 0.014, fz, 0, 0, s * k * 0.6),
				"paint",
				GLOW,
				true,
			);
		// Narrowed eyes, inner ends down.
		g.part(GROUP.head, OP.faceFocus, [x, fy, fz]);
		g.add(
			bar(0.062, 0.03),
			mat(x, fy - 0.01, fz, 0, 0, s * 0.32),
			"paint",
			GLOW,
			true,
		);
	}
	// A little smile when happy.
	g.part(GROUP.head, OP.faceHappy, [c.x, fy - 0.06, fz]);
	g.add(
		new THREE.TorusGeometry(0.03, 0.007, 3, 8, Math.PI),
		mat(c.x, fy - 0.05, fz, 0, 0, Math.PI),
		"paint",
		GLOW,
		true,
	);
}

/** Every body, helmet, driver, decal and number plate in one geometry. */
export function buildBody(): THREE.BufferGeometry {
	const g = new Gated(BODY_SLOTS);
	// Shared: chassis tray, axles, seat, steering.
	// Narrow enough that steered front wheels clear it.
	g.add(box(0.66, 0.1, 1.85), mat(0, 0.15, 0), "darkMetal", 0, true);
	g.add(
		cyl(0.04, 0.04, 1.3, 6),
		mat(0, REAR_R, -0.62, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	g.add(
		cyl(0.035, 0.035, 1.2, 6),
		mat(0, FRONT_R, 0.66, 0, 0, Math.PI / 2),
		"darkMetal",
	);
	g.add(rbox(0.5, 0.1, 0.44, 0.04), mat(0, 0.27, -0.22), "seat");
	const [sx, sy, sz] = SEAT_BACK.size;
	const [px, py, pz] = SEAT_BACK.at;
	g.add(rbox(sx, sy, sz, 0.045), mat(px, py, pz, SEAT_BACK.tilt), "seat");
	g.add(
		cyl(0.025, 0.025, 0.46, 6),
		mat(0, 0.45, 0.5, -0.85, 0, 0),
		"darkMetal",
	);
	g.add(
		new THREE.TorusGeometry(0.14, 0.028, 4, 12),
		mat(0, 0.645, 0.3, -0.55, 0, 0),
		"seat",
	);
	g.add(
		cyl(0.045, 0.045, 0.03, 8),
		mat(0, 0.64, 0.3, Math.PI / 2 - 0.55, 0, 0),
		"paint",
		A,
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
	/** A disc on the axis, `w` wide in x. */
	const disc = (r: number, w: number, color: ColorName, ch: Ch = 0, seg = 16) =>
		g.add(cyl(r, r, w, seg), mat(0, 0, 0, 0, 0, Math.PI / 2), color, ch);
	/** Something repeated `n` times around the axle. */
	const around = (
		n: number,
		geo: () => THREE.BufferGeometry,
		r: number,
		color: ColorName,
		ch: Ch = 0,
		x = 0,
		flat = false,
		phase = 0,
	) => {
		for (let k = 0; k < n; k++) {
			const a = ((k + phase) / n) * Math.PI * 2;
			g.add(
				geo(),
				mat(x, Math.cos(a) * r, Math.sin(a) * r, a),
				color,
				ch,
				flat,
			);
		}
	};
	// Shared: a round-shouldered tyre.
	g.add(
		wheelLathe(
			[
				[0.6, -0.47],
				[0.88, -0.5],
				[1.0, -0.37],
				[1.0, 0.37],
				[0.88, 0.5],
				[0.6, 0.47],
			],
			16,
		),
		I,
		"tyre",
	);
	// 0 classic: paint dish, five chrome spokes and a hub nut.
	g.set({ wheel: 0 });
	disc(0.62, 0.9, "paint", A, 14);
	around(5, () => box(1.0, 0.38, 0.1), 0.32, "darkMetal", 0, 0, true);
	disc(0.2, 1.08, "chrome", 0, 6);
	// 1 disc: a slick with a flat aero cap and a contrasting ring.
	g.set({ wheel: 1 });
	disc(0.66, 0.96, "paint", A, 16);
	for (const s of [-1, 1])
		g.add(
			new THREE.TorusGeometry(0.46, 0.03, 3, 16),
			mat(s * 0.47, 0, 0, 0, Math.PI / 2, 0),
			"white",
		);
	disc(0.28, 1.08, "paint", P, 12);
	// 2 spokes: a dark deep rim with six thin chrome spokes.
	g.set({ wheel: 2 });
	disc(0.64, 0.86, "darkMetal", 0, 16);
	around(6, () => box(0.9, 0.46, 0.06), 0.38, "chrome", 0, 0, true);
	for (const s of [-1, 1]) {
		g.add(
			new THREE.TorusGeometry(0.6, 0.04, 3, 16),
			mat(s * 0.44, 0, 0, 0, Math.PI / 2, 0),
			"chrome",
		);
	}
	disc(0.22, 1.1, "paint", P, 10);
	// 3 chunky: deep dish, bolts and big staggered knobs.
	g.set({ wheel: 3 });
	disc(0.52, 0.92, "paint", A, 10);
	disc(0.26, 1.0, "metal", 0, 6);
	disc(0.15, 1.1, "darkMetal", 0, 6);
	for (let k = 0; k < 12; k++) {
		const a = (k / 12) * Math.PI * 2;
		const x = k % 2 ? 0.18 : -0.18;
		g.add(
			box(0.5, 0.14, 0.3),
			mat(x, Math.cos(a) * 0.97, Math.sin(a) * 0.97, a),
			"tyreSide",
			0,
			true,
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
	const shown = (i: number) => {
		let d = -opt.getX(i);
		for (let k = 0; k < 4; k++) d += sel.getComponent(i, k) * (look[k] ?? 0);
		const bit = opt.getY(i);
		const on = bit === 0 || Math.floor(mask / bit) % 2 === 1;
		return Math.abs(d) < 0.5 && on;
	};
	const idx = geo.index;
	const count = idx ? idx.count : sel.count;
	const at = (j: number) => (idx ? idx.getX(j) : j);
	const keep: number[] = [];
	for (let t = 0; t + 2 < count; t += 3) {
		const a = at(t);
		if (shown(a)) keep.push(a, at(t + 1), at(t + 2));
	}
	const out = new THREE.BufferGeometry();
	for (const [name, size] of [
		["position", 3],
		["normal", 3],
		["uv", 2],
		["kpart", 4],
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
