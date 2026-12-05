/**
 * RoomDO: one race room per Durable Object, a thin adapter around the same
 * transport-agnostic Room the Bun server runs (src/server/room.ts), over
 * WebSockets. Cloudflare has no WebTransport, so the page falls back to
 * WebSocket (GET /transport answers { webtransport: null }).
 *
 * A 60 Hz authoritative sim cannot hibernate: while anyone is connected the
 * DO runs a self-scheduling timer (like the solo worker) and is billed for
 * that wall-clock time. In the lobby the room only wakes for its refreshes
 * and countdown (the bots' preview race runs in each client). With nobody
 * left (and no race still to finish) it waits a grace period, then stops the
 * timer and forgets the room, so an idle room costs nothing.
 *
 * A storage alarm backs that up: /init (and the first connection) set it,
 * the running loop keeps pushing it back, and when it fires on a room nobody
 * is in (never joined, or the DO was evicted mid-room) the room is
 * forgotten. So rooms the matchmaker made for players who never came don't
 * linger.
 *
 * Every room has the pre-race lobby; its kind sets the rules (roomRules):
 * - private: created by the first connection to a code (?seed&karts&items);
 *   the first member hosts.
 * - casual: created by the matchmaker (quick play); listed in /api/rooms; no
 *   host, bots fill the grid.
 * - ranked: created by the matchmaker for a fixed set of accounts. Nobody
 *   else may enter, no bots, settings locked, no restarts. The lobby opens
 *   once everyone is in; the race starts when all are ready (or after
 *   RANKED_READY_MS anyway), and the room closes after that one race. A
 *   matched player who drops can come back with a fresh ticket (as a
 *   spectator once the race is on).
 *
 * One connection per account: a second one with the same identity replaces
 * the first (so a reconnect works, and one account never holds two seats).
 *
 * Results come from the authoritative sim (Room.onResult), never from
 * clients, and go to D1, also when every human has already left.
 */
import { DurableObject } from "cloudflare:workers";
import { RANKED_CODE_LENGTH, type RoomKind } from "../../src/net/cloud-api.ts";
import {
	decodeClient,
	INTERMISSION_TICKS,
	Msg,
} from "../../src/net/protocol.ts";
import type { Connection } from "../../src/net/transport.ts";
import {
	MAX_PLAYERS,
	type PlayerIdentity,
	type RaceResult,
	Room,
} from "../../src/server/room.ts";
import {
	fromBase64Url,
	MAX_KARTS,
	SPEC_MAX_BYTES,
	TICK_RATE,
} from "../../src/sim/index.ts";
import { recordResult } from "./db.ts";
import { type Env, error, json, matchmaker } from "./env.ts";
import { verify } from "./tokens.ts";

/** Sent by the matchmaker (POST /init) before anyone connects. */
export interface RoomInit {
	kind: RoomKind;
	code: string;
	seed: number;
	/** Private rooms: a track code (base64url) raced instead of the seed, if valid. */
	track?: string;
	karts: number;
	items: boolean;
	/** Ranked: who gets a seat (narrowed to who turned up when the race is made). */
	expected?: { id: string; name: string }[];
	/** Ranked: everyone matched (never narrowed): may enter, and is scored. */
	matched?: { id: string; name: string }[];
}

interface Pending {
	conn: SocketConnection;
	identity: PlayerIdentity;
}

/** Empty rooms are dropped after this long. */
const EMPTY_TTL_MS: Record<RoomKind, number> = {
	private: 60_000,
	casual: 30_000,
	ranked: 5_000,
};
/** A room made by /init that nobody has entered is dropped after this long. */
const INIT_TTL_MS = 60_000;
/** The loop pushes the watchdog alarm this far ahead... */
const WATCHDOG_MS = 120_000;
/** ...about this often. */
const WATCHDOG_EVERY_MS = 30_000;
/** Ranked: start with whoever is in after this long (if still enough). */
const RANKED_GATHER_MS = 20_000;
/** Ranked: the race starts after this long in the lobby, ready or not. */
const RANKED_READY_MS = 30_000;
/**
 * A race is called off after this long when it is ranked, or when nobody is
 * left watching it (bots finishing an abandoned race).
 */
