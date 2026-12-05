// Daily Time Attack. The Worker trusts nothing but the inputs: it replays
// them in a fresh world and reads the time off the sim. These tests guard
// that (and so sim determinism): sim changes from other branches must keep
// them passing.
import { expect, test } from "bun:test";
import { verifySubmission } from "../cloud/src/time-verify.ts";
import { dailySeed } from "../src/client/daily.ts";
import { decodeServer, encodeClient, Msg } from "../src/net/protocol.ts";
import {
	checkRun,
	checkSeededRun,
	medalTimes,
	packRun,
	type Run,
	rulesKey,
	simVersion,
	TIME_ATTACK_RULES,
	type TimeSubmit,
	toBase64,
	trimRun,
	unpackRun,
} from "../src/net/time-attack.ts";
import type { Connection } from "../src/net/transport.ts";
import { Room } from "../src/server/room.ts";
import { COUNTDOWN_TICKS, generateTrack, Replay } from "../src/sim/index.ts";

const NOW = Date.UTC(2026, 11, 5, 12);
const SEED = dailySeed(new Date(NOW));

/**
 * A time-attack race as the game runs it: a one-kart, no-items Room (here a
 * bot drives it), then its replay fetched over the protocol like the page's
 * fetchReplay. Returns the kart's inputs and the finish tick the Room's own
 * world reached, which is what the player saw.
 */
function recordRun(seed: number): { run: Run; finishTick: number } {
	let finishTick = -1;
	const room = new Room({
		seed,
		karts: 1,
		items: false,
		rules: TIME_ATTACK_RULES.race,
		onStep(w) {
			if (finishTick < 0 && (w.karts[0]?.finishTick ?? -1) >= 0)
				finishTick = w.karts[0]?.finishTick ?? -1;
		},
	});
	for (let now = 0; finishTick < 0; now += 250) room.advance(now);
	const inbox: Uint8Array[] = [];
	let deliver: (d: Uint8Array) => void = () => {};
	const conn: Connection = {
		send: (d) => inbox.push(d),
		onMessage: (h) => {
			deliver = (d) => h(d, true);
		},
		onClose: () => {},
		close: () => {},
	};
	room.join(conn);
	deliver(encodeClient({ type: Msg.Join, name: "me", time: 0 }));
	const welcome = decodeServer(inbox[0] as Uint8Array);
	if (welcome?.type !== Msg.Welcome) throw new Error("no welcome");
	let replay: Replay | null = null;
	while ((replay?.end ?? 0) < finishTick) {
		inbox.length = 0;
		deliver(
			encodeClient({
				type: Msg.ReplayRequest,
				raceId: welcome.race.raceId,
				from: replay?.end ?? 0,
			}),
		);
		const m = inbox.map(decodeServer).find((x) => x?.type === Msg.Replay);
		if (m?.type !== Msg.Replay || !m.chunk) throw new Error("no replay");
		replay ??= new Replay(m.chunk.seed, m.chunk.kartCount);
		replay.append(m.chunk);
	}
	room.close();
	const r = replay as Replay;
	const steer = new Int8Array(finishTick);
	const buttons = new Uint8Array(finishTick);
	const input = { steer: 0, buttons: 0 };
	for (let t = 1; t <= finishTick; t++) {
		r.input(t, 0, input);
		steer[t - 1] = input.steer;
		buttons[t - 1] = input.buttons;
	}
	return { run: { steer, buttons }, finishTick };
}

const recorded = recordRun(SEED);

async function submission(
	run: Run,
	finishTick: number,
	seed = SEED,
): Promise<TimeSubmit> {
	return {
		seed,
		version: simVersion(),
		inputs: toBase64(await packRun(run)),
		finishTick,
	};
}

test("a recorded single-kart run re-simulates to the client's finish tick in a fresh world", async () => {
	const { run, finishTick } = recorded;
	const check = checkSeededRun(SEED, run);
	expect(check).toEqual({
		ok: true,
		finishTick,
		ticks: finishTick - COUNTDOWN_TICKS,
	});
	// Through the Worker's path: compressed, sent, unpacked, replayed.
	const v = await verifySubmission(await submission(run, finishTick), NOW);
	expect(v.ok && v.finishTick).toBe(finishTick);
	expect(v.ok && v.ticks).toBe(finishTick - COUNTDOWN_TICKS);
	// Three laps of inputs pack into a few KB.
	expect((await packRun(run)).length).toBeLessThan(12_000);
	expect(await unpackRun(await packRun(run))).toEqual(run);
});

test("a tampered input stream changes the time or is refused", async () => {
	const { run, finishTick } = recorded;
	const steer = run.steer.slice();
	for (let i = 2000; i < 2120; i++) steer[i] = 127;
	const tampered = { steer, buttons: run.buttons };
	const check = checkRun(generateTrack(SEED), tampered);
	expect(check.ok && check.finishTick === finishTick).toBe(false);
	// Claiming the original time with the tampered inputs is refused...
	const v = await verifySubmission(await submission(tampered, finishTick), NOW);
	expect(v.ok).toBe(false);
	// ...and so is a run cut short of the line.
	const short = trimRun(run, finishTick - 30);
	const s = await verifySubmission(await submission(short, finishTick), NOW);
	expect(s).toMatchObject({ ok: false, status: 422 });
});

test("a submission for another seed than the day's is refused", async () => {
	const { run, finishTick } = recorded;
	const other = SEED === 1 ? 2 : SEED - 1;
	const v = await verifySubmission(
		await submission(run, finishTick, other),
		NOW,
	);
	expect(v).toMatchObject({ ok: false, status: 400 });
	// A build whose sim differs (another version) is refused too.
	const old = { ...(await submission(run, finishTick)), version: "0.0" };
	expect(await verifySubmission(old, NOW)).toMatchObject({
		ok: false,
		status: 409,
	});
});

test("staff medal times are a function of the track alone", () => {
	const a = medalTimes(generateTrack(SEED));
	// Another track in between: no state may leak from one to the next.
	const other = medalTimes(generateTrack(4242));
	const again = medalTimes(generateTrack(SEED));
	expect(again).toEqual(a);
	expect(other).not.toEqual(a);
	expect(a.gold).toBeGreaterThan(30 * 60);
	expect(a.gold).toBeLessThan(a.silver);
	expect(a.silver).toBeLessThan(a.bronze);
});

test("runs under other race rules never share the pinned board", async () => {
	const { run, finishTick } = recorded;
	const storm = {
		laps: TIME_ATTACK_RULES.laps,
		race: { ...TIME_ATTACK_RULES.race, speedClass: 2 },
	};
	const sparks = {
		laps: TIME_ATTACK_RULES.laps,
		race: { ...TIME_ATTACK_RULES.race, sparks: true },
	};
	expect(rulesKey()).toBe("l3.c1.t0.f0");
	expect(rulesKey(storm)).not.toBe(rulesKey());
	expect(rulesKey(sparks)).not.toBe(rulesKey());
	// The same inputs under other rules drive a different race...
	const other = checkRun(generateTrack(SEED), run, storm);
	expect(other.ok && other.finishTick === finishTick).toBe(false);
	// ...and the Worker only takes the pinned rules' key.
	const body = {
		...(await submission(run, finishTick)),
		rules: rulesKey(storm),
	};
	expect(await verifySubmission(body, NOW)).toMatchObject({
		ok: false,
		status: 400,
	});
});
