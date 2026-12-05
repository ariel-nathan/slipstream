/**
 * Race replays: every kart's input for every tick, plus a keyframe
 * (encodeWorld) every KEYFRAME_TICKS. The sim is deterministic, so this
 * reproduces the race exactly: decode the nearest keyframe at or before a
 * tick and step forward with the recorded inputs. A step costs a few µs, so
 * any seek stays well under a millisecond.
 *
 * The Room records (src/server/room.ts): it is the one place that knows every
 * applied input, bots included (botInput runs outside stepWorld). Clients get
 * the replay in chunks (protocol Msg.Replay) and rebuild it with append().
 *
 * Memory per minute of race, 12 karts: inputs 2 B x 12 x 3600 = 86 KB, plus
 * 12 keyframes of ~3.7 KB = 45 KB, so about 130 KB.
 */
import { TICK_RATE } from "./constants.ts";
import type { Input, Track, World } from "./types.ts";
import { cloneWorld, decodeWorld, encodeWorld, stepWorld } from "./world.ts";

/** A keyframe every 5 s: the longest seek steps 299 ticks (~1.5 ms). */
export const KEYFRAME_TICKS = 5 * TICK_RATE;
/** Longest replay kept (a room that never finishes can't grow it forever). */
export const MAX_REPLAY_TICKS = 20 * 60 * TICK_RATE;

/** A slice of a replay: inputs for ticks from+1..to and the keyframes in [from, to]. */
export interface ReplayChunk {
	seed: number;
	/** The race's track code, if it was a hand-made track (trackcode.ts). */
	code?: Uint8Array | null;
	kartCount: number;
	from: number;
	to: number;
	/** Ticks recorded so far (to < end: ask again at once). */
	end: number;
	/** The recording is over: nothing after `end` will come. */
	complete: boolean;
	/** (to - from) * kartCount values, tick-major. */
	steer: Int8Array;
	buttons: Uint8Array;
	keyframes: { tick: number; world: Uint8Array }[];
}

export class Replay {
	/** Inputs exist for ticks 1..end; the world can be rebuilt for 0..end. */
	end = 0;
	/** No more ticks will be added. */
	complete = false;
	private steer: Int8Array;
	private buttons: Uint8Array;
	/** keyframes[i] is the world at tick i * KEYFRAME_TICKS. */
	private keyframes: (Uint8Array | undefined)[] = [];

	constructor(
		readonly seed: number,
		readonly kartCount: number,
		/** The race's track code (null: the seed's generated track). */
		readonly code: Uint8Array | null = null,
	) {
		const cap = kartCount * 3 * 60 * TICK_RATE;
		this.steer = new Int8Array(cap);
		this.buttons = new Uint8Array(cap);
	}

	/** Start recording a race from its first world (tick 0). */
	static start(
		world: World,
		seed: number,
		code: Uint8Array | null = null,
	): Replay {
		const r = new Replay(seed >>> 0, world.karts.length, code);
		r.keyframes[0] = encodeWorld(world);
		return r;
	}

	/** Record one authoritative step: `world` is at the new tick, stepped with `inputs`. */
	record(world: World, inputs: readonly Input[]): void {
		if (this.complete || world.tick !== this.end + 1) return;
		const n = this.kartCount;
		this.reserve(world.tick * n);
		const o = (world.tick - 1) * n;
		for (let k = 0; k < n; k++) {
			const i = inputs[k];
			this.steer[o + k] = i ? i.steer : 0;
			this.buttons[o + k] = i ? i.buttons : 0;
		}
		this.end = world.tick;
		if (this.end % KEYFRAME_TICKS === 0)
			this.keyframes[this.end / KEYFRAME_TICKS] = encodeWorld(world);
		if (this.end >= MAX_REPLAY_TICKS) this.complete = true;
	}

	/** Input kart `k` used for the step to `tick` (1..end). */
	input(tick: number, k: number, out: Input): Input {
		const o = (tick - 1) * this.kartCount + k;
		out.steer = this.steer[o] ?? 0;
		out.buttons = this.buttons[o] ?? 0;
		return out;
	}

	/** Encoded world at `tick`, if it is a keyframe we have. */
	keyframe(tick: number): Uint8Array | undefined {
		if (tick % KEYFRAME_TICKS !== 0) return undefined;
		return this.keyframes[tick / KEYFRAME_TICKS];
	}

	/** Bytes held (inputs and keyframes), for the debug readout. */
	get bytes(): number {
		let b = this.end * this.kartCount * 2;
		for (const k of this.keyframes) b += k?.length ?? 0;
		return b;
	}

