// Road ribbon (procedural asphalt, kerbs, start line, grid boxes in one shader),
// edge barriers, start gantry and bridge pillars. Follows width, banking
// (via normal/right) and elevation of the Track generically. On a track with
// open edges (skyway) the barriers stand only where the sim has rails, and
// the road glows (Look.road.neon) instead of standing on pillars.
import {
	abs,
	attribute,
	color,
	cos,
	Fn,
	float,
	floor,
	fract,
	hash,
	max,
	mix,
	mod,
	mx_noise_float,
	round,
	smoothstep,
	step,
	uniform,
	uv,
	vec2,
	vec3,
	vec4,
} from "three/tsl";
import * as THREE from "three/webgpu";
import {
	type AlleyProjection,
	edgeOpen,
	Feature,
	inAlleySpan,
	openEdges,
	projectAlley,
	trackFeatures,
} from "../../sim/index.ts";
import { mod as wrap } from "../../sim/math.ts";
import { GeoBuilder } from "./geom.ts";
import type { Look } from "./looks.ts";
import { CelMaterial } from "./materials.ts";
import type { ColorName } from "./palette.ts";
import type { TrackInfo } from "./trackinfo.ts";

export interface RoadMaterial {
	material: THREE.MeshToonNodeMaterial;
	setTrack(length: number, start: number): void;
	/** Asphalt and kerb colours of an environment. */
	setLook(road: Look["road"]): void;
}

export function createRoadMaterial(): RoadMaterial {
	const uLen = uniform(1000);
	const uStart = uniform(0);
	const uAsphalt = uniform(new THREE.Color(0x5d6274));
	const uKerb = uniform(new THREE.Color(0xe8403b));
	const uKerbWhite = uniform(new THREE.Color(0xf7f4ee));
	const uNeon = uniform(0);
	const m = new CelMaterial();
	m.name = "road";
	m.colorNode = Fn(() => {
		const lat = uv().x;
		const s = uv().y;
		const rd = attribute("road", "vec2");
		const hw = rd.x;
		const kw = rd.y;
		const al = abs(lat);
		// Asphalt with soft mottling and fine grit.
		const n1 = mx_noise_float(vec3(lat.mul(0.35), s.mul(0.12), 0.5));
		const n2 = mx_noise_float(vec3(lat.mul(2.5), s.mul(2.5), 2.5));
		const grit = hash(floor(vec2(lat, s).mul(9)).dot(vec2(1, 113)));
		const asphalt = uAsphalt
			.mul(n1.mul(0.06).add(n2.mul(0.035)).add(1))
			.mul(step(0.965, grit).mul(0.05).add(1))
			.toVar();
		// Faint darker racing groove in the middle of each half.
		asphalt.mulAssign(
			float(1).sub(
				smoothstep(hw.mul(0.45), 0, abs(al.sub(hw.mul(0.32)))).mul(0.06),
			),
		);
		const paint = color(0xf3f0e8);
		// Centre dashes.
		// Stripe periods are stretched a hair so a whole number fits the lap
		// (no stub dash / kerb block at the s = 0 seam).
		const dashP = uLen.div(round(uLen.div(9)));
		const dash = step(al, 0.13).mul(step(fract(s.div(dashP)), 0.45));
		asphalt.assign(mix(asphalt, paint, dash.mul(0.75)));
		// Solid edge lines inboard of the kerbs.
		const edgeLat = hw.sub(kw).sub(0.35);
		const edgeLine = step(abs(al.sub(edgeLat)), 0.1);
		asphalt.assign(mix(asphalt, paint, edgeLine.mul(0.85)));

		// Start/finish checker and grid boxes (s wraps at the track length).
		const ds = mod(s.sub(uStart).add(uLen.mul(1.5)), uLen).sub(uLen.mul(0.5));
		const chk = mod(floor(lat.div(0.9)).add(floor(s.div(0.9))), 2);
		const onLine = step(abs(ds.add(0.9)), 0.9).mul(step(al, hw.sub(kw)));
		const lineCol = mix(color(0x23232d), paint, chk);
		asphalt.assign(mix(asphalt, lineCol, onLine));
		const back = ds.negate().sub(6);
		const slot = floor(back.div(5));
		const inGrid = step(0, back).mul(step(slot, 11));
		const side = mod(slot, 2).mul(2).sub(1);
		const cx = side.mul(hw.mul(0.3));
		const fr = fract(back.div(5)).mul(5);
		const dx = abs(lat.sub(cx));
		const bracket = max(
			step(fr, 0.22).mul(step(dx, 1.25)),
			step(fr, 1.6).mul(step(abs(dx.sub(1.2)), 0.1)),
		);
		asphalt.assign(mix(asphalt, paint, bracket.mul(inGrid).mul(0.9)));

		// Kerbs: red/white blocks, wider in corners (kw comes from curvature).
		const inKerb = step(hw.sub(kw), al);
		const blocks = step(0.5, fract(s.div(uLen.div(round(uLen.div(2.6))))));
		const kerbCol = mix(uKerb, uKerbWhite, blocks);
		// A thin dark seam where kerb meets asphalt and a soft 3D bevel.
		const kt = al.sub(hw.sub(kw)).div(max(kw, 0.01));
		const bevel = smoothstep(0, 0.25, kt).mul(0.25).add(0.75);
		const seam = step(abs(al.sub(hw.sub(kw))), 0.05);
		const kerb = mix(kerbCol.mul(bevel), color(0x2a2833), seam);
		return vec4(mix(asphalt, kerb, inKerb), 1);
	})();
	// Neon road (skyway): a slow spectrum along the lap, soft glowing edges
	// and a faint wash across the deck. Emissive, so it blooms; every term
	// is a smooth falloff (no hard-edged light). Zero elsewhere.
	m.emissiveNode = Fn(() => {
		const lat = uv().x;
		const s = uv().y;
		const hw = attribute("road", "vec2").x;
		const al = abs(lat);
		const ph = s.div(uLen.div(round(uLen.div(420)))).mul(Math.PI * 2);
		const hue = vec3(cos(ph), cos(ph.sub(2.094)), cos(ph.add(2.094)))
			.mul(0.5)
			.add(0.5);
		const edge = smoothstep(2.2, 0, abs(al.sub(hw.sub(0.6))));
		// Continuous along the lap: gating it every few metres drew bands across
		// the whole deck that read as seams between road pieces.
		const lanes = smoothstep(
			0.5,
			0,
			abs(fract(lat.div(hw.mul(0.5)).add(0.5)).sub(0.5)),
		);
		const glow = edge.mul(edge).mul(1.6).add(lanes.mul(0.12)).add(0.1);
		return hue.mul(glow).mul(uNeon);
	})();
	return {
		material: m,
		setTrack(length, start) {
			uLen.value = length;
			uStart.value = start;
		},
		setLook(road) {
			uAsphalt.value.setHex(road.asphalt);
			uKerb.value.setHex(road.kerb);
			uKerbWhite.value.setHex(road.kerbWhite);
			uNeon.value = road.neon ?? 0;
		},
	};
}

