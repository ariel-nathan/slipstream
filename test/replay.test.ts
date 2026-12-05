// Replays: the Room records a 12-bot race, a client fetches it over the wire
// in chunks, and the rebuilt race matches the original byte for byte.
import { expect, test } from "bun:test";
import {
	decodeServer,
	encodeClient,
	Msg,
	REPLAY_CHUNK_TICKS,
} from "../src/net/protocol.ts";
import type { Connection } from "../src/net/transport.ts";
import { Room } from "../src/server/room.ts";
import {
	encodeWorld,
	generateTrack,
	KEYFRAME_TICKS,
	Replay,
	ReplayPlayer,
	TICK_RATE,
} from "../src/sim/index.ts";

test("a recorded bot race replays byte-identically from inputs and keyframes, also after seeks", () => {
	const SEED = 4242;
	const MID = 2017; // not a keyframe tick
	let mid: Uint8Array | null = null;
	let final: Uint8Array | null = null;
	let finalTick = -1;
	const room = new Room({
		seed: SEED,
		karts: 12,
		onStep(w) {
			if (w.tick === MID) mid = encodeWorld(w);
			// The recording stops 3 s after the finish.
			if (w.phase === "finished" && w.tick - w.phaseTick === 3 * TICK_RATE) {
				final = encodeWorld(w);
				finalTick = w.tick;
			}
		},
	});
	for (let now = 0; !final; now += 250) room.advance(now);
	expect(finalTick % KEYFRAME_TICKS).not.toBe(0);

	// A spectator asks for the replay, chunk by chunk, as the client does.
	const inbox: Uint8Array[] = [];
	let deliver: (d: Uint8Array) => void = () => {};
	const conn: Connection = {
		send: (d) => inbox.push(d),
		onMessage: (h) => {
			deliver = (d) => h(d, true);
		},
		onClose: () => {},
		close: () => {},
	};
	room.join(conn);
	deliver(encodeClient({ type: Msg.Join, name: "viewer", time: 0 }));
	const welcome = decodeServer(inbox[0] as Uint8Array);
	if (welcome?.type !== Msg.Welcome) throw new Error("no welcome");
	const raceId = welcome.race.raceId;
	let replay: Replay | null = null;
	let chunks = 0;
	while (!replay?.complete) {
		inbox.length = 0;
		deliver(
			encodeClient({ type: Msg.ReplayRequest, raceId, from: replay?.end ?? 0 }),
		);
		const m = inbox.map(decodeServer).find((x) => x?.type === Msg.Replay);
		if (m?.type !== Msg.Replay || !m.chunk) throw new Error("no replay");
		replay ??= new Replay(m.chunk.seed, m.chunk.kartCount);
		expect(replay.append(m.chunk)).toBe(true);
		chunks++;
	}
	expect(replay.end).toBe(finalTick);
	expect(chunks).toBe(Math.ceil(finalTick / REPLAY_CHUNK_TICKS));
	const track = generateTrack(replay.seed);

	// Inputs alone: play from the start in frame-sized steps, across every
	// keyframe (each one is checked against the stepped world).
	const a = new ReplayPlayer(replay, track);
	for (let t = 0; t < finalTick; t += 7) a.seek(t);
	a.seek(finalTick);
	expect(a.desyncs).toBe(0);
	expect(encodeWorld(a.world)).toEqual(final as unknown as Uint8Array);

	// Seeks: jump into the middle (from a keyframe), back, then to the end.
	const b = new ReplayPlayer(replay, track);
	b.seek(MID);
	expect(encodeWorld(b.world)).toEqual(mid as unknown as Uint8Array);
	expect(b.prev.tick).toBe(MID - 1);
	b.seek(finalTick);
	expect(encodeWorld(b.world)).toEqual(final as unknown as Uint8Array);
	b.seek(400);
	b.seek(MID);
	expect(encodeWorld(b.world)).toEqual(mid as unknown as Uint8Array);
	expect(b.desyncs).toBe(0);
});