	/** Up to `maxTicks` ticks after `from` (clamped to what is recorded). */
	chunk(from: number, maxTicks: number): ReplayChunk {
		const f = Math.max(0, Math.min(from, this.end));
		const to = Math.min(this.end, f + maxTicks);
		const n = this.kartCount;
		const keyframes: ReplayChunk["keyframes"] = [];
		for (
			let t = Math.ceil(f / KEYFRAME_TICKS) * KEYFRAME_TICKS;
			t <= to;
			t += KEYFRAME_TICKS
		) {
			const world = this.keyframe(t);
			if (world) keyframes.push({ tick: t, world });
		}
		return {
			seed: this.seed,
			code: this.code,
			kartCount: n,
			from: f,
			to,
			end: this.end,
			complete: this.complete,
			steer: this.steer.slice(f * n, to * n),
			buttons: this.buttons.slice(f * n, to * n),
			keyframes,
		};
	}

	/** Add a chunk that continues this replay (others are ignored); true if it did. */
	append(c: ReplayChunk): boolean {
		if (c.kartCount !== this.kartCount || c.seed !== this.seed) return false;
		for (const k of c.keyframes)
			if (k.tick % KEYFRAME_TICKS === 0)
				this.keyframes[k.tick / KEYFRAME_TICKS] ??= k.world;
		if (c.from !== this.end || c.to < c.from) return false;
		const n = this.kartCount;
		this.reserve(c.to * n);
		this.steer.set(c.steer.subarray(0, (c.to - c.from) * n), c.from * n);
		this.buttons.set(c.buttons.subarray(0, (c.to - c.from) * n), c.from * n);
		this.end = c.to;
		this.complete = c.complete && c.to >= c.end;
		return true;
	}

	private reserve(size: number): void {
		if (size <= this.steer.length) return;
		let cap = this.steer.length * 2;
		while (cap < size) cap *= 2;
		const s = new Int8Array(cap);
		s.set(this.steer);
		this.steer = s;
		const b = new Uint8Array(cap);
		b.set(this.buttons);
		this.buttons = b;
	}
}

/**
 * Rebuilds the race from a Replay. seek() jumps anywhere: back, or more than
 * a keyframe interval ahead, it decodes the nearest keyframe at or before the
 * target; otherwise it steps on from the current tick. Either way a seek
 * steps at most KEYFRAME_TICKS. `prev` is the world one tick before `world`
 * (for interpolation).
 */
export class ReplayPlayer {
	world: World;
	prev: World;
	/**
	 * Keyframes that did not match the stepped world (a determinism bug, or a
	 * server on another JS engine disagreeing). The keyframe wins.
	 */
	desyncs = 0;
	private readonly inputs: Input[];

	constructor(
		readonly replay: Replay,
		readonly track: Track,
	) {
		const k0 = replay.keyframe(0);
		if (!k0) throw new Error("replay has no first keyframe");
		this.world = decodeWorld(k0);
		this.prev = this.world;
		this.inputs = Array.from({ length: replay.kartCount }, () => ({
			steer: 0,
			buttons: 0,
		}));
	}

	get tick(): number {
		return this.world.tick;
	}

	/** Rebuild the world at `tick` (clamped to 0..replay.end). */
	seek(tick: number): void {
		const r = this.replay;
		const target = Math.max(0, Math.min(Math.floor(tick), r.end));
		const now = this.world.tick;
		if (target === now) return;
		let key = Math.floor(target / KEYFRAME_TICKS) * KEYFRAME_TICKS;
		while (key > 0 && !r.keyframe(key)) key -= KEYFRAME_TICKS;
		// Playing on steps across keyframes (and checks them, see step());
		// only a jump back or a long jump ahead decodes one.
		if (target < now || (key > now && target - now > KEYFRAME_TICKS)) {
			this.world = decodeWorld(r.keyframe(key) as Uint8Array);
			this.prev = this.world;
		}
		while (this.world.tick < target) {
			if (this.world.tick === target - 1) this.prev = cloneWorld(this.world);
			this.step();
		}
	}

	private step(): void {
		const w = this.world;
		const r = this.replay;
		const t = w.tick + 1;
		for (let k = 0; k < this.inputs.length; k++)
			r.input(t, k, this.inputs[k] as Input);
		stepWorld(w, this.track, this.inputs);
		const key = r.keyframe(w.tick);
		if (key && !sameBytes(encodeWorld(w), key)) {
			this.desyncs++;
			const fixed = decodeWorld(key);
			this.world = fixed;
		}
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
