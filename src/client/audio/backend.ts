/**
 * What both backends (faust.ts, graph.ts) share: the per-frame model of the
 * player's engine, tyres and the nearest other karts, the edge events
 * (drift chimes, boost hits, bumps), and the one-shots written once against
 * the Synth in score.ts and items.ts. A backend only turns the numbers into
 * sound: DSP controls for Faust, node parameters for the graph.
 */

import { type ItemSound, itemSound } from "./items.ts";
import type { NoiseFilter, Synth, Wave } from "./score.ts";
import * as score from "./score.ts";
import {
	type AudioFrame,
	assignBots,
	type Backend,
	BOT_VOICES,
	clamp01,
	DRIFT_HIT,
	F_IDLE,
	F_TOP,
	gearFor,
	gearRpm,
	type ImpactKind,
	MIX,
	nextGear,
	placeKart,
	SQUEAL,
	type StartResult,
	TOP_SPEED,
} from "./shared.ts";

/** The player's engine this frame (see BaseAudio.update). */
export interface EngineState {
	/** 0..1, fades in while there is a player kart. */
	on: number;
	load: number;
	/** Speed fraction of the top of the rev range. */
	s: number;
	rpm: number;
	/** rpm capped at 1. */
	rpmC: number;
	/** 0..1, follows boosting. */
	surge: number;
	/** Shifted up a gear this frame. */
	shifted: boolean;
}

/** One other kart's voice this frame, or null to fade it out. */
export interface BotState {
	freq: number;
	cutoff: number;
	pan: number;
	gain: number;
}

export abstract class BaseAudio implements Backend, Synth {
	abstract calm: boolean;

	private lastT = 0;
	private engineOn = 0;
	private gear = 0;
	private surge = 0;
	private sqJit = 0;
	private prevLevel = 0;
	private lastLevel = 0;
	private prevDrift = 0;
	private prevBoost = false;
	private prevBump = 0;
	private lastBumpAt = -1;
	private pendingStart: { result: "perfect" | "good"; at: number } | null =
		null;
	private botKarts: number[] = new Array(BOT_VOICES).fill(-1);
	private botDist: number[] = new Array(BOT_VOICES).fill(0);

	constructor(protected ctx: BaseAudioContext) {}

	get ready(): boolean {
		return this.ctx.state === "running";
	}

	get now(): number {
		return this.ctx.currentTime + 0.005;
	}

	abstract setVolume(volume: number, muted: boolean): void;
	/** World loudness (engines, tyres, boosts): 1 racing, ~0.3 on the title, 0 when paused. */
	abstract setEngineMix(mix: number): void;
	abstract tone(
		freq: number,
		at: number,
		dur: number,
		wave: Wave,
		gain: number,
		endFreq?: number,
		world?: boolean,
		attack?: number,
	): void;
	abstract noise(
		at: number,
		dur: number,
		type: NoiseFilter,
		f0: number,
		f1: number,
		gain: number,
		q?: number,
		world?: boolean,
		attack?: number,
	): void;

	/** Player engine targets for this frame. */
	protected abstract engine(t: number, e: EngineState): void;
	/**
	 * Tyre targets: squeal centre `sq` (Hz), drift charge `level` (0..3) and
	 * the drift layer's level `amt` (0 when not drifting).
	 */
	protected abstract tyres(
		t: number,
		speed: number,
		sq: number,
		level: number,
		amt: number,
		drifting: boolean,
	): void;
	/** Speed air rush level. */
	protected abstract air(t: number, level: number): void;
	/** Other kart voice i. */
	protected abstract bot(i: number, t: number, b: BotState | null): void;
	/**
	 * Boost hit, strength g (0.5 drift1 … 1 drift3), with a duck of the
	 * engine/world so it punches through; the roar sustains until boostEnd().
	 */
	protected abstract boostHit(g: number): void;
	protected abstract boostEnd(): void;
	/** Wall or kart bump, strength s 0..1. */
	protected abstract thump(s: number): void;
	/** Bump or finish impact body, strength g. */
	protected abstract impactBody(kind: "bump" | "finish", g: number): void;

