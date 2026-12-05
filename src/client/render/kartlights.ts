// Kart lights at night, kept apart from the kart meshes (karts.ts and
// kartgeo.ts belong to the kart visuals): small emissive headlamps and tail
// lamps placed from each KartView pose, a soft headlight cone decal on the
// road ahead, and a red tail-light trail behind each tail lamp: a ribbon
// through where that lamp actually was over the last moment (a long
// exposure), so it bends through turns, swings out in drifts and stretches
// with speed; it runs longer and hotter when someone is in that kart's
// slipstream (rules.draft). No real lights: emissive boxes, additive decals
// and ribbons, and bloom.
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
/** Tail-light trail: how far back in time it reaches (s), ×1.8 drafted. */
const TRAIL_TIME = 0.055;
/** Trail ribbon points (head at the lamp) and its half width at the lamp, m. */
const TRAIL_SEG = 10;
const TRAIL_W = 0.05;
/** Lamp positions remembered per trail (enough for the drafted length). */
const TRAIL_HIST = 24;
/** A lamp jump longer than this (m) is a reset / new race: start afresh. */
const TRAIL_JUMP = 4;
const TRAILS = MAX_KARTS * 2;
/** Vertices per trail: two crossed strips of TRAIL_SEG + 1 point pairs. */
const TRAIL_VERTS = 4 * (TRAIL_SEG + 1);

/** One ribbon mesh for every tail-light trail (vertices rewritten per frame). */
function trailMesh(material: THREE.Material) {
	const pos = new THREE.BufferAttribute(
		new Float32Array(TRAILS * TRAIL_VERTS * 3),
		3,
	);
	const lcol = new THREE.BufferAttribute(
		new Float32Array(TRAILS * TRAIL_VERTS * 4),
		4,
	);
	pos.setUsage(THREE.DynamicDrawUsage);
	lcol.setUsage(THREE.DynamicDrawUsage);
	const idx: number[] = [];
	for (let t = 0; t < TRAILS; t++)
		for (let strip = 0; strip < 2; strip++) {
			const b = t * TRAIL_VERTS + strip * 2 * (TRAIL_SEG + 1);
			for (let k = 0; k < TRAIL_SEG; k++) {
				const a = b + k * 2;
				idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
			}
		}
	const geo = new THREE.BufferGeometry();
	geo.setAttribute("position", pos);
	geo.setAttribute("lcol", lcol);
	geo.setIndex(idx);
	const mesh = new THREE.Mesh(geo, material);
	mesh.name = "kart-trails";
	mesh.frustumCulled = false;
	mesh.castShadow = false;
	mesh.receiveShadow = false;
	mesh.renderOrder = 9;
	return { mesh, pos, lcol };
}

