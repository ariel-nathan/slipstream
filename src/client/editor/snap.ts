/**
 * Snapping for a dragged corner: its edges to the neighbouring corners lock
 * to multiples of 15 degrees when they come close (both at once where the
 * two lines cross), otherwise the corner sits on a 5 m grid. The guides are
 * the edges that locked, for the editor to draw.
 */
import { SPEC_EXTENT, SPEC_GRID } from "../../sim/index.ts";

export const SNAP_GRID = 5;
export const SNAP_ANGLE = Math.PI / 12;
/** An edge locks within this angle of a 15 degree step (rad). */
const ANGLE_TOL = (3.5 * Math.PI) / 180;
/** Edges shorter than this (m) don't lock (their angle jumps about). */
const MIN_EDGE = 10;

export interface Guide {
	/** The neighbouring corner the edge comes from. */
	ax: number;
	az: number;
	/** A point past the snapped corner along the locked direction. */
	bx: number;
	bz: number;
}

export interface Snapped {
	x: number;
	z: number;
	guides: Guide[];
}

interface Lock {
	ax: number;
	az: number;
	dx: number;
	dz: number;
	err: number;
}

const clampExtent = (v: number) =>
	Math.max(-SPEC_EXTENT, Math.min(SPEC_EXTENT, v));

const onGrid = (v: number, step: number) =>
	clampExtent(Math.round(v / step) * step);

function lockTo(
	n: { x: number; z: number } | null,
	x: number,
	z: number,
): Lock | null {
	if (!n) return null;
	const dx = x - n.x;
	const dz = z - n.z;
	if (Math.hypot(dx, dz) < MIN_EDGE) return null;
	const a = Math.atan2(dz, dx);
	const s = Math.round(a / SNAP_ANGLE) * SNAP_ANGLE;
	const err = Math.abs(a - s);
	if (err > ANGLE_TOL) return null;
	return { ax: n.x, az: n.z, dx: Math.cos(s), dz: Math.sin(s), err };
}

const guide = (l: Lock, x: number, z: number): Guide => {
	const along = (x - l.ax) * l.dx + (z - l.az) * l.dz + 40;
	return {
		ax: l.ax,
		az: l.az,
		bx: l.ax + l.dx * along,
		bz: l.az + l.dz * along,
	};
};

/** Where a corner dragged to (x, z) goes, between `prev` and `next`. */
export function snapCorner(
	x: number,
	z: number,
	prev: { x: number; z: number } | null,
	next: { x: number; z: number } | null,
	on: boolean,
): Snapped {
	if (!on)
		return { x: onGrid(x, SPEC_GRID), z: onGrid(z, SPEC_GRID), guides: [] };
	const a = lockTo(prev, x, z);
	const b = lockTo(next, x, z);
	if (a && b) {
		// Both edges lock: the corner goes where the two lines cross.
		const den = a.dx * b.dz - a.dz * b.dx;
		if (Math.abs(den) > 0.2) {
			const t = ((b.ax - a.ax) * b.dz - (b.az - a.az) * b.dx) / den;
			const ix = a.ax + a.dx * t;
			const iz = a.az + a.dz * t;
			if (Math.hypot(ix - x, iz - z) < 12) {
				const sx = onGrid(ix, SPEC_GRID);
				const sz = onGrid(iz, SPEC_GRID);
				return { x: sx, z: sz, guides: [guide(a, sx, sz), guide(b, sx, sz)] };
			}
		}
	}
	const l = a && b ? (a.err <= b.err ? a : b) : (a ?? b);
	if (l) {
		const t = (x - l.ax) * l.dx + (z - l.az) * l.dz;
		const sx = onGrid(l.ax + l.dx * t, SPEC_GRID);
		const sz = onGrid(l.az + l.dz * t, SPEC_GRID);
		return { x: sx, z: sz, guides: [guide(l, sx, sz)] };
	}
	return { x: onGrid(x, SNAP_GRID), z: onGrid(z, SNAP_GRID), guides: [] };
}
