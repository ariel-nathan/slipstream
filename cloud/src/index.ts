/**
 * slipstream cloud Worker: the HTTP and WebSocket front door.
 *
 * Rooms (same paths as the Bun server, so the page's private rooms work
 * unchanged):
 *   GET /transport            -> { webtransport: null } (WebSocket only here)
 *   GET /room/CODE            -> { exists, players, capacity }
 *   GET /ws?room=CODE[&seed&karts&items][&ticket]  -> RoomDO (WebSocket)
 *
 * API (JSON; bearer = Authorization: Bearer <session token>):
 *   POST  /api/guest                   { name? } -> GuestResponse (rate limited)
 *   POST  /api/session                 { id, secret } -> SessionResponse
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
 */
import type {
	GuestResponse,
	SessionResponse,
	TicketResponse,
} from "../../src/net/cloud-api.ts";
import {
	accountName,
	allowGuest,
	checkSecret,
	createAccount,
	profile,
	updateProfile,
} from "./db.ts";
import { type Env, envInt, error, json, matchmaker, roomStub } from "./env.ts";
import {
	authenticationOptions,
	registrationOptions,
	verifyAuthentication,
	verifyRegistration,
} from "./passkey.ts";
import { bearer, sessionToken, ticketToken } from "./tokens.ts";

export { MatchmakerDO } from "./matchmaker.ts";
export { RoomDO } from "./room-do.ts";

/** Same rule as the Bun server's room codes. */
function roomCode(raw: unknown): string | null {
	const code = String(raw ?? "").toUpperCase();
	return /^[A-Z0-9]{1,12}$/.test(code) ? code : null;
}

/** Allowed page origin (CORS, WebAuthn), or null. */
function allowedOrigin(env: Env, origin: string | null): string | null {
	if (!origin) return null;
	try {
		const u = new URL(origin);
		if (
			u.protocol === "http:" &&
			(u.hostname === "localhost" || u.hostname === "127.0.0.1")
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

async function body<T>(req: Request): Promise<Partial<T>> {
	try {
		const b = (await req.json()) as unknown;
		return b && typeof b === "object" ? (b as Partial<T>) : {};
	} catch {
		return {};
	}
}

async function session(env: Env, id: string): Promise<Response> {
	const p = await profile(env, id);
	if (!p) return error(404, "no such account");
	const res: SessionResponse = {
		id,
		token: await sessionToken(env, id),
		profile: p,
	};
	return json(res);
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
	const path = url.pathname;
	const method = req.method;

	// ---- rooms
	if (path === "/transport") return json({ webtransport: null });
	if (path === "/health") return json({ ok: true });
	if (path.startsWith("/room/")) {
		const code = roomCode(path.slice(6));
		if (!code) return error(400, "bad room code");
		return roomStub(env, code).fetch("https://room/status");
	}
	if (path === "/ws") {
		const code = roomCode(url.searchParams.get("room"));
		if (!code) return error(400, "bad room code");
		const u = new URL(url);
		u.searchParams.set("room", code);
		return roomStub(env, code).fetch(new Request(u, req));
	}

	// ---- accounts
	if (path === "/api/guest" && method === "POST") {
		const ip = req.headers.get("cf-connecting-ip") ?? "local";
		if (!(await allowGuest(env, ip, envInt(env.GUESTS_PER_HOUR, 30))))
			return error(429, "too many new accounts from here, try later");
		const b = await body<{ name: string }>(req);
		const { id, secret } = await createAccount(env, String(b.name ?? ""));
		const p = await profile(env, id);
		if (!p) return error(500, "account vanished");
		const res: GuestResponse = {
			id,
			secret,
			token: await sessionToken(env, id),
			profile: p,
		};
		return json(res);
	}
	if (path === "/api/session" && method === "POST") {
		const b = await body<{ id: string; secret: string }>(req);
		if (typeof b.id !== "string" || typeof b.secret !== "string")
			return error(400, "id and secret required");
		if (!(await checkSecret(env, b.id, b.secret)))
			return error(401, "wrong account or secret");
		return session(env, b.id);
	}
	if (path === "/api/passkey/login/options" && method === "POST") {
		const origin = allowedOrigin(env, req.headers.get("origin"));
		if (!origin) return error(403, "origin not allowed");
		return json(await authenticationOptions(env, origin));
	}
	if (path === "/api/passkey/login/verify" && method === "POST") {
		const origin = allowedOrigin(env, req.headers.get("origin"));
		if (!origin) return error(403, "origin not allowed");
		const b = await body<{ challenge: string; response: never }>(req);
		const id = await verifyAuthentication(
			env,
			origin,
			String(b.challenge ?? ""),
			b.response as never,
		).catch(() => null);
		if (!id) return error(401, "passkey not recognised");
		return session(env, id);
	}
	if (path === "/api/rooms" && method === "GET")
		return matchmaker(env).fetch("https://mm/casual/list");
	if (path === "/api/ranked")
		return matchmaker(env).fetch(
			new Request(`https://mm/ranked${url.search}`, req),
		);
	if (path.startsWith("/api/oauth/"))
		// Hook: an OAuth provider would verify its callback here, then find or
		// create the account through the `identities` table and call session().
		return error(501, "no OAuth providers are configured");

	// ---- everything below needs a session
	if (!path.startsWith("/api/")) return error(404, "not found");
	const account = await bearer(env, req);
	if (!account) return error(401, "sign in first");
	const name = (await accountName(env, account)) ?? "";
	if (!name) return error(401, "no such account");

	if (path === "/api/session/refresh" && method === "POST")
		return session(env, account);
	if (path === "/api/me" && method === "GET") {
		const p = await profile(env, account);
		return p ? json(p) : error(404, "no such account");
	}
	if (path === "/api/me" && method === "PATCH") {
		await updateProfile(env, account, await body(req));
		const p = await profile(env, account);
		return p ? json(p) : error(404, "no such account");
	}
	if (path === "/api/ticket" && method === "POST") {
		const code = roomCode((await body<{ room: string }>(req)).room);
		if (!code) return error(400, "bad room code");
		const res: TicketResponse = {
			code,
			ticket: await ticketToken(env, account, name, code),
		};
		return json(res);
	}
	if (path === "/api/quickplay" && method === "POST") {
		const r = await matchmaker(env).fetch("https://mm/casual/quickplay", {
			method: "POST",
		});
		if (!r.ok) return error(503, "no room available");
		const { code } = (await r.json()) as { code: string };
		const res: TicketResponse = {
			code,
			ticket: await ticketToken(env, account, name, code),
		};
		return json(res);
	}
	if (path === "/api/ranked/ticket" && method === "POST")
		return json({ ticket: await ticketToken(env, account, name, "ranked") });

	const origin = allowedOrigin(env, req.headers.get("origin"));
	if (path === "/api/passkey/register/options" && method === "POST") {
		if (!origin) return error(403, "origin not allowed");
		return json(await registrationOptions(env, origin, { id: account, name }));
	}
	if (path === "/api/passkey/register/verify" && method === "POST") {
		if (!origin) return error(403, "origin not allowed");
		const b = await body<{ challenge: string; response: never }>(req);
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
		const origin = allowedOrigin(env, req.headers.get("origin"));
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
