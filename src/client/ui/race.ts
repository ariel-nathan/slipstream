/**
 * Watches sim frames and derives what the sim doesn't store: lap times,
 * best laps, race clock, and edge events (countdown ticks, laps, finish).
 */
import {
	COUNTDOWN_TICKS,
	type Phase,
	TICK_RATE,
	type World,
} from "../../sim/index.ts";

export interface KartRecord {
	lap: number;
	lapStart: number;
	laps: number[];
	best: number;
	/** Seconds, or -1 while racing. */
	finish: number;
}

export interface RaceListener {
	countdown(n: number): void;
	go(): void;
	/** Local player completed a lap; `current` is the lap now being driven (1-based). */
	lap(current: number, final: boolean, lapTime: number, best: boolean): void;
	finish(place: number): void;
}

export class RaceTracker {
	raceStartTick = COUNTDOWN_TICKS;
	records: KartRecord[] = [];
	private lastTick = -1;
	private lastPhase: Phase | null = null;
	private lastCount = -1;
	private localFinished = false;
	private sawRacing = false;

	constructor(public listener: Partial<RaceListener> = {}) {}

	reset(): void {
		this.records = [];
		this.lastTick = -1;
		this.lastPhase = null;
		this.lastCount = -1;
		this.localFinished = false;
		this.sawRacing = false;
		this.raceStartTick = COUNTDOWN_TICKS;
	}

	/** True once a racing phase was observed since the last reset. */
	get started(): boolean {
		return this.sawRacing;
	}

	observe(w: World, local: number, emit: boolean): void {
		if (w.tick < this.lastTick) this.reset();
		this.lastTick = w.tick;
		const L = this.listener;

		if (w.phase === "countdown") {
			const rem = COUNTDOWN_TICKS - (w.tick - w.phaseTick);
			const n = Math.ceil(rem / TICK_RATE);
			if (n !== this.lastCount && n >= 1 && n <= 3) {
				this.lastCount = n;
				if (emit) L.countdown?.(n);
			}
			this.raceStartTick = w.phaseTick + COUNTDOWN_TICKS;
		} else if (w.phase === "racing") {
			this.sawRacing = true;
			if (this.lastPhase !== "racing") {
				this.raceStartTick = w.phaseTick;
				// Only cheer GO if we saw the start (not when joining late).
				if (emit && w.tick - w.phaseTick < TICK_RATE / 2) L.go?.();
			}
		}
		this.lastPhase = w.phase;

		for (let i = 0; i < w.karts.length; i++) {
			const k = w.karts[i];
			if (!k) continue;
			let r = this.records[i];
			if (!r) {
				r = {
					lap: k.lap,
					lapStart: this.raceStartTick,
					laps: [],
					best: 0,
					finish: -1,
				};
				this.records[i] = r;
			}
			// r.lap is the furthest lap reached: reversing over the line drops k.lap,
			// and re-crossing it must not count as a (very short) new lap.
			if (k.lap > r.lap) {
				if (k.lap >= 1 && w.phase !== "countdown") {
					// The exact crossing tick, not the frame that first saw it.
					const at = k.lapTick >= 0 ? k.lapTick : w.tick;
					const t = (at - r.lapStart) / TICK_RATE;
					const isBest = r.best === 0 || t < r.best;
					if (r.laps.length < w.laps) {
						r.laps.push(t);
						if (isBest) r.best = t;
					}
					r.lapStart = at;
					if (i === local && emit && k.lap < w.laps)
						L.lap?.(
							k.lap + 1,
							k.lap + 1 === w.laps,
							t,
							isBest && r.laps.length > 1,
						);
				} else r.lapStart = Math.max(this.raceStartTick, r.lapStart);
				r.lap = k.lap;
			}

			if (k.finishTick >= 0 && r.finish < 0) {
				r.finish = (k.finishTick - this.raceStartTick) / TICK_RATE;
				if (r.laps.length < w.laps) {
					const t = (k.finishTick - r.lapStart) / TICK_RATE;
					if (t > 0) {
						r.laps.push(t);
						if (r.best === 0 || t < r.best) r.best = t;
					}
				}
				if (i === local && !this.localFinished) {
					this.localFinished = true;
					if (emit) L.finish?.(k.place);
				}
			}
		}
	}

	/** Seconds since the start for a kart (frozen at its finish). */
	time(w: World, i: number, alpha: number): number {
		const r = this.records[i];
		if (r && r.finish >= 0) return r.finish;
		if (w.phase === "countdown") return 0;
		return Math.max(0, (w.tick + alpha - this.raceStartTick) / TICK_RATE);
	}

	/** Current lap time for a kart. */
	lapTime(w: World, i: number, alpha: number): number {
		const r = this.records[i];
		if (!r || w.phase === "countdown") return 0;
		if (r.finish >= 0) return r.laps[r.laps.length - 1] ?? 0;
		return Math.max(0, (w.tick + alpha - r.lapStart) / TICK_RATE);
	}
}
