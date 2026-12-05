/** D1 access: accounts, profiles and race results. */
import type {
	MatchSummary,
	Profile,
	RoomKind,
} from "../../src/net/cloud-api.ts";
import { cleanLooks as cleanSharedLooks } from "../../src/net/looks.ts";
import { cleanName } from "../../src/net/protocol.ts";
import type { RaceResult, RaceResultEntry } from "../../src/server/room.ts";
import type { Env } from "./env.ts";
import { isContested } from "./grouping.ts";
import {
	defaultRating,
	displayRating,
	type Rating,
	rate,
	tierOf,
} from "./rating.ts";
import { randomId, sha256Hex } from "./tokens.ts";

interface AccountRow {
	id: string;
	name: string;
	looks: string | null;
	mu: number;
	sigma: number;
	ranked_races: number;
	ranked_wins: number;
	races: number;
	wins: number;
	podiums: number;
}

const RECENT = 10;

/**
 * Validate kart looks with the shared validator (unknown fields dropped,
 * values clamped). undefined = not given or not an object; null = clear.
 */
export function cleanLooks(raw: unknown): string | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	const looks = cleanSharedLooks(raw);
	return looks ? JSON.stringify(looks) : undefined;
}

export async function createAccount(
	env: Env,
	name: string,
): Promise<{ id: string; secret: string }> {
	const id = randomId(12);
	const secret = randomId(32);
	const now = Date.now();
	await env.DB.prepare(
		"INSERT INTO accounts (id, secret_hash, name, created_at, last_seen) VALUES (?, ?, ?, ?, ?)",
	)
		.bind(id, await sha256Hex(secret), cleanName(name), now, now)
		.run();
	return { id, secret };
}

/** True if `secret` belongs to account `id`. */
export async function checkSecret(
	env: Env,
	id: string,
	secret: string,
): Promise<boolean> {
	const row = await env.DB.prepare(
		"SELECT secret_hash FROM accounts WHERE id = ?",
	)
		.bind(id)
		.first<{ secret_hash: string }>();
	if (!row) return false;
	const hash = await sha256Hex(secret);
	// Equal-length hex digests: compare without an early exit.
	let diff = hash.length ^ row.secret_hash.length;
	for (let i = 0; i < hash.length; i++)
		diff |= hash.charCodeAt(i) ^ row.secret_hash.charCodeAt(i);
	return diff === 0;
}

/**
 * Sign in with the device secret: replace it with a fresh one and bump the
 * token generation (every older session token stops working). Compare and
 * set on the old hash, so two concurrent sign-ins with one secret can't both
 * win. null = wrong secret (or it was just rotated by another sign-in).
 */
export async function rotateSecret(
	env: Env,
	id: string,
	secret: string,
): Promise<{ secret: string; gen: number } | null> {
	if (!(await checkSecret(env, id, secret))) return null;
	const next = randomId(32);
	const row = await env.DB.prepare(
		`UPDATE accounts SET secret_hash = ?, token_gen = token_gen + 1
		WHERE id = ? AND secret_hash = ? RETURNING token_gen`,
	)
		.bind(await sha256Hex(next), id, await sha256Hex(secret))
		.first<{ token_gen: number }>();
	return row ? { secret: next, gen: row.token_gen } : null;
}

/** The account's current token generation (null: no such account). */
export async function tokenGen(env: Env, id: string): Promise<number | null> {
	const row = await env.DB.prepare(
		"SELECT token_gen FROM accounts WHERE id = ?",
	)
		.bind(id)
		.first<{ token_gen: number }>();
	return row ? row.token_gen : null;
}

/**
 * The account's name if a session token of generation `gen` still counts
 * for it, else null (unknown account, or the session was revoked).
 */
export async function sessionName(
	env: Env,
	id: string,
	gen: number,
): Promise<string | null> {
	const row = await env.DB.prepare(
		"SELECT name, token_gen FROM accounts WHERE id = ?",
	)
		.bind(id)
		.first<{ name: string; token_gen: number }>();
	return row && row.token_gen === gen ? row.name : null;
}

/** At least one passkey guards the account. */
export async function isSecured(env: Env, id: string): Promise<boolean> {
	const row = await env.DB.prepare(
		"SELECT 1 AS ok FROM passkeys WHERE account_id = ? LIMIT 1",
	)
		.bind(id)
		.first<{ ok: number }>();
	return row !== null;
}

/**
 * Count one guest account against an address bucket's hourly allowance
 * (IPv4 address or IPv6 /64, see ipBucket); false when it is spent.
 */
export async function allowGuest(
	env: Env,
	bucket: string,
	perHour: number,
): Promise<boolean> {
	const hour = Math.floor(Date.now() / 3_600_000);
	const [, row] = await env.DB.batch<{ n: number }>([
		env.DB.prepare("DELETE FROM guest_rate WHERE hour < ?").bind(hour - 1),
		env.DB.prepare(
			"INSERT INTO guest_rate (ip, hour, n) VALUES (?, ?, 1) ON CONFLICT (ip, hour) DO UPDATE SET n = n + 1 RETURNING n",
		).bind(bucket, hour),
	]);
	return (row?.results[0]?.n ?? 0) <= perHour;
}

