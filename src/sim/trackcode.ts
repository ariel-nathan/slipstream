/**
 * Track codes: a hand-made (or remixed) track as a few dozen bytes, shared as
 * base64url (`?c=<code>`). Integers only, so every machine decodes the same
 * spec and builds the same Track through the shared float path (trackspec.ts).
 *
 * Layout (bit-packed, most significant bit first), version 1:
 *
 *   header   version u3, env u2, layout u2, flags u4 (bit 0: night, reserved
 *            for time of day; bit 1: env + 4, bit 2: layout + 4, so the
 *            environments and layouts past the first four (skyway, city;
 *            ribbon, streets) fit without changing older codes; bit 3:
 *            per-corner banking follows the points, set only when some
 *            corner's bank is not 0, so every older code is unchanged),
 *            hillSeed u32, hills u4 (amplitude x hills/10), crests u2
 *            (0 auto, 1 none, 2 one, 3 two), start u1 + u12 (lap fraction of
 *            the start line x 4096; absent = the calmest stretch),
 *            points u5 (count - 1; 4..32 are valid)
 *   points   x i11, z i11 (0.5 m grid, +-512 m), pick u5 (corner roominess:
 *            0 tight .. 31 roomy), elevation i5 (0.75 m steps), width i3
 *            (0.5 m steps)                                    35 bits each
 *   banking  only with flag bit 3: bank i4 per point, in point order
 *            (banking gain 1 + bank / 4 on the generated banking, see
 *            SpecPoint.bank)
 *   features u1 present; if set u5 count, then per feature kind u4, s u12
 *            (lap fraction x 4096), lateral i4, param u4. Kinds 1-4 and 6
 *            are feature pins (featureToPin: 1 pad, 2 mud, 3 oil, 4 sweeper
 *            gate, 6 bollard of radius 0.6 + 0.2 x param m); kind 5 is a ramp (lip at s as a fraction of the planar
 *            loop from the line, run-up 8 + param m, rise 0.5 + 0.25 x
 *            (lateral + 8) m). Absent = ramps and features are placed
 *            automatically from hillSeed (the default); present = exactly
 *            these (crests stay with the crests field).
 *   padding  zero bits to a byte boundary
 *   crc      CRC-8 (poly 0x07) of every byte before it
 *
 * 16 points come to about 80 bytes, 107 characters.
 */
import type { Environment, Layout } from "./types.ts";

export const SPEC_VERSION = 1;
export const SPEC_MIN_POINTS = 4;
export const SPEC_MAX_POINTS = 32;
/** Coordinates are stored on this grid (m)... */
export const SPEC_GRID = 0.5;
/** ...within +-SPEC_EXTENT m of the origin. */
export const SPEC_EXTENT = 511.5;
/** Fillet pick levels: pick / SPEC_PICK_MAX is the 0..1 corner roominess. */
export const SPEC_PICK_MAX = 31;
/** Elevation offset step (m) and range of the stored integer. */
export const SPEC_ELEV_STEP = 0.75;
export const SPEC_ELEV_MIN = -16;
export const SPEC_ELEV_MAX = 15;
/** Width offset step (m) and range of the stored integer. */
export const SPEC_WIDTH_STEP = 0.5;
export const SPEC_WIDTH_MIN = -4;
export const SPEC_WIDTH_MAX = 3;
/**
 * Banking knob per corner (stored integer range): the generated banking
 * (proportional to curvature) times 1 + bank x SPEC_BANK_STEP, so 0 is as
 * generated, -4 flat and below that the road leans out of the corner.
 */
export const SPEC_BANK_MIN = -8;
export const SPEC_BANK_MAX = 7;
export const SPEC_BANK_STEP = 0.25;
/** Hills knob: amplitude factor hills / 10; 10 is the environment's usual. */
export const SPEC_HILLS_MAX = 15;
export const SPEC_HILLS_DEFAULT = 10;
/** Start line and feature positions: lap fraction x SPEC_FRACTION. */
export const SPEC_FRACTION = 4096;
export const SPEC_MAX_FEATURES = 31;
/** Longest valid code in bytes (32 points and 31 features). */
export const SPEC_MAX_BYTES = 256;

