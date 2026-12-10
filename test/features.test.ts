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
	seedPins,
	stepWorld,
	TICK_RATE,
	TRICK_AIR,
	TRICK_BOOST_TICKS,
	TRICK_SPIN_TICKS,
	type Track,
	trackFeatures,
	trackYaw,
	type World,
} from "../src/sim/index.ts";

const skill = (i: number) => 0.55 + (0.4 * i) / (MAX_KARTS - 1);

describe("placement", () => {
	test("a track's pins are plain data: carried explicitly (as a track code would) they rebuild the same features", () => {
		const t = generateTrack(7);
		const pins = JSON.parse(JSON.stringify(seedPins(t)));
		const pinned: Track = { ...t, features: pins };
		expect(trackFeatures(pinned)).toEqual(trackFeatures(t));
		// And explicit pins replace the seed's: one oil slick, nothing else.
		const one: Track = {
			...t,
			features: [{ kind: Feature.Oil, s: 400, lat: 1, param: 0 }],
		};
		expect(trackFeatures(one).map((f) => [f.kind, f.s, f.lat])).toEqual([
			[Feature.Oil, 400, 1],
		]);
	});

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

/** One kart on the centreline at s, rolling at `speed`. */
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

test("air tricks: Drift + steer spins and a square landing boosts; Drift alone or a mid-spin landing does not", () => {
	let seed = 1;
	let track = generateTrack(seed);
	while (!track.jumps.some((j) => j.ramp)) track = generateTrack(++seed);
	const ramp = track.jumps.find((j) => j.ramp);
	if (!ramp) throw new Error("no ramp");
	/** Fly the ramp; at TRICK_AIR press Drift with `steer`, held for `hold` ticks. */
	const fly = (steer: number, hold: number) => {
		const w = launchAt(track, ramp.s - 40, 28);
		const k = w.karts[0] as KartState;
		let air = 0;
		let start = -1;
		let spun = 0;
		let land = { boost: -1, speed: 0, before: 0 };
		for (let t = 0; t < 4 * TICK_RATE && land.boost < 0; t++) {
			if (k.air === TRICK_AIR && start < 0) start = t;
			const on = start >= 0 && t < start + hold;
			const wasAir = k.air;
			const before = Math.hypot(k.vx, k.vz);
			stepWorld(w, track, [
				{
					steer: on ? steer : 0,
					buttons: Button.Accel | (on ? Button.Drift : 0),
				},
			]);
			air = Math.max(air, k.air);
			spun = Math.max(spun, Math.abs(k.trick));
			if (wasAir > 3 && k.air === 0)
				land = { boost: k.boost, speed: Math.hypot(k.vx, k.vz), before };
		}
		return { air, spun, ...land };
	};
	const plain = fly(0, 0);
	expect(plain.air).toBeGreaterThan(TRICK_AIR + TRICK_SPIN_TICKS);
	expect(plain.boost).toBe(0);
	// A tap with steer: exactly one spin, landed square.
	const one = fly(127, 1);
	expect(one.spun).toBe(TRICK_SPIN_TICKS);
	expect(one.boost).toBe(TRICK_BOOST_TICKS);
	// Drift without steer stays a (buffered) drift press: no spin.
	expect(fly(0, 200).spun).toBe(0);
	// Held all flight: spins chain until touchdown, landing mid-spin scrubs speed.
	const held = fly(-127, 200);
	expect(held.spun).toBeGreaterThan(TRICK_SPIN_TICKS);
	expect(held.spun % TRICK_SPIN_TICKS).not.toBe(0);
	expect(held.boost).toBe(0);
	expect(held.speed).toBeLessThan(held.before * 0.9);
});

test("12 bots on a track with every feature: a run resumed from a mid-race snapshot ends identical", () => {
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
				if (Math.abs(k.trick) === 2) tricks++;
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
	// c is a second run from scratch that also resumes from a snapshot, so it
	// matching a covers plain determinism too.
	const a = run();
	const c = run(COUNTDOWN_TICKS + 40 * TICK_RATE);
	expect(a.slips).toBeGreaterThan(0);
	expect(a.tricks).toBeGreaterThan(0);
	expect(c.bytes).toEqual(a.bytes);
});
