// Looks arrive from untrusted clients (Join) and storage: cleaning must
// always yield a valid, minimal Looks, and the wire encoding must round-trip.
import { expect, test } from "bun:test";
import {
	cleanLooks,
	DEFAULT_LOOKS,
	decodeLooks,
	encodeLooks,
	LOOKS_KEYS,
	LOOKS_RANGES,
	type Looks,
	raceLooks,
} from "../src/net/looks.ts";
import { decodeClient, encodeClient, Msg } from "../src/net/protocol.ts";

const valid = (l: Looks) =>
	LOOKS_KEYS.every(
		(k) => Number.isInteger(l[k]) && l[k] >= 0 && l[k] < LOOKS_RANGES[k],
	);

test("hostile looks are cleaned to valid values", () => {
	for (const raw of [null, 7, "x", [1, 2], undefined])
		expect(cleanLooks(raw)).toBeNull();
	const evil = JSON.parse(
		'{"body":1e9,"paint":-5,"accent":"3","wheel":NaN,"helmet":2.9,"number":42,"__proto__":{"body":1},"extra":"<script>"}'.replace(
			"NaN",
			"null",
		),
	);
	const l = cleanLooks(evil) as Looks;
	expect(valid(l)).toBe(true);
	expect(Object.keys(l).sort()).toEqual([...LOOKS_KEYS].sort());
	expect(l.body).toBe(LOOKS_RANGES.body - 1);
	expect(l.paint).toBe(0);
	expect(l.accent).toBe(DEFAULT_LOOKS.accent); // strings are not numbers
	expect(l.wheel).toBe(DEFAULT_LOOKS.wheel);
	expect(l.helmet).toBe(2);
	expect(l.number).toBe(42);
	// Any byte string decodes to valid looks (short, long, all 0xff).
	for (const bytes of [new Uint8Array(0), new Uint8Array(40).fill(255)])
		expect(valid(decodeLooks(bytes))).toBe(true);
});

test("looks survive Join; bots never take a player's paint", () => {
	const mine: Looks = { ...DEFAULT_LOOKS, body: 3, paint: 4, number: 99 };
	expect(decodeLooks(encodeLooks(mine))).toEqual(mine);
	const join = decodeClient(
		encodeClient({ type: Msg.Join, name: "A", time: 1, looks: mine }),
	);
	expect(join?.type === Msg.Join && join.looks).toEqual(mine);
	const all = raceLooks(123, 12, [null, null, null, null, mine]);
	expect(all[4]).toBe(mine);
	expect(new Set(all.map((l) => l.paint)).size).toBe(12);
	expect(raceLooks(123, 12, [])).toEqual(raceLooks(123, 12, []));
});