/** Code order (index = env u2 + 4 x flag bit 1); never reorder. */
const ENVS: readonly Environment[] = [
	"meadow",
	"canyon",
	"alpine",
	"coast",
	"skyway",
	"city",
];
/** Code order (index = layout u2 + 4 x flag bit 2); never reorder. */
const LAYOUTS: readonly Layout[] = [
	"classic",
	"speedway",
	"technical",
	"ribbon",
	"streets",
];
const FLAG_NIGHT = 1;
const FLAG_ENV_HIGH = 2;
const FLAG_LAYOUT_HIGH = 4;
const FLAG_BANK = 8;

/** 0 auto (as generated: one or two), 1 none, 2 one, 3 two. */
export type CrestMode = 0 | 1 | 2 | 3;

/** One polygon corner of the loop, in metres (x, z) and stored steps. */
export interface SpecPoint {
	x: number;
	z: number;
	/** 0..SPEC_PICK_MAX: how roomy the corner's fillet is (0 = tightest). */
	pick: number;
	/** Elevation offset in SPEC_ELEV_STEP steps (cosine-blended between corners). */
	elev: number;
	/** Road width offset in SPEC_WIDTH_STEP steps. */
	width: number;
	/**
	 * Banking gain step, SPEC_BANK_MIN..SPEC_BANK_MAX (cosine-blended between
	 * corners like the elevation). Absent or 0: banked as generated.
	 */
	bank?: number;
}

/**
 * A placed track feature, as the features system's FeaturePin stores it
 * (kind 1 boost pad, 2 mud, 3 oil, 4 sweeper gate), or a ramp (kind 5,
 * SPEC_RAMP), quantized for the code. Crests come with the hills.
 */
export interface SpecFeature {
	/** FeaturePin.kind, or SPEC_RAMP (0..15). */
	kind: number;
	/** Lap position: fraction of the lap x SPEC_FRACTION (0..4095). */
	s: number;
	/** -8..7: metres across the road from the centreline (mud: only the sign counts). */
	lateral: number;
	/** 0..15: mud length 14 + 2 x param m, gate phase param x 15 ticks, bollard radius 0.6 + 0.2 x param m, tram phase param x SPEC_TRAM_STEP ticks, else 0. */
	param: number;
}

/** The features system's pin (FeaturePin in its types): metres and ticks. */
export interface FeaturePinLike {
	kind: number;
	/** Metres along the track from the start line. */
	s: number;
	/** Metres across the road. */
	lat: number;
	/** Mud length (m), gate phase (ticks), else 0. */
	param: number;
}

const MUD = 2;
const GATE = 4;
const BOLLARD = 6;
const TRAM = 7;
/** A tram's phase step (ticks): its cycle (features.ts TRAM_PERIOD) is 16 of them. */
export const SPEC_TRAM_STEP = 66;
/** SpecFeature.kind of a ramp (not a feature pin: it shapes the road). */
export const SPEC_RAMP = 5;
/** Feature pin kinds a code may carry (Feature.Pad .. Feature.Sweeper, Bollard, Tram). */
export const SPEC_PIN_KINDS: readonly number[] = [1, 2, 3, 4, BOLLARD, TRAM];

/** A ramp feature's run-up and rise (m). */
export function rampSize(f: SpecFeature): { run: number; rise: number } {
	return { run: 8 + f.param, rise: 0.5 + 0.25 * (f.lateral + 8) };
}

/** A ramp with its lip at lap fraction `at` (planar, from the line). */
export function rampFeature(
	at: number,
	run: number,
	rise: number,
): SpecFeature {
	return {
		kind: SPEC_RAMP,
		s: Math.round((((at % 1) + 1) % 1) * SPEC_FRACTION) % SPEC_FRACTION,
		lateral: Math.max(-8, Math.min(7, Math.round((rise - 0.5) / 0.25) - 8)),
		param: Math.max(0, Math.min(15, Math.round(run - 8))),
	};
}

/** A code's feature as a pin on a track `length` m long (and back, quantized). */
export function featureToPin(f: SpecFeature, length: number): FeaturePinLike {
	return {
		kind: f.kind,
		s: (f.s / SPEC_FRACTION) * length,
		lat: f.lateral,
		param:
			f.kind === MUD
				? 14 + 2 * f.param
				: f.kind === GATE
					? f.param * 15
					: f.kind === BOLLARD
						? 0.6 + 0.2 * f.param
						: f.kind === TRAM
							? f.param * SPEC_TRAM_STEP
							: 0,
	};
}

