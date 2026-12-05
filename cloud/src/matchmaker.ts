/**
 * MatchmakerDO: a single Durable Object that knows the public casual rooms
 * and runs the ranked queue.
 *
 * - Casual rooms report their player count and phase (RoomDO.report); the
 *   list lives in this DO's SQLite storage so it survives eviction. Quick
 *   play picks the fullest open room or makes a new one.
 * - The ranked queue is a set of hibernating WebSockets (one per searching
 *   player, rating in the attachment), so a quiet queue costs no duration.
 *   A match forms when the queue holds RANKED_MAX_PLAYERS within a rating
 *   window, or at least RANKED_MIN_PLAYERS once the oldest has waited
 *   RANKED_FILL_SECONDS. The window widens the longer people wait.
 */
import { DurableObject } from "cloudflare:workers";
import type { PublicRoom, QueueMessage } from "../../src/net/cloud-api.ts";
import { MAX_KARTS } from "../../src/sim/index.ts";
import { accountRating } from "./db.ts";
import {
	type Env,
	envInt,
	error,
	json,
	randomCode,
	randomSeed,
	roomStub,
} from "./env.ts";
import { defaultRating, ordinal } from "./rating.ts";
import type { RoomInit } from "./room-do.ts";
import { ticketToken, verify } from "./tokens.ts";

/** A casual room that has not reported for this long is gone. */
const STALE_MS = 30_000;
/** Quick play counts a player it sends somewhere until the room reports. */
const RESERVE_MS = 15_000;

interface Queued {
	id: string;
	name: string;
	/** Conservative skill (mu - 3 sigma). */
	skill: number;
	since: number;
}

export class MatchmakerDO extends DurableObject<Env> {
	private readonly sql: SqlStorage;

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
	}

	override async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		switch (url.pathname) {
			case "/casual/report":
				this.casualReport((await req.json()) as PublicRoom);
				return json({ ok: true });
			case "/casual/list":
				return json({ rooms: this.casualList() });
			case "/casual/quickplay":
				return json({ code: await this.quickPlay() });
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

	/** The fullest casual room with a free seat, or a brand new one. */
	private async quickPlay(): Promise<string> {
		const now = Date.now();
		this.sql.exec("DELETE FROM casual WHERE updated < ?", now - STALE_MS);
		this.sql.exec(
			"UPDATE casual SET reserved = 0 WHERE updated < ?",
			now - RESERVE_MS,
		);
		const open = this.sql
			.exec<{ code: string }>(
				`SELECT code FROM casual WHERE players + reserved < capacity
				ORDER BY (phase = 'finished') DESC, players + reserved DESC LIMIT 1`,
			)
			.toArray()[0];
		if (open) {
			this.sql.exec(
				"UPDATE casual SET reserved = reserved + 1 WHERE code = ?",
				open.code,
			);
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
			"INSERT INTO casual (code, players, reserved, capacity, seed, phase, updated) VALUES (?, 0, 1, ?, ?, 'countdown', ?)",
			code,
			MAX_KARTS,
			init.seed,
			now,
		);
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

	private async enqueue(req: Request, url: URL): Promise<Response> {
		if (req.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return error(426, "expected a WebSocket");
		const t = await verify(this.env, url.searchParams.get("ticket"), "t");
		if (t?.r !== "ranked") return error(401, "bad ticket");
		const rating = (await accountRating(this.env, t.a)) ?? defaultRating();
		// One search per account: a second tab replaces the first.
		for (const ws of this.ctx.getWebSockets(t.a)) ws.close(4000, "replaced");
		const pair = new WebSocketPair();
		const [client, server] = [pair[0], pair[1]];
		this.ctx.acceptWebSocket(server, [t.a]);
		const q: Queued = {
			id: t.a,
			name: t.n,
			skill: ordinal(rating),
			since: Date.now(),
		};
		server.serializeAttachment(q);
		// Match from the alarm, after the client has its socket.
		this.broadcastQueue();
		await this.ctx.storage.setAlarm(Date.now() + 100);
		return new Response(null, { status: 101, webSocket: client });
	}

	override async webSocketMessage(): Promise<void> {
		// The client only listens; anything it sends is ignored.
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

	private queue(): { ws: WebSocket; q: Queued }[] {
		return this.ctx
			.getWebSockets()
			.filter((ws) => ws.readyState === WebSocket.OPEN)
			.map((ws) => ({ ws, q: ws.deserializeAttachment() as Queued }))
			.filter((e) => e.q?.id)
			.sort((a, b) => a.q.since - b.q.since);
	}

	/** Form as many matches as the queue allows, then report the queue. */
	private async match(): Promise<void> {
		for (;;) {
			const group = this.pickGroup(this.queue(), Date.now());
			if (!group) break;
			await this.startMatch(group);
		}
		this.broadcastQueue();
		const left = this.queue();
		if (left.length > 0) await this.ctx.storage.setAlarm(Date.now() + 1000);
	}

	/**
	 * The oldest searcher and everyone within its rating window: a match when
	 * that is a full race, or enough players once the oldest waited fillMs.
	 * The window (in mu - 3 sigma) starts at 5 and grows 0.5 per second.
	 */
	private pickGroup(
		queue: { ws: WebSocket; q: Queued }[],
		now: number,
	): { ws: WebSocket; q: Queued }[] | null {
		const oldest = queue[0];
		if (!oldest) return null;
		const waited = now - oldest.q.since;
		const window = 5 + (0.5 * waited) / 1000;
		const group = queue
			.filter((e) => Math.abs(e.q.skill - oldest.q.skill) <= window)
			.slice(0, this.max);
		if (group.length >= this.max) return group;
		if (group.length >= this.min && waited >= this.fillMs) return group;
		return null;
	}

	private async startMatch(
		group: { ws: WebSocket; q: Queued }[],
	): Promise<void> {
		const code = randomCode(8);
		const init: RoomInit = {
			kind: "ranked",
			code,
			seed: randomSeed(),
			karts: group.length,
			items: true,
			expected: group.map((e) => ({ id: e.q.id, name: e.q.name })),
		};
		const res = await roomStub(this.env, code).fetch("https://room/init", {
			method: "POST",
			body: JSON.stringify(init),
		});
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
