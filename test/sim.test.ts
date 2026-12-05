import { describe, expect, test } from "bun:test";
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	createWorld,
	decodeWorld,
	ENVIRONMENTS,
	emptyTrackSample,
	encodeWorld,
	generateTrack,
	type Input,
	Item,
	type KartState,
	LAYOUTS,
	MAX_KARTS,
	NEUTRAL_INPUT,
	sampleTrack,
	stepWorld,
	TICK_RATE,
	type Track,
	trackYaw,
	type World,
} from "../src/sim/index.ts";

const skill = (i: number) => 0.55 + (0.4 * i) / (MAX_KARTS - 1);

function step(world: World, track: Track, inputs: Input[]): void {
	for (let i = 0; i < world.karts.length; i++)
		inputs[i] = botInput(world, track, i, skill(i));
	stepWorld(world, track, inputs);
}

function race(seed: number, maxTicks: number): { world: World; track: Track } {
	const track = generateTrack(seed);
	const world = createWorld(track, MAX_KARTS);
	const inputs: Input[] = [];
	while (world.phase !== "finished" && world.tick < maxTicks)
		step(world, track, inputs);
	return { world, track };
}

describe("determinism", () => {
	test("a full 12-bot race replays bit-identically from scratch", () => {
		for (const seed of [7, 1234]) {
			const a = encodeWorld(race(seed, 20000).world);
			const b = encodeWorld(race(seed, 20000).world);
			expect(a).toEqual(b);
		}
	});

	test("encode -> decode -> continue matches uninterrupted stepping", () => {
		const track = generateTrack(99);
		const live = createWorld(track, MAX_KARTS);
		const inputs: Input[] = [];
		const forkAt = COUNTDOWN_TICKS + 20 * TICK_RATE;
		while (live.tick < forkAt) step(live, track, inputs);
		const restored = decodeWorld(encodeWorld(live));
		expect(encodeWorld(restored)).toEqual(encodeWorld(live));
		const other: Input[] = [];
		for (let t = 0; t < 15 * TICK_RATE; t++) {
			step(live, track, inputs);
			step(restored, track, other);
		}
		expect(encodeWorld(restored)).toEqual(encodeWorld(live));
	});
});

describe("items", () => {
	test("a gust knocks the kart ahead, and a rollback mid-flight replays it exactly", () => {
		const track = generateTrack(7);
		const go: Input = { steer: 0, buttons: Button.Accel };
		const fire: Input = { steer: 0, buttons: Button.Accel | Button.Item };
		const run = (armed: boolean) => {
			const world = createWorld(track, 2);
			while (world.phase === "countdown")
				stepWorld(world, track, [NEUTRAL_INPUT, NEUTRAL_INPUT]);
			// Both on the centreline near the line, kart 1 25 m ahead of kart 0.
			const S = emptyTrackSample();
			for (const [k, s] of [
				[world.karts[0], 20],
				[world.karts[1], 45],
			] as const) {
				if (!k) throw new Error("no kart");
				sampleTrack(track, s, S);
				Object.assign(k, { x: S.x, y: S.y, z: S.z, s, lateral: 0 });
				k.yaw = trackYaw(track, s);
			}
			if (armed) (world.karts[0] as KartState).item = Item.Gust;
			const snaps = new Map<number, Uint8Array>();
			let knockedAt = -1;
			for (let t = 0; t < 90; t++) {
				stepWorld(world, track, [t === 5 ? fire : go, go]);
				snaps.set(t, encodeWorld(world));
				const k1 = world.karts[1] as KartState;
				if (knockedAt < 0 && k1.hit > 0) knockedAt = t;
			}
			return { world, snaps, knockedAt };
		};
		const hit = run(true);
		const clean = run(false);
		const speed = (w: World) =>
			Math.hypot(w.karts[1]?.vx ?? 0, w.karts[1]?.vz ?? 0);
		expect(clean.knockedAt).toBe(-1);
		expect(hit.knockedAt).toBeGreaterThan(5);
		expect(hit.knockedAt).toBeLessThan(5 + TICK_RATE);
		expect(speed(hit.world)).toBeLessThan(speed(clean.world) - 3);
		// Roll back to a tick with the gust in flight and replay the same inputs.
		const from = hit.knockedAt - 3;
		const replay = decodeWorld(hit.snaps.get(from) as Uint8Array);
		expect(replay.things.some((t) => t.kind === Item.Gust)).toBe(true);
		for (let t = from + 1; t < 90; t++) stepWorld(replay, track, [go, go]);
		expect(encodeWorld(replay)).toEqual(encodeWorld(hit.world));
	});
});

