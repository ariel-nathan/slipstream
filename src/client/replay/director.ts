/**
 * Broadcast director for replays: trackside cameras placed along the track
 * curve (pole cameras on the outside of bends, high ones at hairpins, low
 * ones beside straights), plus the occasional chase or helicopter shot.
 *
 * It picks what to show at each cut: the race leader or the closest battle,
 * or the local player whenever they are near the action (or always, in
 * "Follow me"). Shots last 3-6 s of watching time; trackside cameras pan with
 * the subject and zoom to keep it framed, with a little lag.
 */
import type { KartState, KartView, Track, World } from "../../sim/index.ts";

/** A camera pose for the renderer (world space, FOV in degrees). */
export interface CameraPose {
	x: number;
	y: number;
	z: number;
	lx: number;
	ly: number;
	lz: number;
	fov: number;
}

export type ShotKind = "pole" | "high" | "low" | "chase" | "heli";

export interface DirectorFrame {
	world: World;
	views: readonly KartView[];
	/** Wall-clock seconds since the last frame. */
	dt: number;
	/** Playback speed (1, 2, 4); 0 while paused. */
	speed: number;
	/** Local player's kart, -1 if they did not race. */
	local: number;
	followMe: boolean;
}

export interface DirectorShot {
	kind: ShotKind;
	/** The kart the shot is about (its name goes on screen). */
	target: number;
	/** The kart it is battling with, or -1. */
	rival: number;
	/** null: the renderer's chase camera follows `target`. */
	pose: CameraPose | null;
}

/**
 * World Y the camera must stay above at (x, z) (terrain, scenery tops), or
 * null while the renderer is not showing this track yet.
 */
export type Clearance = (x: number, z: number) => number | null;

interface Spot {
	kind: "pole" | "high" | "low";
	s: number;
	x: number;
	y: number;
	z: number;
}

const MIN_SHOT = 3;
const MAX_SHOT = 6;
/** Karts this close (m of progress) are battling. */
const BATTLE_GAP = 22;
/** The local player counts as near the action within this many metres. */
const NEAR_ACTION = 35;
/** How much the director favours the local player's part of the race. */
const LOCAL_BONUS = 0.25;
/** Time constant (s) over which screen time is forgotten. */
const SCREEN_FADE = 40;
/** Curvature (1/m) that makes a bend worth a pole camera, and a hairpin a high one. */
const BEND = 1 / 70;
const HAIRPIN = 1 / 32;
const STRAIGHT = 1 / 90;
/** Trackside cameras at least this far apart along the track (m). */
const SPOT_GAP = 70;
/** A low camera keeps at least this far (m) from any other camera. */
const LOW_CLEAR = 40;
const FOV_MIN = 6;
const FOV_MAX = 50;

function hash01(n: number): number {
	let h = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
	h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
	h ^= h >>> 16;
	return (h >>> 0) / 4294967296;
}

function damp(rate: number, dt: number): number {
	return 1 - Math.exp(-rate * dt);
}

export class Director {
	private spots: Spot[] | null = null;
	private shot: DirectorShot | null = null;
	private spot: Spot | null = null;
	private shotTime = 0;
	private cuts = 0;
	private heliSide = 1;
	private readonly pose: CameraPose = {
		x: 0,
		y: 0,
		z: 0,
		lx: 0,
		ly: 0,
		lz: 0,
		fov: 40,
	};
	private lastX = 0;
	private lastZ = 0;
	/** Recent screen time per kart (watching seconds, fading over ~40 s). */
	private screen: number[] = [];

	constructor(
		private readonly track: Track,
		private readonly clearance: Clearance,
	) {}

	/** Cut on the next frame (after a seek, or a mode change). */
	reset(): void {
		this.shot = null;
	}

	update(f: DirectorFrame): DirectorShot | null {
		const n = f.world.karts.length;
		if (n === 0 || f.views.length < n) return null;
		this.spots ??= this.buildSpots();
		const want = this.pickFocus(f);
		let shot = this.shot;
		if (shot) {
			const v = f.views[shot.target] as KartView;
			// A respawn teleports the subject: nothing to pan to, cut.
			const jumped = Math.hypot(v.x - this.lastX, v.z - this.lastZ) > 30;
			if (f.speed > 0) {
				this.shotTime += f.dt;
				const fade = Math.exp(-f.dt / SCREEN_FADE);
				for (let k = 0; k < n; k++)
					this.screen[k] = (this.screen[k] ?? 0) * fade;
				this.screen[shot.target] = (this.screen[shot.target] ?? 0) + f.dt;
			}
			const t = this.shotTime;
			const focusMoved =
				want.target !== shot.target &&
				want.target !== shot.rival &&
				(want.rival < 0 || want.rival !== shot.target);
			if (
				jumped ||
				t >= MAX_SHOT ||
				(t >= MIN_SHOT && (focusMoved || this.poorShot(f, shot)))
			)
				shot = null;
		}
		const fresh = !shot;
		if (!shot) shot = this.cut(f, want.target, want.rival);
		this.shot = shot;
		const v = f.views[shot.target] as KartView;
		this.lastX = v.x;
		this.lastZ = v.z;
		if (shot.kind !== "chase") this.aim(f, shot, fresh);
		return shot;
	}

