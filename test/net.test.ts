// Netcode integration: one Room, three predicting clients over a lossy,
// jittery in-memory network, with time driven by hand (no real timers).
import { expect, test } from "bun:test";
import { NetClient } from "../src/net/client.ts";
import type { Connection } from "../src/net/transport.ts";
import { Room } from "../src/server/room.ts";
import {
	Button,
	botInput,
	encodeWorld,
	type Input,
	type World,
} from "../src/sim/index.ts";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Simulated network: per-link latency + jitter; unreliable packets may drop or reorder. */
class LossyNet {
	now = 0;
	private seq = 0;
	private queue: { at: number; seq: number; run: () => void }[] = [];
	constructor(private rng: () => number) {}

	link(
		oneWayMs: number,
		jitterMs: number,
		loss: number,
	): [Connection, Connection] {
		type End = {
			handler: (d: Uint8Array, r: boolean) => void;
			onClose: () => void;
			lastReliable: number;
			open: boolean;
		};
		const mk = (): End => ({
			handler: () => {},
			onClose: () => {},
			lastReliable: 0,
			open: true,
		});
		const a = mk();
		const b = mk();
		const end = (self: End, other: End): Connection => ({
			send: (data, reliable) => {
				if (!self.open) return;
				if (!reliable && this.rng() < loss) return;
				let at = this.now + oneWayMs + (this.rng() * 2 - 1) * jitterMs;
				if (reliable) {
					at = Math.max(at, self.lastReliable);
					self.lastReliable = at;
				}
				const copy = data.slice();
				this.queue.push({
					at,
					seq: this.seq++,
					run: () => other.open && other.handler(copy, reliable),
				});
			},
			onMessage: (fn) => {
				self.handler = fn;
			},
			onClose: (fn) => {
				self.onClose = fn;
			},
			close: () => {
				for (const e of [self, other]) {
					if (!e.open) continue;
					e.open = false;
					e.onClose();
				}
			},
		});
		return [end(a, b), end(b, a)];
	}

	deliver(now: number): void {
		this.now = now;
		const due = this.queue.filter((m) => m.at <= now);
		if (due.length === 0) return;
		this.queue = this.queue.filter((m) => m.at > now);
		due.sort((x, y) => x.at - y.at || x.seq - y.seq);
		for (const m of due) m.run();
	}
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((v, i) => v === b[i]);
}

interface Driver {
	name: string;
	client: NetClient;
	conn: Connection;
	frameOffset: number;
	/** Local kart render correction (m), sampled every frame while racing. */
	corrections: number[];
	historyChecks: number;
	historyMismatches: number;
	lastChecked: number;
	lastRace: number;
}