const MAX_RACE_MS = 10 * 60_000;
/**
 * A lobby that hasn't raced for this long closes: an idle tab must not keep
 * a Durable Object (and its duration bill) alive forever.
 */
const IDLE_LOBBY_MS = 30 * 60_000;
/** Casual rooms tell the matchmaker they are alive this often. */
const HEARTBEAT_MS = 10_000;

export class RoomDO extends DurableObject<Env> {
	private init: RoomInit | null = null;
	private room: Room | null = null;
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** When the pending timer fires (Date.now() ms). */
	private timerAt = 0;
	private emptySince = 0;
	private lastReport = "";
	private lastHeartbeat = 0;
	private lastWatchdog = 0;
	private closing = false;
	/** Ranked: connections waiting for the race to be created. */
	private pending: Pending[] = [];
	/** The live connection of each account in the room. */
	private byIdentity = new Map<string, SocketConnection>();
	private gatherUntil = 0;
	/** "lobby", or the race's sim phase (for the room list). */
	private phase = "lobby";
	/** Ranked: when the lobby stops waiting for ready. */
	private readyBy = 0;
	private raced = false;
	/** Last time a race was on (or the room was made). */
	private lastRaceAt = 0;
	/** When the current race started, 0 = in the lobby. */
	private raceSince = 0;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.init = (await ctx.storage.get<RoomInit>("init")) ?? null;
		});
	}

	override async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		switch (url.pathname) {
			case "/init": {
				const init = (await req.json()) as RoomInit;
				if (this.init) return error(409, "room exists");
				this.init = init;
				this.gatherUntil = Date.now() + RANKED_GATHER_MS;
				await this.ctx.storage.put("init", init);
				// Nobody may ever come: the alarm forgets the room then.
				await this.ctx.storage.setAlarm(Date.now() + INIT_TTL_MS);
				return json({ ok: true });
			}
			case "/status":
				return json({
					exists: this.init !== null,
					players: this.room?.playerCount ?? this.pending.length,
					capacity: MAX_PLAYERS,
					kind: this.init?.kind ?? null,
				});
			case "/ws":
				return this.accept(req, url);
		}
		return error(404, "not found");
	}

	/**
	 * The watchdog: fires only if the loop stopped pushing it back (nobody
	 * ever came, or the DO lost its memory). An empty room is forgotten.
	 */
	override async alarm(): Promise<void> {
		if (this.closing) return;
		if (this.active()) {
			await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
			return;
		}
		if (!this.init) {
			await this.ctx.storage.deleteAll();
			return;
		}
		this.shutdown();
	}

	private active(): boolean {
		return (
			this.timer !== undefined || this.room !== null || this.pending.length > 0
		);
	}

	private async accept(req: Request, url: URL): Promise<Response> {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return error(426, "expected a WebSocket");
		if (this.closing) return error(503, "room closing");
		const code = url.searchParams.get("room") ?? "";
		const ticket = await verify(this.env, url.searchParams.get("ticket"), "t");
		const identity: PlayerIdentity | undefined =
			ticket && ticket.r === code
				? { id: ticket.a, name: ticket.n }
				: undefined;

		if (!this.init) {
			// A ranked code whose room has closed is never re-opened as private.
			if (code.length === RANKED_CODE_LENGTH)
				return error(410, "That ranked race has ended.");
			// First connection to a free code: a private room.
			const karts = Number(url.searchParams.get("karts"));
			this.init = {
				kind: "private",
				code,
				seed: Number(url.searchParams.get("seed") ?? 1) >>> 0,
				track: url.searchParams.get("track")?.slice(0, SPEC_MAX_BYTES * 2),
				karts: Math.min(MAX_KARTS, Math.max(1, Math.floor(karts) || MAX_KARTS)),
				items: url.searchParams.get("items") !== "0",
			};
			await this.ctx.storage.put("init", this.init);
			await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
		}
		const init = this.init;
		const ranked = init.kind === "ranked";
		if (ranked) {
			const matched = init.matched ?? init.expected ?? [];
			if (!identity || !matched.some((e) => e.id === identity.id))
				return error(403, "not in this match");
		}

		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		server.accept();
		// Ranked players wait in `pending`: hold their messages until the race
		// exists and everyone is in it (see maybeStartRanked).
		const conn = socketConnection(server, ranked && !this.room, this.kick);
		if (identity) {
			// One connection per account: the newer one wins (a reconnect).
			this.byIdentity.get(identity.id)?.closeWith(4000, "replaced");
			this.byIdentity.set(identity.id, conn);
			conn.onClose(() => {
				if (this.byIdentity.get(identity.id) === conn)
					this.byIdentity.delete(identity.id);
			});
		}
		if (ranked && identity && !this.room) {
			this.pending.push({ conn, identity });
			conn.onClose(() => {
				this.pending = this.pending.filter((p) => p.conn !== conn);
			});
			this.maybeStartRanked();
		} else {
			// Ranked and the race exists: a matched player coming back.
			this.ensureRoom().join(conn, identity);
		}
		this.schedule();
		return new Response(null, { status: 101, webSocket: client });
	}

	private ensureRoom(): Room {
		if (this.room) return this.room;
		const init = this.init as RoomInit;
		const ranked = init.kind === "ranked";
		const room = new Room({
			seed: init.seed,
			// The room checks it and races the seed if it isn't a drivable track.
			code:
				init.kind === "private" && init.track
					? fromBase64Url(init.track)
					: null,
			karts: ranked ? Math.max(1, init.expected?.length ?? 1) : init.karts,
			items: init.items,
			lobby: true,
			kind: init.kind,
			restart: ranked ? "never" : "alone",
			// Only called while a race runs: the lobby's preview isn't stepped.
			onStep: (w) => {
				if (w.tick % 30 !== 0 && w.phase !== "finished") return;
				this.raced = true;
				// One race per ranked match: close before it would go back to the lobby.
				if (
					ranked &&
					w.phase === "finished" &&
					w.tick - w.phaseTick >= INTERMISSION_TICKS - TICK_RATE
				)
					this.shutdown();
			},
			onResult: (r) => this.onResult(r),
		});
		room.advance(performance.now());
		this.room = room;
		this.emptySince = Date.now();
		this.readyBy = Date.now() + RANKED_READY_MS;
		this.lastRaceAt = Date.now();
		return room;
	}

	/** Ranked: create the race once every matched player is in (or time is up). */
	private maybeStartRanked(): void {
		const init = this.init;
		if (!init || this.room) return;
		const expected = init.expected?.length ?? 0;
		const all = this.pending.length >= expected;
		const late = Date.now() >= this.gatherUntil && this.pending.length >= 2;
		if (!all && !late) return;
		// Seats go in join order; karts = players who made it, so no bots.
		// Everyone matched (no-shows too) stays in `matched` and is scored.
		init.matched ??= init.expected;
		init.expected = init.expected?.filter((e) =>
			this.pending.some((p) => p.identity.id === e.id),
		);
		const room = this.ensureRoom();
		const joining = this.pending.splice(0);
		for (const p of joining) room.join(p.conn, p.identity);
		// Every Join before anyone's Ready (or anything else): nobody's
		// buffered messages run while they are alone in the room.
		for (const p of joining) p.conn.release(true);
		for (const p of joining) p.conn.release(false);
	}

	private onResult(result: RaceResult): void {
		const init = this.init;
		if (!init) return;
		const ranked =
			init.kind === "ranked"
				? (init.matched ?? init.expected ?? []).map((e) => e.id)
				: [];
		this.ctx.waitUntil(
			recordResult(this.env, init.code, init.kind, result, ranked).catch((e) =>
				console.error("recordResult failed", e),
			),
		);
	}

	// ------------------------------------------------------------ the loop

	private schedule(): void {
		if (this.timer !== undefined || this.closing) return;
		this.arm(1);
	}

	private readonly loop = (): void => {
		this.timer = undefined;
		if (this.closing) return;
		const now = Date.now();
		if (now - this.lastWatchdog > WATCHDOG_EVERY_MS) {
			this.lastWatchdog = now;
			this.ctx.waitUntil(this.ctx.storage.setAlarm(now + WATCHDOG_MS));
		}
		let unfinished = false;
		if (this.room) {
			this.room.advance(performance.now());
			// The race may have closed the room (ranked, after its one race).
			if (this.closing || !this.room) return;
			const room = this.room;
			// Ranked: back in the lobby after its race (e.g. the last racer
			// left and the result is in): the match is over, close it now
			// rather than let a watcher keep it open.
			if (
				this.init?.kind === "ranked" &&
				this.raced &&
				room.lobby.phase === "lobby"
			) {
				this.shutdown();
				return;
			}
			if (room.playerCount > 0) this.emptySince = now;
			// Ranked: nobody holds the match hostage by not readying up.
			if (
				this.init?.kind === "ranked" &&
				!this.raced &&
				now > this.readyBy &&
				room.lobby.phase === "lobby"
			) {
				this.raced = true;
				room.restart();
			}
			this.phase = room.lobby.phase === "race" ? room.state.phase : "lobby";
			const racing = this.phase !== "lobby";
			// A race without its result yet keeps the room alive, even with
			// every human gone: bots drive it home and it is still recorded.
			unfinished = racing && this.phase !== "finished";
			if (racing) {
				this.lastRaceAt = now;
				if (!this.raceSince) this.raceSince = now;
			} else this.raceSince = 0;
			const tooLong =
				this.raceSince > 0 &&
				now - this.raceSince > MAX_RACE_MS &&
				(this.init?.kind === "ranked" || room.playerCount === 0);
			if (tooLong || now - this.lastRaceAt > IDLE_LOBBY_MS) {
				this.shutdown();
				return;
			}
		} else if (this.pending.length > 0) {
			this.emptySince = now;
			this.maybeStartRanked();
			// Not enough players turned up: call the match off.
			if (!this.room && now > this.gatherUntil + 10_000) {
				this.shutdown();
				return;
			}
		}
		this.report(now);
		const kind = this.init?.kind ?? "private";
		const empty = !this.room?.playerCount && this.pending.length === 0;
		if (empty && !unfinished && now - this.emptySince > EMPTY_TTL_MS[kind]) {
			this.shutdown();
			return;
		}
		// Idle rooms only need a slow check until they expire.
		const wait =
			empty && !unfinished ? 1000 : (this.room?.msUntilNextTick() ?? 250);
		this.arm(wait);
	};

	private arm(ms: number): void {
		const wait = Math.max(1, ms);
		this.timerAt = Date.now() + wait;
		this.timer = setTimeout(this.loop, wait);
	}

	/**
	 * A message reached the room: it may have work sooner than the loop is
	 * due (a coalesced lobby change, settings, a throttled replay answer), so
	 * bring the next run forward if needed.
	 */
	private readonly kick = (): void => {
		if (this.closing || !this.room || this.timer === undefined) return;
		const ms = this.room.msUntilNextTick();
		if (Date.now() + ms >= this.timerAt) return;
		clearTimeout(this.timer);
		this.arm(ms);
	};

	/** Casual rooms keep the matchmaker's room list current. */
	private report(now: number, gone = false): void {
		const init = this.init;
		if (init?.kind !== "casual") return;
		const players = gone ? -1 : (this.room?.playerCount ?? 0);
		const sig = `${players}|${this.phase}`;
		if (sig === this.lastReport && now - this.lastHeartbeat < HEARTBEAT_MS)
			return;
		this.lastReport = sig;
		this.lastHeartbeat = now;
		const body = JSON.stringify({
			code: init.code,
			players,
			capacity: MAX_PLAYERS,
			seed: init.seed,
			phase: this.phase,
		});
		this.ctx.waitUntil(
			matchmaker(this.env)
				.fetch("https://mm/casual/report", { method: "POST", body })
				.then(() => {})
				.catch((e) => console.error("report failed", e)),
		);
	}

	/** Close every connection and forget the room (storage included). */
	private shutdown(): void {
		if (this.closing) return;
		this.closing = true;
		if (this.timer !== undefined) clearTimeout(this.timer);
		this.timer = undefined;
		this.report(Date.now(), true);
		const init = this.init;
		if (init?.kind === "ranked")
			// Its players may queue again.
			this.ctx.waitUntil(
				matchmaker(this.env)
					.fetch("https://mm/ranked/done", {
						method: "POST",
						body: JSON.stringify({ code: init.code }),
					})
					.then(() => {})
					.catch((e) => console.error("ranked done failed", e)),
			);
		for (const p of this.pending.splice(0)) p.conn.close();
		this.room?.close();
		this.room = null;
		this.init = null;
		this.byIdentity.clear();
		this.ctx.waitUntil(
			this.ctx.storage
				.deleteAlarm()
				.then(() => this.ctx.storage.deleteAll())
				.finally(() => {
					this.closing = false;
				}),
		);
	}
}