	// ---------------------------------------------------------------- focus

	/** Who the broadcast should be about right now. */
	private pickFocus(f: DirectorFrame): { target: number; rival: number } {
		const karts = f.world.karts;
		const n = karts.length;
		const local = f.local >= 0 && f.local < n ? f.local : -1;
		if (local >= 0 && (f.followMe || f.world.phase === "countdown"))
			return { target: local, rival: this.neighbour(karts, local) };
		const order = karts
			.map((_, i) => i)
			.sort(
				(a, b) => (karts[a] as KartState).place - (karts[b] as KartState).place,
			);
		const racing = (k: number) => (karts[k] as KartState).finishTick < 0;
		const p = (k: number) => (karts[k] as KartState).progress;
		const nearLocal = (k: number) =>
			local >= 0 && Math.abs(p(local) - p(k)) < NEAR_ACTION;
		// Whoever has had the screen a lot lately gives others a turn; the
		// current subject keeps a small edge (no ping-pong between two).
		const cur = this.shot?.target ?? -1;
		const tired = (k: number) => Math.min(0.8, (this.screen[k] ?? 0) / 30);
		const bonus = (t: number, r: number) =>
			(t === local || r === local ? LOCAL_BONUS : 0) +
			(t === cur || r === cur ? 0.15 : 0) -
			tired(t);
		// Candidates: the leader on their own, and every close fight (weighted
		// toward the front of the field).
		const leader = order.find(racing) ?? (order[0] as number);
		let target = leader;
		let rival = -1;
		let best = 1 + bonus(leader, -1);
		for (let r = 0; r + 1 < n; r++) {
			const a = order[r] as number;
			const b = order[r + 1] as number;
			if (!racing(a) || !racing(b)) continue;
			const gap = p(a) - p(b);
			if (gap >= BATTLE_GAP) continue;
			const score =
				1 - gap / BATTLE_GAP + 0.8 * (1 - r / Math.max(1, n - 1)) + bonus(a, b);
			if (score > best) {
				best = score;
				target = a;
				rival = b;
			}
		}
		// The player is near the action: frame them in it (unless they have
		// had the screen for a good while).
		if (
			local >= 0 &&
			local !== target &&
			nearLocal(target) &&
			tired(local) < tired(target) + 0.3
		) {
			rival = rival === local ? target : this.neighbour(karts, local);
			target = local;
		}
		return { target, rival };
	}

	/** The kart closest to `k` in progress within BATTLE_GAP, or -1. */
	private neighbour(karts: readonly KartState[], k: number): number {
		const me = karts[k] as KartState;
		let best = -1;
		let bestGap = BATTLE_GAP;
		for (let i = 0; i < karts.length; i++) {
			if (i === k) continue;
			const gap = Math.abs((karts[i] as KartState).progress - me.progress);
			if (gap < bestGap) {
				bestGap = gap;
				best = i;
			}
		}
		return best;
	}

	// ---------------------------------------------------------------- shots

	private cut(f: DirectorFrame, target: number, rival: number): DirectorShot {
		this.cuts++;
		this.shotTime = 0;
		this.spot = null;
		const prev = this.shot?.kind;
		const k = f.world.karts[target] as KartState;
		const r = hash01(this.cuts * 7919 + target);
		let kind: ShotKind;
		if (f.world.phase === "countdown") kind = prev === "heli" ? "pole" : "heli";
		else {
			const fast = f.speed > 1;
			const pChase = fast ? 0.3 : 0.14;
			const pHeli = fast ? 0.25 : 0.12;
			const follow = prev === "chase" || prev === "heli";
			kind =
				!follow && r < pChase
					? "chase"
					: !follow && r < pChase + pHeli
						? "heli"
						: "pole";
		}
		if (kind === "pole") {
			const spot = this.pickSpot(k, f.speed);
			if (spot) {
				this.spot = spot;
				kind = spot.kind;
			} else kind = prev === "chase" ? "heli" : "chase";
		}
		this.heliSide = hash01(this.cuts) < 0.5 ? -1 : 1;
		return { kind, target, rival, pose: kind === "chase" ? null : this.pose };
	}

