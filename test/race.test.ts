import { expect, test } from "bun:test";
import { RaceTracker } from "../src/client/ui/race.ts";
import { COUNTDOWN_TICKS, TICK_RATE, type World } from "../src/sim/index.ts";

// Only the fields RaceTracker reads.
function frame(tick: number, lap: number): World {
	return {
		tick,
		phase: "racing",
		phaseTick: COUNTDOWN_TICKS,
		laps: 3,
		karts: [{ lap, finishTick: -1, place: 1 }],
	} as unknown as World;
}

test("backing over the line and re-crossing is not a new lap", () => {
	const race = new RaceTracker();
	const at = (s: number) => COUNTDOWN_TICKS + s * TICK_RATE;
	race.observe(frame(at(0), 0), 0, false);
	race.observe(frame(at(40), 1), 0, false); // real lap: 40 s
	race.observe(frame(at(43), 0), 0, false); // reversed over the line
	race.observe(frame(at(46), 1), 0, false); // forward again
	race.observe(frame(at(85), 2), 0, false); // next real lap
	const r = race.records[0];
	expect(r?.laps).toEqual([40, 45]);
	expect(r?.best).toBe(40);
});
