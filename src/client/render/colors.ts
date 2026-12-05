/** Kart paint colours (sRGB hex), indexed by kart id. Three-free so UI can import it. */
export const KART_PAINTS = [
	0xff4b4b, 0xff9a2e, 0xffd93b, 0x9ee03a, 0x2fcf6a, 0x1fc6c6, 0x3cb2ff,
	0x4c63ff, 0x9a5bff, 0xe84df0, 0xff74ae, 0xf3efe6,
];

const css = (hex: number) => `#${hex.toString(16).padStart(6, "0")}`;
/** The current race's kart colours (each kart's chosen primary paint). */
let current: string[] = KART_PAINTS.map(css);

/** Set the colour UI shows for each kart id (the race's looks); empty = classic. */
export function setKartPaints(hexes: readonly number[]): void {
	current = KART_PAINTS.map((h, i) => css(hexes[i] ?? h));
}

/** CSS colour for a kart id, matching the 3D kart's primary paint. */
export function kartColor(id: number): string {
	return current[((id % 12) + 12) % 12] as string;
}