	/** A trackside camera the subject will pass in about two seconds. */
	private pickSpot(k: KartState, speed: number): Spot | null {
		const spots = this.spots ?? [];
		const L = this.track.length;
		const w = Math.max(6, Math.hypot(k.vx, k.vz) * Math.max(1, speed));
		const lo = Math.max(10, w * 0.8);
		const hi = Math.max(60, w * 3.2);
		let best: Spot | null = null;
		let bestErr = Infinity;
		for (const sp of spots) {
			const ds = (((sp.s - k.s) % L) + L) % L;
			if (ds < lo || ds > hi) continue;
			const err = Math.abs(ds - w * 1.8);
			if (err < bestErr) {
				bestErr = err;
				best = sp;
			}
		}
		return best;
	}

	/** A trackside shot the subject has long passed, or is far from. */
	private poorShot(f: DirectorFrame, shot: DirectorShot): boolean {
		const sp = this.spot;
		if (!sp) return false;
		const k = f.world.karts[shot.target] as KartState;
		const L = this.track.length;
		let ds = (((sp.s - k.s) % L) + L) % L;
		if (ds > L / 2) ds -= L;
		const d = Math.hypot(sp.x - k.x, sp.z - k.z);
		return ds < -60 || d > 150;
	}

	/** Pan, zoom and (helicopter) fly toward the subject. */
	private aim(f: DirectorFrame, shot: DirectorShot, fresh: boolean): void {
		const p = this.pose;
		const a = f.views[shot.target] as KartView;
		const b = shot.rival >= 0 ? f.views[shot.rival] : undefined;
		const lead = 0.25;
		let cx = a.x + Math.sin(a.yaw) * a.speed * lead;
		let cy = a.y + 0.8;
		let cz = a.z + Math.cos(a.yaw) * a.speed * lead;
		let spread = 0;
		if (b) {
			const d = Math.hypot(b.x - a.x, b.z - a.z);
			if (d < 40) {
				cx = (cx + b.x + Math.sin(b.yaw) * b.speed * lead) / 2;
				cy = (cy + b.y + 0.8) / 2;
				cz = (cz + b.z + Math.cos(b.yaw) * b.speed * lead) / 2;
				spread = d;
			}
		}
		const countdown = f.world.phase === "countdown";
		const sp = this.spot;
		// Half-size of what's framed (m): tight from the trackside, wider from
		// the helicopter so the road around the kart reads too.
		const radius = (countdown ? 12 : sp ? 3.4 : 8) + spread * 0.55;
		const dt = f.dt;
		if (fresh) {
			p.lx = cx;
			p.ly = cy;
			p.lz = cz;
		} else {
			const t = damp(6, dt);
			p.lx += (cx - p.lx) * t;
			p.ly += (cy - p.ly) * t;
			p.lz += (cz - p.lz) * t;
		}
		if (sp) {
			p.x = sp.x;
			p.y = sp.y;
			p.z = sp.z;
		} else {
			// Helicopter: high behind and to one side of the subject, flying after it.
			const k = f.world.karts[shot.target] as KartState;
			const i = this.sampleIndex(k.s);
			const t3 = i * 3;
			const tr = this.track;
			const tx = tr.tangent[t3] as number;
			const tz = tr.tangent[t3 + 2] as number;
			const rx = tr.right[t3] as number;
			const rz = tr.right[t3 + 2] as number;
			const back = countdown ? 34 : 26;
			const side = (countdown ? 10 : 18) * this.heliSide;
			const hx = cx - tx * back + rx * side;
			const hz = cz - tz * back + rz * side;
			let hy = cy + (countdown ? 22 : 24);
			const floor = this.clearance(hx, hz);
			if (floor !== null && hy < floor + 6) hy = floor + 6;
			if (fresh) {
				p.x = hx;
				p.y = hy;
				p.z = hz;
			} else {
				const t = damp(1.6, dt);
				p.x += (hx - p.x) * t;
				p.y += (hy - p.y) * t;
				p.z += (hz - p.z) * t;
			}
		}
		const dist = Math.max(1, Math.hypot(p.lx - p.x, p.ly - p.y, p.lz - p.z));
		const fov = Math.min(
			FOV_MAX,
			Math.max(FOV_MIN, (2 * Math.atan(radius / dist) * 180) / Math.PI),
		);
		// Zoom lags the subject a little, like a camera operator's.
		p.fov = fresh ? fov : p.fov + (fov - p.fov) * damp(2.2, dt);
	}

	private sampleIndex(s: number): number {
		const t = this.track;
		const i = Math.floor((((s % t.length) + t.length) % t.length) / t.spacing);
		return Math.min(t.count - 1, Math.max(0, i));
	}

	// ---------------------------------------------------------------- spots

