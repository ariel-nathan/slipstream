// One small palette texture, one texel per colour. Geometry addresses colours
// through UVs, so nearly every prop shares one material and one draw call.
//
// Paint trick: UV x shifted by +1 marks "primary paint" vertices and UV y
// shifted by +1 marks "secondary paint"; the texture repeats, so the base
// texel still reads normally and acts as a shade multiplier for the paint.
import * as THREE from "three/webgpu";

const SIZE = 16;

/** Base colours (sRGB hex). Order matters for grouped ranges (leaves, crowd...). */
const BASE = {
	ink: 0x2a2140,
	white: 0xfbf8f1,
	offWhite: 0xe9e4da,
	tyre: 0x2c2c36,
	tyreSide: 0x3d3d4a,
	metal: 0xc3cad6,
	darkMetal: 0x5f6678,
	chrome: 0xe6ebf2,
	seat: 0x33303f,
	visor: 0x1f2a4d,
	skin: 0xf2c49b,
	red: 0xec3f3a,
	kerbWhite: 0xf6f3ec,
	barrierBlue: 0x3a7be4,
	barrierRed: 0xe2463e,
	yellow: 0xffcc33,
	orange: 0xff8c2a,
	wood: 0xa0704a,
	woodDark: 0x7a5236,
	trunk: 0x8b5a3a,
	// four leaf variants (consecutive)
	leaf0: 0x5cc24a,
	leaf1: 0x3fa548,
	leaf2: 0x8fd957,
	leaf3: 0x2f8f58,
	pine0: 0x2d8a5c,
	pine1: 0x237a55,
	bush: 0x4cb85a,
	bushFlower: 0xff7eb6,
	rock: 0xa4a9b4,
	rockDark: 0x80879a,
	sand: 0xf0dba2,
	dirt: 0xb98a5c,
	grass: 0x6cc456,
	grassDark: 0x52ad4b,
	stand: 0xe3e8f0,
	standSeat: 0x3f6fd8,
	roof: 0xd9533f,
	roofDark: 0xb33f30,
	wall: 0xf5eee1,
	glassBlue: 0x8fd3ff,
	// eight crowd colours (consecutive)
	crowd0: 0xff5a5a,
	crowd1: 0xffd23f,
	crowd2: 0x3fc8ff,
	crowd3: 0x8cff6a,
	crowd4: 0xff8fd8,
	crowd5: 0xffffff,
	crowd6: 0xa07bff,
	crowd7: 0xff9a3c,
	// six flag colours (consecutive)
	flag0: 0xff4d6d,
	flag1: 0xffd23f,
	flag2: 0x3fb5ff,
	flag3: 0x5ee36a,
	flag4: 0xb56bff,
	flag5: 0xff8c2a,
	balloon0: 0xff5f5f,
	balloon1: 0xffd447,
	balloon2: 0x4fc3ff,
	basket: 0x9c6b42,
	lampOff: 0x444455,
	water: 0x3fa9e0,
	snow: 0xf3f7ff,
	snowShade: 0xcdd9ef,
	// three sandstone strata (consecutive)
	cliff0: 0xd9824f,
	cliff1: 0xb85d3a,
	cliff2: 0xf0b27a,
	windowLit: 0xffd27a,
	// track features (render/features.ts)
	mud: 0x6e4a2c,
	mudDark: 0x4e3320,
	oil: 0x1c1628,
	oilSheen: 0x5c4f8f,
	padBase: 0x23304f,
	/** White marker the paint multiplier reads as "full paint". */
	paint: 0xffffff,
	paintShade: 0xb8b8b8,
	paintDark: 0x707070,
} as const;

export type ColorName = keyof typeof BASE;
const NAMES = Object.keys(BASE) as ColorName[];
const INDEX = new Map<ColorName, number>(NAMES.map((n, i) => [n, i]));

/** The 12 kart paints (index = kart id). Cheerful and distinct. */
export { KART_PAINTS } from "./colors.ts";

