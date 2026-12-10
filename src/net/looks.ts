/**
 * Kart and driver looks: purely cosmetic, never part of the sim or World.
 * Shared by the client (garage, renderer), the room server (relays each
 * player's looks) and the account backend (cloud/src/db.ts), so it stays tiny and
 * dependency-free. Everything is a small integer index; `cleanLooks` turns
 * any untrusted value into a valid Looks.
 *
 * Wire / storage order is LOOKS_KEYS: only ever append new keys at the end
 * (older encodings then decode with the new keys at their defaults).
 */

/** Curated paints (sRGB hex). The first 12 are the classic per-kart colours. */
export const PAINTS = [
	0xff4b4b, 0xff9a2e, 0xffd93b, 0x9ee03a, 0x2fcf6a, 0x1fc6c6, 0x3cb2ff,
	0x4c63ff, 0x9a5bff, 0xe84df0, 0xff74ae, 0xf3efe6, 0x3b4152, 0x2a3f99,
	0xb8283f, 0x8ff0c9,
] as const;

/** Visor tints (sRGB hex). */
export const VISORS = [
	0x1f2a4d, 0x15161c, 0xffc23d, 0x7fe0ff, 0xff6fa8, 0x46e08f,
] as const;

/** Boost trail tints (sRGB hex); entry 0 (-1) follows the primary paint. */
export const TRAILS = [
	-1, 0x4de8ff, 0xffb547, 0xff4fd8, 0xa8ff6a, 0xffffff,
] as const;

/** Number of choices per field (valid values are 0..n-1). */
export const LOOKS_RANGES = {
	/** Body shape: classic, bubble, wedge, buggy. */
	body: 4,
	/** Primary paint (PAINTS). */
	paint: PAINTS.length,
	/** Accent paint: bumpers, wings, rims, suit, decals (PAINTS). */
	accent: PAINTS.length,
	/** Wheel style: classic, disc, spoke, chunky. */
	wheel: 4,
	/** Helmet style: classic, crest, bubble, ears, screen. */
	helmet: 5,
	/** Helmet paint (PAINTS). */
	helmetPaint: PAINTS.length,
	visor: VISORS.length,
	/** Driver build: standard, chunky, scarf. */
	driver: 3,
	/** Decal: none, stripes, flash, chevrons. */
	decal: 4,
	/** Race number on the side plates, 0 = no number. */
	number: 100,
	trail: TRAILS.length,
	/** Primary paint finish: matte, gloss, metallic, pearl. */
	finish: 4,
	/** Accent paint finish (same choices). */
	accentFinish: 4,
	/** Two-tone pattern on the primary paint: none, split, fade, stripe. */
	pattern: 4,
	/** The pattern's second colour (PAINTS). */
	paint2: PAINTS.length,
} as const;

export type LooksKey = keyof typeof LOOKS_RANGES;
export type Looks = { [K in LooksKey]: number };
export const LOOKS_KEYS = Object.keys(LOOKS_RANGES) as LooksKey[];
/** Encoded size in bytes (one byte per field). */
export const LOOKS_BYTES = LOOKS_KEYS.length;

export const DEFAULT_LOOKS: Readonly<Looks> = {
	body: 0,
	paint: 6,
	accent: 11,
	wheel: 0,
	helmet: 0,
	helmetPaint: 6,
	visor: 0,
	driver: 0,
	decal: 1,
	number: 7,
	trail: 0,
	finish: 1,
	accentFinish: 1,
	pattern: 0,
	paint2: 11,
};

/**
 * Any value (JSON from storage, a decoded packet, a request body) to a valid
 * Looks. Not an object: null. Unknown keys are dropped; a field that is not a
 * finite number gets its default, others are truncated and clamped.
 */
export function cleanLooks(raw: unknown): Looks | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return null;
	const src = raw as Record<string, unknown>;
	const out = { ...DEFAULT_LOOKS };
	for (const k of LOOKS_KEYS) {
		const v = Object.hasOwn(src, k) ? src[k] : undefined;
		if (typeof v !== "number" || !Number.isFinite(v)) continue;
		out[k] = Math.min(LOOKS_RANGES[k] - 1, Math.max(0, Math.trunc(v)));
	}
	return out;
}

