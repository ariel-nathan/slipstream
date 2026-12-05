/**
 * The daily track: everyone gets the same seed for the same UTC day.
 * Links still carry the numeric seed so they keep working after midnight.
 */

function utcDay(date: Date): number {
	return (
		date.getUTCFullYear() * 10000 +
		(date.getUTCMonth() + 1) * 100 +
		date.getUTCDate()
	);
}

/** Seed for the given day, in the same 1..99999 range as random seeds. */
export function dailySeed(date = new Date()): number {
	let h = utcDay(date);
	h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
	h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
	h ^= h >>> 16;
	return 1 + ((h >>> 0) % 99999);
}

/** "5 Dec", for the track card. */
export function dailyLabel(date = new Date()): string {
	return date.toLocaleDateString(undefined, {
		day: "numeric",
		month: "short",
		timeZone: "UTC",
	});
}
