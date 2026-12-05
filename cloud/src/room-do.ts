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
 * left it waits a grace period, then stops the timer and forgets the room,
 * so an idle room costs nothing.
 *
 * Every room has the pre-race lobby; its kind sets the rules (roomRules):
 * - private: created by the first connection to a code (?seed&karts&items);
 *   the first member hosts.
 * - casual: created by the matchmaker (quick play); listed in /api/rooms; no
 *   host, bots fill the grid.
 * - ranked: created by the matchmaker for a fixed set of accounts. Nobody
 *   else may enter, no bots, settings locked, no restarts. The lobby opens
 *   once everyone is in; the race starts when all are ready (or after
 *   RANKED_READY_MS anyway), and the room closes after that one race.
 *
 * Results come from the authoritative sim (Room.onResult), never from
 * clients, and go to D1.
 */
import { DurableObject } from "cloudflare:workers";
import type { RoomKind } from "../../src/net/cloud-api.ts";
import { INTERMISSION_TICKS } from "../../src/net/protocol.ts";
import type { Connection } from "../../src/net/transport.ts";
import {
	MAX_PLAYERS,
	type PlayerIdentity,
	type RaceResult,
	Room,
} from "../../src/server/room.ts";
import { MAX_KARTS, TICK_RATE } from "../../src/sim/index.ts";
import { recordResult } from "./db.ts";
import { type Env, error, json, matchmaker } from "./env.ts";
import { verify } from "./tokens.ts";

/** Sent by the matchmaker (POST /init) before anyone connects. */
export interface RoomInit {
	kind: RoomKind;
	code: string;
	seed: number;
	karts: number;
	items: boolean;
	/** Ranked: the matched accounts. */
	expected?: { id: string; name: string }[];
}

interface Pending {
	conn: Connection;
	identity: PlayerIdentity;
}

