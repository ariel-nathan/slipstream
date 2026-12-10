/**
 * Ghost racer: records the local kart through every flying lap (a lap that
 * starts at the line, so lap 2 onward), keeps the fastest per track seed, and
 * replays it from the line on later flying laps with live splits at each gate.
 * Client-side only: it reads sim frames and never feeds anything back.
 */
import {
	emptyKartView,
	isDefaultRules,
	type KartState,
	type KartView,
	TICK_RATE,
	type Track,
	type World,
} from "../../sim/index.ts";
import { TAU } from "../../sim/math.ts";
import type { GhostView } from "../render/ghost.ts";
import { Flag, h, Text } from "../ui/dom.ts";
import { GHOST_STEP, type GhostLap, POSE_FLOATS, Pose } from "./codec.ts";
import { loadGhost, saveGhost } from "./store.ts";

/** A gap this long between observed ticks (a hitch, a hidden tab) spoils the lap. */
const MAX_GAP = 20;
/** Seconds the ghost takes to fade out after its lap ends. */
const END_FADE = 0.6;
/** Consecutive samples further apart than this are a respawn: no blending. */
const JUMP = 12;

function angleLerp(a: number, b: number, t: number): number {
	let d = (b - a) % TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return a + d * t;
}

/** Raw per-tick poses of the lap being driven. */
class Recording {
	private t: number[] = [];
	private p: number[] = [];
	readonly splits: number[];
	private valid = true;

	constructor(gates: number) {
		this.splits = new Array<number>(Math.max(0, gates - 1)).fill(-1);
	}

	/** Pose `offset` ticks after the line (the first may land a few ticks in). */
	add(offset: number, k: KartState): void {
		const last = this.t[this.t.length - 1];
		if (last !== undefined && offset <= last) return;
		if (offset - (last ?? 0) > MAX_GAP) this.valid = false;
		this.t.push(offset);
		this.p.push(k.x, k.y, k.z, k.yaw, k.upX, k.upY, k.upZ, k.steer, k.drift);
	}

	/** Resampled to GHOST_STEP, or null if the lap can't be trusted. */
	finish(ticks: number, length: number): GhostLap | null {
		const t = this.t;
		const p = this.p;
		if (
			!this.valid ||
			t.length === 0 ||
			(t[t.length - 1] as number) < ticks ||
			this.splits.some((s) => s < 0)
		)
			return null;
		const n = Math.floor(ticks / GHOST_STEP) + 1;
		const poses = new Float32Array(n * POSE_FLOATS);
		let j = 0;
		for (let i = 0; i < n; i++) {
			const o = i * GHOST_STEP;
			while (j < t.length - 2 && (t[j + 1] as number) < o) j++;
			const t0 = t[j] as number;
			const t1 = t[j + 1] ?? t0;
			const u = t1 > t0 ? Math.min(1, Math.max(0, (o - t0) / (t1 - t0))) : 0;
			const a = j * POSE_FLOATS;
			const b = Math.min(j + 1, t.length - 1) * POSE_FLOATS;
			const out = i * POSE_FLOATS;
			for (let f = 0; f < POSE_FLOATS; f++) {
				const va = p[a + f] as number;
				const vb = p[b + f] as number;
				poses[out + f] =
					f === Pose.yaw
						? angleLerp(va, vb, u)
						: f === Pose.drift
							? u < 0.5
								? va
								: vb
							: va + (vb - va) * u;
			}
		}
		return { length, ticks, splits: this.splits.slice(), poses };
	}
}

/** A ghost pose to draw; also a KartView so interpolateKart can fill it. */
export function ghostView(): GhostView & KartView {
	return { ...emptyKartView(), opacity: 0 };
}

/** HUD row with a live split ("Ghost −0.42"); place it under the timers. */
export class SplitRow {
	readonly el: HTMLDivElement;
	readonly on: Flag;
	private value: Text;
	private ahead: Flag;

	constructor(label: string) {
		const v = h("span", "v");
		this.el = h("div", "sub ghost-split", h("span", "lbl", label), v);
		this.value = new Text(v);
		this.on = new Flag(this.el, "on");
		this.ahead = new Flag(this.el, "ahead");
	}

