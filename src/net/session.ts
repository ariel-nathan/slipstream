/**
 * Client-facing race session. Every mode goes through the same path: an
 * authoritative Room (src/server/room.ts) and a predicting NetClient
 * (src/net/client.ts) joined by a Connection.
 *
 * - createLocalSession: solo. The Room runs in a Web Worker over a
 *   MessageChannel; if the worker cannot start, it runs in this thread.
 * - createOnlineSession: the Room runs on the Bun server (scripts/server.ts),
 *   reached over WebTransport (datagrams + one reliable stream) or WebSocket,
 *   or in a Cloudflare RoomDO (cloud/src/room-do.ts) over WebSocket.
 *
 * The main thread never steps the authoritative sim, it only predicts.
 */
import type {
	Input,
	RaceRules,
	ReplayChunk,
	Track,
	World,
} from "../sim/index.ts";
import {
	botLapTicks,
	MAX_KARTS,
	TICK_RATE,
	toBase64Url,
} from "../sim/index.ts";
import { NetClient, type RosterEntry } from "./client.ts";
import {
	createPipe,
	portConnection,
	webSocketConnection,
} from "./connections.ts";
import type { Looks } from "./looks.ts";
import type { LobbyState, RoomSettings } from "./protocol.ts";
import type { Connection } from "./transport.ts";
import {
	webTransportConnection,
	webTransportSupported,
} from "./webtransport.ts";

export type { RosterEntry } from "./client.ts";

export interface SessionOptions {
	seed: number;
	/** A track code to race instead of the seed's track (online: new rooms only). */
	code?: Uint8Array | null;
	/** Total karts including the local player (bots fill the rest). */
	karts?: number;
	/** Display name for the local player. */
	name?: string;
	/** Cosmetic looks for the local player's kart (sent with Join). */
	looks?: Looks;
	/** Items on (default true). Online: applies when the room is new. */
	items?: boolean;
	/** Solo: race rules for the first race (default: none). */
	rules?: RaceRules;
	/** Solo only: run the Room in this thread instead of a Web Worker (debugging). */
	inline?: boolean;
}

/** What the client renders each frame. */
export interface SessionFrame {
	/** Sim state one tick before `curr`. */
	prev: World;
	curr: World;
	/** Interpolation factor between prev and curr, [0,1]. */
	alpha: number;
}

export interface Session {
	readonly track: Track;
	/**
	 * Kart to focus. While racing: the local player's kart. While spectating:
	 * the kart being followed (the first human racer, else kart 0).
	 */
	readonly localKart: number;
	/** Latest local input; sampled once per sim tick. Ignored while spectating. */
	setInput(input: Input): void;
	/**
	 * Advance to wall-clock time `nowMs` (performance.now()) and return the
	 * frame to draw. prev/curr are smoothed copies, reused by the next call.
	 */
	update(nowMs: number): SessionFrame;
	/**
	 * Ask the server for a new race (same or new seed). Asynchronous: the new
	 * race (raceId + 1, maybe a new `track`) shows up a few ms later. Online
	 * rooms only honour it when nobody else is racing (spectators don't count).
	 * `items` turns items on or off from that race on (omit to keep),
	 * `rules` sets the race rules (solo rooms; online the lobby host does),
	 * and `code` races a hand-made track instead of the seed's (trackcode.ts).
	 */
	restart(
		seed?: number,
		items?: boolean,
		rules?: RaceRules,
		code?: Uint8Array | null,
	): void;
	/** The current race's track code (null: the seed's generated track). */
	readonly code?: Uint8Array | null;
	close(): void;

	// ---- optional additions (net agent); always present on NetSession ----

	/** True while waiting for the next race (joined mid-race). localKart is then a follow target. */
	readonly spectating?: boolean;
	/** Increments with every new race. When it changes, re-read `track` (the seed may differ). */
	readonly raceId?: number;
	/** Per kart index: display name and whether a bot drives it. */
	readonly roster?: readonly RosterEntry[];
	/** Names of players spectating until the next race (joined mid-race). */
	readonly spectators?: readonly string[];
	/** Smoothed round-trip time to the server in ms (≈0 in solo). */
	readonly ping?: number;
	/** Seconds until the next race starts while showing results (phase 'finished'), else -1. */
	readonly nextRaceIn?: number;
	/** False once the connection to the server is gone. */
	readonly connected?: boolean;
	/**
	 * Freeze or resume the race (pause menu). Solo rooms stop their
	 * authoritative clock; online rooms ignore it and keep racing.
	 */
	setPaused?(paused: boolean): void;
	/**
	 * Race `raceId`'s replay after tick `from` (the room keeps the current
	 * race's and the previous one's). Null if it is gone or no answer came.
	 */
	fetchReplay?(raceId: number, from: number): Promise<ReplayChunk | null>;

	// ---- lobby rooms (online); `lobby` stays null in rooms without one ----

