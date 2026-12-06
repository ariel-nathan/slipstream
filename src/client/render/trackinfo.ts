// Derived, render-only data about a Track: a spatial hash of samples for fast
// "how far is the road?" queries, per-sample curvature and bounds. The city
// alley (sim branch.ts) counts as road too, and the canal as water.
import {
	type Alley,
	type Track,
	type TrackCanal,
	trackAlley,
} from "../../sim/index.ts";

const CELL = 16;
/** The canal's water lies this far (m) below the street at its bridges. */
const CANAL_DROP = 1.6;

export interface Nearest {
	/** Sample index of the closest main-road centreline point (on the alley: the one it maps to). */
	i: number;
	/** Horizontal distance to that point (on the alley: to the alley's centreline). */
	d: number;
	/** Distance beyond the road edge (negative = on the road). */
	edge: number;
	/** The closest road is the alley, at its sample `ai`. */
	alley?: boolean;
	ai?: number;
}

export class TrackInfo {
	readonly track: Track;
	readonly count: number;
	/** Signed curvature (1/m), positive = turning toward `right`. Smoothed. */
	readonly curvature: Float32Array;
	readonly minX: number;
	readonly maxX: number;
	readonly minZ: number;
	readonly maxZ: number;
	readonly minY: number;
	readonly maxY: number;
	readonly maxHalfWidth: number;
	/** The city alley (a second road), or null. */
	readonly alley: Alley | null;
	/** The city canal, or null. */
	readonly canal: TrackCanal | null;
	/** The canal's water level (street level at the bridges, less a drop); NaN without one. */
	readonly canalWaterY: number;
	private readonly cells = new Map<number, number[]>();
	/** The alley's bounding box: minX, maxX, minZ, maxZ. */
	private readonly alleyBox: number[];

	constructor(track: Track) {
		this.track = track;
		this.alley = trackAlley(track);
		this.canal = track.canal ?? null;
		const box = [Infinity, -Infinity, Infinity, -Infinity];
		if (this.alley) {
			const P = this.alley.position;
			for (let k = 0; k < this.alley.count; k++) {
				box[0] = Math.min(box[0] as number, P[k * 3] as number);
				box[1] = Math.max(box[1] as number, P[k * 3] as number);
				box[2] = Math.min(box[2] as number, P[k * 3 + 2] as number);
				box[3] = Math.max(box[3] as number, P[k * 3 + 2] as number);
			}
		}
		this.alleyBox = box;
		const n = track.count;
		this.count = n;
		let minX = Infinity;
		let maxX = -Infinity;
		let minZ = Infinity;
		let maxZ = -Infinity;
		let minY = Infinity;
		let maxY = -Infinity;
		let mhw = 0;
		for (let i = 0; i < n; i++) {
			const x = this.px(i);
			const y = this.py(i);
			const z = this.pz(i);
			minX = Math.min(minX, x);
			maxX = Math.max(maxX, x);
			minY = Math.min(minY, y);
			maxY = Math.max(maxY, y);
			minZ = Math.min(minZ, z);
			maxZ = Math.max(maxZ, z);
			mhw = Math.max(mhw, this.halfWidth(i));
			const key = this.key(Math.floor(x / CELL), Math.floor(z / CELL));
			let list = this.cells.get(key);
			if (!list) {
				list = [];
				this.cells.set(key, list);
			}
			list.push(i);
		}
		this.minX = minX;
		this.maxX = maxX;
		this.minZ = minZ;
		this.maxZ = maxZ;
		this.minY = minY;
		this.maxY = maxY;
		this.maxHalfWidth = mhw;
		let water = Number.NaN;
		if (this.canal) {
			water = Infinity;
			const L = track.length;
			for (const b of this.canal.bridges)
				for (const off of [-17, 17]) {
					const s = (((b + off) % L) + L) % L;
					const i = Math.round(s / track.spacing) % n;
					water = Math.min(water, this.py(i) - CANAL_DROP);
				}
		}
		this.canalWaterY = water;

		// Curvature from the heading change over +-k samples, then smoothed.
		const raw = new Float32Array(n);
		const k = Math.max(1, Math.round(4 / track.spacing));
		for (let i = 0; i < n; i++) {
			const a = (i - k + n) % n;
			const b = (i + k) % n;
			const ax = track.tangent[a * 3] as number;
			const az = track.tangent[a * 3 + 2] as number;
			const bx = track.tangent[b * 3] as number;
			const bz = track.tangent[b * 3 + 2] as number;
			const cross = ax * bz - az * bx;
			const dot = ax * bx + az * bz;
			const ang = Math.atan2(cross, dot);
			// right = (-tz, 0, tx) for a flat road; turning toward right means the
			// tangent rotates toward right -> cross (a x b).y < 0.
			raw[i] = -ang / (2 * k * track.spacing);
		}
		const sm = new Float32Array(n);
		const w = Math.max(1, Math.round(10 / track.spacing));
		let acc = 0;
		for (let j = -w; j <= w; j++) acc += raw[(j + n) % n] as number;
		for (let i = 0; i < n; i++) {
			sm[i] = acc / (2 * w + 1);
			acc -= raw[(i - w + n) % n] as number;
			acc += raw[(i + w + 1) % n] as number;
		}
		this.curvature = sm;
	}

	private key(cx: number, cz: number): number {
		return (cx + 4096) * 8192 + (cz + 4096);
	}

	px(i: number): number {
		return this.track.position[i * 3] as number;
	}
	py(i: number): number {
		return this.track.position[i * 3 + 1] as number;
	}
	pz(i: number): number {
		return this.track.position[i * 3 + 2] as number;
	}
	halfWidth(i: number): number {
		return (this.track.width[i] as number) / 2;
	}