/** Empty rooms are dropped after this long. */
const EMPTY_TTL_MS: Record<RoomKind, number> = {
	private: 60_000,
	casual: 30_000,
	ranked: 5_000,
};
/** Ranked: start with whoever is in after this long (if still enough). */
const RANKED_GATHER_MS = 20_000;
/** Ranked: the race starts after this long in the lobby, ready or not. */
const RANKED_READY_MS = 30_000;
/** Ranked: a race nobody finishes (everyone idle) is called off after this. */
const RANKED_MAX_RACE_MS = 10 * 60_000;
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
	private emptySince = 0;
	private lastReport = "";
	private lastHeartbeat = 0;
	private closing = false;
	/** Ranked: connections waiting for the race to be created. */
	private pending: Pending[] = [];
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

	private async accept(req: Request, url: URL): Promise<Response> {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return error(426, "expected a WebSocket");
		const code = url.searchParams.get("room") ?? "";
		const ticket = await verify(this.env, url.searchParams.get("ticket"), "t");
		const identity: PlayerIdentity | undefined =
			ticket && ticket.r === code
				? { id: ticket.a, name: ticket.n }
				: undefined;

		if (!this.init) {
			// First connection to a free code: a private room.
			const karts = Number(url.searchParams.get("karts"));
			this.init = {
				kind: "private",
				code,
				seed: Number(url.searchParams.get("seed") ?? 1) >>> 0,
				karts: Math.min(MAX_KARTS, Math.max(1, Math.floor(karts) || MAX_KARTS)),
				items: url.searchParams.get("items") !== "0",
			};
			await this.ctx.storage.put("init", this.init);
		}
		const init = this.init;
		if (init.kind === "ranked") {
			const ok =
				identity &&
				init.expected?.some((e) => e.id === identity.id) &&
				!this.pending.some((p) => p.identity.id === identity.id);
			if (!ok || this.room) return error(403, "not in this match");
		}

		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		server.accept();
		const conn = socketConnection(server);
		if (init.kind === "ranked" && identity) {
			this.pending.push({ conn, identity });
			conn.onClose(() => {
				this.pending = this.pending.filter((p) => p.conn !== conn);
			});
			this.maybeStartRanked();
		} else {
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
		init.expected = init.expected?.filter((e) =>
			this.pending.some((p) => p.identity.id === e.id),
		);
		const room = this.ensureRoom();
		for (const p of this.pending.splice(0)) room.join(p.conn, p.identity);
	}

	private onResult(result: RaceResult): void {
		const init = this.init;
		if (!init) return;
		const ranked =
			init.kind === "ranked" ? (init.expected ?? []).map((e) => e.id) : [];
		this.ctx.waitUntil(
			recordResult(this.env, init.code, init.kind, result, ranked).catch((e) =>
				console.error("recordResult failed", e),
			),
		);
	}

	// ------------------------------------------------------------ the loop

	private schedule(): void {
		if (this.timer !== undefined || this.closing) return;
		this.timer = setTimeout(this.loop, 1);
	}

	private readonly loop = (): void => {
		this.timer = undefined;
		if (this.closing) return;
		const now = Date.now();
		if (this.room) {
			this.room.advance(performance.now());
			if (this.room.playerCount > 0) this.emptySince = now;
			// Ranked: nobody holds the match hostage by not readying up.
			if (
				this.init?.kind === "ranked" &&
				!this.raced &&
				now > this.readyBy &&
				this.room.lobby.phase === "lobby"
			) {
				this.raced = true;
				this.room.restart();
			}
			this.phase =
				this.room.lobby.phase === "race" ? this.room.state.phase : "lobby";
			const racing = this.phase !== "lobby";
			if (racing) {
				this.lastRaceAt = now;
				if (!this.raceSince) this.raceSince = now;
			} else this.raceSince = 0;
			const stuck =
				this.init?.kind === "ranked" &&
				this.raceSince > 0 &&
				now - this.raceSince > RANKED_MAX_RACE_MS;
			if (stuck || now - this.lastRaceAt > IDLE_LOBBY_MS) {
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
		const idle = !this.room?.playerCount && this.pending.length === 0;
		if (idle && now - this.emptySince > EMPTY_TTL_MS[kind]) {
			this.shutdown();
			return;
		}
		// Idle rooms only need a slow check until they expire.
		const wait = idle ? 1000 : (this.room?.msUntilNextTick() ?? 250);
		this.timer = setTimeout(this.loop, Math.max(1, wait));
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
		for (const p of this.pending.splice(0)) p.conn.close();
		this.room?.close();
		this.room = null;
		this.init = null;
		this.ctx.waitUntil(
			this.ctx.storage.deleteAll().then(() => {
				this.closing = false;
			}),
		);
	}
}

/**
 * Server-side WebSocket as a Connection. Messages that arrive before a
 * handler is set (a ranked player waiting for the others) are kept and
 * delivered when it is.
 */
function socketConnection(ws: WebSocket): Connection {
	let handler: ((data: Uint8Array, reliable: boolean) => void) | null = null;
	const early: Uint8Array[] = [];
	let onClose = () => {};
	let open = true;
	// Newer compatibility dates deliver binary frames as Blob by default.
	ws.binaryType = "arraybuffer";
	ws.addEventListener("message", (e) => {
		if (typeof e.data === "string") return;
		const data = new Uint8Array(e.data as ArrayBuffer);
		if (handler) handler(data, true);
		else if (early.length < 64) early.push(data);
	});
	const fire = () => {
		if (!open) return;
		open = false;
		onClose();
	};
	ws.addEventListener("close", fire);
	ws.addEventListener("error", fire);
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
			for (const d of early.splice(0)) fn(d, true);
		},
		onClose(fn) {
			onClose = fn;
		},
		close() {
			if (!open) return;
			try {
				ws.close(1000, "room closed");
			} catch {}
			fire();
		},
	};
}