test("predicting clients track the authoritative room through lag, jitter and loss", () => {
	const rng = mulberry32(1234);
	const net = new LossyNet(rng);
	const serverWorlds = new Map<number, Uint8Array>();
	const room = new Room({
		seed: 7,
		karts: 6,
		onStep: (w: World) => {
			serverWorlds.set(w.tick, encodeWorld(w));
			serverWorlds.delete(w.tick - 600);
		},
	});

	const drivers: Driver[] = [];
	const connect = (name: string, oneWay: number, frameOffset: number) => {
		const [clientEnd, serverEnd] = net.link(oneWay, 12, 0.05);
		room.join(serverEnd);
		const client = new NetClient(clientEnd, { name, now: () => net.now });
		const d: Driver = {
			name,
			client,
			conn: clientEnd,
			frameOffset,
			corrections: [],
			historyChecks: 0,
			historyMismatches: 0,
			lastChecked: -1,
			lastRace: -1,
		};
		drivers.push(d);
		return d;
	};

	const alice = connect("alice", 30, 0); // ~60 ms RTT
	const bob = connect("bob", 60, 7); // ~120 ms RTT
	let carol: Driver | null = null;
	let carolSpectatedMidRace = false;
	let carolFollow = -1;

	const FRAME_MS = 1000 / 60;
	const END_MS = 20_000;
	for (let t = 0; t <= END_MS; t++) {
		net.deliver(t);
		room.advance(t);

		if (t === 8000) carol = connect("carol", 45, 3);
		if (t === 14_000) room.restart();
		if (t === 17_000) bob.conn.close();

		for (const d of drivers) {
			if (!d.client.connected) continue;
			// Each client renders at ~60 fps on its own phase.
			if (
				Math.floor((t - d.frameOffset) / FRAME_MS) ===
				Math.floor((t - 1 - d.frameOffset) / FRAME_MS)
			)
				continue;
			const c = d.client;
			const frame = c.update(t);
			if (c.raceId < 0) continue;
			if (c.raceId !== d.lastRace) {
				d.lastRace = c.raceId;
				d.lastChecked = -1;
			}
			// Drive like a human: follow the track with a wandering steer and
			// the odd brake tap, so remote predictions are often wrong.
			if (c.racer >= 0 && frame.curr.karts[c.racer]) {
				const base = botInput(frame.curr, c.track, c.racer, 0.8);
				const wobble = Math.round(Math.sin(t / 700 + c.racer) * 40);
				const input: Input = {
					steer: Math.max(-127, Math.min(127, base.steer + wobble)),
					buttons: t % 3000 < 400 ? Button.Brake : Button.Accel,
				};
				c.setInput(input);
				if (t > 3000) d.corrections.push(c.correction(c.racer));
			}
			// After rollback the client's history at the snapshot tick must be
			// byte-identical to the server's world at that tick.
			const T = c.lastSnapshotTick;
			if (T > d.lastChecked && room.state.tick >= T) {
				d.lastChecked = T;
				const server = serverWorlds.get(T);
				const mine = c.historyAt(T);
				if (server && mine) {
					d.historyChecks++;
					if (!bytesEqual(encodeWorld(mine), server)) d.historyMismatches++;
				}
			}
		}

		if (carol && t === 10_000) {
			carolSpectatedMidRace = carol.client.spectating;
			carolFollow = carol.client.localKart;
		}
	}

	// Two players seated at once (countdown), a mid-race joiner spectates
	// (following a human) and gets a seat in the next race.
	expect(carol).not.toBeNull();
	expect(carolSpectatedMidRace).toBe(true);
	expect([0, 1]).toContain(carolFollow);
	expect(alice.client.racer).toBe(0);
	expect(carol?.client.spectating).toBe(false);
	expect(carol?.client.racer).toBe(2);

	// Bob disconnected: a bot took over his kart, and alice knows.
	expect(alice.client.roster[1]?.bot).toBe(true);
	expect(alice.client.roster[1]?.name).toBe("bob");

	for (const d of [alice, bob, ...(carol ? [carol] : [])]) {
		const s = d.client.stats;
		if (process.env.NET_DEBUG)
			console.log(d.name, s, d.historyChecks, d.client.ping.toFixed(0));
		expect(s.snapshots).toBeGreaterThan(100);
		expect(d.historyChecks).toBeGreaterThan(100);
		expect(d.historyMismatches).toBe(0);
		// Our own kart is predicted exactly almost every time: inputs reach
		// the server before it needs them (clock sync + redundancy).
		expect(s.localExact / (s.localExact + s.localMiss)).toBeGreaterThan(0.9);
		const sorted = [...d.corrections].sort((x, y) => x - y);
		const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
		const max = sorted[sorted.length - 1] ?? 0;
		expect(p95).toBeLessThan(0.3);
		expect(max).toBeLessThan(2);
	}
}, 60_000);

