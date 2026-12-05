/** D1 access: accounts, profiles and race results. */
import type {
	MatchSummary,
	Profile,
	RoomKind,
} from "../../src/net/cloud-api.ts";
import { cleanName } from "../../src/net/protocol.ts";
import type { RaceResult } from "../../src/server/room.ts";
import type { Env } from "./env.ts";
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
/** Looks are stored as opaque JSON until the Looks type lands on main. */
const MAX_LOOKS_BYTES = 512;

/**
 * Validate kart looks: any JSON object up to MAX_LOOKS_BYTES.
 * TODO: switch to the shared Looks validator once kart customization lands.
 */
export function cleanLooks(raw: unknown): string | null | undefined {
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const s = JSON.stringify(raw);
	return s.length <= MAX_LOOKS_BYTES ? s : undefined;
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
 * Count one guest account against `ip`'s hourly allowance; false when the
 * allowance is spent.
 */
export async function allowGuest(
	env: Env,
	ip: string,
	perHour: number,
): Promise<boolean> {
	const hour = Math.floor(Date.now() / 3_600_000);
	const [, row] = await env.DB.batch<{ n: number }>([
		env.DB.prepare("DELETE FROM guest_rate WHERE hour < ?").bind(hour - 1),
		env.DB.prepare(
			"INSERT INTO guest_rate (ip, hour, n) VALUES (?, ?, 1) ON CONFLICT (ip, hour) DO UPDATE SET n = n + 1 RETURNING n",
		).bind(ip, hour),
	]);
	return (row?.results[0]?.n ?? 0) <= perHour;
}

export async function accountName(
	env: Env,
	id: string,
): Promise<string | null> {
	const row = await env.DB.prepare("SELECT name FROM accounts WHERE id = ?")
		.bind(id)
		.first<{ name: string }>();
	return row?.name ?? null;
}

export async function accountRating(
	env: Env,
	id: string,
): Promise<Rating | null> {
	return env.DB.prepare("SELECT mu, sigma FROM accounts WHERE id = ?")
		.bind(id)
		.first<Rating>();
}

export async function updateProfile(
	env: Env,
	id: string,
	patch: { name?: unknown; looks?: unknown },
): Promise<void> {
	const sets: string[] = [];
	const args: (string | null)[] = [];
	if (typeof patch.name === "string") {
		sets.push("name = ?");
		args.push(cleanName(patch.name));
	}
	const looks = cleanLooks(patch.looks);
	if (looks !== undefined) {
		sets.push("looks = ?");
		args.push(looks);
	}
	if (!sets.length) return;
	await env.DB.prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`)
		.bind(...args, id)
		.run();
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

/**
 * Write a finished race from the authoritative sim. Only signed-in humans
 * are recorded. Ranked: `ranked` lists the matched accounts; their places
 * are re-ranked among themselves (no bots), leavers share last place, and
 * ratings move. Casual and private races count towards stats only.
 */
export async function recordResult(
	env: Env,
	room: string,
	kind: RoomKind,
	result: RaceResult,
	ranked: readonly string[] = [],
): Promise<void> {
	const now = Date.now();
	const matchId = randomId(12);
	const players = result.karts.filter(
		(k): k is typeof k & { id: string } => k.human && k.id !== null,
	);
	if (kind === "ranked") {
		const inMatch = new Set(ranked);
		for (let i = players.length - 1; i >= 0; i--)
			if (!inMatch.has(players[i]?.id ?? "")) players.splice(i, 1);
		// Matched but not on the grid (sat out to watch, or left the lobby
		// early): scored as leaving.
		for (const id of ranked)
			if (!players.some((p) => p.id === id))
				players.push({
					kart: -1,
					place: result.karts.length + 1,
					finishTick: -1,
					name: "",
					human: true,
					id,
					left: true,
				});
	}
	if (players.length === 0) return;
	const stmts: D1PreparedStatement[] = [
		env.DB.prepare(
			"INSERT INTO matches (id, room, kind, seed, karts, created_at) VALUES (?, ?, ?, ?, ?, ?)",
		).bind(matchId, room, kind, result.seed, result.karts.length, now),
	];

	if (kind === "ranked" && players.length >= 2) {
		// Stayers by place, then leavers tied last.
		const stayers = players
			.filter((p) => !p.left)
			.sort((a, b) => a.place - b.place);
		const leavers = players.filter((p) => p.left);
		const order = [...stayers, ...leavers];
		const ranks = order.map((p, i) => (p.left ? stayers.length + 1 : i + 1));
		const before = await Promise.all(
			order.map(
				async (p) => (await accountRating(env, p.id)) ?? defaultRating(),
			),
		);
		const after = rate(before, ranks);
		order.forEach((p, i) => {
			const b = before[i] ?? defaultRating();
			const a = after[i] ?? b;
			const rank = ranks[i] ?? order.length;
			const won = rank === 1 && !p.left ? 1 : 0;
			stmts.push(
				env.DB.prepare(
					`INSERT INTO match_players (match_id, account_id, place, finish_tick, left_early,
						mu_before, sigma_before, mu_after, sigma_after, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				).bind(
					matchId,
					p.id,
					rank,
					p.finishTick,
					p.left ? 1 : 0,
					b.mu,
					b.sigma,
					a.mu,
					a.sigma,
					now,
				),
				env.DB.prepare(
					`UPDATE accounts SET mu = ?, sigma = ?, ranked_races = ranked_races + 1,
						ranked_wins = ranked_wins + ?, races = races + 1, wins = wins + ?,
						podiums = podiums + ? WHERE id = ?`,
				).bind(a.mu, a.sigma, won, won, rank <= 3 && !p.left ? 1 : 0, p.id),
			);
		});
	} else {
		for (const p of players) {
			const won = p.place === 1 && !p.left ? 1 : 0;
			stmts.push(
				env.DB.prepare(
					`INSERT INTO match_players (match_id, account_id, place, finish_tick, left_early, created_at)
					VALUES (?, ?, ?, ?, ?, ?)`,
				).bind(matchId, p.id, p.place, p.finishTick, p.left ? 1 : 0, now),
				env.DB.prepare(
					"UPDATE accounts SET races = races + 1, wins = wins + ?, podiums = podiums + ? WHERE id = ?",
				).bind(won, p.place <= 3 && !p.left ? 1 : 0, p.id),
			);
		}
	}
	await env.DB.batch(stmts);
}
