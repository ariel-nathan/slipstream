// The ghost kart: the player's best lap replayed as a pale, see-through kart
// with the regular ink outline. Purely visual (never touches the sim).
//
// Two draw calls on one merged kart mesh (body + wheels, no shadows):
//   1. a depth-only pass, so only the ghost's front surface is shaded (no
//      inner parts showing through) and the outline post pass sees its
//      silhouette and draws the ink line;
//   2. a translucent toon shell, tinted icy blue.
// It fades out when it overlaps the followed kart or nears the camera, and
// drops the outline first so it never clutters the view.
import { dot, Fn, texture, uniform, uv, vec3, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";
import { DEFAULT_LOOKS } from "../../net/looks.ts";
import type { KartView } from "../../sim/index.ts";
import {
	bodyLook,
	buildBody,
	buildWheel,
	gatedCopy,
	WHEELS,
	wheelLook,
} from "./kartgeo.ts";
import { damp } from "./rng.ts";

/** A replayed pose. `opacity` (0..1) lets the shell fade it in and out. */
export interface GhostView {
	x: number;
	y: number;
	z: number;
	yaw: number;
	upX: number;
	upY: number;
	upZ: number;
	steer: number;
	drift: number;
	speed: number;
	opacity: number;
}

export interface GhostRig {
	group: THREE.Group;
	/** `focus`: the followed kart; `eye`: the camera position (already updated). */
	update(
		ghost: GhostView | null,
		focus: KartView | undefined,
		eye: THREE.Vector3,
		dt: number,
	): void;
	/** Make both passes drawable so the pipeline warm-up compiles them. */
	prime(): void;
	dispose(): void;
}

/** Shell opacity when nothing is near it. */
const OPACITY = 0.5;
/** Below this share of full visibility the outline (depth pass) goes. */
const OUTLINE_MIN = 0.55;

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
	const out = new THREE.BufferGeometry();
	for (const [name, size] of [
		["position", 3],
		["normal", 3],
		["uv", 2],
	] as const) {
		const arrays = parts.map((p) => p.getAttribute(name).array as Float32Array);
		const data = new Float32Array(arrays.reduce((n, a) => n + a.length, 0));
		let o = 0;
		for (const a of arrays) {
			data.set(a, o);
			o += a.length;
		}
		out.setAttribute(name, new THREE.Float32BufferAttribute(data, size));
	}
	for (const p of parts) p.dispose();
	out.computeBoundingSphere();
	return out;
}

/** Only the parts of the classic kart (no number), as a plain geometry. */
function gated(
	geo: THREE.BufferGeometry,
	look: readonly number[],
): THREE.BufferGeometry {
	const out = gatedCopy(geo, look, 0);
	geo.dispose();
	return out;
}

function buildGhostGeometry(): THREE.BufferGeometry {
	const m = new THREE.Matrix4();
	const s = new THREE.Matrix4();
	const looks = { ...DEFAULT_LOOKS, decal: 0, number: 0 };
	const wheel = gated(buildWheel(), wheelLook(looks));
	const wheels = WHEELS.map(([x, y, z, r, front]) =>
		wheel
			.clone()
			.applyMatrix4(
				m
					.makeTranslation(x, y, z)
					.multiply(s.makeScale(front ? 0.24 : 0.3, r, r)),
			),
	);
	wheel.dispose();
	return merge([gated(buildBody(), bodyLook(looks)), ...wheels]);
}

const smooth = (a: number, b: number, v: number) => {
	const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
	return t * t * (3 - 2 * t);
};

const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _r = new THREE.Matrix4();

