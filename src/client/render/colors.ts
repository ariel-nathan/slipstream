/** Kart paint colours (sRGB hex), indexed by kart id. Three-free so UI can import it. */
export const KART_PAINTS = [
	0xff4b4b, 0xff9a2e, 0xffd93b, 0x9ee03a, 0x2fcf6a, 0x1fc6c6, 0x3cb2ff,
	0x4c63ff, 0x9a5bff, 0xe84df0, 0xff74ae, 0xf3efe6,
];

/** CSS colour for a kart id, matching the 3D kart paint. */
export function kartColor(id: number): string {
	const hex = KART_PAINTS[((id % 12) + 12) % 12] as number;
	return `#${hex.toString(16).padStart(6, "0")}`;
}