interface SocketConnection extends Connection {
	/**
	 * Deliver held messages: `joinOnly` up to and including the Join, else
	 * all of them, after which messages flow straight to the handler.
	 */
	release(joinOnly: boolean): void;
	closeWith(code: number, reason: string): void;
}

/**
 * Server-side WebSocket as a Connection. Messages that arrive before a
 * handler is set, or while `held` (a ranked player waiting for the others),
 * are kept and delivered on release. Close listeners add up (the DO and the
 * Room both listen). `onDelivered` runs after each message reaches the
 * handler (the DO brings its loop forward).
 */
function socketConnection(
	ws: WebSocket,
	held = false,
	onDelivered: () => void = () => {},
): SocketConnection {
	let handler: ((data: Uint8Array, reliable: boolean) => void) | null = null;
	const early: Uint8Array[] = [];
	const onClose: (() => void)[] = [];
	let open = true;
	const flush = (joinOnly: boolean) => {
		if (!handler || early.length === 0) return;
		while (early.length > 0) {
			const d = early.shift() as Uint8Array;
			handler(d, true);
			if (joinOnly && decodeClient(d)?.type === Msg.Join) break;
		}
		onDelivered();
	};
	// Newer compatibility dates deliver binary frames as Blob by default.
	ws.binaryType = "arraybuffer";
	ws.addEventListener("message", (e) => {
		if (typeof e.data === "string") return;
		const data = new Uint8Array(e.data as ArrayBuffer);
		if (handler && !held) {
			handler(data, true);
			onDelivered();
		} else if (early.length < 64) early.push(data);
	});
	const fire = () => {
		if (!open) return;
		open = false;
		for (const fn of onClose.splice(0)) fn();
	};
	ws.addEventListener("close", fire);
	ws.addEventListener("error", fire);
	const closeWith = (code: number, reason: string) => {
		if (!open) return;
		try {
			ws.close(code, reason);
		} catch {}
		fire();
	};
	return {
		send(data) {
			if (!open) return;
			try {
				ws.send(data);
			} catch {
				fire();
			}
		},
		onMessage(fn) {
			handler = fn;
			if (!held) flush(false);
		},
		onClose(fn) {
			onClose.push(fn);
		},
		close() {
			closeWith(1000, "room closed");
		},
		closeWith,
		release(joinOnly) {
			if (!joinOnly) held = false;
			flush(joinOnly);
		},
	};
}