	/** This client's id in the room (LobbyMember.id). */
	readonly playerId?: number;
	/** The room's lobby: members, ready states, host, settings. */
	readonly lobby?: LobbyState | null;
	/** Seconds until the lobby countdown starts the race, -1 if none. */
	readonly lobbyCountdown?: number;
	/** Ready (or not) for the next race, or sit it out and watch. */
	setReady?(ready: boolean, watch?: boolean): void;
	/** Host only: set up the next race. */
	setRoomSettings?(settings: RoomSettings): void;
	/** Start now (the host, or a player alone in the room). */
	startNow?(): void;
}

/** A Session with every optional field present. */
export interface NetSession extends Session {
	readonly spectating: boolean;
	readonly raceId: number;
	readonly roster: readonly RosterEntry[];
	readonly spectators: readonly string[];
	readonly ping: number;
	readonly nextRaceIn: number;
	readonly connected: boolean;
	setPaused(paused: boolean): void;
	fetchReplay(raceId: number, from: number): Promise<ReplayChunk | null>;
	readonly playerId: number;
	readonly lobby: LobbyState | null;
	readonly lobbyCountdown: number;
	setReady(ready: boolean, watch?: boolean): void;
	setRoomSettings(settings: RoomSettings): void;
	startNow(): void;
}

function wrap(client: NetClient, dispose: () => void): NetSession {
	return {
		get track() {
			return client.track;
		},
		get localKart() {
			return client.localKart;
		},
		get code() {
			return client.code;
		},
		get spectating() {
			return client.spectating;
		},
		get raceId() {
			return client.raceId;
		},
		get roster() {
			return client.roster;
		},
		get spectators() {
			return client.spectators;
		},
		get ping() {
			return client.ping;
		},
		get nextRaceIn() {
			return client.nextRaceIn;
		},
		get connected() {
			return client.connected;
		},
		get playerId() {
			return client.playerId;
		},
		get lobby() {
			return client.lobby;
		},
		get lobbyCountdown() {
			return client.lobbyCountdown;
		},
		setReady: (ready, watch) => client.setReady(ready, watch),
		setRoomSettings: (s) => client.setRoomSettings(s),
		startNow: () => client.startNow(),
		setInput: (input) => client.setInput(input),
		update: (now) => client.update(now),
		restart: (seed, items, rules, code) =>
			client.restart(seed, items, rules, code),
		setPaused: (paused) => client.setPaused(paused),
		fetchReplay: (raceId, from) => client.fetchReplay(raceId, from),
		close() {
			client.close();
			dispose();
		},
	};
}

declare const __SLIPSTREAM_WORKER__: string | undefined;

/**
 * Where the bundled worker lives. Production (scripts/build.ts) emits it next
 * to the JS chunks and defines its hashed file name, so it resolves relative
 * to this chunk (works under any base path). The dev server (scripts/dev.ts)
 * serves the worker at /worker.js; there import.meta.url is the source file's
 * file:// path (or a /_bun/ URL), so resolve against the page origin instead.
 */
export function workerUrl(): URL {
	if (typeof __SLIPSTREAM_WORKER__ === "string")
		return new URL(`./${__SLIPSTREAM_WORKER__}`, import.meta.url);
	return new URL("/worker.js", location.href);
}

const WORKER_TIMEOUT_MS = 5000;

