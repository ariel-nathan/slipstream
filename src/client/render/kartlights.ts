// Kart lights at night, kept apart from the kart meshes (karts.ts and
// kartgeo.ts belong to the kart visuals): small emissive headlamps and tail
// lamps placed from each KartView pose, a soft headlight cone decal on the
// road ahead, and a red tail-light streak behind that stretches with speed
// and glows hot when someone is in that kart's slipstream (rules.draft).
// No real lights: emissive boxes, an additive decal and bloom.
import * as THREE from "three/webgpu";
import { type KartView, MAX_KARTS } from "../../sim/index.ts";
import { type GlowMaterials, glowInstances, poolCone } from "./glowmat.ts";

/** Lamp offsets in the kart frame (right, up, forward), m. */
const HEAD: [number, number, number][] = [
	[-0.42, 0.5, 1.05],
	[0.42, 0.5, 1.05],
];
const TAIL: [number, number, number][] = [
	[-0.46, 0.55, -1.0],
	[0.46, 0.55, -1.0],
];
/** Lamp anchors of one kart's body (kart space, mirrored in x). */
export interface LampAnchors {
	head: readonly [number, number, number];
	tail: readonly [number, number, number];
	/** Lamp box size, 1 = the default box. */
	lamp: number;
}
/** Kart `i`'s body matrix as drawn this frame into `out`, and its lamps. */
export type BodyFrameOf = (i: number, out: THREE.Matrix4) => LampAnchors;
const HEAD_COL = new THREE.Color(1.0, 0.96, 0.85);
const TAIL_COL = new THREE.Color(1.0, 0.12, 0.08);
const CONE_LEN = 15;
const CONE_W = 11;

export interface KartLights {
	group: THREE.Group;
	/**
	 * Draw lights for `karts` at night level `level` (0 hides everything).
	 * `drafted[i]`: some kart is in kart i's slipstream right now.
	 * `frameOf`: the drawn body of each kart; lamps then sit on that body's
	 * own anchors and follow its drift, spin, lean and bob. Without it they
	 * use fixed offsets on the sim pose.
	 */
	update(
		karts: readonly KartView[],
		level: number,
		drafted: readonly boolean[],
		frameOf?: BodyFrameOf,
	): void;
	prime(): void;
	dispose(): void;
}

