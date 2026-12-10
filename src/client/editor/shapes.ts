/**
 * Ways to start a track: quick-start shapes (each one drivable as it is, see
 * test/editor.test.ts) and a freehand sketch simplified to corners.
 */
import type { SpecPoint } from "../../sim/index.ts";

export interface QuickShape {
	id: string;
	name: string;
	/** One line on what it is good for. */
	blurb: string;
	points: SpecPoint[];
}

/** A corner: x, z (m), roominess (0..31), and optionally height / banking steps. */
type Corner = [number, number, number, number?, number?];

const corners = (list: Corner[]): SpecPoint[] =>
	list.map(([x, z, pick, elev = 0, bank = 0]) => ({
		x,
		z,
		pick,
		elev,
		width: 0,
		...(bank ? { bank } : {}),
	}));

export const QUICK_SHAPES: readonly QuickShape[] = [
	{
		id: "oval",
		name: "Oval",
		blurb: "Two long straights, two big bends",
		points: corners([
			[-250, -95, 26],
			[250, -95, 26],
			[320, 0, 26],
			[250, 95, 26],
			[-250, 95, 26],
			[-320, 0, 26],
		]),
	},
	{
		id: "bean",
		name: "Bean",
		blurb: "Flowing, with one corner that turns back in",
		points: corners([
			[-260, -60, 22],
			[-130, -140, 22],
			[120, -140, 22],
			[270, -40, 22],
			[200, 110, 20],
			[40, 50, 14],
			[-110, 120, 20],
			[-260, 80, 22],
		]),
	},
	{
		id: "hairpin",
		name: "Hairpin",
		blurb: "A long tongue with a tight turn at its tip",
		points: corners([
			[-250, -130, 20],
			[300, -130, 20],
			[330, 120, 18],
			[180, 120, 12],
			[170, -30, 8],
			[60, -30, 8],
			[50, 120, 12],
			[-250, 120, 20],
		]),
	},
	{
		id: "snake",
		name: "Snake",
		blurb: "Quick left-right bends down one side",
		points: corners([
			[-300, -110, 22],
			[300, -110, 22],
			[300, 110, 20],
			[180, 110, 14],
			[110, 40, 14],
			[30, 120, 14],
			[-50, 40, 14],
			[-130, 120, 14],
			[-300, 110, 20],
		]),
	},
	{
		id: "blocks",
		name: "Blocks",
		blurb: "Square street corners, made for the city",
		points: corners([
			[-260, -160, 8],
			[140, -160, 8],
			[140, -20, 8],
			[260, -20, 8],
			[260, 160, 8],
			[-260, 160, 8],
		]),
	},
	{
		id: "climb",
		name: "Climb",
		blurb: "Up a hill and down again, banked at the top",
		points: corners([
			[-260, -100, 24, 0],
			[220, -100, 24, 6, 3],
			[320, 20, 26, 14, 5],
			[200, 120, 24, 12, 4],
			[-220, 120, 24, 2],
			[-330, 10, 26, 0],
		]),
	},
];

/** Sketches simplify to this many corners. */
export const SKETCH_MIN = 6;
export const SKETCH_MAX = 24;

/**
 * Ramer-Douglas-Peucker on an open polyline: the points that stay within
 * `eps` metres of the original.
 */
function simplify(pts: [number, number][], eps: number): [number, number][] {
	if (pts.length < 3) return pts.slice();
	const keep = new Uint8Array(pts.length);
	keep[0] = 1;
	keep[pts.length - 1] = 1;
	const stack: [number, number][] = [[0, pts.length - 1]];
	while (stack.length) {
		const [a, b] = stack.pop() as [number, number];
		const [ax, az] = pts[a] as [number, number];
		const [bx, bz] = pts[b] as [number, number];
		const dx = bx - ax;
		const dz = bz - az;
		const len = Math.hypot(dx, dz) || 1;
		let worst = -1;
		let at = -1;
		for (let i = a + 1; i < b; i++) {
			const [px, pz] = pts[i] as [number, number];
			const d = Math.abs((px - ax) * dz - (pz - az) * dx) / len;
			if (d > worst) {
				worst = d;
				at = i;
			}
		}
		if (worst > eps && at > 0) {
			keep[at] = 1;
			stack.push([a, at], [at, b]);
		}
	}
	return pts.filter((_, i) => keep[i]);
}

/**
 * RDP on a closed loop (the stroke ends back at its start): split at the
 * point farthest from the start, simplify both halves, join them.
 */
function simplifyLoop(
	stroke: [number, number][],
	eps: number,
): [number, number][] {
	const [x0, z0] = stroke[0] as [number, number];
	let far = 0;
	let farD = -1;
	stroke.forEach(([x, z], i) => {
		const d = Math.hypot(x - x0, z - z0);
		if (d > farD) {
			farD = d;
			far = i;
		}
	});
	const a = simplify(stroke.slice(0, far + 1), eps);
	const b = simplify(
		[...stroke.slice(far), stroke[0] as [number, number]],
		eps,
	);
	return [...a, ...b.slice(1, -1)];
}

/** A closed freehand stroke as SKETCH_MIN..SKETCH_MAX corners (null: too small). */
export function sketchToCorners(
	stroke: [number, number][],
): [number, number][] | null {
	let length = 0;
	for (let i = 1; i < stroke.length; i++) {
		const [ax, az] = stroke[i - 1] as [number, number];
		const [bx, bz] = stroke[i] as [number, number];
		length += Math.hypot(bx - ax, bz - az);
	}
	if (length < 150 || stroke.length < 8) return null;
	let lo = 0.5;
	let hi = 200;
	let best: [number, number][] | null = null;
	for (let it = 0; it < 24; it++) {
		const eps = (lo + hi) / 2;
		const s = simplifyLoop(stroke, eps);
		if (s.length > SKETCH_MAX) lo = eps;
		else {
			best = s;
			if (s.length < SKETCH_MIN + 4) hi = eps;
			else lo = eps;
		}
	}
	let pts = best ?? simplifyLoop(stroke, hi);
	// Corners closer than 12 m merge (they'd fold the road).
	pts = pts.filter((p, i) => {
		const q = pts[(i + 1) % pts.length] as [number, number];
		return i === pts.length - 1 || Math.hypot(q[0] - p[0], q[1] - p[1]) >= 12;
	});
	// Too few: split the longest edges.
	while (pts.length < SKETCH_MIN) {
		let e = 0;
		let el = 0;
		for (let i = 0; i < pts.length; i++) {
			const a = pts[i] as [number, number];
			const b = pts[(i + 1) % pts.length] as [number, number];
			const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
			if (l > el) {
				el = l;
				e = i;
			}
		}
		const a = pts[e] as [number, number];
		const b = pts[(e + 1) % pts.length] as [number, number];
		pts.splice(e + 1, 0, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
	}
	return pts;
}