export interface TrackMeshes {
	group: THREE.Group;
	dispose(): void;
}

const v = () => new THREE.Vector3();

/** The barrier opens this far (m) past a tram's sides at a crossing. */
export const TRAM_GAP_PAD = 1.2;

/** Builds the track meshes in steps (see buildTerrain). */
export function* buildTrackMeshes(
	info: TrackInfo,
	road: RoadMaterial,
	world: THREE.Material,
	heightAt: (x: number, z: number) => number,
): Generator<void, TrackMeshes, void> {
	const t = info.track;
	/** Open edges (skyway): rails only where the sim has them, no ground. */
	const edges = openEdges(t);
	const floating = edges !== null;
	const n = t.count;
	const step = Math.max(1, Math.round(1 / t.spacing));
	const sections: number[] = [];
	for (let i = 0; i < n; i += step) sections.push(i);
	const S = sections.length;

	// Kerb width per sample from curvature (wider in corners).
	const kerbW = (i: number) => {
		const c = Math.abs(info.curvature[i] as number);
		return Math.min(1.7, 0.55 + c * 45);
	};

	// ---- Road ribbon: 5 columns across, duplicated seam at s = length.
	const COLS = 5;
	const rows = S + 1;
	const pos = new Float32Array(rows * COLS * 3);
	const nrm = new Float32Array(rows * COLS * 3);
	const uvs = new Float32Array(rows * COLS * 2);
	const rdA = new Float32Array(rows * COLS * 2);
	for (let r = 0; r < rows; r++) {
		const i = sections[r % S] as number;
		const s = r === S ? t.length : i * t.spacing;
		const hw = info.halfWidth(i);
		const kw = kerbW(i);
		const px = info.px(i);
		const py = info.py(i);
		const pz = info.pz(i);
		for (let c = 0; c < COLS; c++) {
			const lat = (c / (COLS - 1) - 0.5) * 2 * hw;
			const k = r * COLS + c;
			pos[k * 3] = px + (t.right[i * 3] as number) * lat;
			pos[k * 3 + 1] = py + (t.right[i * 3 + 1] as number) * lat + 0.01;
			pos[k * 3 + 2] = pz + (t.right[i * 3 + 2] as number) * lat;
			nrm[k * 3] = t.normal[i * 3] as number;
			nrm[k * 3 + 1] = t.normal[i * 3 + 1] as number;
			nrm[k * 3 + 2] = t.normal[i * 3 + 2] as number;
			uvs[k * 2] = lat;
			uvs[k * 2 + 1] = s;
			rdA[k * 2] = hw;
			rdA[k * 2 + 1] = kw;
		}
	}
	const idx: number[] = [];
	for (let r = 0; r < S; r++) {
		for (let c = 0; c < COLS - 1; c++) {
			const a = r * COLS + c;
			const b = a + 1;
			const cc = a + COLS;
			const d = cc + 1;
			// Winding so the face normal agrees with the track normal (+right x +tangent).
			idx.push(a, cc, b, b, cc, d);
		}
	}
	const roadGeo = new THREE.BufferGeometry();
	roadGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
	roadGeo.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
	roadGeo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
	roadGeo.setAttribute("road", new THREE.BufferAttribute(rdA, 2));
	roadGeo.setIndex(idx);
	roadGeo.computeBoundingSphere();
	// Determine winding: check the first triangle's normal against the track normal.
	{
		const a = v().fromArray(pos, 0);
		const b = v().fromArray(pos, 3);
		const c = v().fromArray(pos, COLS * 3);
		const fn = b.sub(a).cross(c.sub(a));
		const tn = v().fromArray(nrm, 0);
		if (fn.dot(tn) > 0) {
			// (a, b, c) is front-facing; flip our (a, cc, b) order.
			for (let k = 0; k < idx.length; k += 3) {
				const tmp = idx[k + 1] as number;
				idx[k + 1] = idx[k + 2] as number;
				idx[k + 2] = tmp;
			}
			roadGeo.setIndex(idx);
		}
	}
	const roadMesh = new THREE.Mesh(roadGeo, road.material);
	roadMesh.receiveShadow = true;
	roadMesh.name = "road";

	yield;
	// ---- Barriers along both edges + a skirt down into the terrain.
	const gb = new GeoBuilder();
	const H = 0.75;
	const T = 0.32;
	const P = (i: number, lat: number, up: number, out: THREE.Vector3) =>
		out.set(
			info.px(i) +
				(t.right[i * 3] as number) * lat +
				(t.normal[i * 3] as number) * up,
			info.py(i) +
				(t.right[i * 3 + 1] as number) * lat +
				(t.normal[i * 3 + 1] as number) * up,
			info.pz(i) +
				(t.right[i * 3 + 2] as number) * lat +
				(t.normal[i * 3 + 2] as number) * up,
		);
	const a0 = v();
	const a1 = v();
	const a2 = v();
	const a3 = v();
	const a4 = v();
	const b0 = v();
	const b1 = v();
	const b2 = v();
	const b3 = v();
	const b4 = v();
	const Rv = v();
	const Nv = v();
	const inward = v();
	const bStep = Math.max(1, Math.round(2.0 / t.spacing));
	// Last segment closes the loop exactly (no overlap with the first one,
	// which z-fought at the seam whenever count was not a multiple of bStep).
	const next = (r: number) => (r + bStep >= n ? 0 : r + bStep);
	const blockP = t.length / (2 * Math.max(1, Math.round(t.length / 5.2)));
	// Tram crossings: the barrier opens for the rails (citymesh.ts posts).
	const trams = trackFeatures(t).filter((f) => f.kind === Feature.Tram);
	const tramGap = (sMid: number) =>
		trams.some((f) => {
			const d = Math.abs(
				wrap(sMid - f.s - f.len / 2 + t.length / 2, t.length) - t.length / 2,
			);
			return d < f.len / 2 + TRAM_GAP_PAD;
		});
	// City alley: no barrier where its tarmac joins the main road (its mouths).
	const alley = info.alley;
	const ap: AlleyProjection = { u: 0, lateral: 0, height: 0, beyond: false };
	const alleyMouth = (sMid: number, side: number, i: number, j: number) => {
		if (!alley || side !== alley.side) return false;
		if (!inAlleySpan(alley, sMid, t.length, 4)) return false;
		const lat = ((info.halfWidth(i) + info.halfWidth(j)) / 2 + T / 2) * side;
		const x = (info.px(i) + info.px(j)) / 2 + (t.right[i * 3] as number) * lat;
		const y = (info.py(i) + info.py(j)) / 2;
		const z =
			(info.pz(i) + info.pz(j)) / 2 + (t.right[i * 3 + 2] as number) * lat;
		projectAlley(alley, x, y, z, ap);
		return !ap.beyond && Math.abs(ap.lateral) < alley.width / 2;
	};
	for (let r = 0; r < n; r += bStep) {
		const i = r;
		const j = next(r);
		const sMid = (r + Math.min(bStep, n - r) * 0.5) * t.spacing;
		const block = Math.floor(sMid / blockP) % 2;
		const corner = Math.abs(info.curvature[i] as number) > 0.012;
		// Straights: blue/white blocks. Corners: yellow/blue, so the barrier
		// never reads as a second red/white kerb.
		const face: ColorName = block
			? corner
				? "yellow"
				: "white"
			: "barrierBlue";
		for (const side of [-1, 1]) {
			if (edges && edgeOpen(edges, t, sMid, side)) continue;
			if (alleyMouth(sMid, side, i, j) || tramGap(sMid)) continue;
			const hi = info.halfWidth(i) * side;
			const hj = info.halfWidth(j) * side;
			const ti = T * side;
			P(i, hi, -0.2, a0);
			P(i, hi, H, a1);
			P(i, hi + ti, H, a2);
			P(i, hi + ti, -0.25, a3);
			P(j, hj, -0.2, b0);
			P(j, hj, H, b1);
			P(j, hj + ti, H, b2);
			P(j, hj + ti, -0.25, b3);
			// Skirt: out and down so the terrain blend never shows a gap.
			P(i, hi + side * 3.2, -2.2, a4);
			P(j, hj + side * 3.2, -2.2, b4);
			Rv.fromArray(t.right, i * 3).multiplyScalar(side);
			Nv.fromArray(t.normal, i * 3);
			gb.quadFacing(a0, b0, b1, a1, face, inward.copy(Rv).negate());
			gb.quadFacing(a1, b1, b2, a2, "offWhite", Nv);
			gb.quadFacing(a2, b2, b3, a3, face, Rv);
			// Not over the canal (the bridge's own walls go down to the water).
			if (
				!floating &&
				info.canalEdge(a4.x, a4.z) > 0.5 &&
				info.canalEdge(b4.x, b4.z) > 0.5
			)
				gb.quadFacing(a3, b3, b4, a4, "grassDark", inward.copy(Rv).add(Nv));
		}
	}

	yield;
	// ---- Start gantry over gates[0].
	const s0 = t.gates[0] ?? 0;
	const g0 = Math.round(s0 / t.spacing) % n;
	{
		const T3 = v().fromArray(t.tangent, g0 * 3);
		const N3 = v().fromArray(t.normal, g0 * 3);
		const L3 = v()
			.fromArray(t.right, g0 * 3)
			.negate();
		const basis = new THREE.Matrix4().makeBasis(L3, N3, T3);
		basis.setPosition(info.px(g0), info.py(g0), info.pz(g0));
		const hw = info.halfWidth(g0);
		const local = new THREE.Matrix4();
		const put = (
			geo: THREE.BufferGeometry,
			x: number,
			y: number,
			z: number,
			col: ColorName,
			flat = true,
		) => {
			local.makeTranslation(x, y, z);
			gb.add(geo, local.premultiply(basis), col, { flat });
		};
		const pillarX = hw + 1.0;
		for (const sx of [-1, 1]) {
			put(new THREE.BoxGeometry(0.7, 7, 0.7), sx * pillarX, 3.5, 0, "offWhite");
			put(
				new THREE.BoxGeometry(1.2, 0.5, 1.2),
				sx * pillarX,
				0.25,
				0,
				"darkMetal",
			);
			put(new THREE.BoxGeometry(0.8, 0.25, 0.8), sx * pillarX, 7.1, 0, "red");
		}
		// The beam ends are buried in the pillars (never coplanar with a pillar
		// face) and the checker banner fills only the clear span between them.
		put(new THREE.BoxGeometry(pillarX * 2, 1.5, 0.5), 0, 6.2, 0, "darkMetal");
		const span = (pillarX - 0.35) * 2 - 0.04;
		const cells = Math.max(8, Math.round(span / 1.0));
		const cw = span / cells;
		for (let k = 0; k < cells; k++) {
			for (let row = 0; row < 2; row++) {
				const col: ColorName = (k + row) % 2 ? "white" : "tyre";
				const x = -span / 2 + cw * (k + 0.5);
				const y = 5.82 + row * 0.75;
				put(new THREE.BoxGeometry(cw, 0.75, 0.08), x, y, -0.3, col);
				put(new THREE.BoxGeometry(cw, 0.75, 0.08), x, y, 0.3, col);
			}
		}
		// Start lamps under the beam.
		for (let k = 0; k < 5; k++) {
			put(
				new THREE.SphereGeometry(0.22, 10, 8),
				(k - 2) * 0.8,
				5.2,
				-0.32,
				k < 4 ? "red" : "yellow",
				false,
			);
		}
	}

	yield;
	// ---- Pillars under elevated road.
	const pStep = Math.max(1, Math.round(16 / t.spacing));
	for (let i = floating ? n : 0; i < n; i += pStep) {
		const x = info.px(i);
		const z = info.pz(i);
		const y = info.py(i);
		const ground = heightAt(x, z);
		const gap = y - ground;
		if (gap < 2.2) continue;
		// Canal bridges stand on their own arches.
		if (info.canalEdge(x, z) < info.halfWidth(i) + 3) continue;
		for (const side of [-0.55, 0.55]) {
			const lat = info.halfWidth(i) * side;
			const px = x + (t.right[i * 3] as number) * lat;
			const pz = z + (t.right[i * 3 + 2] as number) * lat;
			const g = heightAt(px, pz) - 0.5;
			const top = y + (t.right[i * 3 + 1] as number) * lat - 0.3;
			const h = top - g;
			if (h < 1) continue;
			const m = new THREE.Matrix4().makeTranslation(px, g + h / 2, pz);
			gb.add(new THREE.CylinderGeometry(0.7, 0.9, h, 8), m, "offWhite");
		}
		// Cross beam under the deck.
		const T3 = v().fromArray(t.tangent, i * 3);
		const N3 = v().fromArray(t.normal, i * 3);
		const L3 = v()
			.fromArray(t.right, i * 3)
			.negate();
		const m = new THREE.Matrix4().makeBasis(L3, N3, T3);
		m.setPosition(x - N3.x * 0.6, y - N3.y * 0.6, z - N3.z * 0.6);
		gb.add(
			new THREE.BoxGeometry(info.halfWidth(i) * 2 + 0.6, 1.0, 1.2),
			m,
			"offWhite",
		);
	}
	// Road underside so bridges are not see-through from below.
	for (let r = 0; r < n; r += bStep) {
		const i = r;
		const j = next(r);
		const gi = info.py(i) - heightAt(info.px(i), info.pz(i));
		if (gi < 1.5) continue;
		const hi = info.halfWidth(i);
		const hj = info.halfWidth(j);
		P(i, -hi, -0.25, a0);
		P(i, hi, -0.25, a1);
		P(j, hj, -0.25, b1);
		P(j, -hj, -0.25, b0);
		gb.quadFacing(
			a0,
			b0,
			b1,
			a1,
			"darkMetal",
			Nv.fromArray(t.normal, i * 3).negate(),
		);
	}

	yield;
	const propGeo = gb.build();
	const props = new THREE.Mesh(propGeo, world);
	props.castShadow = true;
	props.receiveShadow = true;
	props.name = "track-props";

	const group = new THREE.Group();
	group.name = "track";
	group.add(roadMesh, props);
	return {
		group,
		dispose() {
			roadGeo.dispose();
			propGeo.dispose();
		},
	};
}
