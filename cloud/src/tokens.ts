/**
 * HMAC-SHA256 signed tokens: `base64url(json).base64url(mac)`, keyed by
 * SESSION_SECRET. Stateless; every token carries its kind and expiry.
 *
 * - session ("s"): an account's API bearer token (30 days, refreshable).
 *   It names the account's token generation (accounts.token_gen; absent =
 *   0) and only counts while that still matches, so bumping the generation
 *   revokes every session at once.
 * - ticket ("t"): a pass into one room (or the ranked queue) for 2 minutes;
 *   short-lived because WebSocket URLs carry it.
 * - challenge ("c"): a WebAuthn challenge the client hands back (5 minutes).
 */
import type { Env } from "./env.ts";

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
export const TICKET_TTL_MS = 2 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type TokenBody =
	| { k: "s"; a: string; g?: number; exp: number }
	| { k: "t"; a: string; n: string; r: string; exp: number }
	| { k: "c"; c: string; a: string | null; exp: number };

const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function key(env: Env): Promise<CryptoKey> {
	const secret = env.SESSION_SECRET;
	if (!secret || secret.length < 16)
		throw new Error("SESSION_SECRET missing: copy cloud/.dev.vars.example");
	let k = keys.get(secret);
	if (!k) {
		k = crypto.subtle.importKey(
			"raw",
			enc.encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign", "verify"],
		);
		keys.set(secret, k);
	}
	return k;
}

export function b64url(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64url(s: string): Uint8Array {
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

export function randomId(bytes = 16): string {
	return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(text: string): Promise<string> {
	const d = new Uint8Array(
		await crypto.subtle.digest("SHA-256", enc.encode(text)),
	);
	return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sign(env: Env, body: TokenBody): Promise<string> {
	const payload = b64url(enc.encode(JSON.stringify(body)));
	const mac = new Uint8Array(
		await crypto.subtle.sign("HMAC", await key(env), enc.encode(payload)),
	);
	return `${payload}.${b64url(mac)}`;
}

/** The token's body if the signature holds, the kind matches and it is unexpired. */
export async function verify<K extends TokenBody["k"]>(
	env: Env,
	token: string | null | undefined,
	kind: K,
): Promise<Extract<TokenBody, { k: K }> | null> {
	if (!token || token.length > 2048) return null;
	const [payload, mac] = token.split(".");
	if (!payload || !mac) return null;
	try {
		const ok = await crypto.subtle.verify(
			"HMAC",
			await key(env),
			unb64url(mac),
			enc.encode(payload),
		);
		if (!ok) return null;
		const body = JSON.parse(
			new TextDecoder().decode(unb64url(payload)),
		) as TokenBody;
		if (body.k !== kind || !(body.exp > Date.now())) return null;
		return body as Extract<TokenBody, { k: K }>;
	} catch {
		return null;
	}
}

export function sessionToken(
	env: Env,
	account: string,
	gen: number,
): Promise<string> {
	return sign(env, {
		k: "s",
		a: account,
		g: gen,
		exp: Date.now() + SESSION_TTL_MS,
	});
}

export function ticketToken(
	env: Env,
	account: string,
	name: string,
	room: string,
): Promise<string> {
	return sign(env, {
		k: "t",
		a: account,
		n: name,
		r: room,
		exp: Date.now() + TICKET_TTL_MS,
	});
}

/**
 * Account id and token generation from `Authorization: Bearer <session
 * token>` (signature and expiry checked; the caller checks the generation).
 */
export async function bearer(
	env: Env,
	req: Request,
): Promise<{ account: string; gen: number } | null> {
	const h = req.headers.get("authorization") ?? "";
	const m = /^Bearer\s+(.+)$/i.exec(h);
	const body = await verify(env, m?.[1], "s");
	if (!body) return null;
	return { account: body.a, gen: typeof body.g === "number" ? body.g : 0 };
}
