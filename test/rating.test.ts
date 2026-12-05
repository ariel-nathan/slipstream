import { expect, test } from "bun:test";
import { defaultRating, ordinal, rate } from "../cloud/src/rating.ts";

test("a 4-player race moves ratings the right way", () => {
	const before = [0, 1, 2, 3].map(defaultRating);
	// Finishing order: player 2 wins, then 0, 3, 1.
	const ranks = [2, 4, 1, 3];
	const after = rate(before, ranks);
	const byPlace = [2, 0, 3, 1].map((i) => after[i]?.mu ?? 0);
	// Better places end higher, and the field splits around the start.
	for (let p = 1; p < byPlace.length; p++)
		expect(byPlace[p - 1] as number).toBeGreaterThan(byPlace[p] as number);
	expect(after[2]?.mu).toBeGreaterThan(25);
	expect(after[1]?.mu).toBeLessThan(25);
	// Everyone is a little more certain after a race.
	for (const r of after) expect(r.sigma).toBeLessThan(before[0]?.sigma ?? 0);

	// An upset moves more than the expected result.
	const strong = { mu: 32, sigma: 4 };
	const weak = { mu: 20, sigma: 4 };
	const field = [strong, weak, defaultRating(), defaultRating()];
	const expected = rate(field, [1, 4, 2, 3]);
	const upset = rate(field, [4, 1, 2, 3]);
	const gain = (r: typeof expected, i: number) =>
		ordinal(r[i] ?? strong) - ordinal(field[i] ?? strong);
	expect(gain(upset, 1)).toBeGreaterThan(gain(expected, 0));
});
