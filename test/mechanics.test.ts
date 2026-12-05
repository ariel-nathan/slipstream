/** Race-rule mechanics (src/sim/mechanics): defaults unchanged, determinism, behaviour. */
import { describe, expect, test } from "bun:test";
import { cleanSettings } from "../src/net/protocol.ts";
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	createWorld,
	DEFAULT_RULES,
	decodeWorld,
	emptyTrackSample,
	encodeWorld,
	generateTrack,
	type Input,
	type KartState,
	NEUTRAL_INPUT,
	type RaceRules,
	Replay,
	ReplayPlayer,
	SPEED_CLASSES,
	sampleTrack,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../src/sim/index.ts";
import { raceFingerprint } from "./fingerprint.ts";

const ALL_ON: RaceRules = {
	speedClass: 3,
	time: 3,
	sparks: true,
	draft: true,
	chain: true,
	bumpTrade: true,
	neon: true,
	headlights: true,
};

test("default rules race exactly as before the mechanics existed", () => {
	// Recorded on the commit before src/sim/mechanics was added. If physics,
	// bots or track generation change on purpose, re-record these.
	expect(raceFingerprint(7, true)).toBe("3359:97344b7c");
	expect(raceFingerprint(42, false)).toBe("3209:1de140e5");
	expect(raceFingerprint(1234, true)).toBe("3098:c25103fb");
});

function botRace(track: Track, rules: Partial<RaceRules>, ticks: number) {
	const w = createWorld(track, 8, { laps: 2, rules });
	const inputs: Input[] = [];
	const step = (world: World) => {
		for (let i = 0; i < 8; i++)
			inputs[i] = botInput(world, track, i, 0.5 + i * 0.06);
		stepWorld(world, track, inputs);
	};
	return { w, step, ticks };
}

test("all mechanics on: identical runs, and a snapshot resumes exactly", () => {
	const track = generateTrack(42);
	const a = botRace(track, ALL_ON, 0);
	const b = botRace(track, ALL_ON, 0);
	for (let t = 0; t < 2400; t++) a.step(a.w);
	// b resumes from a decoded snapshot halfway (what rollback does).
	for (let t = 0; t < 1200; t++) b.step(b.w);
	const resumed = decodeWorld(encodeWorld(b.w));
	expect(resumed.rules).toEqual(ALL_ON);
	for (let t = 0; t < 1200; t++) b.step(resumed);
	expect(encodeWorld(resumed)).toEqual(encodeWorld(a.w));
	// The mechanics actually ran.
	expect(a.w.karts.some((k) => k.sparks > 0)).toBe(true);
});

test("a replay keeps the rules it was raced on", () => {
	const track = generateTrack(7);
	const rules = { ...DEFAULT_RULES, speedClass: 0, draft: true };
	const r = botRace(track, rules, 0);
	const rec = Replay.start(r.w, track.seed);
	const inputs: Input[] = [];
	for (let t = 0; t < 900; t++) {
		for (let i = 0; i < 8; i++) inputs[i] = botInput(r.w, track, i, 0.7);
		stepWorld(r.w, track, inputs);
		rec.record(r.w, inputs);
	}
	const player = new ReplayPlayer(rec, track);
	expect(player.world.rules).toEqual(rules);
	player.seek(900);
	expect(player.desyncs).toBe(0);
	expect(encodeWorld(player.world)).toEqual(encodeWorld(r.w));
});

describe("sparks", () => {
	test("a hard side bump knocks sparks loose", () => {
		const track = generateTrack(3);
		const w = createWorld(track, 2, { items: false, rules: { sparks: true } });
		w.phase = "racing";
		w.phaseTick = w.tick;
		const [a, b] = w.karts as [KartState, KartState];
		const S = emptyTrackSample();
		sampleTrack(track, 200, S);
		// Side by side, b swerving into a at 9 m/s.
		for (const [k, lat] of [
			[a, -0.4],
			[b, 1.4],
		] as const) {
			k.x = S.x + S.rx * lat;
			k.y = S.y;
			k.z = S.z + S.rz * lat;
			k.s = 200;
			k.yaw = Math.atan2(S.tx, S.tz);
			k.vx = S.tx * 20;
			k.vz = S.tz * 20;
		}
		b.vx -= S.rx * 9;
		b.vz -= S.rz * 9;
		a.sparks = 5;
		stepWorld(w, track, [NEUTRAL_INPUT, NEUTRAL_INPUT]);
		expect(a.sparks).toBeLessThan(5);
	});

	test("bots collect them", () => {
		const track = generateTrack(1234);
		const r = botRace(track, { sparks: true }, 0);
		for (let t = 0; t < 1800; t++) r.step(r.w);
		const held = r.w.karts.reduce((n, k) => n + k.sparks, 0);
		expect(held).toBeGreaterThan(4);
	});
});

test("speed classes scale top speed as specified", () => {
	const track = generateTrack(11);
	const speedAt = (speedClass: number) => {
		const w = createWorld(track, 1, { items: false, rules: { speedClass } });
		let k = w.karts[0] as KartState;
		while (w.tick < COUNTDOWN_TICKS) stepWorld(w, track, [NEUTRAL_INPUT]);
		// Accelerate from the grid, steering along the road (no boosts).
		for (let t = 0; t < 2 * TICK_RATE; t++) {
			const input = botInput(w, track, 0, 1);
			stepWorld(w, track, [{ steer: input.steer, buttons: Button.Accel }]);
			k = w.karts[0] as KartState;
			expect(k.boost).toBe(0);
		}
		return Math.sqrt(k.vx * k.vx + k.vz * k.vz);
	};
	const gale = speedAt(1);
	for (const c of [0, 2, 3]) {
		const want = (SPEED_CLASSES[c] as { speed: number }).speed;
		expect(speedAt(c) / gale).toBeCloseTo(want, 1);
	}
});

test("ranked rooms race the default rules whatever the host sends", () => {
	const s = cleanSettings(
		{ seed: 1, laps: 3, items: true, bots: 0, rules: ALL_ON },
		"ranked",
	);
	expect(s.rules).toEqual(DEFAULT_RULES);
	expect(
		cleanSettings(
			{ seed: 1, laps: 3, items: true, bots: 0, rules: ALL_ON },
			"private",
		).rules,
	).toEqual(ALL_ON);
});
