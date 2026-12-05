// Web app manifest and home-screen icons, generated in code (no image files):
// the favicon's mark (a slanted gradient bar on ink) rasterized to PNG at the
// sizes Android and iOS want, plus an SVG. Served by scripts/dev.ts and
// written to dist/ by scripts/build.ts. The page links them at run time
// (linkWebApp in src/client/mobile.ts), since Bun's HTML bundler would try to bundle them.
import { deflateSync } from "node:zlib";

const INK = [0x0b, 0x0f, 0x1a] as const;
/** Gradient stops across the bar (the UI's --accent). */
const STOPS: [number, readonly [number, number, number]][] = [
	[0, [0x4d, 0xe8, 0xff]],
	[0.5, [0x8f, 0x7b, 0xff]],
	[1, [0xff, 0x5f, 0xcf]],
];
/** The bar, in the favicon's 32-unit space. */
const BAR: [number, number][] = [
	[7, 21],
	[20, 21],
	[25, 11],
	[12, 11],
];

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#4de8ff"/><stop offset=".5" stop-color="#8f7bff"/><stop offset="1" stop-color="#ff5fcf"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="#0b0f1a"/><path d="M7 21h13l5-10H12z" fill="url(#g)"/></svg>`;

const MANIFEST = {
	name: "slipstream",
	short_name: "slipstream",
	description:
		"An original kart racer that runs in your browser. Open a link and drive.",
	id: "./",
	start_url: "./",
	scope: "./",
	display: "standalone",
	display_override: ["fullscreen", "standalone"],
	orientation: "landscape",
	background_color: "#0b0f1a",
	theme_color: "#0b0f1a",
	categories: ["games"],
	icons: [
		{ src: "icon.svg", sizes: "any", type: "image/svg+xml" },
		{ src: "icon-192.png", sizes: "192x192", type: "image/png" },
		{ src: "icon-512.png", sizes: "512x512", type: "image/png" },
		{
			src: "icon-maskable-512.png",
			sizes: "512x512",
			type: "image/png",
			purpose: "maskable",
		},
	],
};

function inside(poly: [number, number][], x: number, y: number): boolean {
	let c = false;
	for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
		const [xi, yi] = poly[i] as [number, number];
		const [xj, yj] = poly[j] as [number, number];
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
			c = !c;
	}
	return c;
}

function gradient(t: number): [number, number, number] {
	for (let i = 1; i < STOPS.length; i++) {
		const [t1, c1] = STOPS[i] as (typeof STOPS)[number];
		if (t <= t1 || i === STOPS.length - 1) {
			const [t0, c0] = STOPS[i - 1] as (typeof STOPS)[number];
			const k = Math.min(1, Math.max(0, (t - t0) / (t1 - t0)));
			return [0, 1, 2].map((n) =>
				Math.round(
					(c0[n] as number) + ((c1[n] as number) - (c0[n] as number)) * k,
				),
			) as [number, number, number];
		}
	}
	return [...(STOPS[0] as (typeof STOPS)[number])[1]];
}

/**
 * RGBA pixels of the mark at `size`. `bleed`: the ink fills the whole square
 * (iOS and maskable icons get their corners from the system; the bar stays
 * inside the maskable safe zone, a circle of 40% radius, as it is).
 */
function raster(size: number, bleed: boolean): Uint8Array {
	const px = new Uint8Array(size * size * 4);
	const SS = 4;
	const r = 8;
	for (let y = 0; y < size; y++)
		for (let x = 0; x < size; x++) {
			let bg = 0;
			let fg = 0;
			let tx = 0;
			for (let sy = 0; sy < SS; sy++)
				for (let sx = 0; sx < SS; sx++) {
					// Sample position in the 32-unit space.
					const u = ((x + (sx + 0.5) / SS) / size) * 32;
					const v = ((y + (sy + 0.5) / SS) / size) * 32;
					const cx = Math.min(Math.max(u, r), 32 - r);
					const cy = Math.min(Math.max(v, r), 32 - r);
					const inBg = bleed || (u - cx) ** 2 + (v - cy) ** 2 <= r * r;
					if (!inBg) continue;
					bg++;
					if (inside(BAR, u, v)) {
						fg++;
						tx += (u - 7) / 18;
					}
				}
			const n = SS * SS;
			const o = (y * size + x) * 4;
			const g = fg > 0 ? gradient(tx / fg) : [0, 0, 0];
			const k = bg > 0 ? fg / bg : 0;
			for (let c = 0; c < 3; c++)
				px[o + c] = Math.round(
					(INK[c] as number) * (1 - k) + (g[c] as number) * k,
				);
			px[o + 3] = Math.round((bg / n) * 255);
		}
	return px;
}

const CRC = new Uint32Array(256).map((_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) c = (CRC[(c ^ b) & 0xff] as number) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

function png(size: number, rgba: Uint8Array): Uint8Array<ArrayBuffer> {
	const head = new Uint8Array(13);
	const dv = new DataView(head.buffer);
	dv.setUint32(0, size);
	dv.setUint32(4, size);
	head.set([8, 6, 0, 0, 0], 8); // 8-bit RGBA, no interlace
	const rows = new Uint8Array(size * (size * 4 + 1));
	for (let y = 0; y < size; y++)
		rows.set(
			rgba.subarray(y * size * 4, (y + 1) * size * 4),
			y * (size * 4 + 1) + 1,
		);
	const parts = [
		new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", head),
		chunk("IDAT", new Uint8Array(deflateSync(rows, { level: 9 }))),
		chunk("IEND", new Uint8Array(0)),
	];
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

export interface PwaFile {
	body: Uint8Array<ArrayBuffer> | string;
	type: string;
}

let cache: Record<string, PwaFile> | null = null;

/** Every PWA file by its path under the site root (built once, ~100 ms). */
export function pwaFiles(): Record<string, PwaFile> {
	if (cache) return cache;
	const icon = (size: number, bleed: boolean): PwaFile => ({
		body: png(size, raster(size, bleed)),
		type: "image/png",
	});
	cache = {
		"manifest.webmanifest": {
			body: JSON.stringify(MANIFEST, null, "\t"),
			type: "application/manifest+json",
		},
		"icon.svg": { body: SVG, type: "image/svg+xml" },
		"icon-192.png": icon(192, false),
		"icon-512.png": icon(512, false),
		"icon-maskable-512.png": icon(512, true),
		"apple-touch-icon.png": icon(180, true),
	};
	return cache;
}