export function sameLooks(a: Looks, b: Looks): boolean {
	for (const k of LOOKS_KEYS) if (a[k] !== b[k]) return false;
	return true;
}

export function encodeLooks(l: Looks): Uint8Array {
	return Uint8Array.from(LOOKS_KEYS, (k) => l[k]);
}

/** Bytes (possibly short or long, from an older or newer client) to Looks. */
export function decodeLooks(b: Uint8Array): Looks {
	const o: Record<string, number> = {};
	LOOKS_KEYS.forEach((k, i) => {
		const v = b[i];
		if (v !== undefined) o[k] = v;
	});
	return cleanLooks(o) as Looks;
}

/**
 * Looks as a short URL-safe code (base64url of the wire bytes) for share
 * links. Codes from older versions decode with the newer keys at defaults.
 */
export function looksCode(l: Looks): string {
	let bin = "";
	for (const b of encodeLooks(l)) bin += String.fromCharCode(b);
	return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A share code back to Looks; null when it isn't one. */
export function looksFromCode(code: string): Looks | null {
	if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) return null;
	try {
		const bin = atob(code.replaceAll("-", "+").replaceAll("_", "/"));
		return decodeLooks(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
	} catch {
		return null;
	}
}

/** Small integer hash (no Math.random: bots must look the same everywhere). */
function mix(a: number, b: number): number {
	let h =
		Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x6b, 0xc2b2ae35);
	h ^= h >>> 15;
	h = Math.imul(h, 0x2c1b3c6d);
	h ^= h >>> 12;
	return h >>> 0;
}

/** Looks for bot kart `kart` on track `seed`: its classic colour, the rest varied. */
export function botLooks(seed: number, kart: number): Looks {
	let h = mix(seed >>> 0, kart);
	const pick = (n: number) => {
		const v = h % n;
		h = mix(h, n);
		return v;
	};
	const paint = kart % 12;
	let accent = pick(PAINTS.length);
	if (accent === paint) accent = 11;
	if (accent === paint) accent = 12;
	return {
		body: pick(LOOKS_RANGES.body),
		paint,
		accent,
		wheel: pick(LOOKS_RANGES.wheel),
		helmet: pick(LOOKS_RANGES.helmet),
		helmetPaint: pick(3) === 0 ? accent : paint,
		visor: pick(VISORS.length),
		driver: pick(LOOKS_RANGES.driver),
		decal: pick(LOOKS_RANGES.decal),
		number: 1 + pick(99),
		trail: 0,
		finish: pick(4),
		accentFinish: pick(4),
		pattern: pick(3) === 0 ? 1 + pick(3) : 0,
		paint2: pick(3) === 0 ? 12 : 11,
	};
}

/**
 * Looks for every kart of a race: players' own (`given[k]`), bots derived
 * from the seed. Bots move off a primary paint a player already uses, so
 * every bot stays distinguishable on the minimap and in the results.
 */
export function raceLooks(
	seed: number,
	count: number,
	given: readonly (Looks | null | undefined)[],
): Looks[] {
	const used = new Set<number>();
	for (let k = 0; k < count; k++) {
		const g = given[k];
		if (g) used.add(g.paint);
	}
	const out: Looks[] = [];
	for (let k = 0; k < count; k++) {
		const g = given[k];
		if (g) {
			out.push(g);
			continue;
		}
		const l = botLooks(seed, k);
		for (let n = 0; n < PAINTS.length && used.has(l.paint); n++)
			l.paint = (l.paint + 1) % PAINTS.length;
		used.add(l.paint);
		if (l.accent === l.paint) l.accent = l.paint === 11 ? 12 : 11;
		out.push(l);
	}
	return out;
}

/** CSS colour of a paint index. */
export function paintCss(i: number): string {
	const hex = PAINTS[i] ?? PAINTS[0];
	return `#${hex.toString(16).padStart(6, "0")}`;
}
