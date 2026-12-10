/**
 * Which edition this bundle is. The single-player site (`SLIPSTREAM_SOLO=1
 * bun scripts/build.ts`, see scripts/build.ts) has no backend: online play
 * and the global leaderboards show as coming soon. The build defines
 * __SLIPSTREAM_SOLO__ as a literal so the minifier drops the online paths;
 * the dev server leaves it undefined (full edition).
 */
declare const __SLIPSTREAM_SOLO__: boolean | undefined;

export const SOLO: boolean =
	typeof __SLIPSTREAM_SOLO__ === "boolean" && __SLIPSTREAM_SOLO__;
