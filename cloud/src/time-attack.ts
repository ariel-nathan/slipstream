/**
 * Daily Time Attack routes (D1 table time_runs, migration 0003):
 *
 *   POST /api/time                bearer { seed, version, rules?, inputs, finishTick }
 *                                 -> TimeSubmitResponse. The Worker replays the
 *                                 inputs with the shared sim (time-verify.ts) and
 *                                 keeps the account's best per board.
 *                                 Rate limited per account.
 *   GET  /api/time?seed=&version=[&rules=]   [bearer] -> TimeBoard: the top
 *                                 times, yours, your percentile and the ghost
 *                                 to race next (the time just ahead of yours).
 *   GET  /api/time/ghost/:id      -> TimeGhost (the run's inputs)
 *
 * Shapes and the board key: src/net/time-attack.ts.
 */
import {
	BOARD_TOP,
	boardKey,
	inTop10,
	parseRulesKey,
	rulesKey,
	simVersion,
	type TimeBoard,
	type TimeEntry,
	type TimeGhost,
	type TimeSubmit,
	type TimeSubmitResponse,
	toBase64,
	trackKey,
} from "../../src/net/time-attack.ts";
import { sessionName } from "./db.ts";
import { type Env, error, json } from "./env.ts";
import { verifySubmission } from "./time-verify.ts";
import { bearer, randomId } from "./tokens.ts";

/** Submissions per account per minute, and per hour. */
const PER_MINUTE = 6;
const PER_HOUR = 60;
/** Largest request body read (a three-lap run is ~5 KB of base64). */
const MAX_BODY = 128 * 1024;

interface RunRow {
	id: string;
	account_id: string;
	name: string;
	ticks: number;
	created_at: number;
}

/** The signed-in account, or null (no or stale session). */
async function signedIn(env: Env, req: Request): Promise<string | null> {
	const auth = await bearer(env, req);
	if (!auth) return null;
	return (await sessionName(env, auth.account, auth.gen)) !== null
		? auth.account
		: null;
}

/** Count one submission; false when the account is over its allowance. */
async function allowSubmit(env: Env, account: string): Promise<boolean> {
	const now = Date.now();
	const minute = Math.floor(now / 60_000);
	const hour = Math.floor(now / 3_600_000);
	const bump = (bucket: string) =>
		env.DB.prepare(
			"INSERT INTO time_rate (account_id, bucket, n) VALUES (?, ?, 1) ON CONFLICT (account_id, bucket) DO UPDATE SET n = n + 1 RETURNING n",
		).bind(account, bucket);
	const [, m, h] = await env.DB.batch<{ n: number }>([
		env.DB.prepare(
			"DELETE FROM time_rate WHERE account_id = ? AND bucket NOT IN (?, ?)",
		).bind(account, `m${minute}`, `h${hour}`),
		bump(`m${minute}`),
		bump(`h${hour}`),
	]);
	return (
		(m?.results[0]?.n ?? 0) <= PER_MINUTE && (h?.results[0]?.n ?? 0) <= PER_HOUR
	);
}

function entry(r: RunRow, rank: number, me: string | null): TimeEntry {
	return {
		rank,
		name: r.name,
		ticks: r.ticks,
		ghost: r.id,
		you: r.account_id === me,
	};
}

/** Strictly ahead of a time set at `at`: faster, or as fast but earlier. */
const AHEAD =
	"board = ?1 AND (ticks < ?2 OR (ticks = ?2 AND (created_at < ?3 OR (created_at = ?3 AND id < ?4))))";
const AHEAD_R =
	"r.board = ?1 AND (r.ticks < ?2 OR (r.ticks = ?2 AND (r.created_at < ?3 OR (r.created_at = ?3 AND r.id < ?4))))";

async function readBoard(
	env: Env,
	seed: number,
	version: string,
	rules: string,
	me: string | null,
): Promise<TimeBoard> {
	const board = boardKey(trackKey(seed), version, rules);
	const cols =
		"r.id, r.account_id, a.name, r.ticks, r.created_at FROM time_runs r JOIN accounts a ON a.id = r.account_id";
	const [count, top, mine] = await env.DB.batch([
		env.DB.prepare("SELECT COUNT(*) AS n FROM time_runs WHERE board = ?").bind(
			board,
		),
		env.DB.prepare(
			`SELECT ${cols} WHERE r.board = ? ORDER BY r.ticks, r.created_at, r.id LIMIT ?`,
		).bind(board, BOARD_TOP),
		env.DB.prepare(
			`SELECT ${cols} WHERE r.board = ? AND r.account_id = ?`,
		).bind(board, me ?? ""),
	]);
	const total = (count?.results[0] as { n: number } | undefined)?.n ?? 0;
	const topRows = (top?.results ?? []) as RunRow[];
	const my = (mine?.results[0] as RunRow | undefined) ?? null;
	let you: TimeEntry | null = null;
	let ladder: TimeEntry | null = null;
	if (my) {
		const [ahead, next] = await env.DB.batch([
			env.DB.prepare(`SELECT COUNT(*) AS n FROM time_runs WHERE ${AHEAD}`).bind(
				board,
				my.ticks,
				my.created_at,
				my.id,
			),
			env.DB.prepare(
				`SELECT ${cols} WHERE ${AHEAD_R} ORDER BY r.ticks DESC, r.created_at DESC, r.id DESC LIMIT 1`,
			).bind(board, my.ticks, my.created_at, my.id),
		]);
		const rank = ((ahead?.results[0] as { n: number } | undefined)?.n ?? 0) + 1;
		you = entry(my, rank, me);
		const n = next?.results[0] as RunRow | undefined;
		if (n) ladder = entry(n, rank - 1, me);
	} else if (total > 0) {
		const last = await env.DB.prepare(
			`SELECT ${cols} WHERE r.board = ? ORDER BY r.ticks DESC, r.created_at DESC, r.id DESC LIMIT 1`,
		)
			.bind(board)
			.first<RunRow>();
		if (last) ladder = entry(last, total, me);
	}
	return {
		board,
		seed,
		version,
		rules,
		total,
		top: topRows.map((r, i) => entry(r, i + 1, me)),
		you,
		percentile: you ? you.rank / Math.max(1, total) : null,
		top10: you ? inTop10(you.rank, total) : false,
		ladder,
	};
}

