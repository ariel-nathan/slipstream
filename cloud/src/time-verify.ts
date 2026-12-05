/**
 * Daily Time Attack: checking a submitted run (pure, no Workers APIs, so
 * tests can import it). The Worker replays the inputs with the shared sim
 * and keeps the time it measures; see src/net/time-attack.ts.
 */
import { dailySeed } from "../../src/client/daily.ts";
import {
	checkSeededRun,
	fromBase64,
	MAX_RUN_BASE64,
	packRun,
	parseRulesKey,
	type Run,
	rulesKey,
	simVersion,
	type TimeSubmit,
	trimRun,
	unpackRun,
} from "../../src/net/time-attack.ts";

/** Yesterday's track still takes runs this long after midnight UTC. */
export const DAY_GRACE_MS = 30 * 60 * 1000;

export type Verdict =
	| {
			ok: true;
			seed: number;
			rules: string;
			finishTick: number;
			/** Official race time in ticks. */
			ticks: number;
			/** The run cut at the finish, re-packed (what is stored). */
			packed: Uint8Array;
	  }
	| { ok: false; status: number; error: string };

/** Seeds taking runs at `now`: today's, and yesterday's just after midnight. */
export function openSeeds(now: number): number[] {
	const today = dailySeed(new Date(now));
	const before = dailySeed(new Date(now - DAY_GRACE_MS));
	return before === today ? [today] : [today, before];
}

const refuse = (status: number, error: string): Verdict => ({
	ok: false,
	status,
	error,
});

export async function verifySubmission(
	body: Partial<TimeSubmit> | null,
	now: number,
	version = simVersion(),
): Promise<Verdict> {
	const b = body ?? {};
	const seed = b.seed;
	if (
		typeof seed !== "number" ||
		!Number.isInteger(seed) ||
		typeof b.version !== "string" ||
		typeof b.inputs !== "string" ||
		typeof b.finishTick !== "number" ||
		!Number.isInteger(b.finishTick)
	)
		return refuse(400, "send seed, version, inputs and finishTick");
	if (!openSeeds(now).includes(seed))
		return refuse(400, "that isn't today's track");
	if (b.version !== version)
		return refuse(
			409,
			"This game version's physics differ from the server's: reload the page.",
		);
	const rules = b.rules ?? rulesKey();
	const parsed = typeof rules === "string" ? parseRulesKey(rules) : null;
	if (!parsed) return refuse(400, "unknown race rules");
	if (b.inputs.length > MAX_RUN_BASE64) return refuse(413, "run too long");
	const bytes = fromBase64(b.inputs);
	const run: Run | null = bytes ? await unpackRun(bytes) : null;
	if (!run) return refuse(400, "unreadable run");
	const check = checkSeededRun(seed, run, parsed);
	if (!check.ok)
		return refuse(
			422,
			check.reason === "unfinished"
				? "the run doesn't reach the finish"
				: "the run holds impossible inputs",
		);
	if (check.finishTick !== b.finishTick) {
		// Same inputs, same sim, different result: the page's sim and ours
		// disagree (or the run was edited). Never store a time we can't trust.
		console.warn(
			`time attack: replay mismatch on seed ${seed} (${version}): client ${b.finishTick}, server ${check.finishTick}`,
		);
		return refuse(422, "the replay didn't match your time");
	}
	return {
		ok: true,
		seed,
		rules,
		finishTick: check.finishTick,
		ticks: check.ticks,
		packed: await packRun(trimRun(run, check.finishTick)),
	};
}
