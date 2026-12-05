/**
 * Headless 12-bot race: `bun scripts/sim-race.ts [seed] [--many] [--noitems]`.
 * Prints the track, lap times, results, driving stats and sim cost per tick.
 */
import {
	botInput,
	createWorld,
	DT,
	generateTrack,
	HIT_SAFE_TICKS,
	HIT_TICKS,
	type Input,
	type KartState,
	MAX_KARTS,
	START_GOOD_BOOST_TICKS,
	START_PERFECT_BOOST_TICKS,
	stepWorld,
	TICK_RATE,
} from "../src/sim/index.ts";

export interface RaceStats {
	seed: number;
	name: string;
	length: number;
	ticks: number;
	finished: number;
	winnerTime: number;
	lastTime: number;
	bestLap: number;
	placeChanges: number;
	drifts: number;
	driftBoosts: [number, number, number];
	respawns: number;
	wallHits: number;
	jumps: number;
	fizzles: number;
	/** Start results: perfect / good boosts and stalls. */
	starts: [number, number, number];
	/** Item hits (knocks) and items used. */
	hits: number;
	itemsUsed: number;
	/** Spearman rank correlation of skill with finishing order (1 = the most skilled always win). */
	skillCorr: number;
	usPerTickSim: number;
	usPerTickBots: number;
}

export function botSkill(i: number, n: number): number {
	return 0.55 + (0.4 * i) / Math.max(1, n - 1);
}

