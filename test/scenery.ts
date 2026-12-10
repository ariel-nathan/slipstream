// Test helper: the render-side scenery builders, loaded on demand (they pull
// in three.js), with shared materials and a way to run a build to the end.
export async function sceneryKit() {
	const { buildCityMeshes } = await import("../src/client/render/citymesh.ts");
	const { LOOKS } = await import("../src/client/render/looks.ts");
	const { createMaterials } = await import("../src/client/render/materials.ts");
	const { createPalette } = await import("../src/client/render/palette.ts");
	const { buildScenery } = await import("../src/client/render/scenery.ts");
	const { buildTerrain, createTerrainMaterials } = await import(
		"../src/client/render/terrain.ts"
	);
	const { TrackInfo } = await import("../src/client/render/trackinfo.ts");
	/** Runs a build generator to completion. */
	const drain = <T>(g: Generator<void, T, void>): T => {
		for (let k = 0; k < 10_000; k++) {
			const r = g.next();
			if (r.done) return r.value;
		}
		throw new Error("build never finished");
	};
	return {
		buildCityMeshes,
		buildScenery,
		buildTerrain,
		drain,
		LOOKS,
		mats: createMaterials(createPalette()),
		tm: createTerrainMaterials(),
		TrackInfo,
	};
}