describe("robustness", () => {
	test("seeds 1..40: valid closed, non-self-intersecting tracks and every bot finishes", () => {
		const budget = COUNTDOWN_TICKS + 3 * 75 * TICK_RATE;
		for (let seed = 1; seed <= 40; seed++) {
			const track = generateTrack(seed);
			checkTrack(track);
			const { world } = race(seed, budget);
			const unfinished = world.karts
				.filter((k) => k.finishTick < 0)
				.map((k) => k.id);
			if (unfinished.length)
				throw new Error(`seed ${seed}: karts ${unfinished} did not finish`);
			expect(world.phase).toBe("finished");
		}
	}, 120_000);

	test("every environment and layout family generates valid tracks", () => {
		const seen = new Map<string, number>();
		for (let seed = 41; seed <= 200; seed++) {
			const track = generateTrack(seed);
			checkTrack(track);
			const key = `${track.theme.env}/${track.theme.layout}`;
			seen.set(key, (seen.get(key) ?? 0) + 1);
			// Speedways sweep: no corner tighter than a 25 m radius.
			if (track.theme.layout === "speedway") {
				const k = Math.max(...track.curvature.map(Math.abs));
				if (k > 1 / 25) throw new Error(`speedway ${seed}: radius ${1 / k}`);
			}
		}
		for (const env of ENVIRONMENTS)
			for (const layout of LAYOUTS)
				if (!seen.get(`${env}/${layout}`))
					throw new Error(`no ${env}/${layout} track in seeds 41..200`);
	});
});

function checkTrack(t: Track): void {
	const n = t.count;
	expect(t.length).toBeGreaterThan(900);
	expect(t.length).toBeLessThan(1500);
	expect(Math.abs(n * t.spacing - t.length)).toBeLessThan(1e-6);
	expect(t.gates.length).toBe(12);
	expect(t.gates[0]).toBe(0);
	const at = (a: Float64Array, i: number, c: number) => a[i * 3 + c] as number;
	for (let i = 0; i < n; i++) {
		const j = (i + 1) % n;
		// Closed and evenly spaced (chord ~ spacing, including the seam).
		const d = Math.hypot(
			at(t.position, j, 0) - at(t.position, i, 0),
			at(t.position, j, 1) - at(t.position, i, 1),
			at(t.position, j, 2) - at(t.position, i, 2),
		);
		expect(Math.abs(d - t.spacing)).toBeLessThan(0.05);
		const tx = at(t.tangent, i, 0);
		const ty = at(t.tangent, i, 1);
		const tz = at(t.tangent, i, 2);
		const nx = at(t.normal, i, 0);
		const ny = at(t.normal, i, 1);
		const nz = at(t.normal, i, 2);
		const rx = at(t.right, i, 0);
		const ry = at(t.right, i, 1);
		const rz = at(t.right, i, 2);
		expect(Math.abs(Math.hypot(tx, ty, tz) - 1)).toBeLessThan(1e-9);
		expect(Math.abs(Math.hypot(nx, ny, nz) - 1)).toBeLessThan(1e-9);
		expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-9);
		// right = tangent x normal; normal points up (<= 12 deg bank combined with hill/crest slope).
		expect(Math.abs(ty * nz - tz * ny - rx)).toBeLessThan(1e-9);
		expect(Math.abs(tz * nx - tx * nz - ry)).toBeLessThan(1e-9);
		expect(Math.abs(tx * ny - ty * nx - rz)).toBeLessThan(1e-9);
		expect(ny).toBeGreaterThan(0.93);
		const w = t.width[i] as number;
		expect(w).toBeGreaterThanOrEqual(14);
		expect(w).toBeLessThanOrEqual(21);
		expect(Math.abs(at(t.position, i, 1))).toBeLessThan(22);
	}
	// No two 4 m segments cross, and non-neighbouring road edges never overlap.
	const step = 4;
	const m = Math.floor(n / step);
	const px = (k: number) => at(t.position, (k % m) * step, 0);
	const pz = (k: number) => at(t.position, (k % m) * step, 2);
	const cross = (
		ax: number,
		az: number,
		bx: number,
		bz: number,
		cx: number,
		cz: number,
	) => (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
	for (let a = 0; a < m; a++) {
		for (let b = a + 2; b < m; b++) {
			if (a === 0 && b === m - 1) continue;
			const d1 = cross(px(a), pz(a), px(a + 1), pz(a + 1), px(b), pz(b));
			const d2 = cross(
				px(a),
				pz(a),
				px(a + 1),
				pz(a + 1),
				px(b + 1),
				pz(b + 1),
			);
			const d3 = cross(px(b), pz(b), px(b + 1), pz(b + 1), px(a), pz(a));
			const d4 = cross(
				px(b),
				pz(b),
				px(b + 1),
				pz(b + 1),
				px(a + 1),
				pz(a + 1),
			);
			if (d1 * d2 < 0 && d3 * d4 < 0)
				throw new Error(`track ${t.seed} self-intersects`);
			const ring = Math.min(b - a, m - (b - a)) * step * t.spacing;
			if (ring < 70) continue;
			const need =
				((t.width[a * step] as number) + (t.width[b * step] as number)) / 2;
			if (Math.hypot(px(a) - px(b), pz(a) - pz(b)) < need)
				throw new Error(`track ${t.seed} road overlaps itself`);
		}
	}
}

test("laps settings clamp to 1..MAX_LAPS and a truncated snapshot is rejected", () => {
	const track = generateTrack(5);
	expect(createWorld(track, 2, { laps: 0 }).laps).toBe(1);
	expect(createWorld(track, 2, { laps: 99 }).laps).toBe(9);
	const bytes = encodeWorld(createWorld(track, 4));
	expect(() => decodeWorld(bytes.subarray(0, bytes.length - 3))).toThrow();
	const noLaps = bytes.slice();
	noLaps[2] = 0;
	expect(() => decodeWorld(noLaps)).toThrow();
});