/** D1 hands BLOBs back as byte arrays (or ArrayBuffers). */
function bytesOf(v: unknown): Uint8Array {
	if (v instanceof ArrayBuffer) return new Uint8Array(v);
	if (ArrayBuffer.isView(v))
		return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
	return Uint8Array.from(Array.isArray(v) ? (v as number[]) : []);
}

async function submit(req: Request, env: Env): Promise<Response> {
	const account = await signedIn(env, req);
	if (!account) return error(401, "sign in first");
	if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY)
		return error(413, "run too long");
	// Before the replay, which is the expensive part.
	if (!(await allowSubmit(env, account)))
		return error(429, "Slow down: too many times sent. Try again in a minute.");
	let body: Partial<TimeSubmit> | null = null;
	try {
		const text = await req.text();
		if (text.length > MAX_BODY) return error(413, "run too long");
		const b = JSON.parse(text) as unknown;
		body = b && typeof b === "object" && !Array.isArray(b) ? b : null;
	} catch {
		return error(400, "send a JSON object");
	}
	const version = simVersion();
	const v = await verifySubmission(body, Date.now(), version);
	if (!v.ok) return error(v.status, v.error);
	const board = boardKey(trackKey(v.seed), version, v.rules);
	const packed = v.packed;
	const res = await env.DB.prepare(
		`INSERT INTO time_runs (board, account_id, id, seed, ticks, finish_tick, inputs, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (board, account_id) DO UPDATE SET
			id = excluded.id, seed = excluded.seed, ticks = excluded.ticks,
			finish_tick = excluded.finish_tick, inputs = excluded.inputs,
			created_at = excluded.created_at
		 WHERE excluded.ticks < time_runs.ticks`,
	)
		.bind(
			board,
			account,
			randomId(9),
			v.seed,
			v.ticks,
			v.finishTick,
			packed.buffer.slice(
				packed.byteOffset,
				packed.byteOffset + packed.byteLength,
			),
			Date.now(),
		)
		.run();
	const out: TimeSubmitResponse = {
		ticks: v.ticks,
		improved: (res.meta.changes ?? 0) > 0,
		board: await readBoard(env, v.seed, version, v.rules, account),
	};
	return json(out);
}

async function board(req: Request, env: Env, url: URL): Promise<Response> {
	const seed = Number(url.searchParams.get("seed"));
	if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
		return error(400, "seed required");
	const version = url.searchParams.get("version") || simVersion();
	if (!/^[0-9a-z.]{1,24}$/.test(version)) return error(400, "bad version");
	const rules = url.searchParams.get("rules") || rulesKey();
	if (!parseRulesKey(rules)) return error(400, "unknown race rules");
	const me = await signedIn(env, req);
	return json(await readBoard(env, seed, version, rules, me));
}

async function ghost(env: Env, id: string): Promise<Response> {
	if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) return error(400, "bad ghost id");
	const row = await env.DB.prepare(
		"SELECT r.id, r.board, r.seed, r.ticks, r.inputs, a.name FROM time_runs r JOIN accounts a ON a.id = r.account_id WHERE r.id = ?",
	)
		.bind(id)
		.first<{
			id: string;
			board: string;
			seed: number;
			ticks: number;
			inputs: unknown;
			name: string;
		}>();
	if (!row) return error(404, "no such ghost (it may have been beaten)");
	const [, version = "", rules = ""] = row.board.split("/");
	const out: TimeGhost = {
		id: row.id,
		name: row.name,
		seed: row.seed,
		version,
		rules,
		ticks: row.ticks,
		inputs: toBase64(bytesOf(row.inputs)),
	};
	return json(out);
}

/** The Time Attack response for `url`, or null if it isn't one of ours. */
export async function timeAttackRoute(
	req: Request,
	env: Env,
	url: URL,
): Promise<Response | null> {
	const path = url.pathname;
	if (path === "/api/time") {
		if (req.method === "POST") return submit(req, env);
		if (req.method === "GET") return board(req, env, url);
		return json(
			{ error: "method not allowed" },
			{ status: 405, headers: { allow: "GET, POST" } },
		);
	}
	if (path.startsWith("/api/time/ghost/")) {
		if (req.method !== "GET")
			return json(
				{ error: "method not allowed" },
				{ status: 405, headers: { allow: "GET" } },
			);
		return ghost(
			env,
			decodeURIComponent(path.slice("/api/time/ghost/".length)),
		);
	}
	return null;
}