	/** Show a gap (seconds; negative: ahead) with a little pop. */
	show(seconds: number): void {
		const s = Math.round(seconds * 100) / 100;
		this.value.set(`${s < 0 ? "−" : "+"}${Math.abs(s).toFixed(2)}`);
		this.ahead.set(s <= 0);
		if (!document.documentElement.classList.contains("calm"))
			this.el.animate(
				[
					{ transform: "scale(1.12)", filter: "brightness(1.5)" },
					{ transform: "scale(1)", filter: "brightness(1)" },
				],
				{ duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" },
			);
	}
}

export interface GhostSummary {
	/** Seconds. */
	best: number;
	/** Beaten during the last race. */
	improved: boolean;
}

export class GhostRacer {
	private row = new SplitRow("Ghost");
	/** HUD row with the live split ("Ghost −0.42"); place it under the timers. */
	readonly el = this.row.el;
	private hasSplit = false;

	/** Track code of the track being raced (saved with its ghost), null for a seed's. */
	code: Uint8Array | null = null;
	private seed = -1;
	private length = 0;
	private best: GhostLap | null = null;
	private improved = false;

	private synced = false;
	private lastTick = -1;
	private lap = 0;
	private nextGate = 0;
	private rec: Recording | null = null;
	/** Tick the lap being recorded began (the sim's exact crossing tick). */
	private recStart = -1;
	/** Tick the ghost on screen left the line (-1: none). */
	private playStart = -1;
	/** The lap being replayed (the best when this lap began). */
	private playing: GhostLap | null = null;
	private readonly view = ghostView();

	/** New race (or back to the title): forget the lap in progress. */
	reset(): void {
		this.synced = false;
		this.lastTick = -1;
		this.rec = null;
		this.recStart = -1;
		this.playStart = -1;
		this.playing = null;
		this.improved = false;
		this.hasSplit = false;
		this.row.on.set(false);
	}

	/** Best ghost lap on this track, for the results screen. */
	summary(): GhostSummary | null {
		return this.best
			? { best: this.best.ticks / TICK_RATE, improved: this.improved }
			: null;
	}

	/**
	 * Call once per frame while the local player races. Records, splits, and
	 * returns the ghost pose to draw (null: none), in step with the karts drawn
	 * between `prev` and `curr` at `alpha`.
	 */
	frame(
		w: World,
		track: Track,
		local: number,
		alpha: number,
		enabled: boolean,
	): GhostView | null {
		if (track.seed !== this.seed || track.length !== this.length) {
			this.seed = track.seed;
			this.length = track.length;
			this.best = loadGhost(this.seed, this.length);
			this.reset();
		}
		if (w.tick < this.lastTick) this.reset();
		if (w.tick !== this.lastTick) {
			this.lastTick = w.tick;
			const k = w.karts[local];
			if (k) this.observe(w, track, k);
		}
		this.row.on.set(enabled && this.hasSplit);
		return enabled ? this.pose(w, alpha) : null;
	}

	private observe(w: World, track: Track, k: KartState): void {
		if (!this.synced) {
			this.synced = true;
			this.lap = k.lap;
			this.nextGate = k.nextGate;
			return;
		}
		if (k.lap !== this.lap) {
			const crossed = k.lap > this.lap && w.phase !== "countdown";
			// Frames sample the sim, so the crossing tick comes from the sim.
			if (crossed && this.rec) {
				this.rec.add(w.tick - this.recStart, k);
				const lap = this.rec.finish(k.lapTick - this.recStart, track.length);
				// Best laps only count under standard rules (speed classes and
				// boosts would make the saved ghost unbeatable or trivial).
				if (lap) this.lapDone(lap, isDefaultRules(w.rules));
			}
			this.rec = null;
			if (!crossed) this.playStart = -1;
			// A flying lap starts here (not the one begun at GO, not after the flag).
			else if (k.lap >= 1 && k.lap < w.laps && k.finishTick < 0) {
				this.rec = new Recording(track.gates.length);
				this.recStart = k.lapTick;
				this.playStart = k.lapTick;
				this.playing = this.best;
			}
			this.lap = k.lap;
			this.nextGate = k.nextGate;
		} else if (k.nextGate !== this.nextGate) {
			const g = this.nextGate;
			if (this.rec && g >= 1 && k.nextGate === (g + 1) % track.gates.length) {
				const at = k.gateTick - this.recStart;
				this.rec.splits[g - 1] = at;
				const ref = this.playing?.splits[g - 1];
				if (ref !== undefined) this.split((at - ref) / TICK_RATE);
			}
			this.nextGate = k.nextGate;
		}
		this.rec?.add(w.tick - this.recStart, k);
	}

