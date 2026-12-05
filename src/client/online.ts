/**
 * Online rooms from the shell's side: where the room server lives, invite
 * codes and links, and joining a room with errors a player can act on.
 *
 * Hosting is undecided, so the server address is configurable:
 * `?server=host:port` on the page, else the build-time SLIPSTREAM_SERVER
 * (scripts/build.ts), else port 8787 on the page's own host, which is where
 * `bun scripts/server.ts` (and `bun dev`) put it. In cloud mode (see
 * cloud/api.ts) rooms live on the cloud Worker instead, and every join
 * carries a signed ticket naming the account.
 */
import { RANKED_CODE_LENGTH } from "../net/cloud-api.ts";
import type { Looks } from "../net/looks.ts";
import { roomRules } from "../net/protocol.ts";
import type { NetSession } from "../net/session.ts";
import { CloudError, cloud } from "./cloud/api.ts";

declare const __SLIPSTREAM_SERVER__: string | undefined;

const DEFAULT_PORT = 8787;
/** No I, L, O, 0 or 1: codes are read aloud and typed from screenshots. */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/**
 * New rooms get 6 characters (31^6, about 900 million codes: too many to
 * guess one). Joining still takes any code of 1-12, so older 4-character
 * invites keep working.
 */
const CODE_LENGTH = 6;
const PROBE_TIMEOUT_MS = 4000;
const JOIN_TIMEOUT_MS = 10_000;

/** Base URL of the room server (http(s)://, or ws(s):// to force WebSocket). */
export function serverUrl(): string {
	const c = cloud();
	if (c) return c.base;
	const q = new URLSearchParams(location.search).get("server")?.trim();
	if (q) return /^[a-z]+:\/\//i.test(q) ? q : `http://${q}`;
	if (typeof __SLIPSTREAM_SERVER__ === "string" && __SLIPSTREAM_SERVER__)
		return __SLIPSTREAM_SERVER__;
	const https = location.protocol === "https:";
	return `${https ? "https" : "http"}://${location.hostname || "localhost"}:${DEFAULT_PORT}`;
}

/** host:port of the server, for messages. */
export function serverLabel(): string {
	try {
		return new URL(serverUrl()).host;
	} catch {
		return serverUrl();
	}
}