	/** Closest sample within maxR metres (horizontal), or null; `withAlley` false: the main road only. */
	nearest(
		x: number,
		z: number,
		maxR: number,
		withAlley = true,
	): Nearest | null {
		const r = Math.ceil(maxR / CELL);
		const cx = Math.floor(x / CELL);
		const cz = Math.floor(z / CELL);
		let best = -1;
		let bestD = maxR * maxR;
		for (let gx = cx - r; gx <= cx + r; gx++) {
			for (let gz = cz - r; gz <= cz + r; gz++) {
				const list = this.cells.get(this.key(gx, gz));
				if (!list) continue;
				for (const i of list) {
					const dx = x - this.px(i);
					const dz = z - this.pz(i);
					const d = dx * dx + dz * dz;
					if (d < bestD) {
						bestD = d;
						best = i;
					}
				}
			}
		}
		const a = this.alley;
		let ai = -1;
		let aEdge = Infinity;
		let aD = 0;
		if (a && withAlley && this.nearAlley(x, z, maxR + a.width)) {
			const P = a.position;
			const hw = a.width / 2;
			const lim = (maxR + hw) * (maxR + hw);
			for (let k = 0; k < a.count; k++) {
				const dx = x - (P[k * 3] as number);
				const dz = z - (P[k * 3 + 2] as number);
				const d2 = dx * dx + dz * dz;
				if (d2 > lim) continue;
				const d = Math.sqrt(d2);
				if (d - hw < aEdge && d <= maxR) {
					aEdge = d - hw;
					aD = d;
					ai = k;
				}
			}
		}
		const mainEdge =
			best >= 0 ? Math.sqrt(bestD) - this.halfWidth(best) : Infinity;
		if (a && ai >= 0 && aEdge < mainEdge) {
			const L = this.track.length;
			const s = (((a.sMap[ai] as number) % L) + L) % L;
			const i = Math.floor(s / this.track.spacing) % this.count;
			return { i, d: aD, edge: aEdge, alley: true, ai };
		}
		if (best < 0) return null;
		const d = Math.sqrt(bestD);
		return { i: best, d, edge: d - this.halfWidth(best) };
	}

	/** Is (x, z) within `r` of the alley's bounding box? */
	private nearAlley(x: number, z: number, r: number): boolean {
		const b = this.alleyBox;
		return (
			x > (b[0] as number) - r &&
			x < (b[1] as number) + r &&
			z > (b[2] as number) - r &&
			z < (b[3] as number) + r
		);
	}

	/**
	 * Horizontal distance beyond the canal's quay edge (negative = over the
	 * water); Infinity without a canal.
	 */
	canalEdge(x: number, z: number): number {
		const c = this.canal;
		if (!c) return Infinity;
		const wx = x - c.x;
		const wz = z - c.z;
		// A box: square ends, so the quays close it off.
		const along = wx * c.dx + wz * c.dz;
		const ex = Math.abs(wz * c.dx - wx * c.dz) - c.half;
		const et = Math.max(c.t0 - along, along - c.t1);
		if (ex <= 0 && et <= 0) return Math.max(ex, et);
		const ox = Math.max(ex, 0);
		const ot = Math.max(et, 0);
		return Math.sqrt(ox * ox + ot * ot);
	}

	/**
	 * Lowest road surface height among road samples within maxR, used to keep
	 * terrain under the road (handles crossings / bridges). Returns weight 0..1
	 * of how strongly the road dominates this spot.
	 */
	roadInfluence(
		x: number,
		z: number,
		inner: number,
		outer: number,
		out: { y: number; w: number; edge: number },
	): void {
		const r = Math.ceil((outer + this.maxHalfWidth) / CELL);
		const cx = Math.floor(x / CELL);
		const cz = Math.floor(z / CELL);
		let nearD = Infinity;
		let yNear = 0;
		let edgeNear = Infinity;
		let yFoot = Infinity;
		for (let gx = cx - r; gx <= cx + r; gx++) {
			for (let gz = cz - r; gz <= cz + r; gz++) {
				const list = this.cells.get(this.key(gx, gz));
				if (!list) continue;
				for (const i of list) {
					const dx = x - this.px(i);
					const dz = z - this.pz(i);
					const d = Math.sqrt(dx * dx + dz * dz);
					const hw = this.halfWidth(i);
					const edge = d - hw;
					if (edge > outer) continue;
					// Banked road: the low edge is the one to stay under.
					const ry = this.track.right[i * 3 + 1] as number;
					const low = this.py(i) - Math.abs(ry) * hw;
					if (d < nearD) {
						nearD = d;
						yNear = low;
						edgeNear = edge;
					}
					// Everything whose footprint covers this spot (crossings too).
					if (edge < inner && low < yFoot) yFoot = low;
				}
			}
		}
		const a = this.alley;
		if (a && this.nearAlley(x, z, outer + a.width)) {
			const P = a.position;
			const hw = a.width / 2;
			for (let k = 0; k < a.count; k++) {
				const dx = x - (P[k * 3] as number);
				const dz = z - (P[k * 3 + 2] as number);
				const d = Math.sqrt(dx * dx + dz * dz);
				const edge = d - hw;
				if (edge > outer) continue;
				const low = P[k * 3 + 1] as number;
				if (d < nearD) {
					nearD = d;
					yNear = low;
					edgeNear = edge;
				}
				if (edge < inner && low < yFoot) yFoot = low;
			}
		}
		let w = 0;
		if (edgeNear <= inner) w = 1;
		else if (edgeNear < outer) {
			const t = 1 - (edgeNear - inner) / (outer - inner);
			w = t * t * (3 - 2 * t);
		}
		out.w = w;
		out.y = w > 0 ? Math.min(yNear, yFoot) : 0;
		out.edge = edgeNear;
	}
}