	/** Per-frame continuous update. Cheap: only parameter targets. */
	update(f: AudioFrame): void {
		if (!this.ready) return;
		const t = this.ctx.currentTime;
		const dt = Math.min(0.1, Math.max(0.001, t - this.lastT));
		this.lastT = t;
		const p = f.player;

		// ---- Player engine
		this.engineOn += ((p ? 1 : 0) - this.engineOn) * 0.1;
		const speed = p ? p.speed : 0;
		const boost = p?.boosting === true;
		const load = boost ? 1 : p ? clamp01((f.throttle - 0.15) / 0.85) : 0;
		const s = speed / TOP_SPEED;
		// Gear with hysteresis so it never hunts at a boundary.
		const prevGear = this.gear;
		this.gear = nextGear(s, this.gear);
		let rpm = gearRpm(s, this.gear);
		rpm += 0.3 * load * Math.max(0, 1 - s * 6); // blipping on the spot
		const rpmC = Math.min(1, rpm);
		this.surge +=
			((boost ? 1 : 0) - this.surge) *
			(1 - Math.exp(-dt / (boost ? 0.06 : 0.45)));
		this.engine(t, {
			on: this.engineOn,
			load,
			s,
			rpm,
			rpmC,
			surge: this.surge,
			shifted: p !== null && this.gear > prevGear,
		});

		// ---- Tyres
		const drifting = p !== null && p.drift !== 0 && speed > 5 && !p.air;
		const level = p ? Math.max(0, Math.min(3, p.driftLevel | 0)) : 0;
		this.sqJit = (this.sqJit + (Math.random() - 0.5) * 0.012) * 0.9;
		const sq = (SQUEAL[level] as number) * (1 + this.sqJit) + speed * 3;
		const amt = drifting ? 0.75 * Math.min(1, 0.45 + speed / 40) : 0;
		this.tyres(t, speed, sq, level, amt, drifting);

		// ---- Air
		this.air(t, this.engineOn * MIX.air * 0.22 * Math.min(1.3, s) ** 2);

		// ---- Edge events
		if (p) {
			if (level > this.prevLevel && level > 0) this.chime(level);
			const released =
				this.prevDrift !== 0 && p.drift === 0 && this.lastLevel >= 1;
			if (boost && (!this.prevBoost || released)) {
				let g = 0.7;
				if (released) g = DRIFT_HIT[this.lastLevel] ?? 0.7;
				else if (this.pendingStart && t - this.pendingStart.at < 0.6)
					g = this.pendingStart.result === "perfect" ? 0.9 : 0.62;
				this.pendingStart = null;
				this.boostHit(g);
			} else if (!boost && this.prevBoost) this.boostEnd();
			if (p.bump > 0.5 && this.prevBump <= 0.5 && t - this.lastBumpAt > 0.15) {
				this.lastBumpAt = t;
				this.thunk(p.bump);
			}
			this.prevBump = p.bump;
			this.lastLevel = p.drift !== 0 ? level : 0;
			this.prevDrift = p.drift;
		} else if (this.prevBoost) this.boostEnd();
		this.prevLevel = level;
		this.prevBoost = boost;

		this.updateBots(f, t, dt);
	}

	private updateBots(f: AudioFrame, t: number, dt: number) {
		const L = f.listener;
		const before = [...this.botKarts];
		assignBots(f, this.botKarts);
		for (let i = 0; i < BOT_VOICES; i++) {
			const ki = this.botKarts[i] as number;
			const k = ki >= 0 ? f.karts[ki] : undefined;
			if (!k || !L) {
				this.bot(i, t, null);
				continue;
			}
			const { pan, dist: d } = placeKart(L, k);
			// Gentle stylized doppler from the closing speed.
			const vr = before[i] === ki ? (d - (this.botDist[i] as number)) / dt : 0;
			this.botDist[i] = d;
			const dop = 1 - Math.max(-0.06, Math.min(0.06, vr / 160));
			const s = k.speed / TOP_SPEED;
			const rpm = gearRpm(s, gearFor(s));
			const detune = 1 + (((k.id * 37) % 11) - 5) * 0.012;
			this.bot(i, t, {
				freq: (F_IDLE + rpm * (F_TOP - F_IDLE)) * detune * dop,
				cutoff: 170 + 650 / (1 + d / 14),
				pan,
				gain: (0.42 / (1 + d / 8) ** 1.4) * (k.speed > 0.5 ? 1 : 0.4),
			});
		}
	}

	// ---- One-shots ----------------------------------------------------------

	countdownBeep(): void {
		if (this.ready) score.countdownBeep(this);
	}

	goTone(): void {
		if (this.ready) score.goTone(this);
	}

	chime(level: number): void {
		if (this.ready) score.chime(this, level, this.calm);
	}

	thunk(bump: number): void {
		if (this.ready) this.thump(Math.min(1, bump / 12) * (this.calm ? 0.7 : 1));
	}

	/**
	 * Impact-frame layer (skipped in calm mode by the caller). For boosts the
	 * body comes from boostHit() on the same frame, so this only adds sparkle.
	 * Bumps and the finish get the full click / crack / thwack.
	 */
	impact(kind: ImpactKind): void {
		if (!this.ready) return;
		if (kind === "drift2" || kind === "drift3" || kind === "start") {
			score.sparkle(this, kind);
			return;
		}
		this.impactBody(kind, kind === "finish" ? 1 : 0.8);
		if (kind === "finish") score.sparkle(this, "finish");
	}

	start(result: StartResult): void {
		if (!this.ready) return;
		// The boost hit on the same frame picks its strength from this.
		if (result !== "stall") this.pendingStart = { result, at: this.now };
		score.startChime(this, result);
	}

	lap(final: boolean): void {
		if (this.ready) score.lap(this, final);
	}

	finish(place: number): void {
		if (this.ready) score.finish(this, place);
	}

	click(): void {
		if (this.ready) score.click(this);
	}

	confirm(): void {
		if (this.ready) score.confirm(this);
	}

	back(): void {
		if (this.ready) score.back(this);
	}

	item(kind: ItemSound, gain = 1): void {
		if (this.ready) itemSound(this, kind, gain, this.calm);
	}
}
