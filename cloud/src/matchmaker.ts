/**
 * MatchmakerDO: a single Durable Object that knows the public casual rooms
 * and runs the ranked queue.
 *
 * - Casual rooms report their player count and phase (RoomDO.report); the
 *   list lives in this DO's SQLite storage so it survives eviction. Quick
 *   play picks the fullest open room or makes a new one; one account gets a
 *   few per 10 s, and asking again soon sends it back to the same room.
 * - The ranked queue is a set of hibernating WebSockets (one per searching
 *   player, rating in the attachment), so a quiet queue costs no duration.
 *   Clients ping every few seconds (answered without waking the DO); a
 *   search that stopped pinging is dropped before matching. Matches form by
 *   pickGroup (grouping.ts). With RANKED_STRICT a match never holds two
 *   accounts from the same address bucket.
 * - Accounts in a running ranked match can't queue again until the room
 *   reports it closed (or a safety expiry), so two matches can never race to
 *   write one rating.
 */
import { DurableObject } from "cloudflare:workers";
import {
	type PublicRoom,
	type QueueMessage,
	RANKED_CODE_LENGTH,
} from "../../src/net/cloud-api.ts";
import { MAX_KARTS } from "../../src/sim/index.ts";
import { accountRating } from "./db.ts";
import {
	type Env,
	envFlag,
	envInt,
	error,
	IP_HEADER,
	json,
	randomCode,
	randomSeed,
	roomStub,
} from "./env.ts";
import { pickGroup, type Searcher } from "./grouping.ts";
import { defaultRating, ordinal } from "./rating.ts";
import type { RoomInit } from "./room-do.ts";
import { ticketToken, verify } from "./tokens.ts";

/** A casual room that has not reported for this long is gone. */
const STALE_MS = 30_000;
/** Quick play counts a player it sends somewhere until the room reports. */
const RESERVE_MS = 15_000;
/** Quick plays one account may ask for per window. */
const QUICKPLAY_MAX = 4;
const QUICKPLAY_WINDOW_MS = 10_000;
/** A queued socket that hasn't pinged for this long is dropped. */
const QUEUE_DEAD_MS = 30_000;
/**
 * Safety expiry of the "in a ranked match" mark, should the room never
 * report back (gathering + lobby + the longest race, with room to spare).
 */
const ACTIVE_MATCH_MS = 15 * 60_000;

interface Queued extends Searcher {
	name: string;
}

interface QueueEntry {
	ws: WebSocket;
	q: Queued;
}

/** End a search: the account is still in a ranked match. */
function refuseInMatch(ws: WebSocket, room: string | null): void {
	const msg: QueueMessage = {
		type: "error",
		message: "You're still in a ranked race. Finish it first.",
		...(room ? { room } : {}),
	};
	try {
		ws.send(JSON.stringify(msg));
		ws.close(4001, "in a match");
	} catch {}
}

