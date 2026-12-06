// The track's environment as the client shows it. Three-free so the shell can
// import it. `?theme=canyon` (or an index, 0-5) overrides the look for
// testing; it is cosmetic only, so the sim track (and online play) is unchanged.
import {
	ALL_ENVIRONMENTS,
	type Environment,
	type Track,
} from "../sim/index.ts";

export const ENV_LABEL: Record<Environment, string> = {
	meadow: "Meadow",
	canyon: "Canyon",
	alpine: "Alpine",
	coast: "Coast",
	skyway: "Skyway",
	city: "City",
};

function parseOverride(): Environment | null {
	if (typeof location === "undefined") return null;
	const raw = new URLSearchParams(location.search).get("theme");
	if (!raw) return null;
	const v = raw.trim().toLowerCase();
	const byName = ALL_ENVIRONMENTS.find((e) => e === v);
	if (byName) return byName;
	const i = Number(v);
	return Number.isInteger(i)
		? (ALL_ENVIRONMENTS[
				((i % ALL_ENVIRONMENTS.length) + ALL_ENVIRONMENTS.length) %
					ALL_ENVIRONMENTS.length
			] ?? null)
		: null;
}

const override = parseOverride();

/** Environment to draw `track` in (the seed's, unless ?theme= overrides it). */
export function trackEnv(track: Track): Environment {
	return override ?? track.theme.env;
}

/** Title line: "Quiltabrook Raceway · Meadow" (no repeat for "Sorrstone Canyon"). */
export function trackTitle(track: Track): string {
	const name = track.theme.name;
	const label = ENV_LABEL[trackEnv(track)];
	return name.toLowerCase().includes(label.toLowerCase())
		? name
		: `${name} · ${label}`;
}
