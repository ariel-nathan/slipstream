// Lobby rooms: ready -> countdown -> race -> back to the lobby, host
// migration, ranked rules and abuse limits, driving a Room directly over
// in-memory connections.
import { expect, test } from "bun:test";
import { NetClient } from "../src/net/client.ts";
import {
	type ClientMsg,
	cleanName,
	cleanSettings,
	decodeServer,
	encodeClient,
	encodeServer,
	LOBBY_COUNTDOWN_TICKS,
	type LobbyState,
	Msg,
	PROTOCOL_VERSION,
	type ServerMsg,
} from "../src/net/protocol.ts";
import type { Connection } from "../src/net/transport.ts";
import {
	type PlayerIdentity,
	type RaceResult,
	Room,
} from "../src/server/room.ts";
import { cleanRules, LAPS, TICK_RATE } from "../src/sim/index.ts";

const TICK_MS = 1000 / TICK_RATE;

/** Steps `room` by whole ticks on a fake clock. */
function clock(room: Room) {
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
function connect(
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

const join = (name: string) => encodeClient({ type: Msg.Join, name, time: 0 });
const ready = encodeClient({ type: Msg.Ready, ready: true, watch: false });

test("everyone ready counts down, races, and the room returns to the lobby with the replay kept", () => {
	const room = new Room({ seed: 7, karts: 12, lobby: true });
	const run = clock(room);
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
	run(1);
	expect(b.lobby().settings).toMatchObject({
		seed: 7,
		laps: 1,
		items: true,
		bots: 2,
		code: null,
	});
	// A settings change un-readies the others.
	expect(b.lobby().members.find((m) => m.id === b.id)?.ready).toBe(false);

	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	expect(room.lobby.countdown).toBe(LOBBY_COUNTDOWN_TICKS);
	// Un-ready cancels; ready again restarts the count.
	b.send({ type: Msg.Ready, ready: false, watch: false });
	expect(room.lobby.countdown).toBe(-1);
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(60);
	// A newcomer holds the count, and it goes on from there once they are
	// gone: a join/leave loop can't keep the room from starting.
	const left = room.lobby.countdown;
	expect(left).toBeLessThan(LOBBY_COUNTDOWN_TICKS);
	const x = connect(room, "Xi");
	expect(room.lobby.countdown).toBe(-1);
	x.leave();
	expect(room.lobby.countdown).toBe(left);
	run(left - 5);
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
	const run = clock(room);
	const a = connect(room, "Ada");
	const b = connect(room, "Bo");
	const c = connect(room, "Cy");
	a.leave();
	run(1);
	expect(c.lobby().hostId).toBe(b.id);
	// Not the host: Start is ignored while others are in the room.
	c.send({ type: Msg.Start });
	expect(room.lobby.phase).toBe("lobby");
	b.leave();
	run(1);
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

test("ranked: nobody starts a match alone, and a race everyone leaves is still reported", () => {
	const results: RaceResult[] = [];
	const room = new Room({
		seed: 5,
		karts: 2,
		laps: 1,
		lobby: true,
		kind: "ranked",
		restart: "never",
		onResult: (r) => results.push(r),
	});
	const run = clock(room);
	// The first matched player's early frames arrive while they are alone.
	const start = encodeClient({ type: Msg.Start });
	const a = connect(room, "A", {
		identity: { id: "a" },
		early: [join("A"), ready, start],
	});
	const b = connect(room, "B", { identity: { id: "b" }, early: [join("B")] });
	expect(room.lobby.phase).toBe("lobby");
	run(2 * LOBBY_COUNTDOWN_TICKS);
	expect(room.lobby.phase).toBe("lobby"); // B isn't ready yet
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(LOBBY_COUNTDOWN_TICKS + 2);
	expect(room.lobby.phase).toBe("race");
	expect([a.kart(), b.kart()]).toEqual([0, 1]);

	run(5 * TICK_RATE);
	b.leave();
	// The last racer's blip isn't the end: the bots drive a while, so A can
	// take their kart back.
	a.leave();
	run(TICK_RATE);
	const back = connect(room, "A", { identity: { id: "a" } });
	expect(back.kart()).toBe(0);
	expect(results.length).toBe(0);
	// Gone for good: the race is called after the grace.
	back.leave();
	run(15 * TICK_RATE);
	expect(results.length).toBe(1);
	expect(results[0]?.karts.map((k) => [k.id, k.left])).toEqual([
		["a", true],
		["b", true],
	]);
});

test("a closed room turns away connections that hadn't joined, and other protocol versions are refused", async () => {
	const room = new Room({ seed: 1, lobby: true });
	const run = clock(room);
	const old = join("Old");
	old[1] = PROTOCOL_VERSION - 1;
	const o = connect(room, "Old", { early: [old] });
	expect(o.closed).toBe(true);
	expect(o.got.some((m) => m.type === Msg.Welcome)).toBe(false);

	// Never sends Join: closed after a while.
	const idle = connect(room, "Idle", { early: [] });
	run(11 * TICK_RATE);
	expect(idle.closed).toBe(true);

	const lurker = connect(room, "Lurker", { early: [] });
	room.close();
	expect(lurker.closed).toBe(true);
	lurker.send({ type: Msg.Join, name: "Lurker", time: 0 });
	expect(lurker.got.some((m) => m.type === Msg.Welcome)).toBe(false);

	// The client side: a Welcome from another version fails the join.
	let toClient: (d: Uint8Array, reliable: boolean) => void = () => {};
	const client = new NetClient({
		send: () => {},
		onMessage: (fn) => {
			toClient = fn;
		},
		onClose: () => {},
		close: () => {},
	});
	const race = {
		raceId: 1,
		seed: 3,
		kartCount: 1,
		kartIndex: 0,
		names: ["a"],
		bots: 0,
		items: true,
		spectators: [],
		laps: 1,
		looks: [],
		rules: cleanRules(null),
	};
	const welcome = { type: Msg.Welcome, playerId: 1, time: 0, serverTick: 0 };
	toClient(
		encodeServer({ ...welcome, version: PROTOCOL_VERSION + 1, race }),
		true,
	);
	await expect(client.ready).rejects.toThrow("version");
	expect(client.connected).toBe(false);
});

test("a connection handed over before the host's first advance isn't timed out on a late clock", () => {
	// startInline: join, then advance(performance.now()) on a page open a while.
	const room = new Room({ seed: 1, restart: "anyone" });
	const a = connect(room, "Ada", { early: [] });
	const late = 600_000;
	room.advance(late);
	expect(a.closed).toBe(false);
	a.send({ type: Msg.Join, name: "Ada", time: 0 });
	expect(a.got.some((m) => m.type === Msg.Welcome)).toBe(true);
	// One that never sends Join still goes, counted from when it was seen.
	const idle = connect(room, "Idle", { early: [] });
	room.advance(late + 1000);
	room.advance(late + 9000);
	expect(idle.closed).toBe(false);
	room.advance(late + 11_001);
	expect(idle.closed).toBe(true);
});

test("floods of settings, ready toggles and replay requests cost the room a bounded amount", () => {
	const room = new Room({ seed: 1, karts: 2, laps: 9, lobby: true });
	const run = clock(room);
	const a = connect(room, "Ada");
	const b = connect(room, "Bo");
	run(1);
	const before = b.got.length;
	for (let i = 0; i < 100; i++) {
		const settings = { seed: 100 + i, laps: 9, items: true, bots: 0 };
		a.send({ type: Msg.Settings, settings });
		a.send({ type: Msg.Ready, ready: i % 2 === 0, watch: false });
	}
	run(1);
	const heard = b.got.slice(before);
	// One new preview (one track built), and a Lobby or two.
	expect(heard.filter((m) => m.type === Msg.Race).length).toBe(1);
	expect(heard.filter((m) => m.type === Msg.Lobby).length).toBeLessThan(3);
	expect(b.race().seed).toBe(199);

	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(LOBBY_COUNTDOWN_TICKS + 70 * TICK_RATE);
	expect(room.lobby.phase).toBe("race");
	const raceId = b.race().raceId;
	const replayBytes = () =>
		b.sizes.reduce((n, s, i) => n + (b.got[i]?.type === Msg.Replay ? s : 0), 0);
	const answers = () => b.got.filter((m) => m.type === Msg.Replay).length;
	for (let i = 0; i < 300; i++)
		b.send({ type: Msg.ReplayRequest, raceId, from: 0 });
	expect(replayBytes()).toBeLessThan(1.5 * 2 ** 20);
	// The last request waits for the budget instead of being dropped.
	const n = answers();
	expect(n).toBeLessThan(300);
	run(TICK_RATE);
	expect(answers()).toBe(n + 1);
});

test("names and settings from the wire are made safe", () => {
	expect(cleanName(`a${"😀".repeat(20)}`)).toBe(`a${"😀".repeat(15)}`);
	expect(cleanName("‮Ada​")).toBe("Ada");
	expect(cleanName("​⁦ ‍")).toBe("Player");
	expect(cleanName("   ")).toBe("Player");
	// Emoji ZWJ sequences stay whole and count as one character each.
	const cp = String.fromCodePoint;
	const coder = cp(0x1f469, 0x200d, 0x1f4bb); // woman technologist
	const rainbow = cp(0x1f3f3, 0xfe0f, 0x200d, 0x1f308); // rainbow flag
	expect(cleanName(`Ada ${coder}${rainbow}`)).toBe(`Ada ${coder}${rainbow}`);
	expect(cleanName(coder.repeat(20))).toBe(coder.repeat(16));
	// A joiner anywhere else is still dropped.
	expect(cleanName(`A${cp(0x200d)}da`)).toBe("Ada");
	expect(cleanName(cp(0x1f469, 0x202e, 0x200d, 0x1f4bb))).toBe(coder);
	expect(
		cleanSettings({ seed: 1, laps: 0.5, items: true, bots: NaN }, "private"),
	).toMatchObject({ seed: 1, laps: 1, items: true, bots: 0, code: null });
	expect(
		cleanSettings({ seed: 1, laps: NaN, items: true, bots: 99 }, "private"),
	).toMatchObject({ laps: LAPS, bots: 11 });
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

test("a racer who drops out mid-race gets their kart back on rejoining", () => {
	const results: RaceResult[] = [];
	const room = new Room({
		seed: 5,
		karts: 2,
		laps: 1,
		lobby: true,
		kind: "ranked",
		restart: "never",
		onResult: (r) => results.push(r),
	});
	const run = clock(room);
	const a = connect(room, "A", { identity: { id: "a" } });
	const b = connect(room, "B", { identity: { id: "b" } });
	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(LOBBY_COUNTDOWN_TICKS + 2);
	expect([a.kart(), b.kart()]).toEqual([0, 1]);
	run(5 * TICK_RATE);
	a.leave();
	const again = connect(room, "A", { identity: { id: "a" } });
	expect(again.kart()).toBe(0);
	// B quits for good: a bot finishes for them, the finish timeout ends it.
	b.leave();
	run(4 * 60 * TICK_RATE);
	expect(results[0]?.karts.map((k) => [k.id, k.left])).toEqual([
		["a", false],
		["b", true],
	]);
});

test("a newcomer in the race countdown doesn't take a leaver's seat, and End race reports the result", () => {
	const results: RaceResult[] = [];
	// karts 1: no bots, so the grid is exactly A and B.
	const room = new Room({
		seed: 6,
		karts: 1,
		lobby: true,
		onResult: (r) => results.push(r),
	});
	const run = clock(room);
	const a = connect(room, "A", { identity: { id: "a" } });
	const b = connect(room, "B", { identity: { id: "b" } });
	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	run(LOBBY_COUNTDOWN_TICKS + 2);
	expect(room.state.phase).toBe("countdown");
	b.leave();
	const c = connect(room, "C", { identity: { id: "c" } });
	expect(c.kart()).toBe(-1);
	// A, the only one racing, ends it: the race still counts.
	a.send({ type: Msg.Restart, seed: null });
	expect(room.lobby.phase).toBe("lobby");
	expect(results.map((r) => r.karts.map((k) => [k.id, k.left]))).toEqual([
		[
			["a", false],
			["b", true],
		],
	]);
});

test("casual: an idle member can't hold the race; the ready ones start and the idle one watches", () => {
	const room = new Room({ seed: 4, karts: 3, lobby: true, kind: "casual" });
	const run = clock(room);
	const a = connect(room, "A");
	const b = connect(room, "B");
	const idle = connect(room, "Idle");
	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	const deadline = room.lobby.countdown;
	expect(deadline).toBeGreaterThan(LOBBY_COUNTDOWN_TICKS);
	// Newcomers coming and going don't push the deadline back.
	run(deadline - 10);
	connect(room, "X").leave();
	expect(room.lobby.phase).toBe("lobby");
	run(20);
	expect(a.lobby().phase).toBe("race");
	expect([a.kart(), b.kart(), idle.kart()]).toEqual([0, 1, -1]);
});

test("a join/leave loop doesn't freeze the lobby countdown", () => {
	const room = new Room({ seed: 4, karts: 2, lobby: true });
	const run = clock(room);
	const a = connect(room, "A");
	const b = connect(room, "B");
	a.send({ type: Msg.Ready, ready: true, watch: false });
	b.send({ type: Msg.Ready, ready: true, watch: false });
	// Each newcomer holds the count for a tick; it still runs out.
	for (let i = 0; i < 600 && room.lobby.phase === "lobby"; i++) {
		const x = connect(room, "X");
		run(1);
		x.leave();
		run(1);
	}
	expect(room.lobby.phase).toBe("race");
});