export function pinToFeature(p: FeaturePinLike, length: number): SpecFeature {
	const frac = (((p.s / length) % 1) + 1) % 1;
	return {
		kind: Math.max(0, Math.min(15, Math.round(p.kind))),
		s: Math.round(frac * SPEC_FRACTION) % SPEC_FRACTION,
		lateral: Math.max(-8, Math.min(7, Math.round(p.lat))),
		param: Math.max(
			0,
			Math.min(
				15,
				p.kind === MUD
					? Math.round((p.param - 14) / 2)
					: p.kind === GATE
						? Math.round(p.param / 15) % 16
						: p.kind === BOLLARD
							? Math.round((p.param - 0.6) / 0.2)
							: p.kind === TRAM
								? Math.round(p.param / SPEC_TRAM_STEP) % 16
								: 0,
			),
		),
	};
}

export interface TrackSpec {
	env: Environment;
	layout: Layout;
	/** Time-of-day flag (reserved: the renderer may show the track at night). */
	night: boolean;
	/** Seeds the rolling hills, crests, width wobble, palette and name. */
	hillSeed: number;
	/** 0..SPEC_HILLS_MAX; SPEC_HILLS_DEFAULT = the environment's usual hills. */
	hills: number;
	crests: CrestMode;
	/** Start line as a lap fraction x SPEC_FRACTION, null = the calmest stretch. */
	start: number | null;
	points: SpecPoint[];
	/** Explicit features, or null to place them automatically (default). */
	features: SpecFeature[] | null;
}

// ---------------------------------------------------------------- bits

class BitWriter {
	private bytes: number[] = [];
	private acc = 0;
	private n = 0;
	put(v: number, bits: number): void {
		for (let b = bits - 1; b >= 0; b--) {
			this.acc = (this.acc << 1) | (Math.floor(v / 2 ** b) & 1);
			if (++this.n === 8) {
				this.bytes.push(this.acc);
				this.acc = 0;
				this.n = 0;
			}
		}
	}
	signed(v: number, bits: number): void {
		this.put(v < 0 ? v + 2 ** bits : v, bits);
	}
	done(): Uint8Array {
		if (this.n > 0) this.put(0, 8 - this.n);
		const out = new Uint8Array(this.bytes.length + 1);
		out.set(this.bytes);
		out[this.bytes.length] = crc8(out.subarray(0, this.bytes.length));
		return out;
	}
}

class BitReader {
	private pos = 0;
	constructor(
		private readonly bytes: Uint8Array,
		private readonly bits: number,
	) {}
	get(bits: number): number {
		if (this.pos + bits > this.bits) throw new Error("short code");
		let v = 0;
		for (let i = 0; i < bits; i++) {
			const p = this.pos++;
			v = v * 2 + (((this.bytes[p >> 3] as number) >> (7 - (p & 7))) & 1);
		}
		return v;
	}
	signed(bits: number): number {
		const v = this.get(bits);
		return v >= 2 ** (bits - 1) ? v - 2 ** bits : v;
	}
	/** Bits left before the CRC byte. */
	get left(): number {
		return this.bits - this.pos;
	}
}

/** CRC-8, polynomial 0x07, initial value 0. */
export function crc8(data: Uint8Array): number {
	let c = 0;
	for (const byte of data) {
		c ^= byte;
		for (let k = 0; k < 8; k++)
			c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : c << 1;
	}
	return c & 0xff;
}

/** 32-bit FNV-1a of some bytes. */
export function fnv1a(data: Uint8Array): number {
	let h = 0x811c9dc5;
	for (const byte of data) h = Math.imul(h ^ byte, 0x01000193);
	return h >>> 0;
}

/** Track.seed of a custom track: bit 30 set, so it never meets a generated seed. */
export function customSeed(code: Uint8Array): number {
	return (0x40000000 | (fnv1a(code) & 0x3fffffff)) >>> 0;
}