export async function accountRating(
	env: Env,
	id: string,
): Promise<Rating | null> {
	return env.DB.prepare("SELECT mu, sigma FROM accounts WHERE id = ?")
		.bind(id)
		.first<Rating>();
}

/**
 * Apply a PATCH /api/me body. Returns false (and changes nothing) when it
 * holds nothing valid to change: a name that isn't a string, looks that
 * aren't an object (or null), or neither field.
 */
export async function updateProfile(
	env: Env,
	id: string,
	patch: { name?: unknown; looks?: unknown },
): Promise<boolean> {
	const sets: string[] = [];
	const args: (string | null)[] = [];
	if (patch.name !== undefined) {
		if (typeof patch.name !== "string") return false;
		sets.push("name = ?");
		args.push(cleanName(patch.name));
	}
	if (patch.looks !== undefined) {
		const looks = cleanLooks(patch.looks);
		if (looks === undefined) return false;
		sets.push("looks = ?");
		args.push(looks);
	}
	if (!sets.length) return false;
	await env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`)
		.bind(...args, id)
		.run();
	return true;
}

export async function profile(env: Env, id: string): Promise<Profile | null> {
	const [acc, keys, recent] = await env.DB.batch([
		env.DB.prepare(
			"UPDATE accounts SET last_seen = ? WHERE id = ? RETURNING id, name, looks, mu, sigma, ranked_races, ranked_wins, races, wins, podiums",
		).bind(Date.now(), id),
		env.DB.prepare(
			"SELECT COUNT(*) AS n FROM passkeys WHERE account_id = ?",
		).bind(id),
		env.DB.prepare(
			`SELECT m.id, m.kind, m.karts, mp.created_at, mp.place, mp.left_early,
				mp.mu_before, mp.sigma_before, mp.mu_after, mp.sigma_after
			FROM match_players mp JOIN matches m ON m.id = mp.match_id
			WHERE mp.account_id = ? ORDER BY mp.created_at DESC LIMIT ${RECENT}`,
		).bind(id),
	]);
	const a = acc?.results[0] as AccountRow | undefined;
	if (!a) return null;
	const rating = { mu: a.mu, sigma: a.sigma };
	const shown = (mu: unknown, sigma: unknown) =>
		typeof mu === "number" && typeof sigma === "number"
			? displayRating({ mu, sigma })
			: null;
	return {
		id: a.id,
		name: a.name,
		looks: a.looks ? JSON.parse(a.looks) : null,
		secured: ((keys?.results[0] as { n: number } | undefined)?.n ?? 0) > 0,
		rating: displayRating(rating),
		tier: tierOf(rating, a.ranked_races),
		mu: a.mu,
		sigma: a.sigma,
		ranked: { races: a.ranked_races, wins: a.ranked_wins },
		stats: { races: a.races, wins: a.wins, podiums: a.podiums },
		recent: (recent?.results ?? []).map((r) => {
			const m = r as Record<string, unknown>;
			const s: MatchSummary = {
				id: String(m.id),
				kind: m.kind as RoomKind,
				at: Number(m.created_at),
				place: Number(m.place),
				karts: Number(m.karts),
				ratingBefore: shown(m.mu_before, m.sigma_before),
				ratingAfter: shown(m.mu_after, m.sigma_after),
				left: m.left_early === 1,
			};
			return s;
		}),
	};
}

type Signed = RaceResultEntry & { id: string };

/**
 * A podium needs a field to stand out of: top three, and never last (in a
 * two-kart race only the winner is on the podium).
 */
function podium(rank: number, field: number): boolean {
	return rank <= Math.min(3, field - 1);
}

/** Error text of the guard statement when a rating moved under us. */
const STALE_MARK = "malformed JSON";

/**
 * Write a finished race from the authoritative sim. Only signed-in humans
 * are recorded, one row per account (a duplicate connection keeps its best
 * entry, so one bad row can never void the whole batch).
 *
 * Ranked: `ranked` lists every matched account; their places are re-ranked
 * among themselves (no bots), and anyone matched but not at the finish (left
 * mid-race, sat out, or never turned up) shares last place. Ratings move by
 * compare-and-set (retried if another result got there first).
 *
 * Casual and private races count towards stats: every race counts as a
 * race, but wins and podiums only for a finish in a contested race
 * (isContested: a race against bots, an idle tab or an anonymous socket
 * farms nothing).
 */
export async function recordResult(
	env: Env,
	room: string,
	kind: RoomKind,
	result: RaceResult,
	ranked: readonly string[] = [],
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		try {
			await writeResult(env, room, kind, result, ranked);
			return;
		} catch (e) {
			if (attempt >= 3 || !String(e).includes(STALE_MARK)) throw e;
		}
	}
}

async function writeResult(
	env: Env,
	room: string,
	kind: RoomKind,
	result: RaceResult,
	ranked: readonly string[],
): Promise<void> {
	const now = Date.now();
	const matchId = randomId(12);
	const humans = result.karts.filter((k) => k.human);
	// Best entry first (finished over left, then place); keep one per account.
	const signed = humans
		.filter((k): k is Signed => k.id !== null)
		.sort((a, b) => Number(a.left) - Number(b.left) || a.place - b.place);
	const seen = new Set<string>();
	const players: Signed[] = [];
	for (const p of signed) {
		if (seen.has(p.id)) continue;
		seen.add(p.id);
		players.push(p);
	}
	if (kind === "ranked") {
		const inMatch = new Set(ranked);
		for (let i = players.length - 1; i >= 0; i--)
			if (!inMatch.has(players[i]?.id ?? "")) players.splice(i, 1);
		for (const id of inMatch)
			if (!players.some((p) => p.id === id))
				players.push({
					kart: -1,
					place: result.karts.length + 1,
					finishTick: -1,
					name: "",
					human: true,
					id,
					left: true,
					laps: 0,
				});
	}
	if (players.length === 0) return;
	const stmts: D1PreparedStatement[] = [
		env.DB.prepare(
			"INSERT INTO matches (id, room, kind, seed, karts, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		).bind(matchId, room, kind, result.seed, result.karts.length, now),
	];
	// Rows for accounts that no longer exist are skipped, not fatal.
	const insertPlayer = env.DB.prepare(
		`INSERT OR IGNORE INTO match_players (match_id, account_id, place, finish_tick, left_early,
			mu_before, sigma_before, mu_after, sigma_after, created_at)
		SELECT ?, id, ?, ?, ?, ?, ?, ?, ?, ? FROM accounts WHERE id = ?`,
	);

	if (kind === "ranked" && players.length >= 2) {
		const ids = players.map((p) => p.id);
		const rows = await env.DB.prepare(
			`SELECT id, mu, sigma, rating_version FROM accounts WHERE id IN (${ids.map(() => "?").join(", ")})`,
		)
			.bind(...ids)
			.all<Rating & { id: string; rating_version: number }>();
		const current = new Map(rows.results.map((r) => [r.id, r]));
		// Stayers by place, then leavers tied last.
		const known = players.filter((p) => current.has(p.id));
		const stayers = known
			.filter((p) => !p.left)
			.sort((a, b) => a.place - b.place);
		const order = [...stayers, ...known.filter((p) => p.left)];
		if (order.length < 2) return;
		const ranks = order.map((p, i) => (p.left ? stayers.length + 1 : i + 1));
		const before = order.map((p) => current.get(p.id) ?? defaultRating());
		const after = rate(before, ranks);
		// Guard: if any rating changed since we read it, json() fails on
		// purpose, the whole batch rolls back, and recordResult retries.
		stmts.push(
			env.DB.prepare(
				`SELECT json(CASE WHEN COUNT(*) = ? THEN '1' ELSE 'stale' END) AS ok
				FROM accounts WHERE ${order.map(() => "(id = ? AND rating_version = ?)").join(" OR ")}`,
			).bind(
				order.length,
				...order.flatMap((p) => [p.id, current.get(p.id)?.rating_version ?? 0]),
			),
		);
		order.forEach((p, i) => {
			const b = before[i] ?? defaultRating();
			const a = after[i] ?? b;
			const rank = ranks[i] ?? order.length;
			const won = rank === 1 && !p.left ? 1 : 0;
			const pod = !p.left && podium(rank, order.length) ? 1 : 0;
			stmts.push(
				insertPlayer.bind(
					matchId,
					rank,
					p.finishTick,
					p.left ? 1 : 0,
					b.mu,
					b.sigma,
					a.mu,
					a.sigma,
					now,
					p.id,
				),
				env.DB.prepare(
					`UPDATE accounts SET mu = ?, sigma = ?, rating_version = rating_version + 1,
						ranked_races = ranked_races + 1, ranked_wins = ranked_wins + ?,
						races = races + 1, wins = wins + ?, podiums = podiums + ?
					WHERE id = ? AND rating_version = ?`,
				).bind(
					a.mu,
					a.sigma,
					won,
					won,
					pod,
					p.id,
					current.get(p.id)?.rating_version ?? 0,
				),
			);
		});
	} else {
		const contested = isContested(result);
		for (const p of players) {
			// A win or podium also needs a finish (not a race called early).
			const done = contested && !p.left && p.finishTick >= 0;
			const won = done && p.place === 1 ? 1 : 0;
			const pod = done && podium(p.place, result.karts.length) ? 1 : 0;
			stmts.push(
				insertPlayer.bind(
					matchId,
					p.place,
					p.finishTick,
					p.left ? 1 : 0,
					null,
					null,
					null,
					null,
					now,
					p.id,
				),
				env.DB.prepare(
					"UPDATE accounts SET races = races + 1, wins = wins + ?, podiums = podiums + ? WHERE id = ?",
				).bind(won, pod, p.id),
			);
		}
	}
	await env.DB.batch(stmts);
}