async function startWorker(
	seed: number,
	karts: number,
	name: string | undefined,
	items: boolean,
	looks: Looks | undefined,
	rules: RaceRules | undefined,
	code: Uint8Array | null,
): Promise<NetSession> {
	const worker = new Worker(workerUrl(), { type: "module", name: "room" });
	const channel = new MessageChannel();
	const conn = portConnection(channel.port1);
	const client = new NetClient(conn, { name, looks });
	worker.postMessage(
		{ type: "init", seed, karts, items, rules, code, port: channel.port2 },
		[channel.port2],
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onError: ((e: ErrorEvent) => void) | undefined;
	try {
		await Promise.race([
			client.ready,
			new Promise((_, reject) => {
				onError = (e) => {
					e.preventDefault();
					reject(new Error(`worker failed: ${e.message ?? "load error"}`));
				};
				worker.addEventListener("error", onError);
				timer = setTimeout(
					() => reject(new Error("worker timed out")),
					WORKER_TIMEOUT_MS,
				);
			}),
		]);
	} catch (e) {
		worker.terminate();
		conn.close();
		throw e;
	} finally {
		clearTimeout(timer);
		// Startup is over: later worker errors should reach the console.
		if (onError) worker.removeEventListener("error", onError);
	}
	return wrap(client, () => worker.terminate());
}

async function startInline(
	seed: number,
	karts: number,
	name: string | undefined,
	items: boolean,
	looks: Looks | undefined,
	rules: RaceRules | undefined,
	code: Uint8Array | null,
): Promise<NetSession> {
	const { Room } = await import("../server/room.ts");
	const room = new Room({
		seed,
		code,
		karts,
		items,
		rules,
		restart: "anyone",
		pausable: true,
	});
	const [clientEnd, roomEnd] = createPipe();
	room.join(roomEnd);
	const client = new NetClient(clientEnd, { name, looks });
	const timer = setInterval(() => room.advance(performance.now()), 4);
	room.advance(performance.now());
	await client.ready;
	return wrap(client, () => {
		clearInterval(timer);
		room.close();
	});
}

/**
 * Seconds a quick bot needs for a flying lap of a track code (the editor's
 * estimate), -1 if it can't get round. Runs in the solo worker, else here.
 */
export async function estimateLap(code: Uint8Array): Promise<number> {
	if (typeof Worker !== "undefined") {
		const worker = new Worker(workerUrl(), { type: "module", name: "lap" });
		try {
			const ticks = await new Promise<number>((resolve, reject) => {
				worker.addEventListener("message", (e) =>
					resolve(Number((e.data as { ticks?: number }).ticks ?? -1)),
				);
				worker.addEventListener("error", (e) => {
					e.preventDefault();
					reject(new Error("lap worker failed"));
				});
				setTimeout(() => reject(new Error("lap worker timed out")), 20000);
				worker.postMessage({ type: "laptime", code });
			});
			return ticks < 0 ? -1 : ticks / TICK_RATE;
		} catch (e) {
			console.warn("slipstream: lap estimate in a worker failed", e);
		} finally {
			worker.terminate();
		}
	}
	const ticks = botLapTicks(code);
	return ticks < 0 ? -1 : ticks / TICK_RATE;
}

/** Solo race against bots; the authoritative Room runs in a Web Worker. */
export async function createLocalSession(
	opts: SessionOptions,
): Promise<NetSession> {
	const karts = Math.max(1, Math.min(opts.karts ?? MAX_KARTS, MAX_KARTS));
	const items = opts.items ?? true;
	if (!opts.inline && typeof Worker !== "undefined") {
		try {
			return await startWorker(
				opts.seed,
				karts,
				opts.name,
				items,
				opts.looks,
				opts.rules,
				opts.code ?? null,
			);
		} catch (e) {
			console.warn("slipstream: solo worker unavailable, running inline", e);
		}
	}
	return startInline(
		opts.seed,
		karts,
		opts.name,
		items,
		opts.looks,
		opts.rules,
		opts.code ?? null,
	);
}

/**
 * Join (or create) online room `roomCode` on a server started with
 * `bun scripts/server.ts`. opts.seed/karts only apply if the room is new.
 *
 * `url` is either the server's base URL ("http://localhost:8787"): then
 * WebTransport is tried first (it asks GET /transport for the port and the
 * dev certificate hash) with WebSocket as the fallback; or a WebSocket
 * endpoint ("ws://localhost:8787/ws") to force WebSocket.
 */
export async function createOnlineSession(
	url: string,
	roomCode: string,
	opts: SessionOptions,
): Promise<NetSession> {
	const base = new URL(url);
	const hello = {
		room: roomCode,
		seed: opts.seed >>> 0,
		karts: opts.karts,
		items: opts.items ?? true,
		track: opts.code ? toBase64Url(opts.code) : undefined,
	};
	if (base.protocol === "http:" || base.protocol === "https:") {
		if (webTransportSupported()) {
			try {
				const info = (await (
					await fetch(new URL("/transport", base))
				).json()) as TransportInfo;
				const wt = info.webtransport;
				if (wt) {
					const hash = wt.certHash
						? new Uint8Array(
								(wt.certHash.match(/../g) ?? []).map((h) => parseInt(h, 16)),
							)
						: null;
					// The server binds IPv4; Chrome tries "localhost" as ::1 for QUIC.
					const host =
						base.hostname === "localhost" ? "127.0.0.1" : base.hostname;
					const conn = await webTransportConnection(
						`https://${host}:${wt.port}${wt.path}`,
						hello,
						hash,
					);
					return await connectSession(conn, opts.name, opts.looks);
				}
			} catch (e) {
				console.warn("slipstream: WebTransport failed, using WebSocket", e);
			}
		}
		base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
		base.pathname = "/ws";
	}
	base.searchParams.set("room", roomCode);
	base.searchParams.set("seed", String(hello.seed));
	if (opts.karts) base.searchParams.set("karts", String(opts.karts));
	if (!hello.items) base.searchParams.set("items", "0");
	if (hello.track) base.searchParams.set("track", hello.track);
	return connectSession(webSocketConnection(base.href), opts.name, opts.looks);
}

/** GET /transport response (mirrors src/server/main.ts TransportInfo). */
interface TransportInfo {
	webtransport: { port: number; path: string; certHash: string } | null;
}

/** Wrap any Connection to a Room as a Session. */
export async function connectSession(
	conn: Connection,
	name?: string,
	looks?: Looks,
): Promise<NetSession> {
	const client = new NetClient(conn, { name, looks });

	await client.ready;
	return wrap(client, () => {});
}
