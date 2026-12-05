// STUB (owned by the net agent, to be replaced): runs the sim in the main
// thread with no networking. The real version talks to a Room (server code)
// running in a Web Worker, predicts every kart and rolls back on snapshots.
import {
	botInput,
	cloneWorld,
	createWorld,
	DT,
	generateTrack,
	type Input,
	MAX_KARTS,
	NEUTRAL_INPUT,
	stepWorld,
	type Track,
	type World,
} from "../sim/index.ts";

export interface SessionOptions {
	seed: number;
	/** Total karts including the local player (bots fill the rest). */
	karts?: number;
	/** Display name for the local player. */
	name?: string;
}

/** What the client renders each frame. */
export interface SessionFrame {
	/** Sim state one tick before `curr`. */
	prev: World;
	curr: World;
	/** Interpolation factor between prev and curr, [0,1]. */
	alpha: number;
}

export interface Session {
	readonly track: Track;
	/** Index of the local player's kart in World.karts. */
	readonly localKart: number;
	/** Latest local input; sampled once per sim tick. */
	setInput(input: Input): void;
	/** Advance to wall-clock time `nowMs` (performance.now()) and return the frame to draw. */
	update(nowMs: number): SessionFrame;
	/** Start a new race on the same session (same or new seed). */
	restart(seed?: number): void;
	close(): void;
}

export async function createLocalSession(
	opts: SessionOptions,
): Promise<Session> {
	let track = generateTrack(opts.seed);
	const kartCount = Math.min(opts.karts ?? MAX_KARTS, MAX_KARTS);
	let world = createWorld(track, kartCount);
	let prev = cloneWorld(world);
	let input: Input = { ...NEUTRAL_INPUT };
	let last = -1;
	let acc = 0;
	const inputs: Input[] = [];
	return {
		get track() {
			return track;
		},
		localKart: 0,
		setInput(i) {
			input = i;
		},
		update(now) {
			if (last < 0) last = now;
			acc += Math.min(0.25, (now - last) / 1000);
			last = now;
			while (acc >= DT) {
				prev = cloneWorld(world);
				for (let i = 0; i < kartCount; i++)
					inputs[i] = i === 0 ? input : botInput(world, track, i, 0.7);
				stepWorld(world, track, inputs);
				acc -= DT;
			}
			return { prev, curr: world, alpha: acc / DT };
		},
		restart(seed) {
			if (seed !== undefined) track = generateTrack(seed);
			world = createWorld(track, kartCount);
			prev = cloneWorld(world);
		},
		close() {},
	};
}
