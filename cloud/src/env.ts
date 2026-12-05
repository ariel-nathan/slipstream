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
}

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

export function randomSeed(): number {
	return 1 + ((crypto.getRandomValues(new Uint32Array(1))[0] ?? 0) % 99999);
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
