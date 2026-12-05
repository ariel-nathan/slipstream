/** Input forgiveness and kart contact, checked as behaviour through stepWorld. */
import { describe, expect, test } from "bun:test";
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	createWorld,
	DRIFT_BOOST_TICKS,
	emptyTrackSample,
	generateTrack,
	type Input,
	type KartState,
	MAX_KARTS,
	NEUTRAL_INPUT,
	START_GOOD_BOOST_TICKS,
	START_PERFECT_BOOST_TICKS,
	sampleTrack,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../src/sim/index.ts";

const A = Button.Accel;
const D = Button.Drift;

function kart(w: World): KartState {
	return w.karts[0] as KartState;
}

function tick(w: World, t: Track, steer: number, buttons: number): KartState {
	stepWorld(w, t, [{ steer, buttons }]);
	return kart(w);
}

/** Is the road within `ahead` metres of s nearly straight, with no jump on it? */
function straightAhead(t: Track, s: number, ahead: number): boolean {
	const n = t.count;
	for (const j of t.jumps) {
		const d = (((j.s - s) % t.length) + t.length) % t.length;
		if (d < ahead + 30) return false;
	}
	const i0 = Math.floor(s / t.spacing);
	for (let d = 0; d * t.spacing < ahead; d++)
		if (Math.abs(t.curvature[(i0 + d) % n] as number) > 1 / 150) return false;
	return true;
}

/** One kart, bot-driven until it cruises down a straight. */
function cruising(seed: number): { w: World; t: Track } {
	const t = generateTrack(seed);
	const w = createWorld(t, 1);
	const inputs: Input[] = [];
	for (let i = 0; i < 60 * 60; i++) {
		inputs[0] = botInput(w, t, 0, 1);
		stepWorld(w, t, inputs);
		const k = kart(w);
		if (
			w.phase === "racing" &&
			k.drift === 0 &&
			k.air === 0 &&
			k.boost === 0 &&
			(k.buttons & D) === 0 &&
			Math.hypot(k.vx, k.vz) > 20 &&
			straightAhead(t, k.s, 60)
		)
			return { w, t };
	}
	throw new Error(`seed ${seed}: no straight found`);
}

describe("drift forgiveness", () => {
	test("Drift pressed mid-air (past steering control) starts the drift on landing", () => {
		const { w, t } = cruising(3);
		const k0 = kart(w);
		k0.vy += 9; // launch: ~1.3 s of flight, far longer than the arm window
		const dir = k0.lateral > 0 ? -1 : 1; // toward the far wall
		let k = k0;
		while (k.air < 20) k = tick(w, t, 0, A);
		// Press and hold Drift while still airborne, stick near centre (Drift +
		// steer this late in a flight would be an air trick, features.ts).
		while (k.air > 0) {
			k = tick(w, t, 20 * dir, A | D);
			expect(k.drift).toBe(0);
			expect(k.trick).toBe(0);
		}
		for (let i = 0; i < 3 && k.drift === 0; i++)
			k = tick(w, t, 80 * dir, A | D);
		expect(k.drift).toBe(dir);
	});

	test("Drift chatter and a brake tap keep the drift; the real release pays the boost", () => {
		const { w, t } = cruising(12);
		let k = kart(w);
		// Hop + steer toward the far wall, then counter-steer gently while charging.
		const dir = k.lateral > 0 ? -1 : 1;
		const counter = -127 * dir;
		k = tick(w, t, 100 * dir, A | D);
		expect(k.drift).toBe(dir);
		while (k.driftLevel < 1) {
			k = tick(w, t, counter, A | D);
			expect(k.drift).toBe(dir);
		}
		// Two-tick release (key chatter), then re-press: same drift, no boost yet.
		const charge = k.driftCharge;
		k = tick(w, t, counter, A);
		k = tick(w, t, counter, A);
		k = tick(w, t, counter, A | D);
		expect(k.drift).toBe(dir);
		expect(k.driftCharge).toBeGreaterThan(charge);
		expect(k.boost).toBe(0);
		// A three-tick brake tap doesn't cancel it.
		for (let i = 0; i < 3; i++) k = tick(w, t, counter, D | Button.Brake);
		expect(k.drift).toBe(dir);
		// Real release: boost within the coyote delay.
		const level = k.driftLevel as 1 | 2 | 3;
		for (let i = 0; i < 3; i++) k = tick(w, t, 0, A);
		expect(k.drift).toBe(0);
		expect(k.boost).toBe(DRIFT_BOOST_TICKS[level] - 1);
	});
});

