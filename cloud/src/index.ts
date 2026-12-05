/**
 * slipstream cloud Worker: the HTTP and WebSocket front door.
 *
 * Rooms (same paths as the Bun server, so the page's private rooms work
 * unchanged; both rate limited per address):
 *   GET /transport            -> { webtransport: null } (WebSocket only here)
 *   GET /room/CODE            -> { exists, players, capacity }
 *   GET /ws?room=CODE[&seed&karts&items][&ticket]  -> RoomDO (WebSocket)
 *
 * API (JSON; bearer = Authorization: Bearer <session token>):
 *   POST  /api/guest                   { name? } -> GuestResponse (rate limited)
 *   POST  /api/session                 { id, secret } -> SessionResponse (+ new secret)
 *   POST  /api/session/refresh         bearer -> SessionResponse
 *   GET   /api/me                      bearer -> Profile
 *   PATCH /api/me                      bearer { name?, looks? } -> Profile
 *   POST  /api/ticket                  bearer { room } -> TicketResponse
 *   POST  /api/quickplay               bearer -> TicketResponse (a casual room)
 *   GET   /api/rooms                   -> { rooms: PublicRoom[] }
 *   POST  /api/ranked/ticket           bearer -> { ticket } for the queue socket
 *   GET   /api/ranked?ticket=          -> ranked queue WebSocket (MatchmakerDO)
 *   POST  /api/passkey/register/options|verify   bearer
 *   POST  /api/passkey/login/options|verify
 *   *     /api/oauth/:provider/...     -> 501 (hook for later providers)
 *   GET|POST /api/time, GET /api/time/ghost/:id -> Daily Time Attack (time-attack.ts)
 *
 * A known path with the wrong method answers 405.
 */
import type {
	GuestResponse,
	SessionResponse,
	TicketResponse,
} from "../../src/net/cloud-api.ts";
import {
	allowGuest,
	createAccount,
	isSecured,
	profile,
	rotateSecret,
	sessionName,
	tokenGen,
	updateProfile,
} from "./db.ts";
import {
	clientIp,
	type Env,
	envFlag,
	envInt,
	error,
	IP_HEADER,
	isLocalHost,
	json,
	matchmaker,
	roomStub,
} from "./env.ts";
import { ipBucket } from "./grouping.ts";
import {
	authenticationOptions,
	registrationOptions,
	verifyAuthentication,
	verifyRegistration,
} from "./passkey.ts";
import { timeAttackRoute } from "./time-attack.ts";
import { bearer, sessionToken, ticketToken } from "./tokens.ts";

export { MatchmakerDO } from "./matchmaker.ts";
export { RoomDO } from "./room-do.ts";

/** Methods each API path answers (anything else: 405). */
const METHODS: Record<string, string[]> = {
	"/transport": ["GET"],
	"/health": ["GET"],
	"/ws": ["GET"],
	"/api/guest": ["POST"],
	"/api/session": ["POST"],
	"/api/session/refresh": ["POST"],
	"/api/me": ["GET", "PATCH"],
	"/api/ticket": ["POST"],
	"/api/quickplay": ["POST"],
	"/api/rooms": ["GET"],
	"/api/ranked/ticket": ["POST"],
	"/api/ranked": ["GET"],
	"/api/passkey/register/options": ["POST"],
	"/api/passkey/register/verify": ["POST"],
	"/api/passkey/login/options": ["POST"],
	"/api/passkey/login/verify": ["POST"],
};

/** Same rule as the Bun server's room codes. */
function roomCode(raw: unknown): string | null {
	const code = String(raw ?? "").toUpperCase();
	return /^[A-Z0-9]{1,12}$/.test(code) ? code : null;
}

/**
 * Allowed page origin (CORS, WebAuthn), or null. Any http://localhost:*
 * (or 127.0.0.1, [::1], *.localhost) page is allowed only while the Worker
 * itself runs locally (wrangler dev); deployed, only ALLOWED_ORIGINS.
 */
