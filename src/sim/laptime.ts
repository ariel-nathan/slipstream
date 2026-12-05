/** Lap estimate for hand-made tracks: a lone bot drives a flying lap. */
import { botInput } from "./bot.ts";
import { TICK_RATE } from "./constants.ts";
import { trackFromCode } from "./trackspec.ts";
import type { Input } from "./types.ts";
import { createWorld, stepWorld } from "./world.ts";

/** Bot skill of the estimate: a quick, clean driver. */
const LAP_SKILL = 0.95;
/** Give up after this long (a track the bot can't get round). */
const LAP_MAX_TICKS = 6 * 60 * TICK_RATE;

/** Ticks a lone bot needs for a flying lap of the code's track, -1 if none. */
export function botLapTicks(code: Uint8Array): number {
	const track = trackFromCode(code);
	if (!track) return -1;
	const world = createWorld(track, 1, { items: false, laps: 3 });
	const inputs: Input[] = [];
	let lapStart = -1;
	while (world.tick < LAP_MAX_TICKS && world.phase !== "finished") {
		inputs[0] = botInput(world, track, 0, LAP_SKILL);
		stepWorld(world, track, inputs);
		const k = world.karts[0];
		if (!k) return -1;
		if (k.lap === 1 && lapStart < 0) lapStart = k.lapTick;
		if (k.lap >= 2) return k.lapTick - lapStart;
	}
	return -1;
}