export class MatchmakerDO extends DurableObject<Env> {
	private readonly sql: SqlStorage;
	/** Quick play: recent requests and the last room handed out, per account. */
	private quick = new Map<string, { times: number[]; code: string }>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS casual (
			code TEXT PRIMARY KEY,
			players INTEGER NOT NULL,
			reserved INTEGER NOT NULL DEFAULT 0,
			capacity INTEGER NOT NULL,
			seed INTEGER NOT NULL,
			phase TEXT NOT NULL,
			updated INTEGER NOT NULL
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ranked_active (
			account TEXT PRIMARY KEY,
			code TEXT NOT NULL,
			until INTEGER NOT NULL
		)`);
		// Queue keep-alive, answered without waking the DO.
		ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
	}

	override async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		switch (url.pathname) {
			case "/casual/report":
				this.casualReport((await req.json()) as PublicRoom);
				return json({ ok: true });
			case "/casual/list":
				return json({ rooms: this.casualList() });
			case "/casual/quickplay": {
				const { account } = (await req.json()) as { account: string };
				const code = await this.quickPlay(String(account ?? ""));
				return code
					? json({ code })
					: error(429, "Slow down: too many quick plays.");
			}
			case "/ranked/done": {
				const { code } = (await req.json()) as { code: string };
				this.sql.exec("DELETE FROM ranked_active WHERE code = ?", code);
				return json({ ok: true });
			}
			case "/ranked":
				return this.enqueue(req, url);
		}
		return error(404, "not found");
	}

	// ---------------------------------------------------------------- casual

	private casualReport(r: PublicRoom): void {
		if (r.players < 0) {
			this.sql.exec("DELETE FROM casual WHERE code = ?", r.code);
			return;
		}
		this.sql.exec(
			`INSERT INTO casual (code, players, capacity, seed, phase, updated) VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (code) DO UPDATE SET players = excluded.players, capacity = excluded.capacity,
				seed = excluded.seed, phase = excluded.phase, updated = excluded.updated, reserved = 0`,
			r.code,
			r.players,
			r.capacity,
			r.seed,
			r.phase,
			Date.now(),
		);
	}

	private casualList(): PublicRoom[] {
		this.sql.exec(
			"DELETE FROM casual WHERE updated < ?",
			Date.now() - STALE_MS,
		);
		return this.sql
			.exec<{
				code: string;
				players: number;
				reserved: number;
				capacity: number;
				seed: number;
				phase: string;
			}>(
				"SELECT code, players, reserved, capacity, seed, phase FROM casual ORDER BY players DESC, code",
			)
			.toArray()
			.map((r) => ({
				code: r.code,
				players: r.players,
				capacity: r.capacity,
				seed: r.seed,
				phase: r.phase,
			}));
	}

	/**
	 * The fullest casual room with a free seat, or a brand new one; null when
	 * the account asked too often. Asking again within the rate window returns
	 * the room it was just given (no second reservation, no second new room).
	 */
	private async quickPlay(account: string): Promise<string | null> {
		const now = Date.now();
		const mine = this.quick.get(account) ?? { times: [], code: "" };
		mine.times = mine.times.filter((t) => now - t < QUICKPLAY_WINDOW_MS);
		if (mine.times.length >= QUICKPLAY_MAX) return null;
		mine.times.push(now);
		this.quick.set(account, mine);
		if (this.quick.size > 10_000)
			for (const [k, v] of this.quick)
				if (!v.times.some((t) => now - t < RESERVE_MS)) this.quick.delete(k);

		this.sql.exec("DELETE FROM casual WHERE updated < ?", now - STALE_MS);
		this.sql.exec(
			"UPDATE casual SET reserved = 0 WHERE updated < ?",
			now - RESERVE_MS,
		);
		const recent = mine.times.length > 1 && mine.code;
		if (recent) {
			const again = this.sql
				.exec<{ code: string }>(
					"SELECT code FROM casual WHERE code = ? AND players + reserved <= capacity",
					mine.code,
				)
				.toArray()[0];
			if (again) return again.code;
		}
		const open = this.sql
			.exec<{ code: string }>(
				`SELECT code FROM casual WHERE players + reserved < capacity
				ORDER BY (phase = 'lobby') DESC, players + reserved DESC LIMIT 1`,
			)
			.toArray()[0];
		if (open) {
			this.sql.exec(
				"UPDATE casual SET reserved = reserved + 1 WHERE code = ?",
				open.code,
			);
			mine.code = open.code;
			return open.code;
		}
		const code = randomCode(6);
		const init: RoomInit = {
			kind: "casual",
			code,
			seed: randomSeed(),
			karts: MAX_KARTS,
			items: true,
		};
		const res = await roomStub(this.env, code).fetch("https://room/init", {
			method: "POST",
			body: JSON.stringify(init),
		});
		if (!res.ok) throw new Error(`room init failed: ${res.status}`);
		this.sql.exec(
			"INSERT INTO casual (code, players, reserved, capacity, seed, phase, updated) VALUES (?, 0, 1, ?, ?, 'lobby', ?)",
			code,
			MAX_KARTS,
			init.seed,
			now,
		);
		mine.code = code;
		return code;
	}

	// ---------------------------------------------------------------- ranked

	private get min(): number {
		return Math.max(2, envInt(this.env.RANKED_MIN_PLAYERS, 2));
	}
	private get max(): number {
		return Math.min(
			MAX_KARTS,
			Math.max(this.min, envInt(this.env.RANKED_MAX_PLAYERS, 8)),
		);
	}
	private get fillMs(): number {
		return envInt(this.env.RANKED_FILL_SECONDS, 3) * 1000;
	}

	/** The ranked room the account is still playing in, if any. */
	private activeMatch(account: string): string | null {
		this.sql.exec("DELETE FROM ranked_active WHERE until < ?", Date.now());
		const row = this.sql
			.exec<{ code: string }>(
				"SELECT code FROM ranked_active WHERE account = ?",
				account,
			)
			.toArray()[0];
		return row?.code ?? null;
	}

	private async enqueue(req: Request, url: URL): Promise<Response> {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return error(426, "expected a WebSocket");
		const t = await verify(this.env, url.searchParams.get("ticket"), "t");
		if (t?.r !== "ranked") return error(401, "bad ticket");
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		const inMatch = (room: string) => {
			// Told over the socket, so the page can show why (and offer to rejoin).
			server.accept();
			refuseInMatch(server, room);
			return new Response(null, { status: 101, webSocket: client });
		};
		const active = this.activeMatch(t.a);
		if (active) return inMatch(active);
		const rating = (await accountRating(this.env, t.a)) ?? defaultRating();
		// Again after the await: another tab's search may have been matched
		// meanwhile (from here to acceptWebSocket nothing awaits).
		const matched = this.activeMatch(t.a);
		if (matched) return inMatch(matched);
		// One search per account: a second tab replaces the first.
		for (const ws of this.ctx.getWebSockets(t.a)) ws.close(4000, "replaced");
		this.ctx.acceptWebSocket(server, [t.a]);
		const q: Queued = {
			id: t.a,
			name: t.n,
			skill: ordinal(rating),
			since: Date.now(),
			ip: req.headers.get(IP_HEADER) ?? undefined,
		};
		server.serializeAttachment(q);
		// Match from the alarm, after the client has its socket.
		this.broadcastQueue();
		await this.ctx.storage.setAlarm(Date.now() + 100);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(): Promise<void> {
		// The client only pings (auto-answered); anything else is ignored.
	}

	override async webSocketClose(ws: WebSocket): Promise<void> {
		try {
			ws.close();
		} catch {}
		this.broadcastQueue();
	}

	override async alarm(): Promise<void> {
		await this.match();
	}

	/** Live searches, oldest first; dead ones (no ping lately) are closed. */
	private queue(): QueueEntry[] {
		const now = Date.now();
		const out: QueueEntry[] = [];
		for (const ws of this.ctx.getWebSockets()) {
			if (ws.readyState !== WebSocket.OPEN) continue;
			const q = ws.deserializeAttachment() as Queued | null;
			if (!q?.id) continue;
			const seen = Math.max(
				q.since,
				this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0,
			);
			if (now - seen > QUEUE_DEAD_MS) {
				try {
					ws.close(4002, "timed out");
				} catch {}
				continue;
			}
			out.push({ ws, q });
		}
		return out.sort((a, b) => a.q.since - b.q.since);
	}

	/** Form as many matches as the queue allows, then report the queue. */
	private async match(): Promise<void> {
		const rules = {
			min: this.min,
			max: this.max,
			fillMs: this.fillMs,
			distinctIp: envFlag(this.env.RANKED_STRICT),
		};
		for (;;) {
			// A search whose account got into a match meanwhile (from another
			// tab, while an earlier match was being made) is over.
			const queue = this.queue().filter((e) => {
				const room = this.activeMatch(e.q.id);
				if (!room) return true;
				refuseInMatch(e.ws, room);
				return false;
			});
			const picked = pickGroup(
				queue.map((e) => e.q),
				Date.now(),
				rules,
			);
			if (!picked) break;
			const ids = new Set(picked.map((q) => q.id));
			await this.startMatch(queue.filter((e) => ids.has(e.q.id)));
		}
		this.broadcastQueue();
		const left = this.queue();
		if (left.length > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
	}

	private async startMatch(group: QueueEntry[]): Promise<void> {
		const code = randomCode(RANKED_CODE_LENGTH);
		const players = group.map((e) => ({ id: e.q.id, name: e.q.name }));
		const init: RoomInit = {
			kind: "ranked",
			code,
			seed: randomSeed(),
			karts: group.length,
			items: true,
			expected: players,
			matched: players,
		};
		const res = await roomStub(this.env, code).fetch("https://room/init", {
			method: "POST",
			body: JSON.stringify(init),
		});
		if (res.ok)
			for (const p of players)
				this.sql.exec(
					`INSERT INTO ranked_active (account, code, until) VALUES (?, ?, ?)
					ON CONFLICT (account) DO UPDATE SET code = excluded.code, until = excluded.until`,
					p.id,
					code,
					Date.now() + ACTIVE_MATCH_MS,
				);
		for (const { ws, q } of group) {
			const msg: QueueMessage = res.ok
				? {
						type: "matched",
						code,
						ticket: await ticketToken(this.env, q.id, q.name, code),
					}
				: { type: "error", message: "Couldn't start the match." };
			try {
				ws.send(JSON.stringify(msg));
				ws.close(1000, "matched");
			} catch {}
		}
	}

	private broadcastQueue(): void {
		const queue = this.queue();
		const msg: QueueMessage = {
			type: "queue",
			size: queue.length,
			min: this.min,
		};
		const text = JSON.stringify(msg);
		for (const { ws } of queue)
			try {
				ws.send(text);
			} catch {}
	}
}
