import { expect, test } from "bun:test";
import {
	decodeGhost,
	encodeGhost,
	type GhostLap,
	POSE_FLOATS,
	Pose,
} from "../src/client/ghost/codec.ts";

const TAU = Math.PI * 2;

/** A 40 s lap round a hilly 200 m circle, with a 400 m respawn jump halfway. */
function lap(): GhostLap {
	const n = 801;
	const poses = new Float32Array(n * POSE_FLOATS);
	for (let i = 0; i < n; i++) {
		const a = (i / (n - 1)) * TAU;
		const b = i * POSE_FLOATS;
		const jump = i >= 400 && i < 410 ? 400 : 0;
		poses[b + Pose.x] = 1234.5 + Math.cos(a) * 200 + jump;
		poses[b + Pose.y] = 12 + Math.sin(a * 3) * 6;
		poses[b + Pose.z] = -987.25 + Math.sin(a) * 200;
		poses[b + Pose.yaw] = a * 3 - 1; // unwrapped, several turns
		poses[b + Pose.upX] = Math.sin(a) * 0.2;
		poses[b + Pose.upZ] = Math.cos(a) * 0.1;
		poses[b + Pose.upY] = Math.sqrt(
			1 - 0.04 * Math.sin(a) ** 2 - 0.01 * Math.cos(a) ** 2,
		);
		poses[b + Pose.steer] = Math.sin(a * 5);
		poses[b + Pose.drift] = i % 90 < 30 ? -1 : i % 90 < 60 ? 0 : 1;
	}
	return { length: 1198.37, ticks: 2400, splits: [200, 400, 2399], poses };
}

const angleDiff = (a: number, b: number) =>
	Math.abs(((((a - b) % TAU) + TAU + Math.PI) % TAU) - Math.PI);

test("ghost codec round-trips within quantisation and recovers from clamped jumps", () => {
	const src = lap();
	const text = encodeGhost(src);
	const out = decodeGhost(text);
	expect(out).not.toBeNull();
	if (!out) return;
	expect(out.ticks).toBe(src.ticks);
	expect(out.splits).toEqual(src.splits);
	expect(out.length).toBeCloseTo(src.length, 3);
	expect(out.poses.length).toBe(src.poses.length);
	let worst = 0;
	for (let i = 0; i < src.poses.length / POSE_FLOATS; i++) {
		const b = i * POSE_FLOATS;
		const pos = Math.max(
			...[Pose.x, Pose.y, Pose.z].map((o) =>
				Math.abs((out.poses[b + o] as number) - (src.poses[b + o] as number)),
			),
		);
		// The 400 m jump can't fit an i16 delta: it lags, then catches up.
		if (i < 400 || i > 412) worst = Math.max(worst, pos);
		expect(
			angleDiff(
				out.poses[b + Pose.yaw] as number,
				src.poses[b + Pose.yaw] as number,
			),
		).toBeLessThan(1e-4);
		for (const o of [Pose.upX, Pose.upY, Pose.upZ, Pose.steer])
			expect(
				Math.abs((out.poses[b + o] as number) - (src.poses[b + o] as number)),
			).toBeLessThan(0.01);
		expect(out.poses[b + Pose.drift]).toBe(src.poses[b + Pose.drift] as number);
	}
	expect(worst).toBeLessThanOrEqual(0.0051);
	// 12 bytes a sample: a 40 s lap stays near 13 KB of text.
	expect(text.length).toBeLessThan(13_000);
});

test("ghost codec rejects corrupt data", () => {
	const text = encodeGhost(lap());
	expect(decodeGhost(text.slice(0, -8))).toBeNull();
	expect(decodeGhost("not base64!")).toBeNull();
});
