/**
 * Online game server: hosts Rooms by invite code over WebSocket and (when
 * the optional native addon loads) WebTransport, and serves the production
 * build (dist/) when present.
 *
 *   ws(s)://host:PORT/ws?room=CODE[&seed=N&karts=K&items=0&track=CODE]
 *                         seed/karts/items/track apply to new rooms
 *   https://host:PORT/wt  (HTTP/3 over UDP, same port number; room in-band)
 *   GET /transport        -> { webtransport: { port, path, certHash } | null }
 *   GET /room/CODE        -> { exists, players, capacity }  (before joining)
 *
 * Every room is advanced by one shared 60 Hz-or-better timer; empty rooms are
 * dropped after a grace period. A room is made (or found) only once a
 * connection sends a valid Join; connections that don't within
 * JOIN_TIMEOUT_MS are closed. Per client IP (WebSocket): at most
 * MAX_CONNECTIONS_PER_IP open connections and NEW_ROOMS_PER_IP new rooms a
 * minute.
 */
import { existsSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import type { TransportHello } from "../net/framing.ts";
import { decodeClient, Msg, PROTOCOL_VERSION } from "../net/protocol.ts";
import type { Connection } from "../net/transport.ts";
import { fromBase64Url, MAX_KARTS } from "../sim/index.ts";
import { ensureDevCert } from "./certs.ts";
import { MAX_PLAYERS, Room } from "./room.ts";
import {
	startWebTransport,
	WEBTRANSPORT_PATH,
	type WebTransportServer,
} from "./webtransport.ts";

export interface ServerOptions {
	port?: number;
	hostname?: string;
	/** Static files to serve at / (default: ./dist if it exists). */
	staticDir?: string | null;
	/**
	 * Also serve WebTransport on UDP `port` with a self-signed dev cert from
	 * .certs/ (default true). Falls back to WebSocket-only if unavailable.
	 */
	webtransport?: boolean;
}

/** Response of GET /room/CODE (always 200, so probing a fresh code is quiet). */
export interface RoomStatus {
	exists: boolean;
	/** Connected players, racing or spectating. */
	players: number;
	capacity: number;
}

/** Response of GET /transport. */
export interface TransportInfo {
	webtransport: { port: number; path: string; certHash: string } | null;
}

interface SocketData {
	code: string;
	seed: number;
	/** Track code for a new room (null: race the seed). */
	track: Uint8Array | null;
	karts: number;
	items: boolean;
	ip: string;
	onMessage: (data: Uint8Array, reliable: boolean) => void;
	onClose: () => void;
}

interface RoomEntry {
	room: Room;
	emptySince: number;
}

const EMPTY_ROOM_TTL_MS = 60_000;
/** Pages are served from another origin (the dev server, any static host). */
const CORS = { "access-control-allow-origin": "*" };
const TIMER_MS = 4;
/** A connection must send Join within this long. */
const JOIN_TIMEOUT_MS = 5000;
const MAX_CONNECTIONS_PER_IP = 32;
/** New rooms one IP may create per minute. */
const NEW_ROOMS_PER_IP = 20;

export function startServer(opts: ServerOptions = {}) {
	const rooms = new Map<string, RoomEntry>();
	/** Open WebSocket connections per client IP. */
	const connections = new Map<string, number>();
	/** Per client IP: when it created rooms in the last minute. */
	const created = new Map<string, number[]>();
	const staticDir =
		opts.staticDir === undefined
			? existsSync("dist")
				? resolve("dist")
				: null
			: opts.staticDir && resolve(opts.staticDir);

	let prunedAt = 0;
	const timer = setInterval(() => {
		const now = performance.now();
		for (const [code, entry] of rooms) {
			entry.room.advance(now);
			if (entry.room.playerCount > 0) entry.emptySince = now;
			else if (now - entry.emptySince > EMPTY_ROOM_TTL_MS) {
				entry.room.close();
				rooms.delete(code);
			}
		}
		if (now - prunedAt > 60_000) {
			prunedAt = now;
			for (const [ip, times] of created)
				if (times.every((t) => now - t > 60_000)) created.delete(ip);
		}
	}, TIMER_MS);

	/** The room for `code`, made if new (null: `ip` made too many lately). */
	const getRoom = (
		code: string,
		seed: number,
		karts: number,
		items: boolean,
		ip: string | null,
		track: Uint8Array | null = null,
	): Room | null => {
		karts = Math.min(MAX_KARTS, Math.max(1, Math.floor(karts) || MAX_KARTS));
		let entry = rooms.get(code);
		if (!entry) {
			if (ip !== null) {
				const now = performance.now();
				const times = (created.get(ip) ?? []).filter((t) => now - t < 60_000);
				if (times.length >= NEW_ROOMS_PER_IP) return null;
				times.push(now);
				created.set(ip, times);
			}
			entry = {
				// Invite-code rooms: a private lobby the creator hosts.
				room: new Room({
					seed,
					code: track,
					karts,
					items,
					restart: "alone",
					lobby: true,
					kind: "private",
				}),
				emptySince: performance.now(),
			};
			entry.room.advance(performance.now());
			rooms.set(code, entry);
		}
		return entry.room;
	};

	const server = Bun.serve<SocketData>({
		port: opts.port ?? 8787,
		hostname: opts.hostname,
		fetch(req, srv) {
			const url = new URL(req.url);
			if (url.pathname === "/ws") {
				const code = roomCode(url.searchParams.get("room"));
				if (!code) return new Response("bad room code", { status: 400 });
				const seed = Number(url.searchParams.get("seed") ?? 1) >>> 0;
				const karts = Number(url.searchParams.get("karts"));
				const items = url.searchParams.get("items") !== "0";
				const track = fromBase64Url(url.searchParams.get("track") ?? "");
				const ip = srv.requestIP(req)?.address ?? "";
				if ((connections.get(ip) ?? 0) >= MAX_CONNECTIONS_PER_IP)
					return new Response("too many connections", { status: 429 });
				const ok = srv.upgrade(req, {
					data: {
						code,
						seed,
						track: track?.length ? track : null,
						karts,
						items,
						ip,
						onMessage: () => {},
						onClose: () => {},
					},
				});
				return ok ? undefined : new Response("upgrade failed", { status: 400 });
			}
			if (url.pathname === "/health")
				return Response.json({ rooms: rooms.size });
			if (url.pathname === "/transport")
				return Response.json(transportInfo, { headers: CORS });
			if (url.pathname.startsWith("/room/")) {
				const code = roomCode(url.pathname.slice(6));
				if (!code)
					return new Response("bad room code", { status: 400, headers: CORS });
				const room = rooms.get(code)?.room;
				const status: RoomStatus = {
					exists: room !== undefined,
					players: room?.playerCount ?? 0,
					capacity: MAX_PLAYERS,
				};
				return Response.json(status, {
					headers: { ...CORS, "cache-control": "no-store" },
				});
			}
			return serveStatic(staticDir, url.pathname);
		},
		websocket: {
			open(ws) {
				const { code, seed, karts, items, ip, track } = ws.data;
				connections.set(ip, (connections.get(ip) ?? 0) + 1);
				admit(
					socketConnection(ws),
					() => getRoom(code, seed, karts, items, ip, track),
					() => {
						const n = (connections.get(ip) ?? 1) - 1;
						if (n > 0) connections.set(ip, n);
						else connections.delete(ip);
					},
				);
			},
			message(ws, message) {
				const bytes =
					typeof message === "string"
						? new TextEncoder().encode(message)
						: new Uint8Array(
								message.buffer,
								message.byteOffset,
								message.byteLength,
							);
				ws.data.onMessage(bytes, true);
			},
			close(ws) {
				ws.data.onClose();
			},
		},
	});

	const transportInfo: TransportInfo = { webtransport: null };
	let wt: WebTransportServer | null = null;
	const port = server.port ?? opts.port ?? 8787;
	const wtReady =
		opts.webtransport === false
			? Promise.resolve(null)
			: (async () => {
					try {
						const cert = await ensureDevCert();
						wt = await startWebTransport({
							port,
							host: opts.hostname ?? "0.0.0.0",
							cert: cert.cert,
							key: cert.key,
							onSession(hello: TransportHello, conn: Connection) {
								const code = roomCode(hello.room);
								if (!code) return conn.close();
								// No client address here: no per-IP limits.
								admit(conn, () =>
									getRoom(
										code,
										Number(hello.seed) >>> 0,
										Number(hello.karts),
										hello.items !== false,
										null,
										typeof hello.track === "string"
											? fromBase64Url(hello.track)
											: null,
									),
								);
							},
						});
						transportInfo.webtransport = {
							port,
							path: WEBTRANSPORT_PATH,
							certHash: Buffer.from(cert.hash).toString("hex"),
						};
						return transportInfo.webtransport;
					} catch (e) {
						console.warn(
							`webtransport unavailable, WebSocket only: ${e instanceof Error ? e.message : e}`,
						);
						return null;
					}
				})();

	return {
		server,
		rooms,
		/** Resolves once WebTransport is up (or null if it is not available). */
		webtransport: wtReady,
		stop() {
			clearInterval(timer);
			wt?.stop();
			for (const e of rooms.values()) e.room.close();
			rooms.clear();
			server.stop(true);
		},
	};
}

function roomCode(raw: unknown): string | null {
	const code = String(raw ?? "").toUpperCase();
	return /^[A-Z0-9]{1,12}$/.test(code) ? code : null;
}

/**
 * Hand `conn` to a room once it sends a valid Join (the room is made then,
 * by `open`; null = refused); close it if it doesn't within JOIN_TIMEOUT_MS.
 * `gone` runs when the connection closes, joined or not.
 */
function admit(
	conn: Connection,
	open: () => Room | null,
	gone: () => void = () => {},
): void {
	/** The room's handlers, once it has the connection. */
	const to: {
		room: ((data: Uint8Array, reliable: boolean) => void) | null;
		closed: () => void;
	} = { room: null, closed: () => {} };
	const timer = setTimeout(() => conn.close(), JOIN_TIMEOUT_MS);
	conn.onClose(() => {
		clearTimeout(timer);
		gone();
		to.closed();
	});
	const deliver = (data: Uint8Array, reliable: boolean) => {
		if (to.room) {
			to.room(data, reliable);
			return;
		}
		const m = decodeClient(data);
		if (m?.type !== Msg.Join) return;
		clearTimeout(timer);
		// Another protocol version is refused before a room is found or made
		// (and before it costs the address one of its new rooms).
		if (m.version !== undefined && m.version !== PROTOCOL_VERSION) {
			conn.close();
			return;
		}
		const room = open();
		if (!room) {
			conn.close();
			return;
		}
		room.join({
			send: (d, r) => conn.send(d, r),
			onMessage: (fn) => {
				to.room = fn;
			},
			onClose: (fn) => {
				to.closed = fn;
			},
			close: () => conn.close(),
		});
		// The room has its handler now (unless it refused): pass it the Join.
		if (to.room) deliver(data, reliable);
	};
	conn.onMessage(deliver);
}

function socketConnection(ws: ServerWebSocket<SocketData>): Connection {
	let open = true;
	return {
		send(data) {
			if (open) ws.sendBinary(data);
		},
		onMessage(fn) {
			ws.data.onMessage = fn;
		},
		onClose(fn) {
			ws.data.onClose = () => {
				if (!open) return;
				open = false;
				fn();
			};
		},
		close() {
			if (!open) return;
			ws.close();
		},
	};
}

async function serveStatic(
	dir: string | null,
	pathname: string,
): Promise<Response> {
	if (!dir) return new Response("not found", { status: 404 });
	const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
	const path = join(dir, rel);
	if (!path.startsWith(dir)) return new Response("forbidden", { status: 403 });
	const file = Bun.file(path);
	if (rel && (await file.exists())) return new Response(file);
	// SPA fallback (e.g. /t/<seed>).
	return new Response(Bun.file(join(dir, "index.html")));
}