	/**
	 * Camera spots along the curve: a pole camera on the outside of every
	 * bend's apex (a high one at hairpins) and low ones beside the straights,
	 * each raised (or dropped) so it can see the road around it.
	 */
	private buildSpots(): Spot[] | null {
		const t = this.track;
		const n = t.count;
		const per = Math.max(1, Math.round(15 / t.spacing));
		const curv = new Float64Array(n);
		for (let i = 0; i < n; i++) {
			let sum = 0;
			for (let o = -per; o <= per; o++)
				sum += t.curvature[(((i + o) % n) + n) % n] as number;
			curv[i] = sum / (2 * per + 1);
		}
		const spots: Spot[] = [];
		const near = (s: number, gap: number, kind?: ShotKind) =>
			spots.some((sp) => {
				if (kind && sp.kind !== kind) return false;
				const d = Math.abs(sp.s - s) % t.length;
				return Math.min(d, t.length - d) < gap;
			});
		// Bends: runs of strong curvature; one camera at each apex.
		const start = curv.findIndex((c) => Math.abs(c) < BEND);
		if (start < 0) return spots;
		for (let o = 0; o < n; o++) {
			const i = (start + o) % n;
			if (Math.abs(curv[i] as number) < BEND) continue;
			let apex = i;
			let len = 0;
			while (len < n && Math.abs(curv[(i + len) % n] as number) >= BEND) {
				const j = (i + len) % n;
				if (Math.abs(curv[j] as number) > Math.abs(curv[apex] as number))
					apex = j;
				len++;
			}
			o += len;
			if (len * t.spacing < 12) continue;
			const c = curv[apex] as number;
			const s = apex * t.spacing;
			if (near(s, SPOT_GAP)) continue;
			const hairpin = Math.abs(c) > HAIRPIN;
			// Outside of the bend: turning right (c > 0) puts it on the left.
			const side = c > 0 ? -1 : 1;
			const spot = this.place(
				apex,
				side,
				hairpin ? 10 : 7,
				hairpin ? "high" : "pole",
				hairpin ? 12 : 9,
			);
			if (spot === undefined) return null;
			if (spot) spots.push(spot);
		}
		// Straights: low cameras, alternating sides, clear of the bend cameras
		// and spaced out from each other.
		let side = 1;
		const step = Math.max(1, Math.round(20 / t.spacing));
		for (let i = 0; i < n; i += step) {
			if (Math.abs(curv[i] as number) > STRAIGHT) continue;
			const s = i * t.spacing;
			if (near(s, LOW_CLEAR) || near(s, SPOT_GAP, "low")) continue;
			let spot = this.place(i, side, 3.5, "low", 1.6);
			if (spot === null) spot = this.place(i, -side, 3.5, "low", 1.6);
			if (spot === undefined) return null;
			if (spot) {
				spots.push(spot);
				side = -side;
			}
		}
		spots.sort((a, b) => a.s - b.s);
		return spots;
	}

	/**
	 * A camera `out` metres beyond the road edge on `side`, `height` above the
	 * road, raised until it sees the road 45 m either way. null if that needs
	 * too much height (hills, trees); undefined if the world isn't built yet.
	 */
	private place(
		i: number,
		side: number,
		out: number,
		kind: Spot["kind"],
		height: number,
	): Spot | null | undefined {
		const t = this.track;
		const n = t.count;
		const i3 = i * 3;
		const lat = side * ((t.width[i] as number) / 2 + out);
		const x = (t.position[i3] as number) + (t.right[i3] as number) * lat;
		const z =
			(t.position[i3 + 2] as number) + (t.right[i3 + 2] as number) * lat;
		const base =
			(t.position[i3 + 1] as number) +
			(t.right[i3 + 1] as number) * lat +
			height;
		const here = this.clearance(x, z);
		if (here === null) return undefined;
		let y = Math.max(base, here + 0.8);
		const reach = Math.round(45 / t.spacing);
		for (const o of [-reach, -reach / 2, 0, reach / 2, reach]) {
			const j = (((i + Math.round(o)) % n) + n) % n;
			const j3 = j * 3;
			const px = t.position[j3] as number;
			const py = (t.position[j3 + 1] as number) + 1.2;
			const pz = t.position[j3 + 2] as number;
			for (let k = 1; k < 7; k++) {
				const f = k / 7;
				const top = this.clearance(x + (px - x) * f, z + (pz - z) * f);
				if (top === null) return undefined;
				// The sight line at f must pass above `top` (+ a margin).
				const need = (top + 0.3 - py * f) / (1 - f);
				if (need > y) y = need;
			}
		}
		const slack = kind === "low" ? 2.5 : 8;
		if (y - base > slack) return null;
		return { kind, s: i * t.spacing, x, y, z };
	}
}