	private lapDone(lap: GhostLap, standard: boolean): void {
		const ref = this.playing;
		if (ref) this.split((lap.ticks - ref.ticks) / TICK_RATE);
		if (standard && (!this.best || lap.ticks < this.best.ticks)) {
			this.best = lap;
			this.improved = true;
			lap.code = this.code;
			saveGhost(this.seed, lap);
		}
	}

	private split(seconds: number): void {
		this.row.show(seconds);
		this.hasSplit = true;
	}

	private pose(w: World, alpha: number): GhostView | null {
		const g = this.playing;
		if (!g || this.playStart < 0) return null;
		// The karts on screen sit between prev (tick - 1) and curr.
		const t = w.tick - 1 + alpha - this.playStart;
		let fade = 1;
		if (t > g.ticks) {
			fade = 1 - (t - g.ticks) / (END_FADE * TICK_RATE);
			if (fade <= 0) return null;
		}
		sample(g, Math.max(0, Math.min(t, g.ticks)), this.view);
		this.view.opacity = fade;
		return this.view;
	}
}

/** Pose `t` ticks into the lap: Catmull-Rom position, blended the rest. */
function sample(g: GhostLap, t: number, out: GhostView): void {
	const p = g.poses;
	const n = Math.floor(p.length / POSE_FLOATS);
	const f = t / GHOST_STEP;
	const i = Math.max(0, Math.min(n - 2, Math.floor(f)));
	let u = Math.max(0, Math.min(1, f - i));
	const at = (k: number) => Math.max(0, Math.min(n - 1, k)) * POSE_FLOATS;
	const b1 = at(i);
	const b2 = at(i + 1);
	let b0 = at(i - 1);
	let b3 = at(i + 2);
	const dist = (a: number, b: number) =>
		Math.hypot(
			(p[a] as number) - (p[b] as number),
			(p[a + 2] as number) - (p[b + 2] as number),
		);
	const seg = dist(b1, b2);
	if (seg > JUMP) u = u < 0.5 ? 0 : 1;
	if (dist(b0, b1) > JUMP) b0 = b1;
	if (dist(b2, b3) > JUMP) b3 = b2;
	const u2 = u * u;
	const u3 = u2 * u;
	const cr = (o: number) => {
		const p0 = p[b0 + o] as number;
		const p1 = p[b1 + o] as number;
		const p2 = p[b2 + o] as number;
		const p3 = p[b3 + o] as number;
		return (
			0.5 *
			(2 * p1 +
				(p2 - p0) * u +
				(2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
				(3 * p1 - p0 - 3 * p2 + p3) * u3)
		);
	};
	const lerp = (o: number) =>
		(p[b1 + o] as number) + ((p[b2 + o] as number) - (p[b1 + o] as number)) * u;
	out.x = cr(Pose.x);
	out.y = cr(Pose.y);
	out.z = cr(Pose.z);
	out.yaw = angleLerp(
		p[b1 + Pose.yaw] as number,
		p[b2 + Pose.yaw] as number,
		u,
	);
	out.upX = lerp(Pose.upX);
	out.upY = lerp(Pose.upY);
	out.upZ = lerp(Pose.upZ);
	out.steer = lerp(Pose.steer);
	out.drift = (p[(u < 0.5 ? b1 : b2) + Pose.drift] as number) ?? 0;
	out.speed = seg > JUMP ? 0 : seg / (GHOST_STEP / TICK_RATE);
}
