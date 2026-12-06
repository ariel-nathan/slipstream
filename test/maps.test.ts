// The skyway and city environments: their own seed range builds valid tracks
// without touching any older seed or code, skyway edges you can fall off put
// you back quickly and never ahead, and city tracks carry street furniture.
import { expect, test } from "bun:test";
import {
	Button,
	checkTrack,
	createWorld,
	decodeSpec,
	deltaS,
	EDGE_RIGHT,
	ENVIRONMENTS,
	emptyTrackSample,
	encodeSpec,
	envSeed,
	Feature,
	fromBase64Url,
	GRACE_TICKS,
	generateTrack,
	openEdges,
	parseSeedLabel,
	sampleTrack,
	seedLabel,
	specFromSeed,
	stepWorld,
	type Track,
	trackFeatures,
	trackFromCode,
	trackStyle,
} from "../src/sim/index.ts";
import { atan2 } from "../src/sim/math.ts";

test("skyway and city seeds build drivable tracks of their own kind", () => {
	for (const env of ["skyway", "city"] as const) {
		let bollards = 0;
		for (let n = 1; n <= 10; n++) {
			const seed = envSeed(env, n);
			const t = generateTrack(seed);
			expect(t.theme.env).toBe(env);
			expect(t.theme.layout).toBe(env === "skyway" ? "ribbon" : "streets");
			expect(t.length).toBeGreaterThan(env === "skyway" ? 1350 : 950);
			expect(t.length).toBeLessThan(env === "skyway" ? 1800 : 1400);
			// The editor's checks hold for the remix (grades, launches, clearance).
			expect(checkTrack(specFromSeed(seed))).toEqual([]);
			if (trackFeatures(t).some((f) => f.kind === Feature.Bollard)) bollards++;
		}
		if (env === "city") expect(bollards).toBeGreaterThan(7);
	}
});

test("plain seeds stay in the original rotation; seed text round-trips", () => {
	for (let seed = 1; seed <= 99999; seed += 37)
		expect(ENVIRONMENTS).toContain(trackStyle(seed).env);
	expect(seedLabel(envSeed("skyway", 42))).toBe("sky-42");
	expect(parseSeedLabel("city-7")).toBe(envSeed("city", 7));
	expect(parseSeedLabel("1234")).toBe(1234);
	expect(seedLabel(1234)).toBe("1234");
});

/** FNV-1a over position and width (as recorded from main before this change). */
function fp(t: Track): string {
	let h = 0x811c9dc5;
	for (const arr of [t.position, t.width]) {
		const b = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
		for (const v of b) h = Math.imul(h ^ v, 0x01000193);
	}
	return `${t.count}:${(h >>> 0).toString(16)}:${t.theme.name}`;
}

test("track codes made before the new environments decode to the same tracks", () => {
	// Recorded with main (e7af74e): remixes of seeds 42 and 1234, plain and
	// with night / hills / crests / start set and automatic features.
	const old: [string, string][] = [
		[
			"OgLvmQj0R_UfhM5sANMOLQAfHqPwAJ-atgHWMx3AMIdHkAaT_M4Ax-LWABsEp-wChUWfojMPcUDCBFYws3YAA6IyAa-9AcLTAEU",
			"1418:6e19ef59:Junhaven Coast",
		],
		[
			"OiLvmQj5QZEfhM5sANMOLQAfHqPwAJ-atgHWMx3AMIdHkAaT_M4Ax-LWABsEp-wAOw",
			"1418:ac3a254f:Mismouth Lagoon",
		],
		[
			"PA3Cvph0dupe0GFsA-ID9wABIIoQABwyJgAnyCmABwB5OAFh-QQAIN8RwAN_u-gARHdAgAOutIAAOfjqAfT-qAA_L0uAB4nbcgDsXc4gGoPXbANsCL-AdCJMYAlVwykJIrwJYTyFscQG3kwALQ",
			"1185:a03ee0c2:Verrisand Point",
		],
		[
			"PC3Cvph5QZJe0GFsA-ID9wABIIoQABwyJgAnyCmABwB5OAFh-QQAIN8RwAN_u-gARHdAgAOutIAAOfjqAfT-qAA_L0uAB4nbcgDsXc4gGoPXbANsCL-AdCJMYAAp",
			"1185:4323e8fa:Sorrbershell Esses",
		],
	];
	for (const [code, print] of old) {
		const bytes = fromBase64Url(code) as Uint8Array;
		const t = trackFromCode(bytes);
		if (!t) throw new Error(`${code} no longer decodes`);
		expect(fp(t)).toBe(print);
		// And it re-encodes to the very same bytes (same key, same seed).
		expect(
			encodeSpec(
				decodeSpec(bytes) as NonNullable<ReturnType<typeof decodeSpec>>,
			),
		).toEqual(bytes);
	}
	// The new environments and layouts survive a round trip.
	for (const seed of [envSeed("skyway", 3), envSeed("city", 3)]) {
		const spec = specFromSeed(seed);
		const back = decodeSpec(encodeSpec(spec));
		expect(back?.env).toBe(spec.env);
		expect(back?.layout).toBe(spec.layout);
		// (JSON: a lateral of -0 comes back as 0, the same place.)
		expect(JSON.stringify(back?.features)).toBe(JSON.stringify(spec.features));
	}
});