test("a slow boot (room start-up, long first frame) and a restart run smoothly", () => {
	const net = new LossyNet(mulberry32(9));
	const room = new Room({ seed: 3, karts: 8, restart: "anyone" });
	const [clientEnd, serverEnd] = net.link(0, 0, 0);
	const client = new NetClient(clientEnd, { now: () => net.now });
	let lastVisual = -1;
	let still = 0;
	let worstStill = 0;
	let worstAdvance = 0;
	let race = -1;
	let firstFrameLead = Infinity;
	for (let t = 0; t <= 5000; t++) {
		if (t === 300) room.join(serverEnd); // the worker takes 300 ms to boot
		if (t >= 300) {
			net.deliver(t);
			room.advance(t);
		}
		if (t === 3500) client.restart();
		// The renderer takes 1.5 s before the first frame, then 60 fps.
		if (t < 1800 || (t - 1800) % 17 !== 0) continue;
		const before = client.tick;
		const { alpha } = client.update(t);
		const visual = client.tick + alpha;
		if (t === 1800) firstFrameLead = client.tick - room.tick;
		else if (client.raceId === race) {
			worstAdvance = Math.max(worstAdvance, client.tick - before);
			still = visual > lastVisual ? 0 : still + 1;
			worstStill = Math.max(worstStill, still);
		}
		race = client.raceId;
		lastVisual = visual;
	}
	expect(client.raceId).toBe(1);
	// The first frame lands just ahead of the server, not a second ahead...
	expect(firstFrameLead).toBeLessThanOrEqual(4);
	// ...and later frames neither freeze nor burst.
	expect(worstStill).toBeLessThanOrEqual(1);
	expect(worstAdvance).toBeLessThanOrEqual(2);
});

test("pausing a solo room freezes the authoritative race; online rooms ignore it", () => {
	/** Ticks the room advances during 2.5 s of pause, and in 0.5 s after resuming. */
	const run = (pausable: boolean): [number, number] => {
		const net = new LossyNet(mulberry32(5));
		const room = new Room({ seed: 3, karts: 4, restart: "anyone", pausable });
		const [clientEnd, serverEnd] = net.link(0, 0, 0);
		room.join(serverEnd);
		const client = new NetClient(clientEnd, { now: () => net.now });
		const until = (end: number, frames: boolean) => {
			for (let t = net.now + 1; t <= end; t++) {
				net.deliver(t);
				room.advance(t);
				if (frames) client.update(t);
			}
		};
		until(500, true);
		client.setPaused(true);
		const before = room.tick;
		until(3000, false);
		const during = room.tick - before;
		client.setPaused(false);
		until(3500, false);
		return [during, room.tick - before - during];
	};
	const [frozen, resumed] = run(true);
	expect(frozen).toBeLessThanOrEqual(1);
	expect(resumed).toBeGreaterThan(25);
	expect(run(false)[0]).toBeGreaterThan(140);
});

test("online rooms: mid-race joiners spectate, a lone racer may restart, 12 players max", () => {
	const net = new LossyNet(mulberry32(11));
	const room = new Room({ seed: 4, karts: 4 }); // restart: "alone"
	const join = (name: string) => {
		const [clientEnd, serverEnd] = net.link(0, 0, 0);
		room.join(serverEnd);
		const client = new NetClient(clientEnd, { name, now: () => net.now });
		client.ready.catch(() => {}); // the 13th is turned away
		return client;
	};
	const until = (end: number) => {
		for (let t = net.now + 1; t <= end; t++) {
			net.deliver(t);
			room.advance(t);
		}
	};
	const ann = join("ann");
	until(4000); // countdown over: racing
	const ben = join("ben");
	until(4100);
	expect(ben.spectating).toBe(true);
	expect(ann.spectators).toEqual(["ben"]);

	ben.restart(); // a spectator cannot cut a race short...
	until(4200);
	expect(ann.raceId).toBe(0);
	ann.restart(); // ...but the only racer can, and that seats ben
	until(4300);
	expect(ann.raceId).toBe(1);
	expect(ben.spectating).toBe(false);
	expect(ann.spectators).toEqual([]);

	const more = Array.from({ length: 11 }, (_, i) => join(`p${i}`));
	until(4400);
	expect(room.playerCount).toBe(12);
	expect(more[9]?.connected).toBe(true);
	expect(more[10]?.connected).toBe(false);
});
