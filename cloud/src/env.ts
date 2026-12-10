import { rollSeed } from "../../src/sim/index.ts";
import type { MatchmakerDO } from "./matchmaker.ts";
import type { RoomDO } from "./room-do.ts";

export interface Env {
	DB: D1Database;
	ROOMS: DurableObjectNamespace<RoomDO>;
	MATCHMAKER: DurableObjectNamespace<MatchmakerDO>;
	/** Secret (.dev.vars locally): signs tokens, tickets and challenges. */
	SESSION_SECRET?: string;
	RANKED_MIN_PLAYERS?: string;
	RANKED_MAX_PLAYERS?: string;
	RANKED_FILL_SECONDS?: string;
	GUESTS_PER_HOUR?: string;
	ALLOWED_ORIGINS?: string;
	/**
	 * "1": ranked needs a passkey-secured account, and one match never holds
	 * two accounts from the same address (IPv4, or IPv6 /64). Off by default
	 * so local testing with throwaway guests works; turn on in production.
	 */
	RANKED_STRICT?: string;
	/** Rate limiter for room probes and room sockets, per address. */
	ROOM_LIMITER?: RateLimit;
}

export function envFlag(raw: string | undefined): boolean {
	return /^(1|true|on|yes)$/i.test(raw?.trim() ?? "");
}

/** Hosts that only exist on a developer's machine. */
export function isLocalHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	return (
		h === "localhost" ||
		h === "127.0.0.1" ||
		h === "[::1]" ||
		h === "::1" ||
		h.endsWith(".localhost")
	);
}

/** The client's address (Cloudflare sets cf-connecting-ip at the edge). */
export function clientIp(req: Request): string {
	return req.headers.get("cf-connecting-ip") ?? "local";
}

/** Header the Worker sets (never the client) to pass the address bucket on. */
export const IP_HEADER = "x-slipstream-ip";

export function envInt(raw: string | undefined, fallback: number): number {
	const n = Number(raw);
	return Number.isFinite(n) && raw !== undefined && raw !== "" ? n : fallback;
}

/** The single matchmaker (casual room registry + ranked queue). */
export function matchmaker(env: Env) {
	return env.MATCHMAKER.get(env.MATCHMAKER.idFromName("global"));
}

export function roomStub(env: Env, code: string) {
	return env.ROOMS.get(env.ROOMS.idFromName(code));
}

/** No I, L, O, 0 or 1 (same alphabet as the page's invite codes). */
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function randomCode(length: number): string {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
}

/** A random track seed, any environment (rollSeed). */
export function randomSeed(): number {
	const r = crypto.getRandomValues(new Uint32Array(2));
	return rollSeed((r[0] ?? 0) / 2 ** 32, (r[1] ?? 0) / 2 ** 32);
}

export function json(data: unknown, init: ResponseInit = {}): Response {
	const headers = new Headers(init.headers);
	headers.set("content-type", "application/json");
	headers.set("cache-control", "no-store");
	return new Response(JSON.stringify(data), { ...init, headers });
}

export function error(status: number, message: string): Response {
	return json({ error: message }, { status });
}

export function methodNotAllowed(allow: readonly string[]): Response {
	return json(
		{ error: "method not allowed" },
		{ status: 405, headers: { allow: allow.join(", ") } },
	);
}
