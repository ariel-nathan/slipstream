/**
 * Open road edges: where a skyway track has no barrier, so a kart that runs
 * off the road falls (world.ts constrain) and is put back a moment later.
 *
 * Rails follow difficulty (docs/map-concepts.md): the outside of every real
 * corner is railed (that is where a drift slides wide), both sides of the
 * tight ones, the start straight, the jumps (run-up to landing), the item
 * pod rows and the hazards (oil, mud, sweepers: nobody gets knocked into the
 * void). What stays open is easy road: straights and gentle sweepers. Rails
 * start well before a corner, and short gaps between rails are closed, so an
 * open stretch is always long enough to read.
 *
 * Pure function of the track (cached per Track), so every peer agrees.
 * Other environments have no open edges (null), and their physics are
 * untouched.
 */
import { Feature, trackFeatures } from "./features.ts";
import { podSpots } from "./items.ts";
import { mod } from "./math.ts";
import type { Track } from "./types.ts";

/** Bits of openEdges(track)[i]: that side of sample i has no barrier. */
export const EDGE_LEFT = 1;
export const EDGE_RIGHT = 2;

/** Curvature (1/m, widely smoothed) from which a corner's outside is railed... */
const RAIL_OUTSIDE_K = 1 / 50;
/** ...and from which both sides are. */
const RAIL_BOTH_K = 1 / 30;
/** Rails reach this far (m) before and after a corner or a hazard. */
const RAIL_LEAD = 18;
/** Open stretches shorter than this (m) are railed. */
const MIN_OPEN = 45;
/** Kept railed around the start line (m behind, ahead). */
const START_BEHIND = 110;
const START_AHEAD = 90;

const cache = new WeakMap<Track, Uint8Array | null>();

/** Does this track's environment have open edges at all? */
export function hasOpenEdges(track: Track): boolean {
	return track.theme.env === "skyway";
}

/** Per sample, EDGE_LEFT | EDGE_RIGHT bits of the open sides; null = walls everywhere. */
export function openEdges(track: Track): Uint8Array | null {
	if (cache.has(track)) return cache.get(track) ?? null;
	const out = hasOpenEdges(track) ? buildEdges(track) : null;
	cache.set(track, out);
	return out;
}

/** True if side `side` (+1 right, -1 left) is open at arc length s. */
export function edgeOpen(
	edges: Uint8Array,
	track: Track,
	s: number,
	side: number,
): boolean {
	let i = Math.floor(mod(s, track.length) / track.spacing + 0.5);
	if (i >= track.count) i = 0;
	return ((edges[i] as number) & (side > 0 ? EDGE_RIGHT : EDGE_LEFT)) !== 0;
}

function buildEdges(track: Track): Uint8Array {
	const n = track.count;
	const sp = track.spacing;
	const L = track.length;
	const idx = (s: number) => {
		const i = Math.floor(mod(s, L) / sp);
		return i >= n ? 0 : i;
	};
	// Widely smoothed curvature: a corner, not a wiggle.
	const r = Math.max(1, Math.round(12 / sp));
	const k = new Float64Array(n);
	let acc = 0;
	for (let o = -r; o <= r; o++) acc += track.curvature[mod(o, n)] as number;
	for (let i = 0; i < n; i++) {
		k[i] = acc / (2 * r + 1);
		acc +=
			(track.curvature[(i + r + 1) % n] as number) -
			(track.curvature[mod(i - r, n)] as number);
	}
	// Railed bits per sample (1 left, 2 right), before the lead-in spread.
	const rail = new Uint8Array(n);
	const both = (a: number, b: number) => {
		for (let s = a; s <= b; s += sp) rail[idx(s)] = 3;
	};
	for (let i = 0; i < n; i++) {
		const v = k[i] as number;
		const a = Math.abs(v);
		if (a > RAIL_BOTH_K) rail[i] = 3;
		// Turning right (v > 0) throws a kart to the left.
		else if (a > RAIL_OUTSIDE_K)
			rail[i] = (rail[i] as number) | (v > 0 ? 1 : 2);
	}
	// Spread rails RAIL_LEAD either way.
	const lead = Math.round(RAIL_LEAD / sp);
	const spread = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const b = rail[i] as number;
		if (!b) continue;
		for (let o = -lead; o <= lead; o++) {
			const j = mod(i + o, n);
			spread[j] = (spread[j] as number) | b;
		}
	}
	rail.set(spread);
	both(L - START_BEHIND, L + START_AHEAD);
	for (const j of track.jumps) both(j.s - j.run - 30, j.s + 70);
	for (const f of trackFeatures(track)) {
		if (
			f.kind !== Feature.Oil &&
			f.kind !== Feature.Mud &&
			f.kind !== Feature.Sweeper &&
			f.kind !== Feature.Bollard
		)
			continue;
		both(f.s - RAIL_LEAD, f.s + f.len + RAIL_LEAD);
	}
	const pods = podSpots(track);
	for (let i = 0; i < pods.length; i += 4) {
		const s = pods[i]?.s ?? 0;
		both(s - 15, s + 15);
	}
	// Open = not railed; then close open runs that are too short to read.
	const out = new Uint8Array(n);
	const minRun = Math.round(MIN_OPEN / sp);
	for (const bit of [1, 2]) {
		let origin = -1;
		for (let i = 0; i < n; i++)
			if ((rail[i] as number) & bit) {
				origin = i;
				break;
			}
		if (origin < 0) {
			for (let i = 0; i < n; i++) out[i] = (out[i] as number) | bit;
			continue;
		}
		let runStart = -1;
		for (let q = 1; q <= n; q++) {
			const i = (origin + q) % n;
			const open = !((rail[i] as number) & bit);
			if (open && runStart < 0) runStart = q;
			if (!open && runStart >= 0) {
				if (q - runStart >= minRun)
					for (let p = runStart; p < q; p++) {
						const j = (origin + p) % n;
						out[j] = (out[j] as number) | bit;
					}
				runStart = -1;
			}
		}
	}
	return out;
}