describe("drift arc", () => {
	test("steering shapes the arc: counter-steer still turns in, steering in turns tightest", () => {
		const turned = (steer: number): number => {
			const { w, t } = cruising(12);
			let k = kart(w);
			const dir = k.lateral > 0 ? -1 : 1;
			const yaw0 = k.yaw;
			k = tick(w, t, 100 * dir, A | D);
			for (let i = 0; i < 40; i++) {
				k = tick(w, t, steer * dir, A | D);
				expect(k.drift).toBe(dir);
			}
			// Heading change toward the drift (positive yaw is to the left).
			const d = Math.atan2(Math.sin(yaw0 - k.yaw), Math.cos(yaw0 - k.yaw));
			return d * dir;
		};
		const wide = turned(-127);
		const neutral = turned(0);
		const tight = turned(127);
		expect(wide).toBeGreaterThan(0.1);
		expect(neutral).toBeGreaterThan(wide * 1.3);
		expect(tight).toBeGreaterThan(neutral * 1.2);
	});
});

describe("start boost", () => {
	test("tiers by how long Accel is held at GO", () => {
		const t = generateTrack(11);
		// held ticks at GO -> expected boost / stall
		const cases: [number, number, boolean][] = [
			[0, 0, false],
			[4, START_GOOD_BOOST_TICKS, false],
			[18, START_PERFECT_BOOST_TICKS, false],
			[33, START_GOOD_BOOST_TICKS, false],
			[48, 0, false],
			[80, 0, true],
		];
		for (const [held, boost, stall] of cases) {
			const w = createWorld(t, 1);
			while (w.phase === "countdown") {
				const left = COUNTDOWN_TICKS - (w.tick + 1 - w.phaseTick);
				tick(w, t, 0, left < held ? A : 0);
			}
			const k = kart(w);
			expect([held, k.boost]).toEqual([held, boost]);
			expect([held, k.stall > 0]).toEqual([held, stall]);
		}
	});
});

describe("kart contact", () => {
	test("the pack can't shove an idle kart up to speed", () => {
		for (const seed of [1, 4, 8]) {
			const t = generateTrack(seed);
			const w = createWorld(t, MAX_KARTS);
			const idle = 0; // pole: the whole grid comes through behind it
			const inputs: Input[] = [];
			let hits = 0;
			let top = 0;
			while (w.tick < COUNTDOWN_TICKS + 5 * TICK_RATE) {
				for (let i = 0; i < MAX_KARTS; i++)
					inputs[i] = i === idle ? NEUTRAL_INPUT : botInput(w, t, i, 0.8);
				stepWorld(w, t, inputs);
				const k = kart(w);
				if (k.bump > 0) hits++;
				top = Math.max(top, Math.hypot(k.vx, k.vz));
				expect(k.boost).toBe(0);
			}
			expect(hits).toBeGreaterThan(0);
			expect(top).toBeLessThan(6);
		}
	});
});

describe("parked on a hill", () => {
	test("an idle kart holds still and is never reset; driving the wrong way is", () => {
		const S = emptyTrackSample();
		for (const seed of [1, 2, 6]) {
			const t = generateTrack(seed);
			let s = 0;
			let grade = 0;
			for (let q = 0; q < t.length; q += 2) {
				sampleTrack(t, q, S);
				if (Math.abs(S.ty) > grade) [s, grade] = [q, Math.abs(S.ty)];
			}
			expect(grade).toBeGreaterThan(0.15);
			const w = createWorld(t, 1);
			w.phase = "racing";
			w.phaseTick = w.tick;
			const k = kart(w);
			sampleTrack(t, s, S);
			Object.assign(k, {
				x: S.x + S.rx * 3,
				y: S.y + S.ry * 3,
				z: S.z + S.rz * 3,
				yaw: Math.atan2(S.tx, S.tz) + Math.PI,
				s,
				lateral: 3,
				upX: S.nx,
				upY: S.ny,
				upZ: S.nz,
			});
			const [x0, z0] = [k.x, k.z];
			for (let i = 0; i < 20 * TICK_RATE; i++) {
				tick(w, t, 0, 0);
				expect(k.grace).toBe(0);
			}
			expect(Math.hypot(k.x - x0, k.z - z0)).toBeLessThan(0.05);
			let reset = false;
			for (let i = 0; i < 4 * TICK_RATE && !reset; i++)
				reset = tick(w, t, 0, A).grace > 0;
			expect(reset).toBe(true);
		}
	});
});