export function runRace(
	seed: number,
	verbose: boolean,
	items = true,
): RaceStats {
	const t0 = performance.now();
	const track = generateTrack(seed);
	const genMs = performance.now() - t0;
	const n = MAX_KARTS;
	const world = createWorld(track, n, { items });
	const skills = Array.from({ length: n }, (_, i) => botSkill(n - 1 - i, n));
	const inputs: Input[] = [];
	const lapTicks: number[][] = Array.from({ length: n }, () => []);
	const lastLap = world.karts.map((k) => k.lap);
	const prevDrift = world.karts.map(() => 0);
	const prevLevel = world.karts.map(() => 0);
	const prevBoost = world.karts.map(() => 0);
	const prevPlace = world.karts.map((k) => k.place);
	const prevItem = world.karts.map(() => 0);
	let hits = 0;
	let itemsUsed = 0;
	let placeChanges = 0;
	let drifts = 0;
	const driftBoosts: [number, number, number] = [0, 0, 0];
	let respawns = 0;
	let wallHits = 0;
	let jumps = 0;
	let fizzles = 0;
	const starts: [number, number, number] = [0, 0, 0];
	let simTime = 0;
	let botTime = 0;
	const maxTicks = TICK_RATE * 60 * 8;
	while (world.phase !== "finished" && world.tick < maxTicks) {
		const b0 = performance.now();
		for (let i = 0; i < n; i++)
			inputs[i] = botInput(world, track, i, skills[i] as number);
		const b1 = performance.now();
		stepWorld(world, track, inputs);
		simTime += performance.now() - b1;
		botTime += b1 - b0;
		if (world.phase === "racing" && world.tick === world.phaseTick)
			for (const k of world.karts) {
				if (k.boost === START_PERFECT_BOOST_TICKS) starts[0]++;
				else if (k.boost === START_GOOD_BOOST_TICKS) starts[1]++;
				else if (k.stall > 0) starts[2]++;
			}
		for (let i = 0; i < n; i++) {
			const k = world.karts[i] as KartState;
			if (k.lap !== lastLap[i]) {
				if ((k.lap as number) > (lastLap[i] as number))
					lapTicks[i]?.push(world.tick);
				lastLap[i] = k.lap;
			}
			if (k.drift !== 0 && prevDrift[i] === 0) drifts++;
			const lvl = prevLevel[i] as number;
			if (
				k.drift === 0 &&
				prevDrift[i] !== 0 &&
				lvl > 0 &&
				k.boost > (prevBoost[i] as number)
			)
				driftBoosts[lvl - 1] = (driftBoosts[lvl - 1] ?? 0) + 1;
			if (k.grace === 90) respawns++;
			if (k.hit === HIT_TICKS + HIT_SAFE_TICKS) hits++;
			if (prevItem[i] !== 0 && k.item === 0) itemsUsed++;
			prevItem[i] = k.item;
			if (k.bump > 3) wallHits++;
			if (k.air === 20) jumps++;
			if (k.drift === 0 && prevDrift[i] !== 0 && prevLevel[i] === 0) fizzles++;
			if (
				world.phase === "racing" &&
				world.tick > 180 + 300 &&
				k.place !== prevPlace[i]
			)
				placeChanges++;
			prevDrift[i] = k.drift;
			prevLevel[i] = k.driftLevel;
			prevBoost[i] = k.boost;
			prevPlace[i] = k.place;
		}
	}
	const start = 180;
	const times = world.karts.map((k) =>
		k.finishTick >= 0 ? (k.finishTick - start) * DT : -1,
	);
	const finished = times.filter((t) => t >= 0).length;
	let bestLap = Number.POSITIVE_INFINITY;
	const laps = lapTicks.map((ticks) => {
		const out: number[] = [];
		for (let j = 1; j < ticks.length; j++)
			out.push(((ticks[j] as number) - (ticks[j - 1] as number)) * DT);
		for (const l of out) bestLap = Math.min(bestLap, l);
		return out;
	});
	const ft = times.filter((t) => t >= 0);
	// Skills are distinct, so skill rank i (0 = best) vs place: 1 - 6 sum d^2 / (n (n^2 - 1)).
	const byskill = world.karts
		.map((k) => k.id)
		.sort((a, b) => (skills[b] as number) - (skills[a] as number));
	let d2 = 0;
	for (let r = 0; r < n; r++) {
		const d = r + 1 - (world.karts[byskill[r] as number] as KartState).place;
		d2 += d * d;
	}
	const skillCorr = 1 - (6 * d2) / (n * (n * n - 1));
	const stats: RaceStats = {
		seed,
		name: track.theme.name,
		length: track.length,
		ticks: world.tick,
		finished,
		winnerTime: Math.min(...ft),
		lastTime: Math.max(...ft),
		bestLap,
		placeChanges,
		drifts,
		driftBoosts,
		respawns,
		wallHits,
		jumps,
		fizzles,
		starts,
		hits,
		itemsUsed,
		skillCorr,
		usPerTickSim: (simTime * 1000) / world.tick,
		usPerTickBots: (botTime * 1000) / world.tick,
	};
	if (verbose) {
		console.log(
			`seed ${seed}: "${track.theme.name}"  ${track.length.toFixed(0)} m, ${track.count} samples, generated in ${genMs.toFixed(1)} ms`,
		);
		const sorted = [...world.karts].sort((a, b) => a.place - b.place);
		for (const k of sorted) {
			const t = times[k.id] as number;
			console.log(
				`  P${String(k.place).padStart(2)}  kart ${String(k.id).padStart(2)}  skill ${(skills[k.id] as number).toFixed(2)}  ${t >= 0 ? `${t.toFixed(2)} s` : "  DNF  "}  laps ${(laps[k.id] ?? []).map((l) => l.toFixed(2)).join(" / ")}`,
			);
		}
		console.log(
			`  best lap ${bestLap.toFixed(2)} s · place changes ${placeChanges} · drifts ${drifts} (boosts L1/L2/L3 ${driftBoosts.join("/")}) · respawns ${respawns} · hard bumps ${wallHits} · jumps ${jumps} · fizzled drifts ${fizzles} · starts perfect/good/stall ${starts.join("/")} · items used ${itemsUsed} · hits ${hits} · skill/result correlation ${skillCorr.toFixed(2)}`,
		);
		console.log(
			`  sim ${stats.usPerTickSim.toFixed(1)} µs/tick · bots ${stats.usPerTickBots.toFixed(1)} µs/tick · ${world.tick} ticks`,
		);
	}
	return stats;
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const seedArg = args.find((a) => !a.startsWith("--"));
	const items = !args.includes("--noitems");
	if (args.includes("--many")) {
		const count = Number(seedArg ?? 20);
		const all: RaceStats[] = [];
		for (let s = 1; s <= count; s++) {
			const r = runRace(s, false, items);
			all.push(r);
			console.log(
				`${String(s).padStart(3)} ${r.name.padEnd(28)} ${r.length.toFixed(0).padStart(5)} m  fin ${r.finished}/12  win ${r.winnerTime.toFixed(1)}s last ${r.lastTime.toFixed(1)}s best ${r.bestLap.toFixed(1)}s  pc ${r.placeChanges}  drifts ${r.drifts} (${r.driftBoosts.join("/")}) resp ${r.respawns} bumps ${r.wallHits} jumps ${r.jumps} fizz ${r.fizzles} start ${r.starts.join("/")} items ${r.itemsUsed} hits ${r.hits} skill ${r.skillCorr.toFixed(2)}  ${r.usPerTickSim.toFixed(0)}+${r.usPerTickBots.toFixed(0)}µs`,
			);
		}
		const avg = (f: (r: RaceStats) => number) =>
			all.reduce((a, r) => a + f(r), 0) / all.length;
		console.log(
			`avg best lap ${avg((r) => r.bestLap).toFixed(1)} s, spread ${avg((r) => r.lastTime - r.winnerTime).toFixed(1)} s, place changes ${avg((r) => r.placeChanges).toFixed(1)}, respawns ${avg((r) => r.respawns).toFixed(2)}, drifts ${avg((r) => r.drifts).toFixed(0)}, boosts ${avg((r) => r.driftBoosts[0] + r.driftBoosts[1] + r.driftBoosts[2]).toFixed(0)}, fizz ${avg((r) => r.fizzles).toFixed(1)}, bumps ${avg((r) => r.wallHits).toFixed(0)}, items ${avg((r) => r.itemsUsed).toFixed(0)}, hits ${avg((r) => r.hits).toFixed(1)}, finished ${avg((r) => r.finished).toFixed(2)}/12, skill corr ${avg((r) => r.skillCorr).toFixed(2)}, sim ${avg((r) => r.usPerTickSim).toFixed(0)} µs/tick`,
		);
	} else {
		runRace(Number(seedArg ?? 1), true, items);
	}
}