export function createKartLights(mats: GlowMaterials): KartLights {
	const lamps = glowInstances(
		new THREE.BoxGeometry(0.22, 0.12, 0.08),
		mats.solid,
		MAX_KARTS * 4,
		"kart-lamps",
	);
	const streaks = glowInstances(
		new THREE.BoxGeometry(0.1, 0.06, 1).translate(0, 0, -0.5),
		mats.solid,
		MAX_KARTS * 2,
		"kart-streaks",
	);
	const cones = glowInstances(
		poolCone(0.05, 0.5),
		mats.pool,
		MAX_KARTS,
		"kart-cones",
	);
	cones.mesh.renderOrder = 8;
	const group = new THREE.Group();
	group.name = "kart-lights";
	group.add(lamps.mesh, streaks.mesh, cones.mesh);
	group.visible = false;

	const hide = new THREE.Matrix4().makeScale(0, 0, 0);
	const basis = new THREE.Matrix4();
	const m = new THREE.Matrix4();
	const body = new THREE.Matrix4();
	const sc = new THREE.Vector3();
	const tail = new THREE.Vector3();
	const x = new THREE.Vector3();
	const y = new THREE.Vector3();
	const z = new THREE.Vector3();
	const p = new THREE.Vector3();

	const at = (k: KartView, o: [number, number, number], out: THREE.Vector3) =>
		out
			.set(k.x, k.y, k.z)
			.addScaledVector(x, o[0])
			.addScaledVector(y, o[1])
			.addScaledVector(z, o[2]);

	/** Lamp `o` (mirrored to side `side`) on the drawn body, into `out`. */
	const onBody = (
		o: readonly [number, number, number],
		side: number,
		out: THREE.Vector3,
	) => out.set(o[0] * side, o[1], o[2]).applyMatrix4(body);

	/** A lamp box at `o`: turned and sized with the body when there is one. */
	const lampAt = (
		fx: LampAnchors | undefined,
		size: number,
		o: THREE.Vector3,
	) =>
		fx
			? m.copy(body).scale(sc.setScalar(size)).setPosition(o)
			: m.copy(basis).setPosition(o);

	const update: KartLights["update"] = (karts, level, drafted, frameOf) => {
		// Lamps glow from dusk on; tail streaks only once it is properly dark.
		const on = level > 0.02;
		const streakAmt = Math.max(0, Math.min(1, (level - 0.4) / 0.4));
		group.visible = on;
		if (!on) return;
		const la = lamps.lcol.array as Float32Array;
		const sa = streaks.lcol.array as Float32Array;
		const ca = cones.lcol.array as Float32Array;
		const n = Math.min(karts.length, MAX_KARTS);
		for (let i = 0; i < MAX_KARTS; i++) {
			const k = karts[i];
			if (i >= n || !k) {
				for (let j = 0; j < 4; j++) lamps.mesh.setMatrixAt(i * 4 + j, hide);
				for (let j = 0; j < 2; j++) streaks.mesh.setMatrixAt(i * 2 + j, hide);
				cones.mesh.setMatrixAt(i, hide);
				continue;
			}
			y.set(k.upX, k.upY, k.upZ);
			z.set(Math.sin(k.yaw), 0, Math.cos(k.yaw));
			z.addScaledVector(y, -z.dot(y)).normalize();
			x.crossVectors(y, z);
			basis.makeBasis(x, y, z);
			const blink = k.ghost ? 0.4 : 1;
			const fx = frameOf?.(i, body);
			const size = fx?.lamp ?? 1;
			for (let j = 0; j < 2; j++) {
				const side = j === 0 ? -1 : 1;
				if (fx) onBody(fx.head, side, p);
				else at(k, HEAD[j] as [number, number, number], p);
				lamps.mesh.setMatrixAt(i * 4 + j, lampAt(fx, size, p));
				la.set(
					[HEAD_COL.r, HEAD_COL.g, HEAD_COL.b, 3.5 * level * blink],
					(i * 4 + j) * 4,
				);
				if (fx) onBody(fx.tail, side, tail);
				else at(k, TAIL[j] as [number, number, number], tail);
				lamps.mesh.setMatrixAt(i * 4 + 2 + j, lampAt(fx, size, tail));
				const hot = drafted[i] ? 1.6 : 1;
				la.set(
					[TAIL_COL.r, TAIL_COL.g, TAIL_COL.b, 2.2 * level * hot * blink],
					(i * 4 + 2 + j) * 4,
				);
				// Streak: from the tail lamp, back along the travel heading (not
				// the body, so a spinning kart doesn't swing it round); longer
				// with speed, much longer when drafted.
				const len = Math.min(2.2, k.speed * 0.045) * (drafted[i] ? 1.8 : 1);
				if (len * streakAmt < 0.2) streaks.mesh.setMatrixAt(i * 2 + j, hide);
				else {
					m.copy(basis).scale(p.set(size, size, len * streakAmt));
					m.setPosition(tail);
					streaks.mesh.setMatrixAt(i * 2 + j, m);
				}
				sa.set(
					[TAIL_COL.r, TAIL_COL.g * 1.5, TAIL_COL.b, 1.0 * level * hot],
					(i * 2 + j) * 4,
				);
			}
			m.copy(basis).scale(p.set(CONE_W, 1, CONE_LEN));
			m.setPosition(at(k, [0, 0.08, 1.1], p));
			cones.mesh.setMatrixAt(i, m);
			ca.set(
				// Faint: in a pack a dozen cones add up on the same road.
				[HEAD_COL.r, HEAD_COL.g, HEAD_COL.b * 0.9, 0.2 * level * blink],
				i * 4,
			);
		}
		for (const o of [lamps, streaks, cones]) {
			o.mesh.instanceMatrix.needsUpdate = true;
			o.lcol.needsUpdate = true;
		}
	};

	return {
		group,
		update,
		prime() {
			group.visible = true;
		},
		dispose() {
			for (const o of [lamps, streaks, cones]) {
				o.mesh.geometry.dispose();
				o.mesh.dispose();
			}
		},
	};
}
