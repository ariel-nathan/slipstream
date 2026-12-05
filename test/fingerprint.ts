/**
 * Fingerprint of a full bot race: a hash of the kart fields that predate the
 * race-rule mechanics, sampled through the race. Used to prove that default
 * rules still drive exactly as before the mechanics existed.
 */
import {
	botInput,
	createWorld,
	generateTrack,
	type Input,
	stepWorld,
	type WorldOptions,
} from "../src/sim/index.ts";

const FIELDS = [
	"x",
	"y",
	"z",
	"vx",
	"vy",
	"vz",
	"yaw",
	"progress",
	"finishTick",
	"place",
	"boost",
	"item",
	"hit",
	"driftLevel",
] as const;

export function raceFingerprint(
	seed: number,
	items: boolean,
	extra: WorldOptions = {},
	maxTicks = 4000,
): string {
	const track = generateTrack(seed);
	const w = createWorld(track, 8, { items, laps: 1, ...extra });
	const inputs: Input[] = [];
	const f = new Float64Array(1);
	const b = new Uint8Array(f.buffer);
	let h = 0x811c9dc5;
	for (let t = 0; t < maxTicks && w.phase !== "finished"; t++) {
		for (let i = 0; i < 8; i++)
			inputs[i] = botInput(w, track, i, 0.5 + i * 0.06);
		stepWorld(w, track, inputs);
		if (w.tick % 97 !== 0) continue;
		for (const k of w.karts)
			for (const key of FIELDS) {
				f[0] = k[key] as number;
				for (let j = 0; j < 8; j++)
					h = Math.imul(h ^ (b[j] as number), 0x01000193);
			}
	}
	return `${w.tick}:${(h >>> 0).toString(16)}`;
}
