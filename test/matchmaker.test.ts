import { expect, test } from "bun:test";
import {
	ipBucket,
	isContested,
	pickGroup,
	type Searcher,
} from "../cloud/src/grouping.ts";

const rules = { min: 2, max: 8, fillMs: 3000, distinctIp: false };

test("a lone outlier at the head of the queue doesn't block the rest", () => {
	const queue: Searcher[] = [
		{ id: "top", skill: 40, since: 0 },
		{ id: "a", skill: 0, since: 100 },
		{ id: "b", skill: 1, since: 200 },
	];
	// Once a and b have waited out the fill time they match each other,
	// though the top player (queued first) has nobody near.
	const group = pickGroup(queue, 4000, rules);
	expect(group?.map((e) => e.id).sort()).toEqual(["a", "b"]);
	// The window is capped: even after ten minutes the top player isn't
	// thrown in with players 40 below.
	expect(
		pickGroup([queue[0], queue[1]] as Searcher[], 600_000, rules),
	).toBeNull();
});

test("strict ranked keeps one account per address in a match", () => {
	const queue: Searcher[] = [
		{ id: "a", skill: 0, since: 0, ip: "1.2.3.4" },
		{ id: "a2", skill: 0, since: 10, ip: "1.2.3.4" },
		{ id: "b", skill: 0, since: 20, ip: "5.6.7.8" },
	];
	const strict = { ...rules, distinctIp: true };
	expect(pickGroup(queue, 10_000, strict)?.map((e) => e.id)).toEqual([
		"a",
		"b",
	]);
	expect(pickGroup(queue.slice(0, 2), 10_000, strict)).toBeNull();
});

test("IPv6 addresses share a bucket per /64", () => {
	expect(ipBucket("2001:db8::1")).toBe(ipBucket("2001:0db8:0:0:ffff::2"));
	expect(ipBucket("2001:db8:0:1::1")).not.toBe(ipBucket("2001:db8::1"));
	expect(ipBucket("::ffff:10.0.0.1")).toBe("10.0.0.1");
	expect(ipBucket("10.0.0.1")).toBe("10.0.0.1");
});

test("wins count only when two signed-in accounts actually raced", () => {
	const kart = (id: string | null, laps: number, finishTick = -1) => ({
		kart: 0,
		place: 1,
		finishTick,
		name: "",
		human: true,
		id,
		left: false,
		laps,
	});
	const race = (...karts: ReturnType<typeof kart>[]) => ({
		raceId: 1,
		seed: 1,
		tick: 0,
		karts,
	});
	const host = kart("host", 1, 900);
	expect(isContested(race(host, kart("rival", 0.9)))).toBe(true);
	// An anonymous socket, the host's second tab, an idle signed-in tab.
	expect(isContested(race(host, kart(null, 1, 950)))).toBe(false);
	expect(isContested(race(host, kart("host", 1, 950)))).toBe(false);
	expect(isContested(race(host, kart("idle", 0)))).toBe(false);
});
