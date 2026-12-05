/** Track features: placement rules, trick boosts, and determinism with every feature in play. */
import { describe, expect, test } from "bun:test";
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	createWorld,
	decodeWorld,
	deltaS,
	emptyTrackSample,
	encodeWorld,
	FEATURE_GAP,
	Feature,
	generateTrack,
	type Input,
	JUMP_CLEAR_AFTER,
	type KartState,
	MAX_KARTS,
	NEUTRAL_INPUT,
	START_CLEAR_AHEAD,
	START_CLEAR_BEHIND,
	sampleTrack,
	stepWorld,
	TICK_RATE,
	TRICK_BOOST_TICKS,
	type Track,
	trackFeatures,
	trackYaw,
	type World,
} from "../src/sim/index.ts";

const skill = (i: number) => 0.55 + (0.4 * i) / (MAX_KARTS - 1);

describe("placement", () => {
	test("seeds 1..60: features keep their spacing, stay on the road and clear of the start and landings", () => {
		let jumps = 0;
		const kinds = new Set<number>();
		for (let seed = 1; seed <= 60; seed++) {
			const t = generateTrack(seed);
			const fs = trackFeatures(t);
			const L = t.length;
			if (t.jumps.length) jumps++;
			const pads = fs.filter((f) => f.kind === Feature.Pad).length;
			const sweepers = fs.filter((f) => f.kind === Feature.Sweeper).length;
			expect(pads).toBeGreaterThanOrEqual(1);
			expect(pads).toBeLessThanOrEqual(4);
			expect([0, 2]).toContain(sweepers);
			for (const f of fs) {
				kinds.add(f.kind);
				const mid = f.s + f.len / 2;
				// Start straight clear.
				const rel = deltaS(t, 0, mid);
				expect(rel < -START_CLEAR_BEHIND || rel > START_CLEAR_AHEAD).toBe(true);
				// On the road: pads and oil fully, mud from its inside wall, sweepers within their swing.
				const half =
					(t.width[Math.floor(mid / t.spacing) % t.count] as number) / 2;
				if (f.kind === Feature.Pad || f.kind === Feature.Oil)
					expect(Math.abs(f.lat) + f.half).toBeLessThan(half);
				if (f.kind === Feature.Sweeper)
					expect(f.amp + f.half).toBeLessThan(half - 2);
				// No feature on a jump's landing.
				for (const j of t.jumps) {
					const d = deltaS(t, j.s, mid);
					expect(d > 0 && d < JUMP_CLEAR_AFTER).toBe(false);
				}
			}
			// Pairwise gaps (a gate's two bumpers and a pad on a ramp's run-up excepted).
			for (let a = 0; a < fs.length; a++) {
				for (let b = a + 1; b < fs.length; b++) {
					const fa = fs[a];
					const fb = fs[b];
					if (!fa || !fb) continue;
					if (fa.kind === Feature.Sweeper && fb.kind === Feature.Sweeper)
						continue;
					const gap = Math.min(
						(((fb.s - fa.s - fa.len) % L) + L) % L,
						(((fa.s - fb.s - fb.len) % L) + L) % L,
					);
					const onRamp = t.jumps.some(
						(j) =>
							j.ramp &&
							[fa, fb].some(
								(f) =>
									f.kind === Feature.Pad &&
									Math.abs(deltaS(t, f.s, j.s)) < j.run + 12,
							),
					);
					if (!onRamp) expect(gap).toBeGreaterThanOrEqual(FEATURE_GAP);
				}
			}
		}
		expect(jumps).toBeGreaterThanOrEqual(54);
		expect(kinds.size).toBe(4);
	});
});

/** One kart on the centreline `back` m before s, rolling at `speed`. */
function launchAt(track: Track, s: number, speed: number): World {
	const w = createWorld(track, 1, { items: false });
	while (w.phase === "countdown") stepWorld(w, track, [NEUTRAL_INPUT]);
	const k = w.karts[0] as KartState;
	const S = sampleTrack(track, s, emptyTrackSample());
	Object.assign(k, {
		x: S.x,
		y: S.y,
		z: S.z,
		s,
		lateral: 0,
		yaw: trackYaw(track, s),
	});
	k.vx = S.tx * speed;
	k.vy = S.ty * speed;
	k.vz = S.tz * speed;
	return w;
}

test("a Drift press at a ramp's lip boosts on landing; the same flight without it does not", () => {
	let seed = 1;
	let track = generateTrack(seed);
	while (!track.jumps.some((j) => j.ramp)) track = generateTrack(++seed);
	const ramp = track.jumps.find((j) => j.ramp);
	if (!ramp) throw new Error("no ramp");
	const fly = (press: boolean) => {
		const w = launchAt(track, ramp.s - 40, 28);
		const k = w.karts[0] as KartState;
		let air = 0;
		let landBoost = -1;
		for (let t = 0; t < 4 * TICK_RATE && landBoost < 0; t++) {
			const wasAir = k.air;
			const tap = press && k.air === 2 ? Button.Drift : 0;
			stepWorld(w, track, [{ steer: 0, buttons: Button.Accel | tap }]);
			air = Math.max(air, k.air);
			if (wasAir > 3 && k.air === 0) landBoost = k.boost;
		}
		return { air, landBoost };
	};
	const plain = fly(false);
	const trick = fly(true);
	expect(plain.air).toBeGreaterThan(30);
	expect(plain.landBoost).toBe(0);
	expect(trick.landBoost).toBe(TRICK_BOOST_TICKS);
});

test("12 bots on a track with every feature: identical twice, and a mid-race snapshot resumes exactly", () => {
	// Seed 7: ramp, mud, oil, pads and a sweeper gate.
	const track = generateTrack(7);
	const kinds = new Set(trackFeatures(track).map((f) => f.kind));
	expect(kinds.size).toBe(4);
	expect(track.jumps.length).toBeGreaterThan(0);
	const run = (fork?: number) => {
		let w = createWorld(track, MAX_KARTS);
		const inputs: Input[] = [];
		let slips = 0;
		let tricks = 0;
		while (
			w.phase !== "finished" &&
			w.tick < COUNTDOWN_TICKS + 3 * 70 * TICK_RATE
		) {
			for (let i = 0; i < MAX_KARTS; i++)
				inputs[i] = botInput(w, track, i, skill(i));
			stepWorld(w, track, inputs);
			for (const k of w.karts) {
				if (Math.abs(k.slip) === 1) slips++;
				if (k.trick === 2) tricks++;
			}
			// Resume from a snapshot taken while someone slides or flies a trick.
			if (
				fork !== undefined &&
				w.tick >= fork &&
				w.karts.some((k) => k.slip || k.trick)
			) {
				w = decodeWorld(encodeWorld(w));
				fork = undefined;
			}
		}
		return { bytes: encodeWorld(w), slips, tricks };
	};
	const a = run();
	const b = run();
	const c = run(COUNTDOWN_TICKS + 40 * TICK_RATE);
	expect(a.slips).toBeGreaterThan(0);
	expect(a.tricks).toBeGreaterThan(0);
	expect(b.bytes).toEqual(a.bytes);
	expect(c.bytes).toEqual(a.bytes);
});
