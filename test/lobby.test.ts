// Lobby rooms: ready -> countdown -> race -> back to the lobby, and host
// migration, driving a Room directly over in-memory connections.
import { expect, test } from "bun:test";
import { NetClient } from "../src/net/client.ts";
import {
	type ClientMsg,
	decodeServer,
	encodeClient,
	LOBBY_COUNTDOWN_TICKS,
	type LobbyState,
	Msg,
	type ServerMsg,
} from "../src/net/protocol.ts";
import type { Connection } from "../src/net/transport.ts";
import { Room } from "../src/server/room.ts";
import { TICK_RATE } from "../src/sim/index.ts";

const TICK_MS = 1000 / TICK_RATE;

/** A player: sends client messages, keeps what the room said last. */
function connect(room: Room, name: string) {
	const got: ServerMsg[] = [];
	let toRoom: (d: Uint8Array, reliable: boolean) => void = () => {};
	let onClose = () => {};
	const conn: Connection = {
		send: (d) => {
			const m = decodeServer(d);
			if (m) got.push(m);
		},
		onMessage: (fn) => {
			toRoom = fn;
		},
		onClose: (fn) => {
			onClose = fn;
		},
		close: () => onClose(),
	};
	room.join(conn);
	const send = (m: ClientMsg) => toRoom(encodeClient(m), true);
	send({ type: Msg.Join, name, time: 0 });
	const welcome = got.find((m) => m.type === Msg.Welcome);
	if (welcome?.type !== Msg.Welcome) throw new Error("no welcome");
	return {
		id: welcome.playerId,
		send,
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

test("everyone ready counts down, races, and the room returns to the lobby with the replay kept", () => {
	const room = new Room({ seed: 7, karts: 12, lobby: true });
	let now = 0;
	const run = (ticks: number) => {
		for (let i = 0; i < ticks; i++) {
			now += TICK_MS;
			room.advance(now);
		}
	};
	const a = connect(room, "Ada");
	const b = connect(room, "Bo");
	expect(a.lobby().hostId).toBe(a.id);
	run(30);
	expect(room.lobby.phase).toBe("lobby");
	expect(a.kart()).toBe(-1); // the preview race has no seats

	// Only the host sets up the race; a guest's Settings are ignored.
	b.send({
		type: Msg.Settings,
		settings: { seed: 99, laps: 5, items: false, bots: 0 },
	});
	expect(room.lobby.settings.seed).toBe(7);
	b.send({ type: Msg.Ready, ready: true, watch: false });
	a.send({
		type: Msg.Settings,
		settings: { seed: 7, laps: 1, items: true, bots: 2 },
	});
	expect(b.lobby().settings).toEqual({
		seed: 7,
		laps: 1,
		items: true,
		bots: 2,
	});
	// A settings change un-readies the others.
	expect(b.lobby().members.find((m) => m.id === b.id)?.ready).toBe(false);

	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	expect(b.lobby().countdown).toBe(LOBBY_COUNTDOWN_TICKS);
	// Un-ready cancels; ready again restarts the count.
	b.send({ type: Msg.Ready, ready: false, watch: false });
	expect(b.lobby().countdown).toBe(-1);
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(LOBBY_COUNTDOWN_TICKS - 5);
	expect(room.lobby.phase).toBe("lobby");
	run(10);
	expect(a.lobby().phase).toBe("race");
	expect([a.kart(), b.kart()]).toEqual([0, 1]);
	expect(room.state.karts.length).toBe(4); // 2 players + 2 bots
	expect(room.state.laps).toBe(1);

	// Joiners after the start watch the race.
	run(4 * TICK_RATE);
	const c = connect(room, "Cy");
	expect(c.kart()).toBe(-1);
	const raceId = a.race().raceId;

	// The bots finish, the results show, then everyone is back in the lobby.
	let ticks = 0;
	while (room.lobby.phase === "race" && ticks < 200 * TICK_RATE) {
		run(TICK_RATE);
		ticks += TICK_RATE;
	}
	const lobby = c.lobby();
	expect(lobby.phase).toBe("lobby");
	expect(lobby.members.map((m) => [m.name, m.ready, m.kart])).toEqual([
		["Ada", false, -1],
		["Bo", false, -1],
		["Cy", false, -1],
	]);
	// The finished race's replay is still there to watch.
	expect(lobby.lastRace).toBe(raceId);
	expect(a.race().raceId).not.toBe(raceId); // the lobby preview
	a.send({ type: Msg.ReplayRequest, raceId, from: 0 });
	expect(a.replay()?.chunk?.complete).toBe(true);
});

test("the host passes to the longest-present member, and a lone member starts at once", () => {
	// karts 1: no bots, so the grid is exactly the racing members.
	const room = new Room({ seed: 3, karts: 1, lobby: true });
	const a = connect(room, "Ada");
	const b = connect(room, "Bo");
	const c = connect(room, "Cy");
	a.leave();
	expect(c.lobby().hostId).toBe(b.id);
	// Not the host: Start is ignored while others are in the room.
	c.send({ type: Msg.Start });
	expect(room.lobby.phase).toBe("lobby");
	b.leave();
	expect(c.lobby().hostId).toBe(c.id);
	// Alone: Ready starts the race straight away.
	c.send({ type: Msg.Ready, ready: true, watch: false });
	expect(c.lobby().phase).toBe("race");
	expect(c.kart()).toBe(0);
	// The last racer leaving ends the race.
	const d = connect(room, "Di");
	expect(d.kart()).toBe(-1);
	c.leave();
	expect(d.lobby()).toMatchObject({ phase: "lobby", hostId: d.id });
});

test("the lobby preview runs in the client: the room neither steps nor snapshots it", () => {
	const room = new Room({ seed: 3, karts: 2, laps: 1, lobby: true });
	let now = 0;
	const toClient: ((d: Uint8Array) => void)[] = [];
	let toRoom: (d: Uint8Array) => void = () => {};
	let snapshots = 0;
	room.join({
		send: (d) => {
			if (decodeServer(d)?.type === Msg.Snapshot) snapshots++;
			for (const fn of toClient) fn(d);
		},
		onMessage: (fn) => {
			toRoom = (d) => fn(d, true);
		},
		onClose: () => {},
		close: () => {},
	});
	const client = new NetClient(
		{
			send: (d) => toRoom(d),
			onMessage: (fn) => {
				toClient.push((d) => fn(d, true));
			},
			onClose: () => {},
			close: () => {},
		},
		{ name: "Ada", now: () => now },
	);
	const raceId = client.raceId;
	let finished = false;
	let looped = false;
	for (let i = 0; i < 20 * 60 * TICK_RATE && !looped; i++) {
		now += TICK_MS;
		room.advance(now);
		const before = client.tick;
		const { curr } = client.update(now);
		if (curr.phase === "finished") finished = true;
		if (client.tick < before) looped = true;
	}
	expect(finished).toBe(true); // the bots raced it to the end, client-side
	expect(looped).toBe(true); // ...and it started over
	expect(client.raceId).toBe(raceId); // without a new race from the room
	expect(room.tick).toBe(0);
	expect(snapshots).toBe(0);
	expect(room.msUntilNextTick()).toBeGreaterThan(TICK_MS);
});