export function createGhost(
	palette: THREE.Texture,
	ramp: THREE.Texture,
): GhostRig {
	const geo = buildGhostGeometry();

	const depth = new THREE.MeshBasicNodeMaterial({
		colorWrite: false,
		transparent: true,
		depthWrite: true,
		fog: false,
	});
	depth.name = "ghost-depth";
	// Pushed back a hair so the shell always passes the depth test.
	depth.polygonOffset = true;
	depth.polygonOffsetFactor = 1;
	depth.polygonOffsetUnits = 1;

	const uOpacity = uniform(0);
	const shell = new THREE.MeshToonNodeMaterial({
		gradientMap: ramp,
		transparent: true,
		depthWrite: false,
	});
	shell.name = "ghost";
	// Keep the palette's light and dark (visor, tyres) as an icy monochrome,
	// with a faint glow of its own so it reads on dark asphalt too.
	const ice = Fn(() => {
		const lum = dot(texture(palette, uv()).rgb, vec3(0.3, 0.59, 0.11));
		return vec3(0.42, 0.8, 1).mul(lum.mul(0.45).add(0.75));
	})();
	shell.colorNode = vec4(ice, 1);
	shell.emissiveNode = ice.mul(0.12);
	shell.opacityNode = uOpacity;

	const depthMesh = new THREE.Mesh(geo, depth);
	const shellMesh = new THREE.Mesh(geo, shell);
	depthMesh.name = "ghost-depth";
	shellMesh.name = "ghost";
	// After the opaque world and the particles (9, 10); depth first.
	depthMesh.renderOrder = 20;
	shellMesh.renderOrder = 21;
	for (const m of [depthMesh, shellMesh]) {
		m.castShadow = false;
		m.receiveShadow = false;
	}
	const group = new THREE.Group();
	group.name = "ghost";
	group.matrixAutoUpdate = false;
	group.visible = false;
	group.add(depthMesh, shellMesh);

	/** Smoothed pose details, as on the real karts. */
	let lean = 0;
	let driftYaw = 0;
	/** Appear/disappear ease (0..1). */
	let shown = 0;
	let outline = false;
	const last = new THREE.Vector3(Number.POSITIVE_INFINITY, 0, 0);

	return {
		group,
		update(g, focus, eye, dt) {
			if (!g) {
				shown = 0;
				group.visible = false;
				last.x = Number.POSITIVE_INFINITY;
				return;
			}
			// A jump (a new lap starting at the line): no smoothing across it.
			if (Math.hypot(g.x - last.x, g.z - last.z) > 20) {
				lean = 0;
				driftYaw = -g.drift * 0.38;
				shown = 0;
			}
			last.set(g.x, g.y, g.z);
			shown += (1 - shown) * damp(6, dt);
			lean += (g.steer * 0.09 * Math.min(1, g.speed / 12) - lean) * damp(8, dt);
			driftYaw += (-g.drift * 0.38 - driftYaw) * damp(6, dt);

			const dFocus = focus
				? Math.hypot(g.x - focus.x, g.y - focus.y, g.z - focus.z)
				: Number.POSITIVE_INFINITY;
			const dEye = Math.hypot(g.x - eye.x, g.y - eye.y, g.z - eye.z);
			const clear = smooth(1.8, 6, dFocus) * smooth(2.5, 6, dEye);
			const vis = clear * g.opacity * shown;
			uOpacity.value = OPACITY * vis;
			// Outline on/off with a little hysteresis so it doesn't flicker.
			outline = outline ? vis > OUTLINE_MIN - 0.05 : vis > OUTLINE_MIN;
			depthMesh.visible = outline;
			group.visible = vis > 0.01;
			if (!group.visible) return;

			_y.set(g.upX, g.upY, g.upZ).normalize();
			_z.set(Math.sin(g.yaw), 0, Math.cos(g.yaw));
			_z.addScaledVector(_y, -_z.dot(_y)).normalize();
			_x.crossVectors(_y, _z);
			const m = group.matrix;
			m.makeBasis(_x, _y, _z).setPosition(g.x, g.y, g.z);
			m.multiply(_r.makeRotationY(driftYaw));
			m.multiply(_r.makeRotationZ(lean));
			group.matrixWorldNeedsUpdate = true;
		},
		prime() {
			group.visible = true;
			depthMesh.visible = true;
			uOpacity.value = 0;
			last.x = Number.POSITIVE_INFINITY;
		},
		dispose() {
			geo.dispose();
			depth.dispose();
			shell.dispose();
		},
	};
}
