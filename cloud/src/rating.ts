/**
 * OpenSkill rating: the Weng-Lin (2011) Bayesian approximation with the
 * Plackett-Luce model, for free-for-all races (every player is a team of
 * one). Same defaults as the openskill libraries: mu 25, sigma 25/3,
 * beta sigma/2, kappa 1e-4, gamma = sigma/c.
 *
 * Pure math, no I/O; it never runs inside the deterministic sim.
 */

export interface Rating {
	mu: number;
	sigma: number;
}

export const MU = 25;
export const SIGMA = MU / 3;
const BETA = SIGMA / 2;
const KAPPA = 0.0001;

export function defaultRating(): Rating {
	return { mu: MU, sigma: SIGMA };
}

/**
 * New ratings after one race. `ranks[i]` is player i's finishing rank
 * (1 = winner; equal ranks are ties). Returns ratings in input order.
 */
export function rate(
	ratings: readonly Rating[],
	ranks: readonly number[],
): Rating[] {
	const n = ratings.length;
	if (n < 2) return ratings.map((r) => ({ ...r }));
	const betaSq = BETA * BETA;
	let sum = 0;
	for (const r of ratings) sum += r.sigma * r.sigma + betaSq;
	const c = Math.sqrt(sum);
	const expMu = ratings.map((r) => Math.exp(r.mu / c));
	const rank = (i: number) => ranks[i] ?? n;
	// sumQ[q]: sum of exp(mu/c) over everyone ranked at or below q.
	// a[q]: how many players share q's rank.
	const sumQ = new Array<number>(n).fill(0);
	const a = new Array<number>(n).fill(0);
	for (let q = 0; q < n; q++)
		for (let i = 0; i < n; i++) {
			if (rank(i) >= rank(q)) sumQ[q] = (sumQ[q] ?? 0) + (expMu[i] ?? 0);
			if (rank(i) === rank(q)) a[q] = (a[q] ?? 0) + 1;
		}
	return ratings.map((r, i) => {
		let omega = 0;
		let delta = 0;
		for (let q = 0; q < n; q++) {
			if (rank(q) > rank(i)) continue;
			const quotient = (expMu[i] ?? 0) / (sumQ[q] ?? 1);
			const share = 1 / (a[q] ?? 1);
			omega += (i === q ? 1 - quotient : -quotient) * share;
			delta += quotient * (1 - quotient) * share;
		}
		const sigmaSq = r.sigma * r.sigma;
		const gamma = r.sigma / c;
		omega *= sigmaSq / c;
		delta *= (gamma * sigmaSq) / (c * c);
		return {
			mu: r.mu + omega,
			sigma: r.sigma * Math.sqrt(Math.max(1 - delta, KAPPA)),
		};
	});
}

/** Conservative skill estimate (mu - 3 sigma), 0 for a new player. */
export function ordinal(r: Rating): number {
	return r.mu - 3 * r.sigma;
}

/** The number players see: ordinal scaled to whole points, never negative. */
export function displayRating(r: Rating): number {
	return Math.max(0, Math.round(ordinal(r) * 100));
}

/** Ranked races before a tier is shown. */
export const PLACEMENT_RACES = 5;

export function tierOf(r: Rating, races: number): string {
	if (races < PLACEMENT_RACES) return "Placement";
	const d = displayRating(r);
	if (d >= 3400) return "Diamond";
	if (d >= 2600) return "Platinum";
	if (d >= 1800) return "Gold";
	if (d >= 1000) return "Silver";
	return "Bronze";
}
