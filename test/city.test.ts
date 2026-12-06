// The city's canal, alley and trams: the alley is a real second road that
// laps, places and respawns count like the main one, a tram hit is softer
// than a wall, and every city seed's scenery (canal, alley, rails) builds.
import { expect, test } from "bun:test";
import {
	Button,
	botInput,
	createWorld,
	emptyTrackSample,
	envSeed,
	Feature,
	generateTrack,
	type Input,
	type KartState,
	sampleTrack,
	stepWorld,
	TRAM_MOVE,
	type Track,
	type TrackFeature,
	trackAlley,
	trackFeatures,
	tramLat,
	type World,
} from "../src/sim/index.ts";
import { atan2 } from "../src/sim/math.ts";

/** A city seed with an alley (and one with a tram), first found from 1. */
function citySeed(want: (t: Track) => boolean): Track {
	for (let n = 1; n <= 40; n++) {
		const t = generateTrack(envSeed("city", n));
		if (want(t)) return t;
	}
	throw new Error("no such city seed");
}

function racing(t: Track, karts: number): World {
	const w = createWorld(t, karts, { items: false, laps: 3 });
	w.phase = "racing";
	w.phaseTick = w.tick;
	return w;
}

/** Put k at (s, lat) of the track heading `angle` rad right of the road, at `speed`. */
function place(
	t: Track,
	k: KartState,
	s: number,
	lat: number,
	angle: number,
	speed: number,
): void {
	const S = sampleTrack(t, s, emptyTrackSample());
	k.x = S.x + S.rx * lat;
	k.y = S.y + S.ry * lat;
	k.z = S.z + S.rz * lat;
	k.s = s;
	k.lateral = lat;
	const c = Math.cos(angle);
	const sn = Math.sin(angle);
	const hx = S.tx * c + S.rx * sn;
	const hz = S.tz * c + S.rz * sn;
	k.yaw = atan2(hx, hz);
	k.vx = hx * speed;
	k.vz = hz * speed;
	k.vy = 0;
}

test("alley: bots take it, and it counts like the main road (no lap skipped or gained)", () => {
	const t = citySeed((x) => trackAlley(x) !== null);
	const al = trackAlley(t);
	if (!al) throw new Error("no alley");
	// A real shortcut, but a modest one.
	expect(al.span - al.length).toBeGreaterThan(5);
	expect(al.span - al.length).toBeLessThan(31);
	const w = createWorld(t, 8, { items: false, laps: 3 });
	const inputs: Input[] = [];
	const used = new Array(8).fill(false);
	const last = w.karts.map((k) => k.progress);
	let maxJump = 0;
	for (let tick = 0; tick < 14_000 && w.phase !== "finished"; tick++) {
		for (let i = 0; i < 8; i++) inputs[i] = botInput(w, t, i, 0.4 + i * 0.08);
		stepWorld(w, t, inputs);
		w.karts.forEach((k, i) => {
			if (k.branch !== 0) used[i] = true;
			if (w.phase === "racing" && k.finishTick < 0 && k.grace === 0)
				maxJump = Math.max(maxJump, k.progress - (last[i] as number));
			last[i] = k.progress;
		});
	}
	expect(w.phase).toBe("finished");
	expect(used.filter(Boolean).length).toBeGreaterThanOrEqual(2);
	// Progress moves on smoothly (never a jump ahead, so never a gate or lap
	// for free), and everyone, alley or not, finishes exactly 3 laps.
	expect(maxJump).toBeLessThan(1.5);
	for (const k of w.karts) {
		expect(k.finishTick).toBeGreaterThan(0);
		expect(k.lap).toBe(3);
	}
});

test("alley: a kart reset in it is put back on the alley, where it was", () => {
	const t = citySeed((x) => trackAlley(x) !== null);
	const al = trackAlley(t);
	if (!al) throw new Error("no alley");
	const w = racing(t, 1);
	const k = w.karts[0] as KartState;
	// Drive in from the fork along the alley's centreline.
	const P = al.position;
	const mid = Math.floor(al.count / 2);
	k.x = P[mid * 3] as number;
	k.y = (P[mid * 3 + 1] as number) + 0.3;
	k.z = P[mid * 3 + 2] as number;
	k.s = al.sMap[mid] as number;
	k.branch = 1;
	k.yaw = atan2(
		al.tangent[mid * 3] as number,
		al.tangent[mid * 3 + 2] as number,
	);
	for (let i = 0; i < 5; i++) stepWorld(w, t, [{ steer: 0, buttons: 0 }]);
	expect(k.branch).toBe(1);
	const sBefore = k.s;
	stepWorld(w, t, [{ steer: 0, buttons: Button.Reset }]);
	expect(k.branch).toBe(1);
	expect(Math.abs(k.lateral)).toBeLessThan(0.5);
	expect(Math.abs(k.s - sBefore)).toBeLessThan(1);
});

test("tram: a hit costs less speed than the same hit on a wall", () => {
	const t = citySeed((x) =>
		trackFeatures(x).some((f) => f.kind === Feature.Tram),
	);
	const tram = trackFeatures(t).find(
		(f) => f.kind === Feature.Tram,
	) as TrackFeature;
	const mid = tram.s + tram.len / 2;
	const S = sampleTrack(t, mid, emptyTrackSample());
	const half = S.width / 2;
	/** Speed just after the first solid hit (8 ticks, coasting). */
	const afterHit = (w: World, k: KartState): number => {
		let since = -1;
		for (let i = 0; i < 60 && since < 8; i++) {
			stepWorld(w, t, [{ steer: 0, buttons: 0 }]);
			if (since >= 0) since++;
			else if (k.bump > 1) since = 0;
		}
		expect(since).toBe(8);
		return Math.hypot(k.vx, k.vz);
	};
	// Head-on and at 45 degrees to the face hit.
	for (const angle of [0, Math.PI / 4]) {
		// Tram: mid-crossing (over the road's centre); the kart 4 m short of its side.
		const w = racing(t, 1);
		const k = w.karts[0] as KartState;
		w.tick = TRAM_MOVE / 2 - tram.phase + 4 * tram.period;
		expect(Math.abs(tramLat(tram, w.tick))).toBeLessThan(1);
		place(t, k, mid - 4 - Math.cos(angle) * 2, -Math.sin(angle) * 2, angle, 25);
		const tramSpeed = afterHit(w, k);
		// Wall: the same speed and angle into the right-hand wall.
		const w2 = racing(t, 1);
		const k2 = w2.karts[0] as KartState;
		place(t, k2, mid - 30, half - 3, Math.PI / 2 - angle, 25);
		const wallSpeed = afterHit(w2, k2);
		expect(tramSpeed).toBeGreaterThan(wallSpeed + 2);
	}
});

test("every city seed's terrain and scenery (canal, alley, rails) build to completion", async () => {
	const { buildCityMeshes } = await import("../src/client/render/citymesh.ts");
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
	const look = LOOKS.city;
	for (let n = 1; n <= 8; n++) {
		const info = new TrackInfo(generateTrack(envSeed("city", n)));
		const terrain = drain(buildTerrain(info, tm, "low", look));
		const city = drain(buildCityMeshes(info, mats.world, terrain.heightAt));
		const scenery = drain(buildScenery(info, terrain, mats, "low", look));
		expect(scenery.group.children.length).toBeGreaterThan(0);
		// Every city has tight corners (chevrons), so never nothing to draw.
		expect(city?.group.children.length).toBeGreaterThan(0);
		city?.dispose();
		scenery.dispose();
		terrain.dispose();
	}
}, 60_000);