export interface KartLights {
	group: THREE.Group;
	/**
	 * Draw lights for `karts` at night level `level` (0 hides everything).
	 * `drafted[i]`: some kart is in kart i's slipstream right now.
	 * `frameOf`: the drawn body of each kart; lamps then sit on that body's
	 * own anchors and follow its drift, spin, lean and bob. Without it they
	 * use fixed offsets on the sim pose.
	 * `time`: seconds (the render's animation clock: it stops when paused).
	 */
	update(
		karts: readonly KartView[],
		level: number,
		drafted: readonly boolean[],
		time: number,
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
	const trails = trailMesh(mats.trail);
	// Per trail: a ring of past lamp positions (x, y, z, time), its head and
	// how many samples it holds.
	const hist = new Float32Array(TRAILS * TRAIL_HIST * 4);
	const histHead = new Int32Array(TRAILS);
	const histLen = new Int32Array(TRAILS);
	const cones = glowInstances(poolCone(), mats.cone, MAX_KARTS, "kart-cones");
	cones.mesh.renderOrder = 8;
	const group = new THREE.Group();
	group.name = "kart-lights";
	group.add(lamps.mesh, trails.mesh, cones.mesh);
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
	const q = new THREE.Vector3();
	const tan = new THREE.Vector3();
	const side = new THREE.Vector3();
	const pts = new Float32Array((TRAIL_SEG + 1) * 3);

	/** Remember where trail `t`'s lamp is now (clears it after a jump). */
	const record = (t: number, at: THREE.Vector3, time: number) => {
		const base = t * TRAIL_HIST;
		if ((histLen[t] as number) > 0) {
			const o = (base + (histHead[t] as number)) * 4;
			const dt = time - (hist[o + 3] as number);
			const jump = Math.hypot(
				at.x - (hist[o] as number),
				at.y - (hist[o + 1] as number),
				at.z - (hist[o + 2] as number),
			);
			if (jump > TRAIL_JUMP || dt < 0) histLen[t] = 0;
			else if (dt < 1 / 500) {
				// Same moment (paused, or two draws a frame): just move it.
				hist.set([at.x, at.y, at.z], o);
				return;
			}
		}
		const h = histLen[t] === 0 ? 0 : ((histHead[t] as number) + 1) % TRAIL_HIST;
		histHead[t] = h;
		histLen[t] = Math.min(TRAIL_HIST, (histLen[t] as number) + 1);
		hist.set([at.x, at.y, at.z, time], (base + h) * 4);
	};

	/** Trail `t`'s lamp position `ago` seconds back into `out` (clamped). */
	const sample = (t: number, ago: number, out: THREE.Vector3) => {
		const base = t * TRAIL_HIST;
		const n = histLen[t] as number;
		let i = histHead[t] as number;
		let o = (base + i) * 4;
		const want = (hist[o + 3] as number) - ago;
		for (let k = 1; k < n; k++) {
			const j = (i - 1 + TRAIL_HIST) % TRAIL_HIST;
			const oj = (base + j) * 4;
			const tj = hist[oj + 3] as number;
			if (tj <= want) {
				const ti = hist[o + 3] as number;
				const f = ti > tj ? (want - tj) / (ti - tj) : 0;
				return out.set(
					(hist[oj] as number) +
						((hist[o] as number) - (hist[oj] as number)) * f,
					(hist[oj + 1] as number) +
						((hist[o + 1] as number) - (hist[oj + 1] as number)) * f,
					(hist[oj + 2] as number) +
						((hist[o + 2] as number) - (hist[oj + 2] as number)) * f,
				);
			}
			i = j;
			o = oj;
		}
		return out.set(
			hist[o] as number,
			hist[o + 1] as number,
			hist[o + 2] as number,
		);
	};

	/**
	 * Write trail `t`: TRAIL_SEG + 1 points back through its history over
	 * `span` seconds, as two crossed strips (flat and upright, so it reads
	 * from any angle) that taper and fade toward the end. `bright` 0 hides it.
	 */
	const writeTrail = (t: number, span: number, bright: number, hot: number) => {
		const pa = trails.pos.array as Float32Array;
		const ca = trails.lcol.array as Float32Array;
		const v0 = t * TRAIL_VERTS;
		for (let s = 0; s <= TRAIL_SEG; s++) {
			sample(t, (span * s) / TRAIL_SEG, q);
			pts.set([q.x, q.y, q.z], s * 3);
		}
		for (let s = 0; s <= TRAIL_SEG; s++) {
			const a = Math.max(0, s - 1);
			const b = Math.min(TRAIL_SEG, s + 1);
			tan.set(
				(pts[a * 3] as number) - (pts[b * 3] as number),
				(pts[a * 3 + 1] as number) - (pts[b * 3 + 1] as number),
				(pts[a * 3 + 2] as number) - (pts[b * 3 + 2] as number),
			);
			if (tan.lengthSq() < 1e-8) tan.copy(z);
			tan.normalize();
			const f = s / TRAIL_SEG;
			const w = TRAIL_W * (1 - 0.7 * f);
			// Fade out along it, softly at the very end.
			const fade = bright * (1 - f) * (1 - f);
			q.set(
				pts[s * 3] as number,
				pts[s * 3 + 1] as number,
				pts[s * 3 + 2] as number,
			);
			side.crossVectors(y, tan);
			if (side.lengthSq() < 1e-8) side.copy(x);
			side.normalize().multiplyScalar(w);
			for (let strip = 0; strip < 2; strip++) {
				const d = strip === 0 ? side : p.copy(y).multiplyScalar(w);
				const v = v0 + strip * 2 * (TRAIL_SEG + 1) + s * 2;
				pa.set(
					[q.x - d.x, q.y - d.y, q.z - d.z, q.x + d.x, q.y + d.y, q.z + d.z],
					v * 3,
				);
				const c = [TAIL_COL.r, TAIL_COL.g * 1.5, TAIL_COL.b, fade * hot];
				ca.set(c, v * 4);
				ca.set(c, (v + 1) * 4);
			}
		}
	};

	/** Hide trail `t` (all its vertices dark) and forget its history. */
	const hideTrail = (t: number) => {
		histLen[t] = 0;
		const ca = trails.lcol.array as Float32Array;
		ca.fill(0, t * TRAIL_VERTS * 4, (t + 1) * TRAIL_VERTS * 4);
	};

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

	const update: KartLights["update"] = (
		karts,
		level,
		drafted,
		time,
		frameOf,
	) => {
		// Lamps glow from dusk on; tail trails only once it is properly dark.
		const on = level > 0.02;
		const streakAmt = Math.max(0, Math.min(1, (level - 0.4) / 0.4));
		group.visible = on;
		if (!on) {
			histLen.fill(0);
			return;
		}
		const la = lamps.lcol.array as Float32Array;
		const ca = cones.lcol.array as Float32Array;
		const n = Math.min(karts.length, MAX_KARTS);
		for (let i = 0; i < MAX_KARTS; i++) {
			const k = karts[i];
			if (i >= n || !k) {
				for (let j = 0; j < 4; j++) lamps.mesh.setMatrixAt(i * 4 + j, hide);
				for (let j = 0; j < 2; j++) hideTrail(i * 2 + j);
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
				// Trail: where this lamp has been, so it follows the real path.
				const t = i * 2 + j;
				record(t, tail, time);
				if (streakAmt <= 0) hideTrail(t);
				else
					writeTrail(
						t,
						TRAIL_TIME * (drafted[i] ? 1.8 : 1) * streakAmt,
						1.6 * level * blink,
						hot,
					);
			}
			m.copy(basis).scale(p.set(CONE_W, 1, CONE_LEN));
			m.setPosition(at(k, [0, 0.08, 1.1], p));
			cones.mesh.setMatrixAt(i, m);
			ca.set(
				// Faint: in a pack a dozen cones add up on the same road.
				[HEAD_COL.r, HEAD_COL.g, HEAD_COL.b * 0.9, 0.3 * level * blink],
				i * 4,
			);
		}
		for (const o of [lamps, cones]) {
			o.mesh.instanceMatrix.needsUpdate = true;
			o.lcol.needsUpdate = true;
		}
		trails.pos.needsUpdate = true;
		trails.lcol.needsUpdate = true;
	};

	return {
		group,
		update,
		prime() {
			group.visible = true;
		},
		dispose() {
			for (const o of [lamps, cones]) {
				o.mesh.geometry.dispose();
				o.mesh.dispose();
			}
			trails.mesh.geometry.dispose();
		},
	};
}