export function newRoomCode(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
	return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

/** Normalise typed or linked codes ("abcd", " AB-CD ") the way the server does. */
export function cleanCode(raw: string | null | undefined): string {
	return (raw ?? "")
		.toUpperCase()
		.replace(/[^A-Z0-9]/g, "")
		.slice(0, 12);
}

/** Room code from the page URL (?room=CODE), or "". */
export function linkedRoom(): string {
	return cleanCode(new URLSearchParams(location.search).get("room"));
}

/**
 * Shareable invite: this page with only ?room (and ?server / ?cloud, the
 * development overrides, if set).
 */
export function inviteUrl(code: string): string {
	const here = new URL(location.href);
	const u = new URL(here.pathname, here.origin);
	u.searchParams.set("room", code);
	for (const key of ["server", "cloud"]) {
		const v = here.searchParams.get(key);
		if (v) u.searchParams.set(key, v);
	}
	return u.href;
}

/** "ended": a ranked room that has closed (it is never re-opened). */
export type RoomErrorKind =
	| "unreachable"
	| "missing"
	| "full"
	| "failed"
	| "ended";

export class RoomError extends Error {
	constructor(
		readonly kind: RoomErrorKind,
		readonly code: string,
	) {
		super(`${kind}: ${code}`);
	}
}

/** What the player reads when joining fails. */
export function roomErrorText(e: unknown): string {
	// The cloud's own words (rate limits, sign-in trouble), as a sentence.
	if (e instanceof CloudError && e.message) {
		const m = e.message.charAt(0).toUpperCase() + e.message.slice(1);
		return /[.!?]$/.test(m) ? m : `${m}.`;
	}
	if (!(e instanceof RoomError)) return "Something went wrong. Try again.";
	switch (e.kind) {
		case "unreachable":
			return `Can't reach the online server (${serverLabel()}).`;
		case "missing":
			return `No room called ${e.code}. Check the code, or create a room.`;
		case "full":
			return `Room ${e.code} is full.`;
		case "failed":
			return `Couldn't join room ${e.code}.`;
		case "ended":
			return "That ranked race has ended. Your result is in your profile.";
	}
}

interface RoomStatus {
	exists: boolean;
	players: number;
	capacity: number;
}

/** GET /room/CODE on the http(s) side of the server. */
async function probe(code: string): Promise<RoomStatus> {
	const base = new URL(serverUrl());
	if (base.protocol === "ws:") base.protocol = "http:";
	if (base.protocol === "wss:") base.protocol = "https:";
	try {
		const res = await fetch(new URL(`/room/${code}`, base), {
			cache: "no-store",
			signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(String(res.status));
		return (await res.json()) as RoomStatus;
	} catch {
		throw new RoomError("unreachable", code);
	}
}

export interface JoinOptions {
	/** Track seed, used only if the room is new. */
	seed: number;
	karts: number;
	name: string;
	/** Items on, used only if the room is new. */
	items: boolean;
	/** Track code to race instead of the seed, used only if the room is new. */
	code?: Uint8Array | null;
	/** Cosmetic looks, shown to everyone in the room. */
	looks?: Looks;
}

export interface Joined {
	code: string;
	session: NetSession;
}

/** Make a room under a fresh code and join it. */
export async function createRoom(opts: JoinOptions): Promise<Joined> {
	for (let i = 0; i < 8; i++) {
		const code = newRoomCode();
		if (!(await probe(code)).exists) return connect(code, opts);
	}
	throw new RoomError("failed", "");
}

/**
 * Join room `code`. A typed code must name a live room (catches typos); an
 * invite link (`mustExist` false) re-opens the room if it has expired,
 * unless it was a ranked race (one race, then closed for good).
 */
export async function joinRoom(
	code: string,
	opts: JoinOptions,
	mustExist: boolean,
): Promise<Joined> {
	const status = await probe(code);
	if (!status.exists && mustExist) throw new RoomError("missing", code);
	if (!status.exists && isRankedCode(code)) throw new RoomError("ended", code);
	if (status.players >= status.capacity) throw new RoomError("full", code);
	return connect(code, opts);
}

/**
 * The cloud makes ranked rooms under codes of their own length (private
 * rooms, made by newRoomCode, are shorter), so this holds after the room
 * has closed too, when the cloud no longer knows its kind.
 */
export function isRankedCode(code: string): boolean {
	return cloud() !== null && code.length === RANKED_CODE_LENGTH;
}

/**
 * Join a room the cloud handed out (quick play, ranked, the room browser)
 * with its ticket.
 */
export function joinWithTicket(
	code: string,
	ticket: string,
	opts: JoinOptions,
): Promise<Joined> {
	return connect(code, opts, ticket);
}

async function connect(
	code: string,
	opts: JoinOptions,
	ticket?: string,
): Promise<Joined> {
	const { createOnlineSession } = await import("../net/session.ts");
	// Cloud: a ticket names the account (WebSocket only; no WebTransport there).
	const c = cloud();
	if (c && !ticket) {
		try {
			ticket = (await c.ticket(code)).ticket;
		} catch (e) {
			// Only a network failure means the cloud is out of reach; a refusal
			// (rate limit, sign-in) says why in its own words.
			if (e instanceof CloudError && e.status !== 0) throw e;
			throw new RoomError("unreachable", code);
		}
	}
	const url = c && ticket ? c.roomSocketUrl(ticket) : serverUrl();
	const pending = createOnlineSession(url, code, opts);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	try {
		const session = await Promise.race([
			pending,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					reject(new Error("timed out"));
				}, JOIN_TIMEOUT_MS);
			}),
		]);
		return { code, session };
	} catch {
		// A session that turns up after we gave up must not linger.
		if (timedOut) pending.then((s) => s.close()).catch(() => {});
		throw new RoomError("failed", code);
	} finally {
		clearTimeout(timer);
	}
}

/** Players in the room: racing humans plus those waiting for the next race. */
export function playerCount(s: NetSession): number {
	if (s.lobby) return s.lobby.members.length;
	return s.roster.filter((r) => !r.bot).length + s.spectators.length;
}

/**
 * The server's restart rule ("alone"): only when nobody else is racing.
 * Spectators don't count; a restart seats them. In a lobby room "restart"
 * ends the race for everyone (back to the lobby), which the host may also do.
 */
export function canRestart(s: NetSession): boolean {
	if (isHost(s)) return true;
	return !s.roster.some(
		(r, i) => !r.bot && (s.spectating || i !== s.localKart),
	);
}

/** This client hosts its lobby room and may change its settings. */
export function isHost(s: NetSession): boolean {
	const l = s.lobby;
	return !!l && l.hostId === s.playerId && roomRules(l.kind).hostControls;
}
