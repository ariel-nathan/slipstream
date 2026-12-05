// Night track lights, placed from the Track's centreline and widths only (no
// terrain or scenery data): lamp posts every LAMP_EVERY m on alternating
// sides with a warm bulb and a soft pool of light on the road, and small
// amber/white edge markers along both road edges. All on the glow
// materials: emissive geometry and additive decals, no real lights.
//
// Hidden in daylight; brightness follows the night level (dusk fades in).

import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import * as THREE from "three/webgpu";
import { emptyTrackSample, sampleTrack, type Track } from "../../sim/index.ts";
import { type GlowMaterials, glowInstances, poolDisc } from "./glowmat.ts";

const LAMP_EVERY = 46;
const MARK_EVERY = 11;
const MAX_LAMPS = 64;
const MAX_MARKS = 400;
const POLE_H = 5.2;
const ARM = 1.7;
const POOL_R = 7;

const BULB = new THREE.Color(1.0, 0.82, 0.55);
const POLE = new THREE.Color(0.08, 0.09, 0.12);
const MARK_A = new THREE.Color(1.0, 0.6, 0.15);
const MARK_B = new THREE.Color(0.85, 0.92, 1.0);

export interface TrackLights {
	group: THREE.Group;
	setTrack(track: Track): void;
	/** Night level 0..1. */
	update(level: number): void;
	prime(): void;
	dispose(): void;
}

function poleGeometry(): THREE.BufferGeometry {
	const pole = new THREE.BoxGeometry(0.18, POLE_H, 0.18);
	pole.translate(0, POLE_H / 2 - 1, 0);
	const arm = new THREE.BoxGeometry(ARM, 0.12, 0.14);
	arm.translate(ARM / 2, POLE_H - 1.05, 0);
	const g = mergeGeometries([
		pole.toNonIndexed(),
		arm.toNonIndexed(),
	]) as THREE.BufferGeometry;
	pole.dispose();
	arm.dispose();
	return g;
}

export function createTrackLights(mats: GlowMaterials): TrackLights {
	const poles = glowInstances(
		poleGeometry(),
		mats.solid,
		MAX_LAMPS,
		"lamp-poles",
	);
	const bulbs = glowInstances(
		new THREE.IcosahedronGeometry(0.3, 0),
		mats.solid,
		MAX_LAMPS,
		"lamp-bulbs",
	);
	const pools = glowInstances(poolDisc(), mats.pool, MAX_LAMPS, "lamp-pools");
	pools.mesh.renderOrder = 8;
	const marks = glowInstances(
		new THREE.BoxGeometry(0.22, 0.12, 0.5),
		mats.solid,
		MAX_MARKS,
		"edge-marks",
	);
	const group = new THREE.Group();
	group.name = "track-lights";
	group.add(poles.mesh, bulbs.mesh, pools.mesh, marks.mesh);
	group.visible = false;

	const S = emptyTrackSample();
	const m = new THREE.Matrix4();
	const q = new THREE.Quaternion();
	const up = new THREE.Vector3(0, 1, 0);
	const one = new THREE.Vector3(1, 1, 1);
	const pos = new THREE.Vector3();
	let lamps = 0;
	let markCount = 0;
	let shown = -1;

	const paint = (level: number) => {
		const bl = bulbs.lcol.array as Float32Array;
		const pl = pools.lcol.array as Float32Array;
		const po = poles.lcol.array as Float32Array;
		for (let i = 0; i < lamps; i++) {
			bl.set([BULB.r, BULB.g, BULB.b, 4 * level], i * 4);
			pl.set([BULB.r, BULB.g * 0.95, BULB.b * 0.85, 0.42 * level], i * 4);
			po.set([POLE.r, POLE.g, POLE.b, 0], i * 4);
		}
		const ma = marks.lcol.array as Float32Array;
		for (let i = 0; i < markCount; i++) {
			const c = i % 2 === 0 ? MARK_A : MARK_B;
			ma.set([c.r, c.g, c.b, 1.2 * level], i * 4);
		}
		for (const a of [bulbs.lcol, pools.lcol, poles.lcol, marks.lcol])
			a.needsUpdate = true;
	};

	return {
		group,
		setTrack(track) {
			const L = track.length;
			lamps = Math.min(MAX_LAMPS, Math.floor(L / LAMP_EVERY));
			for (let i = 0; i < lamps; i++) {
				const s = (i + 0.5) * (L / lamps);
				sampleTrack(track, s, S);
				const side = i % 2 === 0 ? 1 : -1;
				const lat = side * (S.width / 2 + 1.3);
				pos.set(S.x + S.rx * lat, S.y + S.ry * lat, S.z + S.rz * lat);
				// The arm points across the road (pole's local +X toward the centre).
				const ang = Math.atan2(-S.rz * side, -S.rx * side);
				q.setFromAxisAngle(up, -ang);
				poles.mesh.setMatrixAt(i, m.compose(pos, q, one));
				const ax = -S.rx * side * ARM;
				const az = -S.rz * side * ARM;
				bulbs.mesh.setMatrixAt(
					i,
					m.makeTranslation(pos.x + ax, pos.y + POLE_H - 1.3, pos.z + az),
				);
				const lp = lat - side * (ARM + 1.2);
				pools.mesh.setMatrixAt(
					i,
					m
						.makeScale(POOL_R, 1, POOL_R)
						.setPosition(
							S.x + S.rx * lp + S.nx * 0.06,
							S.y + S.ry * lp + S.ny * 0.06,
							S.z + S.rz * lp + S.nz * 0.06,
						),
				);
			}
			markCount = 0;
			const n = Math.min(MAX_MARKS / 2, Math.floor(L / MARK_EVERY));
			for (let i = 0; i < n; i++) {
				sampleTrack(track, (i * L) / n, S);
				const yaw = Math.atan2(S.tx, S.tz);
				q.setFromAxisAngle(up, yaw);
				for (const side of [-1, 1]) {
					const lat = side * (S.width / 2 - 0.25);
					pos.set(
						S.x + S.rx * lat + S.nx * 0.07,
						S.y + S.ry * lat + S.ny * 0.07,
						S.z + S.rz * lat + S.nz * 0.07,
					);
					marks.mesh.setMatrixAt(markCount++, m.compose(pos, q, one));
				}
			}
			const hide = new THREE.Matrix4().makeScale(0, 0, 0);
			for (const [mesh, used] of [
				[poles.mesh, lamps],
				[bulbs.mesh, lamps],
				[pools.mesh, lamps],
				[marks.mesh, markCount],
			] as const) {
				for (let i = used; i < mesh.count; i++) mesh.setMatrixAt(i, hide);
				mesh.instanceMatrix.needsUpdate = true;
			}
			shown = -1;
		},
		update(level) {
			const on = level > 0.02;
			group.visible = on;
			if (!on) return;
			if (Math.abs(level - shown) < 0.01) return;
			shown = level;
			paint(level);
		},
		prime() {
			group.visible = true;
			paint(1);
			shown = -1;
		},
		dispose() {
			for (const o of [poles, bulbs, pools, marks]) {
				o.mesh.geometry.dispose();
				o.mesh.dispose();
			}
		},
	};
}
