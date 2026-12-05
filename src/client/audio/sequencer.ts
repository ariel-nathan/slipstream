/**
 * Step clock for the music: maps 16th-note steps to AudioContext times so
 * notes are scheduled ahead on the audio clock (lookahead scheduling), never
 * timed by setTimeout. Pure (no Web Audio), so it is unit-tested.
 */

/** 16th-note steps per beat and per 4/4 bar. */
export const STEPS_PER_BEAT = 4;
export const STEPS_PER_BAR = 16;

/** Seconds per 16th-note step at `bpm`. */
export function stepDur(bpm: number): number {
	return 60 / (bpm * STEPS_PER_BEAT);
}

/**
 * A grid of steps anchored at (time, step). A tempo change re-anchors at the
 * step it takes effect on, so step times stay continuous across it.
 */
export class StepClock {
	private t0: number;
	private s0 = 0;
	private dt: number;
	private pending: { step: number; bpm: number } | null = null;
	/** Next step not handed out yet. */
	next = 0;
	bpm: number;

	constructor(bpm: number, startTime: number) {
		this.bpm = bpm;
		this.dt = stepDur(bpm);
		this.t0 = startTime;
	}

	/** Seconds per step at the current tempo. */
	get step(): number {
		return this.dt;
	}

	/** Start time of `step` on the current grid (a pending change not applied yet). */
	timeOf(step: number): number {
		return this.t0 + (step - this.s0) * this.dt;
	}

	/** Change tempo from `step` on (a future step, normally a bar line). */
	setTempoAt(step: number, bpm: number): void {
		if (step <= this.next) this.apply(Math.max(step, this.next), bpm);
		else this.pending = { step, bpm };
	}

	/** Step a pending tempo change takes effect on, or -1. */
	get pendingStep(): number {
		return this.pending ? this.pending.step : -1;
	}

	private apply(step: number, bpm: number) {
		this.t0 = this.timeOf(step);
		this.s0 = step;
		this.bpm = bpm;
		this.dt = stepDur(bpm);
		this.pending = null;
	}

	/**
	 * Calls `play(step, time)` for every step starting before `until`, in
	 * order, each once. If the clock fell behind `now` (a long main-thread
	 * stall), the missed steps are dropped rather than played late in a
	 * burst: the grid is kept, so the music stays on the beat.
	 */
	take(now: number, until: number, play: (step: number, t: number) => void) {
		while (this.timeOf(this.next) < now - this.dt * 0.5)
			this.skip(
				Math.max(1, Math.ceil((now - this.timeOf(this.next)) / this.dt)),
			);
		for (;;) {
			const p = this.pending;
			if (p && this.next >= p.step) this.apply(p.step, p.bpm);
			const t = this.timeOf(this.next);
			if (t >= until) return;
			play(this.next, t);
			this.next++;
		}
	}

	/** Advance `n` steps without playing them (honouring a pending tempo). */
	private skip(n: number) {
		const end = this.next + n;
		const p = this.pending;
		if (p && p.step <= end) this.apply(p.step, p.bpm);
		this.next = end;
	}
}
