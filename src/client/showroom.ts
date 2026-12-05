/**
 * The garage turntable: one parked kart on the current track's grid, spun in
 * place, and a fixed product-shot camera that frames it inside the part of
 * the screen the garage panel leaves free. Render-only (no sim involved).
 */
import type { KartView, Track } from "../sim/index.ts";
import type { CameraShot } from "./render/index.ts";

const FOV = 30;
/** Radius (m) the camera keeps in frame: the kart sweeps this as it turns. */
const RADIUS = 1.8;
/** Camera elevation (rad) and its heading relative to the road. */
const ELEVATION = 0.3;
const HEADING = 2.35;

/** Where on the track the kart is parked: a little behind the start line. */
function parkIndex(t: Track): number {
	const s = (t.gates[0] ?? 0) - 14;
	return ((Math.round(s / t.spacing) % t.count) + t.count) % t.count;
}

/** Write the parked kart (turned by `spin` rad) into `out`. */
export function showroomKart(t: Track, spin: number, out: KartView): KartView {
	const i = parkIndex(t);
	const tx = t.tangent[i * 3] as number;
	const tz = t.tangent[i * 3 + 2] as number;
	out.id = 0;
	out.x = t.position[i * 3] as number;
	out.y = t.position[i * 3 + 1] as number;
	out.z = t.position[i * 3 + 2] as number;
	out.upX = t.normal[i * 3] as number;
	out.upY = t.normal[i * 3 + 1] as number;
	out.upZ = t.normal[i * 3 + 2] as number;
	out.yaw = Math.atan2(tx, tz) + spin;
	out.speed = 0;
	out.steer = 0;
	out.drift = 0;
	out.driftLevel = 0;
	out.boosting = false;
	out.air = false;
	out.bump = 0;
	out.ghost = false;
	out.knock = 0;
	return out;
}

/** Free screen area (CSS px) to centre the kart in. */
export interface FreeRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Camera that shows `k` centred in `free` on a `vw` x `vh` viewport. */
export function showroomShot(
	t: Track,
	k: KartView,
	free: FreeRect,
	vw: number,
	vh: number,
): CameraShot {
	const i = parkIndex(t);
	const heading =
		Math.atan2(t.tangent[i * 3] as number, t.tangent[i * 3 + 2] as number) +
		HEADING;
	const tanV = Math.tan((FOV * Math.PI) / 360);
	const tanH = tanV * (vw / Math.max(1, vh));
	const fw = Math.max(0.2, free.w / vw);
	const fh = Math.max(0.2, free.h / vh);
	const dist = Math.min(
		14,
		Math.max(3.2, RADIUS / (tanV * fh), RADIUS / (tanH * fw)),
	);
	// Camera basis: forward (towards the kart), right, up.
	const ce = Math.cos(ELEVATION);
	const fx = -Math.sin(heading) * ce;
	const fy = -Math.sin(ELEVATION);
	const fz = -Math.cos(heading) * ce;
	const rl = Math.hypot(fz, fx) || 1;
	const rx = -fz / rl;
	const rz = fx / rl;
	const ux = -fy * rz;
	const uy = rz * fx - rx * fz;
	const uz = fy * rx;
	const cx = k.x;
	const cy = k.y + 0.55;
	const cz = k.z;
	// NDC of the free area's centre; aim so the kart lands there.
	const nx = ((free.x + free.w / 2) / vw) * 2 - 1;
	const ny = 1 - ((free.y + free.h / 2) / vh) * 2;
	const ax = nx * tanH * dist;
	const ay = ny * tanV * dist;
	const lx = cx - rx * ax - ux * ay;
	const ly = cy - uy * ay;
	const lz = cz - rz * ax - uz * ay;
	return {
		x: lx - fx * dist,
		y: ly - fy * dist,
		z: lz - fz * dist,
		lx,
		ly,
		lz,
		fov: FOV,
	};
}
