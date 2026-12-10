// Test helpers: drive a Room directly over in-memory connections, on a fake
// clock, the way a page talks to it over the wire.
import {
	type ClientMsg,
	decodeServer,
	encodeClient,
	type LobbyState,
	Msg,
	type ServerMsg,
} from "../src/net/protocol.ts";
import type { Connection } from "../src/net/transport.ts";
import type { PlayerIdentity, Room } from "../src/server/room.ts";
import { Replay, TICK_RATE } from "../src/sim/index.ts";

const TICK_MS = 1000 / TICK_RATE;

/** Steps `room` by whole ticks on a fake clock. */
export function clock(room: Room) {
	let now = 0;
	room.advance(now);
	return (ticks: number) => {
		for (let i = 0; i < ticks; i++) {
			now += TICK_MS;
			room.advance(now);
		}
	};
}

/**
 * A player: sends client messages, keeps what the room said. `early`
 * replaces the usual Join: frames delivered the moment the room listens
 * (as RoomDO flushes frames that arrived before the room took the socket).
 */
export function connect(
	room: Room,
	name: string,
	opts: { identity?: PlayerIdentity; early?: Uint8Array[] } = {},
) {
	const got: ServerMsg[] = [];
	const sizes: number[] = [];
	let toRoom: (d: Uint8Array, reliable: boolean) => void = () => {};
	let onClose = () => {};
	let closed = false;
	const conn: Connection = {
		send: (d) => {
			const m = decodeServer(d);
			if (!m) return;
			got.push(m);
			sizes.push(d.length);
		},
		onMessage: (fn) => {
			toRoom = fn;
			for (const d of opts.early ?? []) fn(d, true);
		},
		onClose: (fn) => {
			onClose = fn;
		},
		close: () => {
			if (closed) return;
			closed = true;
			onClose();
		},
	};
	room.join(conn, opts.identity);
	const send = (m: ClientMsg) => toRoom(encodeClient(m), true);
	if (!opts.early) send({ type: Msg.Join, name, time: 0 });
	const welcome = got.find((m) => m.type === Msg.Welcome);
	return {
		id: welcome?.type === Msg.Welcome ? welcome.playerId : 0,
		got,
		sizes,
		send,
		get closed() {
			return closed;
		},
		leave: () => conn.close(),
		/** Last Lobby message received (what the UI shows). */
		lobby(): LobbyState {
			for (let i = got.length - 1; i >= 0; i--) {
				const m = got[i];
				if (m?.type === Msg.Lobby) return m.lobby;
			}
			throw new Error("no lobby");
		},
		/** This player's race per the last Race message. */
		race() {
			for (let i = got.length - 1; i >= 0; i--) {
				const m = got[i];
				if (m?.type === Msg.Race || m?.type === Msg.Welcome) return m.race;
			}
			throw new Error("no race");
		},
		kart(): number {
			return this.race().kartIndex;
		},
		/** The last Replay answer. */
		replay() {
			for (let i = got.length - 1; i >= 0; i--) {
				const m = got[i];
				if (m?.type === Msg.Replay) return m;
			}
			return null;
		},
	};
}

/**
 * The room's recorded race, fetched by a new viewer chunk by chunk as the
 * client does, until `done(replay)`. Throws if a request goes unanswered or
 * a chunk doesn't fit.
 */
export function fetchReplay(
	room: Room,
	done: (r: Replay) => boolean = (r) => r.complete,
): { replay: Replay; chunks: number } {
	const viewer = connect(room, "viewer");
	const raceId = viewer.race().raceId;
	let replay: Replay | null = null;
	let chunks = 0;
	while (!replay || !done(replay)) {
		const seen = viewer.got.length;
		viewer.send({ type: Msg.ReplayRequest, raceId, from: replay?.end ?? 0 });
		const m = viewer.got.slice(seen).find((x) => x.type === Msg.Replay);
		if (m?.type !== Msg.Replay || !m.chunk) throw new Error("no replay");
		replay ??= new Replay(m.chunk.seed, m.chunk.kartCount);
		if (!replay.append(m.chunk)) throw new Error("chunk did not fit");
		chunks++;
	}
	return { replay, chunks };
}
