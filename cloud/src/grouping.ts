/**
 * Pure matchmaking rules (no Workers APIs, so tests can import them): who
 * forms a ranked match, which addresses count as "the same place", and
 * which casual races count for wins.
 */
import type { RaceResult } from "../../src/server/room.ts";

/** Laps a human must cover (or finish) to count as having raced. */
const RACED_LAPS = 0.5;

/**
 * Casual / private: a race counts for wins and podiums only when at least
 * two distinct signed-in accounts actually raced it (stayed, and finished or
 * covered RACED_LAPS). An anonymous socket, a second connection of the same
 * account, or an idle tab on the grid makes nobody a winner.
 */
export function isContested(result: RaceResult): boolean {
	const raced = new Set<string>();
	for (const k of result.karts)
		if (
			k.human &&
			k.id !== null &&
			!k.left &&
			(k.finishTick >= 0 || k.laps >= RACED_LAPS)
		)
			raced.add(k.id);
	return raced.size >= 2;
}

export interface Searcher {
	id: string;
	/** Conservative skill (mu - 3 sigma). */
	skill: number;
	/** When the search started (ms). */
	since: number;
	/** Address bucket (ipBucket), for the one-per-address rule. */
	ip?: string;
}

export interface GroupRules {
	/** Players needed to start once the anchor has waited fillMs. */
	min: number;
	/** A full race: starts at once. */
	max: number;
	fillMs: number;
	/** Strict ranked: at most one account per address bucket in a match. */
	distinctIp: boolean;
}

/** The rating window (in mu - 3 sigma) starts here... */
export const WINDOW_START = 5;
/** ...grows this much per second of waiting... */
export const WINDOW_GROWTH = 0.5;
/** ...and stops here, so a long wait never matches across the whole ladder. */
export const WINDOW_MAX = 20;

export function ratingWindow(waitedMs: number): number {
	return Math.min(
		WINDOW_MAX,
		WINDOW_START + (WINDOW_GROWTH * Math.max(0, waitedMs)) / 1000,
	);
}

/**
 * The first match the queue allows: each searcher in turn (oldest first)
 * anchors a group of everyone within its rating window. A group is a match
 * when it fills a race, or holds `min` once its anchor waited `fillMs`.
 * Trying every anchor means one searcher nobody is near (a top player at
 * quiet hours) never blocks the players queued behind it.
 */
export function pickGroup<T extends Searcher>(
	queue: readonly T[],
	now: number,
	rules: GroupRules,
): T[] | null {
	const byAge = [...queue].sort((a, b) => a.since - b.since);
	for (const anchor of byAge) {
		const waited = now - anchor.since;
		const window = ratingWindow(waited);
		const group: T[] = [anchor];
		const ids = new Set([anchor.id]);
		const ips = new Set(anchor.ip ? [anchor.ip] : []);
		for (const e of byAge) {
			if (group.length >= rules.max) break;
			if (ids.has(e.id) || Math.abs(e.skill - anchor.skill) > window) continue;
			if (rules.distinctIp && e.ip) {
				if (ips.has(e.ip)) continue;
				ips.add(e.ip);
			}
			ids.add(e.id);
			group.push(e);
		}
		if (group.length >= rules.max) return group;
		if (group.length >= rules.min && waited >= rules.fillMs) return group;
	}
	return null;
}

/**
 * Rate-limit and same-player bucket for an address: IPv4 as is, IPv6 by its
 * /64 (one home or phone usually gets a whole /64, so counting single
 * addresses would let it make endless accounts).
 */
export function ipBucket(raw: string): string {
	const ip = raw.trim().toLowerCase().replace(/%.*$/, "");
	if (!ip.includes(":")) return ip;
	// IPv4-mapped (::ffff:1.2.3.4): the IPv4 address.
	const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
	if (v4 && /^(?:0{0,4}:)*:?ffff:/.test(ip)) return v4[1] as string;
	const [head = "", tail] = ip.split("::", 2);
	const h = head ? head.split(":") : [];
	const t = tail ? tail.split(":") : [];
	const groups =
		tail === undefined
			? h
			: [
					...h,
					...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"),
					...t,
				];
	const prefix = groups
		.slice(0, 4)
		.map((g) => (Number.parseInt(g, 16) || 0).toString(16));
	while (prefix.length < 4) prefix.push("0");
	return `${prefix.join(":")}::/64`;
}