export function colorIndex(name: ColorName): number {
	return INDEX.get(name) ?? 0;
}

/** UV of a palette texel centre. */
export function palUV(name: ColorName, offset = 0): [number, number] {
	const i = colorIndex(name) + offset;
	return [((i % SIZE) + 0.5) / SIZE, (Math.floor(i / SIZE) + 0.5) / SIZE];
}

/** Width of one texel in UV units (for shader-side offsets into a range). */
export const TEXEL = 1 / SIZE;

const tmp = new THREE.Color();
const hsl = { h: 0, s: 0, l: 0 };

function shifted(hex: number, dh: number, ds = 0, dl = 0): THREE.Color {
	tmp.setHex(hex, THREE.SRGBColorSpace);
	tmp.getHSL(hsl, THREE.SRGBColorSpace);
	return tmp.setHSL(
		(hsl.h + dh + 1) % 1,
		Math.min(1, Math.max(0, hsl.s + ds)),
		Math.min(1, Math.max(0, hsl.l + dl)),
		THREE.SRGBColorSpace,
	);
}

/**
 * Palette theme: the environment's colour overrides, plus (in the meadow) a
 * foliage tint from track.theme.hue and an occasional autumn.
 */
export interface ThemeColors {
	foliageShift: number;
	autumn: boolean;
	overrides: Partial<Record<ColorName, number>>;
}

export function themeColors(
	hue: number,
	overrides: Partial<Record<ColorName, number>>,
	varied: boolean,
): ThemeColors {
	if (!varied) return { foliageShift: 0, autumn: false, overrides };
	// Most meadows stay in a lush green band; the top slice becomes autumn.
	const autumn = hue > 0.82;
	return { foliageShift: autumn ? 0 : (hue - 0.4) * 0.12, autumn, overrides };
}

const FOLIAGE: ColorName[] = [
	"leaf0",
	"leaf1",
	"leaf2",
	"leaf3",
	"pine0",
	"pine1",
	"bush",
	"grass",
	"grassDark",
];
const AUTUMN: Partial<Record<ColorName, number>> = {
	leaf0: 0xff9b3d,
	leaf1: 0xe8613a,
	leaf2: 0xffc94a,
	leaf3: 0xc9483a,
	bush: 0xd9783a,
};

export function createPalette(): THREE.DataTexture {
	const data = new Uint8Array(SIZE * SIZE * 4);
	const tex = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
	tex.colorSpace = THREE.SRGBColorSpace;
	tex.magFilter = THREE.NearestFilter;
	tex.minFilter = THREE.NearestFilter;
	tex.wrapS = THREE.RepeatWrapping;
	tex.wrapT = THREE.RepeatWrapping;
	tex.generateMipmaps = false;
	return tex;
}

/** (Re)fill the palette for a theme. Same texture object, so no recompiles. */
export function fillPalette(tex: THREE.DataTexture, theme: ThemeColors): void {
	const data = tex.image.data as Uint8Array;
	NAMES.forEach((name, i) => {
		const h = themedColor(name, theme).getHex(THREE.SRGBColorSpace);
		data[i * 4] = (h >> 16) & 255;
		data[i * 4 + 1] = (h >> 8) & 255;
		data[i * 4 + 2] = h & 255;
		data[i * 4 + 3] = 255;
	});
	tex.needsUpdate = true;
}

/** Linear-space colour of a named entry after theming (for shader uniforms). */
export function themedColor(name: ColorName, theme: ThemeColors): THREE.Color {
	const own = theme.overrides[name];
	if (own !== undefined) return shifted(own, 0).clone();
	const autumnHex = theme.autumn ? AUTUMN[name] : undefined;
	if (autumnHex !== undefined) return shifted(autumnHex, 0).clone();
	if (FOLIAGE.includes(name))
		return shifted(BASE[name], theme.foliageShift).clone();
	return shifted(BASE[name], 0).clone();
}