test("skyway: walls where it is hard, open where it is easy", () => {
	for (let n = 1; n <= 6; n++) {
		const t = generateTrack(envSeed("skyway", n));
		const e = openEdges(t) as Uint8Array;
		let open = 0;
		for (let i = 0; i < t.count; i++) {
			if (!e[i]) continue;
			open++;
			// Never on the start straight or a jump.
			const s = i * t.spacing;
			expect(Math.abs(deltaS(t, 0, s))).toBeGreaterThan(85);
			for (const j of t.jumps)
				expect(deltaS(t, j.s, s) < -j.run - 25 || deltaS(t, j.s, s) > 65).toBe(
					true,
				);
		}
		expect(open / t.count).toBeGreaterThan(0.1);
	}
	expect(openEdges(generateTrack(envSeed("city", 1)))).toBeNull();
	expect(openEdges(generateTrack(42))).toBeNull();
});

test("skyway: driving off an edge costs a moment, never a lap, and never gains", () => {
	const t = generateTrack(envSeed("skyway", 5));
	const e = openEdges(t) as Uint8Array;
	// The middle of the longest open stretch on the right.
	let best = -1;
	let bestLen = 0;
	for (let i = 0; i < t.count; i++) {
		let len = 0;
		while (len < t.count && (e[(i + len) % t.count] as number) & EDGE_RIGHT)
			len++;
		if (len > bestLen) {
			bestLen = len;
			best = i;
		}
	}
	expect(bestLen * t.spacing).toBeGreaterThan(40);
	const sOff = (best + bestLen / 2) * t.spacing;
	const S = sampleTrack(t, sOff, emptyTrackSample());
	for (const input of [Button.Accel, 0]) {
		const w = createWorld(t, 1, { items: false, laps: 3 });
		w.phase = "racing";
		w.phaseTick = w.tick;
		const k = w.karts[0];
		if (!k) throw new Error("no kart");
		// Near the right edge, heading 35 degrees off the road to the right at 26 m/s.
		const lat = S.width / 2 - 1.5;
		k.x = S.x + S.rx * lat;
		k.y = S.y + S.ry * lat;
		k.z = S.z + S.rz * lat;
		k.s = sOff;
		const hx = S.tx * 0.82 + S.rx * 0.57;
		const hz = S.tz * 0.82 + S.rz * 0.57;
		k.yaw = atan2(hx, hz);
		k.vx = hx * 26;
		k.vz = hz * 26;
		let back = -1;
		for (let tick = 1; tick <= 120; tick++) {
			stepWorld(w, t, [{ steer: 60, buttons: input }]);
			if (k.grace === GRACE_TICKS) {
				back = tick;
				break;
			}
		}
		// Put back within ~1.2 s, on the road, facing along it, and not ahead.
		expect(back).toBeGreaterThan(20);
		expect(back).toBeLessThanOrEqual(73);
		expect(Math.abs(k.lateral)).toBeLessThan(0.5);
		expect(deltaS(t, sOff, k.s)).toBeLessThan(0);
		expect(deltaS(t, sOff, k.s)).toBeGreaterThan(-12);
		// And it drives on.
		const s0 = k.s;
		for (let tick = 0; tick < 180; tick++)
			stepWorld(w, t, [{ steer: 0, buttons: Button.Accel }]);
		expect(deltaS(t, s0, k.s)).toBeGreaterThan(40);
	}
});

test("every environment's terrain and scenery build to completion", async () => {
	const { LOOKS } = await import("../src/client/render/looks.ts");
	const { createMaterials } = await import("../src/client/render/materials.ts");
	const { createPalette } = await import("../src/client/render/palette.ts");
	const { buildScenery } = await import("../src/client/render/scenery.ts");
	const { buildTerrain, createTerrainMaterials } = await import(
		"../src/client/render/terrain.ts"
	);
	const { TrackInfo } = await import("../src/client/render/trackinfo.ts");
	const mats = createMaterials(createPalette());
	const tm = createTerrainMaterials();
	const drain = <T>(g: Generator<void, T, void>): T => {
		for (let k = 0; k < 10_000; k++) {
			const r = g.next();
			if (r.done) return r.value;
		}
		throw new Error("build never finished");
	};
	const info = new TrackInfo(generateTrack(parseSeedLabel("sky-42") as number));
	for (const look of Object.values(LOOKS)) {
		const terrain = drain(buildTerrain(info, tm, "low", look));
		const scenery = drain(buildScenery(info, terrain, mats, "low", look));
		expect(scenery.group.children.length).toBeGreaterThan(0);
		scenery.dispose();
	}
}, 30_000);