export function isCustomSeed(seed: number): boolean {
	return seed >>> 30 === 1;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

/**
 * A short, stable name for a track code (leaderboards, caches): `c:` and
 * the 64-bit FNV-1a of its bytes as 11 base64url characters. Codes are
 * canonical (decodeSpec), so equal tracks always get equal keys. Null for
 * a code that doesn't decode.
 */
export function codeKey(code: Uint8Array): string | null {
	if (!decodeSpec(code)) return null;
	let h = FNV64_OFFSET;
	for (const byte of code) h = ((h ^ BigInt(byte)) * FNV64_PRIME) & MASK64;
	const out = new Uint8Array(8);
	for (let i = 7; i >= 0; i--) {
		out[i] = Number(h & 0xffn);
		h >>= 8n;
	}
	return `c:${toBase64Url(out)}`;
}

/** The track part of a leaderboard key: `c:<hash>` for a code, else `s:<seed>`. */
export function trackKey(seed: number, code?: Uint8Array | null): string {
	return (code && codeKey(code)) || `s:${seed >>> 0}`;
}

// ---------------------------------------------------------------- spec

const clampInt = (v: number, lo: number, hi: number) =>
	Math.max(lo, Math.min(hi, Math.round(Number.isFinite(v) ? v : 0)));

/**
 * The spec as it survives a round trip: every number on its grid and in
 * range, too many points or features dropped. Track building always starts
 * from this, so an edited spec and its decoded code build the same track.
 */
export function quantizeSpec(spec: TrackSpec): TrackSpec {
	const grid = (v: number) =>
		clampInt(v / SPEC_GRID, -SPEC_EXTENT / SPEC_GRID, SPEC_EXTENT / SPEC_GRID) *
		SPEC_GRID;
	return {
		env: ENVS.includes(spec.env) ? spec.env : "meadow",
		layout: LAYOUTS.includes(spec.layout) ? spec.layout : "classic",
		night: spec.night === true,
		hillSeed: Number.isFinite(spec.hillSeed) ? spec.hillSeed >>> 0 : 0,
		hills: clampInt(spec.hills, 0, SPEC_HILLS_MAX),
		crests: clampInt(spec.crests, 0, 3) as CrestMode,
		start:
			spec.start === null ? null : clampInt(spec.start, 0, SPEC_FRACTION - 1),
		points: spec.points.slice(0, SPEC_MAX_POINTS).map((p) => {
			const bank = clampInt(p.bank ?? 0, SPEC_BANK_MIN, SPEC_BANK_MAX);
			return {
				x: grid(p.x),
				z: grid(p.z),
				pick: clampInt(p.pick, 0, SPEC_PICK_MAX),
				elev: clampInt(p.elev, SPEC_ELEV_MIN, SPEC_ELEV_MAX),
				width: clampInt(p.width, SPEC_WIDTH_MIN, SPEC_WIDTH_MAX),
				// Only a banked corner carries the field (older specs compare equal).
				...(bank !== 0 ? { bank } : {}),
			};
		}),
		features:
			spec.features === null
				? null
				: spec.features.slice(0, SPEC_MAX_FEATURES).map((f) => ({
						kind: clampInt(f.kind, 0, 15),
						s: clampInt(f.s, 0, SPEC_FRACTION - 1),
						lateral: clampInt(f.lateral, -8, 7),
						param: clampInt(f.param, 0, 15),
					})),
	};
}

/** Pack a spec (quantized first). Throws if it has fewer than 4 points. */
export function encodeSpec(input: TrackSpec): Uint8Array {
	const spec = quantizeSpec(input);
	const n = spec.points.length;
	if (n < SPEC_MIN_POINTS) throw new Error("a track needs at least 4 points");
	const w = new BitWriter();
	w.put(SPEC_VERSION, 3);
	const env = ENVS.indexOf(spec.env);
	const layout = LAYOUTS.indexOf(spec.layout);
	const banked = spec.points.some((p) => (p.bank ?? 0) !== 0);
	w.put(env & 3, 2);
	w.put(layout & 3, 2);
	w.put(
		(spec.night ? FLAG_NIGHT : 0) |
			(env >= 4 ? FLAG_ENV_HIGH : 0) |
			(layout >= 4 ? FLAG_LAYOUT_HIGH : 0) |
			(banked ? FLAG_BANK : 0),
		4,
	);
	w.put(spec.hillSeed, 32);
	w.put(spec.hills, 4);
	w.put(spec.crests, 2);
	w.put(spec.start === null ? 0 : 1, 1);
	if (spec.start !== null) w.put(spec.start, 12);
	w.put(n - 1, 5);
	for (const p of spec.points) {
		w.signed(p.x / SPEC_GRID, 11);
		w.signed(p.z / SPEC_GRID, 11);
		w.put(p.pick, 5);
		w.signed(p.elev, 5);
		w.signed(p.width, 3);
	}
	if (banked) for (const p of spec.points) w.signed(p.bank ?? 0, 4);
	w.put(spec.features ? 1 : 0, 1);
	if (spec.features) {
		w.put(spec.features.length, 5);
		for (const f of spec.features) {
			w.put(f.kind, 4);
			w.put(f.s, 12);
			w.signed(f.lateral, 4);
			w.put(f.param, 4);
		}
	}
	return w.done();
}

/** Unpack a code; null if it is corrupt, truncated, or from a newer version. */
export function decodeSpec(code: Uint8Array): TrackSpec | null {
	if (code.length < 2 || code.length > SPEC_MAX_BYTES) return null;
	const body = code.subarray(0, code.length - 1);
	if (crc8(body) !== code[code.length - 1]) return null;
	try {
		const r = new BitReader(body, body.length * 8);
		if (r.get(3) !== SPEC_VERSION) return null;
		const envLow = r.get(2);
		const layoutLow = r.get(2);
		const flags = r.get(4);
		const env = ENVS[envLow + (flags & FLAG_ENV_HIGH ? 4 : 0)];
		const layout = LAYOUTS[layoutLow + (flags & FLAG_LAYOUT_HIGH ? 4 : 0)];
		if (!env || !layout) return null;
		const night = (flags & FLAG_NIGHT) !== 0;
		const hillSeed = r.get(32);
		const hills = r.get(4);
		if (hills > SPEC_HILLS_MAX) return null;
		const crests = r.get(2) as CrestMode;
		const start = r.get(1) ? r.get(12) : null;
		const n = r.get(5) + 1;
		if (n < SPEC_MIN_POINTS) return null;
		const points: SpecPoint[] = [];
		for (let i = 0; i < n; i++)
			points.push({
				x: r.signed(11) * SPEC_GRID,
				z: r.signed(11) * SPEC_GRID,
				pick: r.get(5),
				elev: r.signed(5),
				width: r.signed(3),
			});
		if (flags & FLAG_BANK)
			for (const p of points) {
				const bank = r.signed(4);
				if (bank !== 0) p.bank = bank;
			}
		let features: SpecFeature[] | null = null;
		if (r.get(1)) {
			features = [];
			for (let i = r.get(5); i > 0; i--)
				features.push({
					kind: r.get(4),
					s: r.get(12),
					lateral: r.signed(4),
					param: r.get(4),
				});
		}
		// Only zero padding may follow (a canonical code has nothing else).
		if (r.left >= 8 || r.get(r.left) !== 0) return null;
		const spec: TrackSpec = {
			env,
			layout,
			night,
			hillSeed,
			hills,
			crests,
			start,
			points,
			features,
		};
		// Canonical codes only (every field in range, banking only when some
		// corner is banked): one track has one code, so its seed and key are
		// unique to it.
		if (!sameBytes(encodeSpec(spec), code)) return null;
		return spec;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------- text

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Bytes as unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 3) {
		const a = bytes[i] as number;
		const b = bytes[i + 1];
		const c = bytes[i + 2];
		s += B64[a >> 2];
		s += B64[((a & 3) << 4) | ((b ?? 0) >> 4)];
		if (b !== undefined) s += B64[((b & 15) << 2) | ((c ?? 0) >> 6)];
		if (c !== undefined) s += B64[c & 63];
	}
	return s;
}

/** Unpadded (or padded) base64url or base64; null on any other character. */
export function fromBase64Url(text: string): Uint8Array | null {
	const s = text
		.trim()
		.replace(/=+$/, "")
		.replace(/\+/g, "-")
		.replace(/\//g, "_");
	if (s.length % 4 === 1) return null;
	const out = new Uint8Array(Math.floor((s.length * 3) / 4));
	let acc = 0;
	let bits = 0;
	let o = 0;
	for (const ch of s) {
		const v = B64.indexOf(ch);
		if (v < 0) return null;
		acc = (acc << 6) | v;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			out[o++] = (acc >> bits) & 0xff;
		}
	}
	return out;
}

/** A spec as shareable text. */
export function specToCode(spec: TrackSpec): string {
	return toBase64Url(encodeSpec(spec));
}

/** The bytes of a pasted code or link (`...?c=CODE`), null if it isn't one. */
export function parseCode(text: string): Uint8Array | null {
	let t = text.trim();
	const m = /[?&]c=([^&#\s]+)/.exec(t);
	if (m?.[1]) t = decodeURIComponent(m[1]);
	const bytes = fromBase64Url(t);
	return bytes && decodeSpec(bytes) ? bytes : null;
}
