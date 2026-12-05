import { expect, test } from "bun:test";
import * as THREE from "three/webgpu";
import {
	BOB,
	buildBody,
	FRONT_W,
	gatedCopy,
	LEAN_MAX,
	PITCH_AIR,
	PITCH_BOOST,
	REAR_W,
	STEER_MAX,
	WHEELS,
} from "../src/client/render/kartgeo.ts";

/** Tread blocks / knobs reach this far out (unit wheel). */
const TREAD_R = 1.06;
/** Hub caps: radius and how far past the tyre they stick out (unit wheel). */
const HUB_R = 0.3;
const HUB_W = 1.12;
/**
 * Axles (kart space, on the wheel axes) run into the hubs on purpose and
 * their ends stay hidden inside the tyres when the body leans: skip them.
 */
const AXLE_R = 0.05;
/** Gap a part may sit closer than (rounding; nobody sees 4 mm). */
const SLACK = 0.004;

/**
 * Whether `p` could get inside any wheel in some pose. A pose rotates by at
 * most LEAN_MAX + the biggest pitch and lifts by BOB, so a point moves less
 * than |p| * angle + BOB; every steer angle of a wheel stays inside the
 * sphere around its centre. Points farther out can't clip: skip them (speed
 * only, the result is the same).
 */
function reach(p: THREE.Vector3): boolean {
	const move =
		p.length() *
			(LEAN_MAX + Math.max(Math.abs(PITCH_BOOST), Math.abs(PITCH_AIR))) +
		BOB +
		SLACK;
	return WHEELS.some(([wx, wy, wz, rad, front]) => {
		const w = front ? FRONT_W : REAR_W;
		const r = Math.hypot(rad * TREAD_R, (w * HUB_W) / 2);
		return Math.hypot(p.x - wx, p.y - wy, p.z - wz) < r + move;
	});
}

/**
 * Worst depth (m) any surface of `body` (driver and helmet included) reaches
 * inside any wheel's volume, over every combination of the pose extremes.
 * Surfaces are sampled on a grid, not just at vertices, so a big panel whose
 * corners clear a tyre still counts if its face cuts through.
 */
function worstClip(body: number): { depth: number; where: string } {
	const geo = buildBody();
	const pts: THREE.Vector3[] = [];
	for (let driver = 0; driver < 3; driver++) {
		const g = gatedCopy(geo, [body, 0, 0, driver], 0);
		const p = g.getAttribute("position");
		const a = new THREE.Vector3();
		const b = new THREE.Vector3();
		const c = new THREE.Vector3();
		const N = 8;
		for (let t = 0; t + 2 < p.count; t += 3) {
			a.fromBufferAttribute(p, t);
			b.fromBufferAttribute(p, t + 1);
			c.fromBufferAttribute(p, t + 2);
			for (let i = 0; i <= N; i++)
				for (let j = 0; i + j <= N; j++) {
					const u = i / N;
					const v = j / N;
					const pt = new THREE.Vector3()
						.addScaledVector(a, 1 - u - v)
						.addScaledVector(b, u)
						.addScaledVector(c, v);
					const axle = WHEELS.some(
						([, wy, wz]) => Math.hypot(pt.y - wy, pt.z - wz) < AXLE_R,
					);
					if (!axle && reach(pt)) pts.push(pt);
				}
		}
	}
	let depth = 0;
	let where = "";
	const pose = new THREE.Matrix4();
	const r = new THREE.Matrix4();
	const toWheel = new THREE.Matrix4();
	const q = new THREE.Vector3();
	for (const lean of [-LEAN_MAX, 0, LEAN_MAX])
		for (const pitch of [PITCH_BOOST, 0, PITCH_AIR])
			for (const bob of [-BOB, BOB]) {
				pose
					.makeTranslation(0, bob, 0)
					.multiply(r.makeRotationZ(lean))
					.multiply(r.makeRotationX(pitch));
				for (const [wx, wy, wz, rad, front] of WHEELS)
					for (const steer of front ? [-STEER_MAX, 0, STEER_MAX] : [0]) {
						const w = front ? FRONT_W : REAR_W;
						toWheel
							.makeTranslation(wx, wy, wz)
							.multiply(r.makeRotationY(steer))
							.invert()
							.multiply(pose);
						for (const p of pts) {
							q.copy(p).applyMatrix4(toWheel);
							const radial = Math.hypot(q.y, q.z);
							const ax = Math.abs(q.x);
							const tyre = Math.min(rad * TREAD_R - radial, w / 2 - ax);
							const hub = Math.min(rad * HUB_R - radial, (w * HUB_W) / 2 - ax);
							const d = Math.max(tyre, hub);
							if (d > depth) {
								depth = d;
								where = `wheel ${wx},${wz} steer ${steer} lean ${lean} pitch ${pitch} at ${p
									.toArray()
									.map((n) => n.toFixed(2))
									.join(",")}`;
							}
						}
					}
			}
	return { depth, where };
}

test("no kart body cuts into its wheels in any pose", () => {
	const clips = [0, 1, 2, 3].map((body) => {
		const { depth, where } = worstClip(body);
		return depth > SLACK ? `${(depth * 100).toFixed(1)} cm, ${where}` : "";
	});
	expect(clips).toEqual(["", "", "", ""]);
});
