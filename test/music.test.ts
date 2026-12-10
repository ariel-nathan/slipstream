import { expect, test } from "bun:test";
import { compileSong, type SongSpec } from "../src/client/audio/pattern.ts";
import { StepClock } from "../src/client/audio/sequencer.ts";
import { ALL_SONGS } from "../src/client/audio/songs.ts";

/** Runs the clock like the scheduler: 0.3 s lookahead windows every `every` s. */
function drive(c: StepClock, from: number, to: number, every = 0.05) {
	const out: { step: number; t: number }[] = [];
	for (let now = from; now < to; now += every)
		c.take(now, now + 0.3, (step, t) => out.push({ step, t }));
	return out;
}

test("clock: overlapping lookahead windows hand out each step once, on the grid", () => {
	const c = new StepClock(120, 1); // 16ths of 0.125 s from t = 1
	const got = drive(c, 1, 3);
	got.forEach((g, i) => {
		expect(g.step).toBe(i);
		expect(g.t).toBeCloseTo(1 + i * 0.125, 9);
	});
	// Never more than the lookahead ahead of the last window.
	expect((got.at(-1) as { t: number }).t).toBeLessThan(3 + 0.3);
});

test("clock: a tempo change at a bar line keeps step times continuous", () => {
	const c = new StepClock(120, 0);
	c.take(0, 0.5, () => {}); // steps 0..3 out
	c.setTempoAt(16, 150); // 0.1 s steps from the second bar
	const t: number[] = [];
	c.take(0.4, 3, (_s, at) => t.push(at));
	expect(t[16 - 4]).toBeCloseTo(2, 9); // bar 2 lands where 120 BPM put it
	expect((t[17 - 4] as number) - (t[16 - 4] as number)).toBeCloseTo(0.1, 9);
	expect((t[15 - 4] as number) - (t[14 - 4] as number)).toBeCloseTo(0.125, 9);
});

test("clock: after a stall it drops the missed steps instead of bursting them late", () => {
	const c = new StepClock(120, 0);
	c.take(0, 0.3, () => {});
	const late: { step: number; t: number }[] = [];
	c.take(5, 5.3, (step, t) => late.push({ step, t }));
	// Nothing in the past, and still on the 120 BPM grid (step 40 = 5.0 s).
	expect(late[0]?.step).toBe(40);
	for (const l of late) {
		expect(l.t).toBeGreaterThanOrEqual(5);
		expect(l.t).toBeCloseTo(l.step * 0.125, 9);
	}
});

test("every song compiles: bar lengths line up with the chords", () => {
	for (const spec of ALL_SONGS) {
		const s = compileSong(spec);
		for (const sec of [s.intro, ...s.sections])
			expect(sec.steps.length).toBe(sec.bars * 16);
	}
});

test("a malformed pattern is rejected", () => {
	const spec = ALL_SONGS[0] as SongSpec;
	const bad = (lead: string) => () =>
		compileSong({
			...spec,
			sections: { ...spec.sections, A: { chords: "0:maj", lead, drums: {} } },
		});
	expect(bad("1 2 3")).toThrow(); // 3 tokens can't fill 16 steps
	expect(bad("1 2 3 4 | 5 6 7 8")).toThrow(); // 2 bars over 1 chord
	expect(bad("1 x 3 4")).toThrow();
	expect(bad("0 4 7 12")).not.toThrow();
});