function allowedOrigin(
	env: Env,
	origin: string | null,
	self: URL,
): string | null {
	if (!origin) return null;
	try {
		const u = new URL(origin);
		if (
			isLocalHost(self.hostname) &&
			(u.protocol === "http:" || u.protocol === "https:") &&
			isLocalHost(u.hostname)
		)
			return u.origin;
	} catch {
		return null;
	}
	const list = (env.ALLOWED_ORIGINS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return list.includes(origin) ? origin : null;
}

function withCors(res: Response, origin: string | null): Response {
	if (!origin || res.status === 101) return res;
	const out = new Response(res.body, res);
	out.headers.set("access-control-allow-origin", origin);
	out.headers.set("vary", "origin");
	return out;
}

/** The JSON body as an object, or null (missing, malformed or not an object). */
async function body<T>(req: Request): Promise<Partial<T> | null> {
	try {
		const b = (await req.json()) as unknown;
		return b && typeof b === "object" && !Array.isArray(b)
			? (b as Partial<T>)
			: null;
	} catch {
		return null;
	}
}

/**
 * False when `key` is over the room limiter's allowance. No limiter bound
 * (some local setups): true. A limiter that throws: `failClosed` (room
 * sockets, which can create rooms) refuses, lookups go through.
 */
async function allowRoomTraffic(
	env: Env,
	key: string,
	failClosed = false,
): Promise<boolean> {
	if (!env.ROOM_LIMITER) return true;
	try {
		return (await env.ROOM_LIMITER.limit({ key })).success;
	} catch (e) {
		console.error("room limiter failed", e);
		return !failClosed;
	}
}

async function session(
	env: Env,
	id: string,
	gen?: number,
	secret?: string,
): Promise<Response> {
	const p = await profile(env, id);
	const g = gen ?? (await tokenGen(env, id));
	if (!p || g === null) return error(404, "no such account");
	const res: SessionResponse = {
		id,
		token: await sessionToken(env, id, g),
		profile: p,
		...(secret ? { secret } : {}),
	};
	return json(res);
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
	const path = url.pathname;
	const method = req.method;
	const timed = await timeAttackRoute(req, env, url);
	if (timed) return timed;
	const allowed = path.startsWith("/room/") ? ["GET"] : METHODS[path];
	if (allowed && !allowed.includes(method))
		return json(
			{ error: "method not allowed" },
			{ status: 405, headers: { allow: allowed.join(", ") } },
		);
	const ip = ipBucket(clientIp(req));

	// ---- rooms
	if (path === "/transport") return json({ webtransport: null });
	if (path === "/health") return json({ ok: true });
	if (path.startsWith("/room/")) {
		const code = roomCode(path.slice(6));
		if (!code) return error(400, "bad room code");
		if (!(await allowRoomTraffic(env, `room:${ip}`)))
			return error(429, "too many room lookups, try again in a minute");
		return roomStub(env, code).fetch("https://room/status");
	}
	if (path === "/ws") {
		const code = roomCode(url.searchParams.get("room"));
		if (!code) return error(400, "bad room code");
		if (!(await allowRoomTraffic(env, `ws:${ip}`, true)))
			return error(429, "too many room connections, try again in a minute");
		const u = new URL(url);
		u.searchParams.set("room", code);
		return roomStub(env, code).fetch(new Request(u, req));
	}

	// ---- accounts
	if (path === "/api/guest") {
		if (!(await allowGuest(env, ip, envInt(env.GUESTS_PER_HOUR, 30))))
			return error(429, "too many new accounts from here, try later");
		const b = (await body<{ name: string }>(req)) ?? {};
		const { id, secret } = await createAccount(env, String(b.name ?? ""));
		const p = await profile(env, id);
		if (!p) return error(500, "account vanished");
		const res: GuestResponse = {
			id,
			secret,
			token: await sessionToken(env, id, 0),
			profile: p,
		};
		return json(res);
	}
	if (path === "/api/session") {
		const b = await body<{ id: string; secret: string }>(req);
		if (typeof b?.id !== "string" || typeof b.secret !== "string")
			return error(400, "id and secret required");
		// The secret is single-use: the reply carries its replacement, and
		// every older session of the account is signed out.
		const r = await rotateSecret(env, b.id, b.secret);
		if (!r) return error(401, "wrong account or secret");
		return session(env, b.id, r.gen, r.secret);
	}
	const origin = allowedOrigin(env, req.headers.get("origin"), url);
	if (path === "/api/passkey/login/options") {
		if (!origin) return error(403, "origin not allowed");
		return json(await authenticationOptions(env, origin));
	}
	if (path === "/api/passkey/login/verify") {
		if (!origin) return error(403, "origin not allowed");
		const b = (await body<{ challenge: string; response: never }>(req)) ?? {};
		const id = await verifyAuthentication(
			env,
			origin,
			String(b.challenge ?? ""),
			b.response as never,
		).catch(() => null);
		if (!id) return error(401, "passkey not recognised");
		return session(env, id);
	}
	if (path === "/api/rooms")
		return matchmaker(env).fetch("https://mm/casual/list");
	if (path === "/api/ranked") {
		// The address bucket comes from the Worker, never from the client.
		const fwd = new Request(`https://mm/ranked${url.search}`, req);
		fwd.headers.set(IP_HEADER, ip);
		return matchmaker(env).fetch(fwd);
	}
	if (path.startsWith("/api/oauth/"))
		// Hook: an OAuth provider would verify its callback here, then find or
		// create the account through the `identities` table and call session().
		return error(501, "no OAuth providers are configured");

	// ---- everything below needs a session
	if (!path.startsWith("/api/") || !allowed) return error(404, "not found");
	const auth = await bearer(env, req);
	const name = auth ? await sessionName(env, auth.account, auth.gen) : null;
	if (!auth || !name) return error(401, "sign in first");
	const account = auth.account;

	if (path === "/api/session/refresh") return session(env, account);
	if (path === "/api/me" && method === "GET") {
		const p = await profile(env, account);
		return p ? json(p) : error(404, "no such account");
	}
	if (path === "/api/me") {
		const b = await body<{ name: unknown; looks: unknown }>(req);
		if (!b || !(await updateProfile(env, account, b)))
			return error(
				400,
				"send a JSON object with a name (text) and/or looks (an object or null)",
			);
		const p = await profile(env, account);
		return p ? json(p) : error(404, "no such account");
	}
	if (path === "/api/ticket") {
		const code = roomCode((await body<{ room: string }>(req))?.room);
		if (!code) return error(400, "bad room code");
		const res: TicketResponse = {
			code,
			ticket: await ticketToken(env, account, name, code),
		};
		return json(res);
	}
	if (path === "/api/quickplay") {
		const r = await matchmaker(env).fetch("https://mm/casual/quickplay", {
			method: "POST",
			body: JSON.stringify({ account }),
		});
		if (r.status === 429) return error(429, "Slow down: too many quick plays.");
		if (!r.ok) return error(503, "no room available");
		const { code } = (await r.json()) as { code: string };
		const res: TicketResponse = {
			code,
			ticket: await ticketToken(env, account, name, code),
		};
		return json(res);
	}
	if (path === "/api/ranked/ticket") {
		if (envFlag(env.RANKED_STRICT) && !(await isSecured(env, account)))
			return error(
				403,
				"Ranked needs a secured account: add a passkey in your profile first.",
			);
		return json({ ticket: await ticketToken(env, account, name, "ranked") });
	}

	if (path === "/api/passkey/register/options") {
		if (!origin) return error(403, "origin not allowed");
		return json(await registrationOptions(env, origin, { id: account, name }));
	}
	if (path === "/api/passkey/register/verify") {
		if (!origin) return error(403, "origin not allowed");
		const b = (await body<{ challenge: string; response: never }>(req)) ?? {};
		const ok = await verifyRegistration(
			env,
			origin,
			account,
			String(b.challenge ?? ""),
			b.response as never,
		).catch((e) => {
			console.warn("passkey registration failed", e);
			return false;
		});
		if (!ok) return error(400, "passkey not saved");
		const p = await profile(env, account);
		return p ? json(p) : error(404, "no such account");
	}
	return error(404, "not found");
}

export default {
	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);
		const origin = allowedOrigin(env, req.headers.get("origin"), url);
		if (req.method === "OPTIONS") {
			return new Response(null, {
				status: origin ? 204 : 403,
				headers: origin
					? {
							"access-control-allow-origin": origin,
							"access-control-allow-methods":
								"GET, POST, PATCH, DELETE, OPTIONS",
							"access-control-allow-headers": "content-type, authorization",
							"access-control-max-age": "86400",
							vary: "origin",
						}
					: {},
			});
		}
		// Room status and the public room list are readable from any page.
		const open =
			url.pathname === "/transport" ||
			url.pathname.startsWith("/room/") ||
			url.pathname === "/api/rooms";
		const cors = origin ?? (open ? "*" : null);
		try {
			return withCors(await route(req, env, url), cors);
		} catch (e) {
			console.error(e);
			return withCors(error(500, "server error"), cors);
		}
	},
} satisfies ExportedHandler<Env>;
