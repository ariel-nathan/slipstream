// Track codes: the byte format, the spec -> track path (remixing seeds) and
// the drivability checks, plus a room refusing a code nobody could race.
import { expect, test } from "bun:test";
import {
	decodeServer,
	encodeClient,
	Msg,
	type ServerMsg,
} from "../src/net/protocol.ts";
import type { Connection } from "../src/net/transport.ts";
import { Room } from "../src/server/room.ts";
import {
	checkTrack,
	codeKey,
	crc8,
	customSeed,
	decodeSpec,
	emptyTrackSample,
	encodeSpec,
	fromBase64Url,
	generateTrack,
	parseCode,
	projectToTrack,
	quantizeSpec,
	sampleTrack,
	specFromSeed,
	specOffset,
	TICK_RATE,
	type Track,
	type TrackSpec,
	toBase64Url,
	trackFeatures,
	trackFromSpec,
	trackKey,
} from "../src/sim/index.ts";

/** A figure eight: its middle legs cross. */
const eight: TrackSpec = {
	env: "meadow",
	layout: "classic",
	night: false,
	hillSeed: 5,
	hills: 10,
	crests: 0,
	start: null,
	points: [
		[-260, 0],
		[-150, 110],
		[150, -110],
		[260, 0],
		[150, 110],
		[-150, -110],
	].map(([x, z]) => ({
		x: x as number,
		z: z as number,
		pick: 16,
		elev: 0,
		width: 0,
	})),
	features: null,
};

test("a spec survives encode -> base64url -> decode, features and all", () => {
	const spec: TrackSpec = {
		...specFromSeed(1234),
		night: true,
		hills: 13,
		crests: 3,
		start: 4095,
		features: [
			{ kind: 1, s: 0, lateral: -8, param: 0 },
			{ kind: 2, s: 2048, lateral: 7, param: 15 },
		],
	};
	spec.points[0] = { x: -511.5, z: 511.5, pick: 0, elev: -16, width: 3 };
	spec.points[1] = { x: 0.5, z: -0.5, pick: 31, elev: 15, width: -4 };
	const text = toBase64Url(encodeSpec(spec));
	expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
	const bytes = fromBase64Url(text);
	expect(bytes && decodeSpec(bytes)).toEqual(quantizeSpec(spec));
	// A link pastes as well as the bare code.
	expect(parseCode(`https://example.com/?c=${text}&x=1`)).toEqual(bytes);
});

test("the CRC rejects any single flipped bit", () => {
	const code = encodeSpec(specFromSeed(7));
	expect(decodeSpec(code)).not.toBeNull();
	for (let bit = 0; bit < code.length * 8; bit++) {
		const bad = code.slice();
		bad[bit >> 3] = (bad[bit >> 3] as number) ^ (1 << (bit & 7));
		expect(decodeSpec(bad)).toBeNull();
	}
	expect(decodeSpec(code.subarray(0, code.length - 1))).toBeNull();
});

test("a track has one code, and the code a short stable key", () => {
	const code = encodeSpec(specFromSeed(42));
	const key = codeKey(code);
	expect(key).toMatch(/^c:[A-Za-z0-9_-]{11}$/);
	expect(trackKey(customSeed(code), code)).toBe(key as string);
	expect(trackKey(42, null)).toBe("s:42");
	expect(codeKey(encodeSpec(specFromSeed(7)))).not.toBe(key);
	// The same spec with the banking flag set but no banked corner (valid
	// CRC) is not a second spelling of the track: it is refused.
	const odd = code.slice();
	odd[0] = (odd[0] as number) | 1;
	odd[odd.length - 1] = crc8(odd.subarray(0, odd.length - 1));
	expect(decodeSpec(odd)).toBeNull();
	expect(codeKey(odd)).toBeNull();
});

test("banked corners round-trip and tilt the road; unbanked codes don't change", () => {
	const plain = specFromSeed(1234);
	const code = encodeSpec(plain);
	// Zero banks are the same spec, byte for byte.
	const zeros = {
		...plain,
		points: plain.points.map((p) => ({ ...p, bank: 0 })),
	};
	expect(encodeSpec(zeros)).toEqual(code);
	const banked: TrackSpec = {
		...plain,
		points: plain.points.map((p, i) => ({ ...p, bank: i === 1 ? 7 : -8 })),
	};
	const bytes = encodeSpec(banked);
	expect(bytes.length).toBeGreaterThan(code.length);
	expect(decodeSpec(bytes)).toEqual(quantizeSpec(banked));
	expect(decodeSpec(code)).toEqual(quantizeSpec(plain));
	// Steeper banking somewhere, and the road stays put in plan.
	const a = trackFromSpec(plain) as Track;
	const b = trackFromSpec(banked) as Track;
	let tilt = 0;
	for (let i = 0; i < a.count; i++)
		tilt = Math.max(
			tilt,
			Math.abs(
				Math.acos(b.normal[i * 3 + 1] as number) -
					Math.acos(a.normal[i * 3 + 1] as number),
			),
		);
	expect(tilt).toBeGreaterThan(0.05);
	expect(b.length).toBeCloseTo(a.length, 6);
});

