/**
 * Ghost lap format: the local kart's pose sampled every GHOST_STEP ticks,
 * plus the tick it passed each gate (for live splits).
 *
 * Binary, little endian, then base64 (≈13 KB for a 40 s lap at 20 Hz):
 *   u8 version, u8 step, u8 splitCount, u8 codeLength, f32 trackLength,
 *   u32 ticks, u32 sampleCount, u16 split[splitCount], the track code
 *   (codeLength bytes; 0 = a seeded track), f32 x0, f32 y0, f32 z0, then per
 *   sample: i16 dx, dy, dz (cm, delta from the previous decoded position),
 *   u16 yaw, i8 upX, i8 upZ, i8 steer, i8 drift (12 bytes).
 */

/** Ticks between samples (20 Hz); playback interpolates between them. */
export const GHOST_STEP = 3;
/** Floats per decoded sample (see Pose). */
export const POSE_FLOATS = 9;
/** Offsets into a decoded sample. */
export const Pose = {
	x: 0,
	y: 1,
	z: 2,
	yaw: 3,
	upX: 4,
	upY: 5,
	upZ: 6,
	steer: 7,
	drift: 8,
} as const;

export interface GhostLap {
	/** Centreline length of the track it was driven on (spots a changed generator). */
	length: number;
	/** Lap time in ticks. */
	ticks: number;
	/** Track code of a hand-made track (trackcode.ts), null for a seed's. */
	code?: Uint8Array | null;
	/** Ticks from the lap start at which gates 1..n-1 were passed. */
	splits: number[];
	/** One sample every GHOST_STEP ticks from the lap start, POSE_FLOATS each. */
	poses: Float32Array;
}

/** v2: the generator gained ramps and track features, so older laps no longer fit. */
const VERSION = 2;
const HEADER = 16;
const SAMPLE = 12;
const TAU = Math.PI * 2;

const clamp = (v: number, lo: number, hi: number) =>
	Math.min(hi, Math.max(lo, v));

export function encodeGhost(lap: GhostLap): string {
	const n = Math.floor(lap.poses.length / POSE_FLOATS);
	const ns = lap.splits.length;
	const code = lap.code && lap.code.length <= 255 ? lap.code : null;
	const nc = code?.length ?? 0;
	const buf = new ArrayBuffer(HEADER + ns * 2 + nc + 12 + n * SAMPLE);
	const dv = new DataView(buf);
	dv.setUint8(0, VERSION);
	dv.setUint8(1, GHOST_STEP);
	dv.setUint8(2, ns);
	dv.setUint8(3, nc);
	dv.setFloat32(4, lap.length, true);
	dv.setUint32(8, lap.ticks, true);
	dv.setUint32(12, n, true);
	let o = HEADER;
	for (const s of lap.splits) {
		dv.setUint16(o, clamp(Math.round(s), 0, 65535), true);
		o += 2;
	}
	if (code) new Uint8Array(buf, o, nc).set(code);
	o += nc;
	const p = lap.poses;
	const x0 = p[0] ?? 0;
	const y0 = p[1] ?? 0;
	const z0 = p[2] ?? 0;
	dv.setFloat32(o, x0, true);
	dv.setFloat32(o + 4, y0, true);
	dv.setFloat32(o + 8, z0, true);
	o += 12;
	// Deltas are taken from what the decoder will have, so a clamped jump
	// (a respawn) is caught up over the next samples instead of drifting.
	const dec = [
		Math.fround(x0) * 100,
		Math.fround(y0) * 100,
		Math.fround(z0) * 100,
	];
	for (let i = 0; i < n; i++) {
		const b = i * POSE_FLOATS;
		for (let a = 0; a < 3; a++) {
			const d = clamp(
				Math.round((p[b + a] as number) * 100 - (dec[a] as number)),
				-32768,
				32767,
			);
			dec[a] = (dec[a] as number) + d;
			dv.setInt16(o + a * 2, d, true);
		}
		const yaw = ((((p[b + Pose.yaw] as number) % TAU) + TAU) % TAU) / TAU;
		dv.setUint16(o + 6, Math.round(yaw * 65536) & 0xffff, true);
		dv.setInt8(
			o + 8,
			Math.round(clamp(p[b + Pose.upX] as number, -1, 1) * 127),
		);
		dv.setInt8(
			o + 9,
			Math.round(clamp(p[b + Pose.upZ] as number, -1, 1) * 127),
		);
		dv.setInt8(
			o + 10,
			Math.round(clamp(p[b + Pose.steer] as number, -1, 1) * 127),
		);
		dv.setInt8(o + 11, Math.sign(p[b + Pose.drift] as number));
		o += SAMPLE;
	}
	return toBase64(new Uint8Array(buf));
}

/** Null if the data is corrupt or from another format version. */
export function decodeGhost(text: string): GhostLap | null {
	try {
		const bytes = fromBase64(text);
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (bytes.length < HEADER || dv.getUint8(0) !== VERSION) return null;
		if (dv.getUint8(1) !== GHOST_STEP) return null;
		const ns = dv.getUint8(2);
		const nc = dv.getUint8(3);
		const length = dv.getFloat32(4, true);
		const ticks = dv.getUint32(8, true);
		const n = dv.getUint32(12, true);
		if (bytes.length !== HEADER + ns * 2 + nc + 12 + n * SAMPLE) return null;
		let o = HEADER;
		const splits: number[] = [];
		for (let i = 0; i < ns; i++, o += 2) splits.push(dv.getUint16(o, true));
		const code = nc > 0 ? bytes.slice(o, o + nc) : null;
		o += nc;
		const pos = [
			Math.fround(dv.getFloat32(o, true)) * 100,
			Math.fround(dv.getFloat32(o + 4, true)) * 100,
			Math.fround(dv.getFloat32(o + 8, true)) * 100,
		];
		o += 12;
		const poses = new Float32Array(n * POSE_FLOATS);
		for (let i = 0; i < n; i++, o += SAMPLE) {
			const b = i * POSE_FLOATS;
			for (let a = 0; a < 3; a++) {
				pos[a] = (pos[a] as number) + dv.getInt16(o + a * 2, true);
				poses[b + a] = (pos[a] as number) / 100;
			}
			poses[b + Pose.yaw] = (dv.getUint16(o + 6, true) / 65536) * TAU;
			const ux = dv.getInt8(o + 8) / 127;
			const uz = dv.getInt8(o + 9) / 127;
			poses[b + Pose.upX] = ux;
			poses[b + Pose.upY] = Math.sqrt(Math.max(0, 1 - ux * ux - uz * uz));
			poses[b + Pose.upZ] = uz;
			poses[b + Pose.steer] = dv.getInt8(o + 10) / 127;
			poses[b + Pose.drift] = dv.getInt8(o + 11);
		}
		return { length, ticks, code, splits, poses };
	} catch {
		return null;
	}
}

function toBase64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

function fromBase64(text: string): Uint8Array {
	const s = atob(text);
	const out = new Uint8Array(s.length);
	for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
	return out;
}