/** FNV-1a over the track's sample arrays. */
function fingerprint(t: Track): string {
	let h = 0x811c9dc5;
	for (const arr of [t.position, t.normal, t.width, t.curvature]) {
		const b = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
		for (const v of b) h = Math.imul(h ^ v, 0x01000193);
	}
	return `${t.count}:${(h >>> 0).toString(16)}:${t.theme.name}`;
}

test("seeded tracks are bit-identical to before track codes", () => {
	// Golden values recorded from main (ramps included) before track codes. If track generation is
	// changed on purpose, regenerate them.
	const golden: Record<number, string> = {
		1: "1396:537b0142:Amfall Col",
		7: "1318:137e9046:Sorrristone Badlands",
		42: "1419:68f28cd9:Junhaven Coast",
		1234: "1184:d6aef12b:Verrisand Point",
		31337: "1304:78d142d7:Brinlomouth Shores",
		99999: "1432:8167e73:Brinverdust Mesa",
	};
	for (const [seed, fp] of Object.entries(golden))
		expect(fingerprint(generateTrack(Number(seed)))).toBe(fp);
});

test("specFromSeed -> trackFromSpec gives back the seed's track", () => {
	const a = emptyTrackSample();
	for (const seed of [1, 7, 42, 1234]) {
		const g = generateTrack(seed);
		const spec = specFromSeed(seed);
		const t = trackFromSpec(spec);
		if (!t) throw new Error(`seed ${seed}: no track`);
		expect(checkTrack(spec)).toEqual([]);
		expect(t.seed).toBe(customSeed(encodeSpec(spec)));
		expect(Math.abs(t.length - g.length)).toBeLessThan(0.002 * g.length);
		const off = specOffset(seed);
		let lateral = 0;
		let height = 0;
		for (let i = 0; i < 300; i++) {
			sampleTrack(g, (i / 300) * g.length, a);
			const p = projectToTrack(t, a.x - off.x, a.y, a.z - off.z);
			lateral = Math.max(lateral, Math.abs(p.lateral));
			height = Math.max(height, Math.abs(p.height));
		}
		expect(lateral).toBeLessThan(1);
		expect(height).toBeLessThan(0.5);
		// Same jumps and features, in the same places (to the code's grid).
		expect(t.jumps.map((j) => j.ramp)).toEqual(g.jumps.map((j) => j.ramp));
		const fa = trackFeatures(g);
		const fb = trackFeatures(t);
		expect(fb.map((f) => f.kind)).toEqual(fa.map((f) => f.kind));
		fa.forEach((f, i) => {
			expect(Math.abs((fb[i]?.s ?? 0) - f.s)).toBeLessThan(3);
		});
	}
});

test("checkTrack flags a track that crosses itself", () => {
	const kinds = checkTrack(eight).map((i) => i.kind);
	expect(kinds).toContain("clearance");
	// A cusp is caught before building.
	const fold = quantizeSpec(eight);
	fold.points = [
		{ x: 0, z: 0, pick: 0, elev: 0, width: 0 },
		{ x: 300, z: 0, pick: 0, elev: 0, width: 0 },
		{ x: 0, z: 5, pick: 0, elev: 0, width: 0 },
		{ x: 0, z: 200, pick: 0, elev: 0, width: 0 },
	];
	expect(checkTrack(fold).map((i) => i.kind)).toContain("cusp");
});

test("a room refuses a code nobody could race and takes a good one", () => {
	const bad = encodeSpec(eight);
	const good = encodeSpec(specFromSeed(42));
	// Created with a bad code: it races the seed.
	expect(new Room({ seed: 9, code: bad }).state.karts.length).toBeGreaterThan(
		0,
	);
	const room = new Room({ seed: 9, code: bad, lobby: true });
	let now = 0;
	const run = (ticks: number) => {
		for (let i = 0; i < ticks; i++) {
			now += 1000 / TICK_RATE;
			room.advance(now);
		}
	};
	const got: ServerMsg[] = [];
	let toRoom: (d: Uint8Array, reliable: boolean) => void = () => {};
	const conn: Connection = {
		send: (d) => {
			const m = decodeServer(d);
			if (m) got.push(m);
		},
		onMessage: (fn) => {
			toRoom = fn;
		},
		onClose: () => {},
		close: () => {},
	};
	room.join(conn);
	toRoom(encodeClient({ type: Msg.Join, name: "Ada", time: 0 }), true);
	const lastRace = () => {
		for (let i = got.length - 1; i >= 0; i--) {
			const m = got[i];
			if (m?.type === Msg.Race || m?.type === Msg.Welcome) return m.race;
		}
		throw new Error("no race");
	};
	expect(lastRace().seed).toBe(9);
	expect(lastRace().code ?? null).toBeNull();

	const settings = (code: Uint8Array) =>
		encodeClient({
			type: Msg.Settings,
			settings: { seed: 9, laps: 2, items: true, bots: 3, code },
		});
	toRoom(settings(bad), true);
	run(10);
	expect(room.lobby.settings.code).toBeNull();
	expect(room.lobby.settings.laps).toBe(3); // the whole change was refused

	toRoom(settings(good), true);
	run(10);
	expect(room.lobby.settings.seed).toBe(customSeed(good));
	expect(lastRace().seed).toBe(customSeed(good));
	expect(lastRace().code).toEqual(good);
});
