/**
 * Fallback backend: the whole mix as a plain Web Audio node graph, used when
 * AudioWorklet or WebAssembly is unavailable (see faust.ts for the main one).
 * One shared looping noise buffer feeds every noisy layer; a few oscillators
 * per engine voice.
 *
 * Graph:
 *   engine, bots, tyres, wind, air ─► duck ─┐
 *   boost roar, world one-shots ────────────┼─► world (engine mix) ─┐
 *   UI one-shots ───────────────────────────────────────────────────┼─► glue comp ─► limiter ─► volume ─► out
 */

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

interface BotVoice {
	osc: OscillatorNode;
	filter: BiquadFilterNode;
	gain: GainNode;
	pan: StereoPannerNode;
	dist: number;
}

export class GraphAudio implements Backend, Synth {
	/** Calm mode: keep every sound but take the edge off transients and ducking. */
	calm = false;

	private ctx: BaseAudioContext | null = null;
	private out!: GainNode;
	private world!: GainNode;
	private duck!: GainNode;
	private worldSfx!: GainNode;
	private sfx!: GainNode;
	private noiseBuf!: AudioBuffer;
	private volume = 0.7;
	private muted = false;
	private engineMix = 1;

	// Player engine
	private eMain!: OscillatorNode;
	private eDet!: OscillatorNode;
	private eSub!: OscillatorNode;
	private eSubG!: GainNode;
	private eLfo!: OscillatorNode;
	private eLfoG!: GainNode;
	private eAm!: GainNode;
	private eDrive!: GainNode;
	private eLP!: BiquadFilterNode;
	private eLP2!: BiquadFilterNode;
	private eShift!: GainNode;
	private eGain!: GainNode;
	private eNoiseF!: BiquadFilterNode;
	private eNoiseG!: GainNode;
	// Tyres
	private scrubF!: BiquadFilterNode;
	private scrubG!: GainNode;
	private sqOsc!: OscillatorNode;
	private sqLfoG!: GainNode;
	private sqToneG!: GainNode;
	private sqNF!: BiquadFilterNode;
	private sqNoiseG!: GainNode;
	private driftG!: GainNode;
	// Air
	private windF!: BiquadFilterNode;
	private windG!: GainNode;
	private airG!: GainNode;
	// Boost roar
	private roarF!: BiquadFilterNode;
	private roarG!: GainNode;
	private rumbleG!: GainNode;
	private bots: BotVoice[] = [];
	private botKarts: number[] = [];

	private lastT = 0;
	private engineOn = 0;
	private gear = 0;
	private surge = 0;
	private jit = 0;
	private sqJit = 0;
	private prevLevel = 0;
	private lastLevel = 0;
	private prevDrift = 0;
	private prevDraft = 0;
	private prevBoost = false;
	private prevBump = 0;
	private lastBumpAt = -1;
	private pendingStart: { result: "perfect" | "good"; at: number } | null =
		null;

	/** Builds the graph on a context (live or offline). */
	attach(ctx: BaseAudioContext): void {
		this.ctx = ctx;
		this.build(ctx);
	}

	get ready(): boolean {
		return this.ctx !== null && this.ctx.state === "running";
	}

	setVolume(volume: number, muted: boolean): void {
		this.volume = volume;
		this.muted = muted;
		if (this.ctx)
			this.out.gain.setTargetAtTime(
				muted ? 0 : volume * volume,
				this.ctx.currentTime,
				0.03,
			);
	}

	/** World loudness (engines, tyres, boosts): 1 racing, ~0.3 on the title, 0 when paused. */
	setEngineMix(mix: number): void {
		this.engineMix = mix;
		if (this.ctx)
			this.world.gain.setTargetAtTime(mix, this.ctx.currentTime, 0.12);
	}

	private build(ctx: BaseAudioContext) {
		// Master: gentle glue compression, then a brickwall-ish limiter so
		// stacked events never clip, then the user volume.
		this.out = ctx.createGain();
		this.out.gain.value = this.muted ? 0 : this.volume * this.volume;
		this.out.connect(ctx.destination);
		const limiter = ctx.createDynamicsCompressor();
		limiter.threshold.value = -4;
		limiter.knee.value = 0;
		limiter.ratio.value = 20;
		limiter.attack.value = 0.001;
		limiter.release.value = 0.08;
		limiter.connect(this.out);
		const glue = ctx.createDynamicsCompressor();
		glue.threshold.value = -20;
		glue.knee.value = 8;
		glue.ratio.value = 2.5;
		glue.attack.value = 0.008;
		glue.release.value = 0.22;
		glue.connect(limiter);
		const mix = ctx.createGain();
		mix.gain.value = 0.5;
		mix.connect(glue);

		this.world = ctx.createGain();
		this.world.gain.value = this.engineMix;
		this.world.connect(mix);
		this.duck = ctx.createGain();
		this.duck.connect(this.world);
		this.worldSfx = ctx.createGain();
		this.worldSfx.gain.value = MIX.sfx;
		this.worldSfx.connect(this.world);
		this.sfx = ctx.createGain();
		this.sfx.gain.value = MIX.sfx;
		this.sfx.connect(mix);

		const len = ctx.sampleRate * 2;
		this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
		const d = this.noiseBuf.getChannelData(0);
		for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
		const noiseSrc = ctx.createBufferSource();
		noiseSrc.buffer = this.noiseBuf;
		noiseSrc.loop = true;
		noiseSrc.start();

		const wave = engineWave(ctx);
		const osc = (type: OscillatorType | PeriodicWave, f: number) => {
			const o = ctx.createOscillator();
			if (type instanceof PeriodicWave) o.setPeriodicWave(type);
			else o.type = type;
			o.frequency.value = f;
			o.start();
			return o;
		};
		const gain = (v: number) => {
			const g = ctx.createGain();
			g.gain.value = v;
			return g;
		};
		const filter = (type: BiquadFilterType, f: number, q: number) => {
			const b = ctx.createBiquadFilter();
			b.type = type;
			b.frequency.value = f;
			b.Q.value = q;
			return b;
		};

		// ---- Player engine -------------------------------------------------
		// A few warm harmonics of the firing frequency (custom wave), a slow
		// detuned twin for body, a half-order sub and AM for the low-rev
		// "putter", soft saturation that grows with load, and a two-stage
		// lowpass that opens with throttle. No resonance, no raw saw.
		this.eMain = osc(wave, F_IDLE);
		this.eDet = osc(wave, F_IDLE);
		this.eSub = osc("sine", F_IDLE / 2);
		this.eSubG = gain(0.3);
		this.eDrive = gain(0.3);
		const detG = gain(0.4);
		this.eMain.connect(this.eDrive);
		this.eDet.connect(detG).connect(this.eDrive);
		this.eSub.connect(this.eSubG).connect(this.eDrive);
		const shaper = ctx.createWaveShaper();
		shaper.curve = softClip();
		shaper.oversample = "2x";
		this.eLP = filter("lowpass", 400, 0.6);
		this.eLP2 = filter("lowpass", 700, 0.5);
		this.eAm = gain(0.8);
		this.eLfo = osc("sine", F_IDLE / 2);
		this.eLfoG = gain(0.2);
		this.eLfo.connect(this.eLfoG).connect(this.eAm.gain);
		this.eShift = gain(1);
		this.eGain = gain(0);
		this.eDrive
			.connect(shaper)
			.connect(this.eLP)
			.connect(this.eLP2)
			.connect(this.eAm)
			.connect(this.eShift)
			.connect(this.eGain)
			.connect(this.duck);
		// Breathy intake under load.
		this.eNoiseF = filter("bandpass", 500, 1.4);
		this.eNoiseG = gain(0);
		noiseSrc.connect(this.eNoiseF).connect(this.eNoiseG).connect(this.duck);

		// ---- Tyres: rubber scrub + a soft resonant squeal, nearly steady across
		// drift charge levels.
		this.driftG = gain(0);
		const sqSoft = filter("lowpass", 2800, 0.5);
		sqSoft.connect(this.driftG).connect(this.duck);
		this.scrubF = filter("bandpass", 450, 0.8);
		const scrubLP = filter("lowpass", 1400, 0.5);
		this.scrubG = gain(0.75);
		noiseSrc
			.connect(this.scrubF)
			.connect(scrubLP)
			.connect(this.scrubG)
			.connect(this.driftG);
		this.sqOsc = osc("triangle", SQUEAL[0]);
		const sqLfo = osc("sine", 6.3);
		this.sqLfoG = gain(8);
		sqLfo.connect(this.sqLfoG).connect(this.sqOsc.frequency);
		this.sqToneG = gain(0);
		this.sqOsc.connect(this.sqToneG).connect(sqSoft);
		this.sqNF = filter("bandpass", SQUEAL[0], 5);
		this.sqNoiseG = gain(0);
		noiseSrc.connect(this.sqNF).connect(this.sqNoiseG).connect(sqSoft);

		// ---- Air: slipstream wind that brightens as the draft charges, and
		// a faint speed rush.
		this.windF = filter("bandpass", 600, 0.8);
		this.windG = gain(0);
		noiseSrc.connect(this.windF).connect(this.windG).connect(this.duck);
		const airF = filter("lowpass", 650, 0.5);
		this.airG = gain(0);
		noiseSrc.connect(airF).connect(this.airG).connect(this.duck);

		// ---- Boost roar (not ducked): a bright noise band that sweeps up on
		// the hit and sustains while boosting, plus a sub rumble.
		this.roarF = filter("bandpass", 500, 0.9);
		const roarLP = filter("lowpass", 4000, 0.5);
		this.roarG = gain(0);
		noiseSrc
			.connect(this.roarF)
			.connect(roarLP)
			.connect(this.roarG)
			.connect(this.world);
		const rumbleF = filter("lowpass", 130, 0.7);
		this.rumbleG = gain(0);
		noiseSrc.connect(rumbleF).connect(this.rumbleG).connect(this.world);

		// ---- Other karts: one warm voice each, lowpassed, nearest few only.
		const botBus = gain(MIX.bots);
		botBus.connect(this.duck);
		for (let i = 0; i < BOT_VOICES; i++) {
			const o = osc(wave, F_IDLE * 1.2);
			const f = filter("lowpass", 500, 0.6);
			const g = gain(0);
			const pan = ctx.createStereoPanner();
			o.connect(f).connect(g).connect(pan).connect(botBus);
			this.bots.push({ osc: o, filter: f, gain: g, pan, dist: 0 });
			this.botKarts.push(-1);
		}
	}

	/** Per-frame continuous sound update. Cheap: only AudioParam targets. */
	update(f: AudioFrame): void {
		const ctx = this.ctx;
		if (ctx?.state !== "running") return;
		const t = ctx.currentTime;
		const dt = Math.min(0.1, Math.max(0.001, t - this.lastT));
		this.lastT = t;
		const p = f.player;
		const tc = 0.035;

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
		this.jit = (this.jit + (Math.random() - 0.5) * 0.003) * 0.92;
		const f0 =
			(F_IDLE + rpm * (F_TOP - F_IDLE)) * (1 + 0.07 * this.surge + this.jit);
		this.eMain.frequency.setTargetAtTime(f0, t, tc);
		this.eDet.frequency.setTargetAtTime(f0 * 1.007, t, tc);
		this.eSub.frequency.setTargetAtTime(f0 / 2, t, tc);
		this.eLfo.frequency.setTargetAtTime(f0 / 2, t, tc);
		// Putter: strong at idle and off-throttle, nearly gone at high revs.
		const am = Math.min(0.4, (0.05 + 0.27 * (1 - rpmC)) * (1.4 - 0.4 * load));
		this.eAm.gain.setTargetAtTime(1 - am, t, 0.08);
		this.eLfoG.gain.setTargetAtTime(am, t, 0.08);
		this.eSubG.gain.setTargetAtTime(0.35 * (1 - 0.6 * rpmC), t, 0.1);
		this.eDrive.gain.setTargetAtTime(
			0.25 + 0.25 * load + 0.07 * this.surge,
			t,
			0.06,
		);
		const cut = 230 + rpmC * 420 + load * 680 + this.surge * 650;
		this.eLP.frequency.setTargetAtTime(cut, t, 0.06);
		this.eLP2.frequency.setTargetAtTime(cut * 1.8, t, 0.06);
		this.eGain.gain.setTargetAtTime(
			this.engineOn *
				MIX.engine *
				0.3 *
				(0.55 + 0.25 * load + 0.2 * rpmC + 0.2 * this.surge),
			t,
			0.06,
		);
		this.eNoiseF.frequency.setTargetAtTime(f0 * 7, t, tc);
		this.eNoiseG.gain.setTargetAtTime(
			this.engineOn * MIX.engine * 0.05 * load,
			t,
			0.08,
		);
		if (p && this.gear > prevGear) {
			// Soft shift: a quick breath out of the engine.
			const g = this.eShift.gain;
			g.cancelScheduledValues(t);
			g.setTargetAtTime(0.55, t, 0.012);
			g.setTargetAtTime(1, t + 0.07, 0.07);
		}

		// ---- Tyres
		const drifting = p !== null && p.drift !== 0 && speed > 5 && !p.air;
		const level = p ? Math.max(0, Math.min(3, p.driftLevel | 0)) : 0;
		this.sqJit = (this.sqJit + (Math.random() - 0.5) * 0.012) * 0.9;
		const sq = (SQUEAL[level] as number) * (1 + this.sqJit) + speed * 3;
		this.sqOsc.frequency.setTargetAtTime(sq, t, 0.04);
		this.sqNF.frequency.setTargetAtTime(sq, t, 0.04);
		this.sqNF.Q.setTargetAtTime(4 + level * 0.4, t, 0.1);
		this.sqLfoG.gain.setTargetAtTime(sq * 0.012, t, 0.1);
		this.sqToneG.gain.setTargetAtTime(0.055 + level * 0.005, t, 0.06);
		this.sqNoiseG.gain.setTargetAtTime(1.1 + level * 0.1, t, 0.06);
		this.scrubF.frequency.setTargetAtTime(260 + speed * 9, t, 0.1);
		const amt = drifting ? 0.75 * Math.min(1, 0.45 + speed / 40) : 0;
		this.driftG.gain.setTargetAtTime(
			amt * MIX.drift,
			t,
			drifting ? 0.05 : 0.08,
		);

		// ---- Air
		const draft = p ? clamp01(p.draft) : 0;
		this.windF.frequency.setTargetAtTime(450 + draft * 1000, t, 0.12);
		this.windG.gain.setTargetAtTime(draft * 0.5 * MIX.wind, t, 0.12);
		this.airG.gain.setTargetAtTime(
			this.engineOn * MIX.air * 0.22 * Math.min(1.3, s) ** 2,
			t,
			0.2,
		);

		// ---- Edge events
		if (p) {
			if (level > this.prevLevel && level > 0) this.chime(level);
			const released =
				this.prevDrift !== 0 && p.drift === 0 && this.lastLevel >= 1;
			if (boost && (!this.prevBoost || released)) {
				let g = 0.7;
				if (released) g = DRIFT_HIT[this.lastLevel] ?? 0.7;
				else if (this.prevDraft > 0.6) g = 0.72;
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
			this.prevDraft = p.draft;
		} else if (this.prevBoost) this.boostEnd();
		this.prevLevel = level;
		this.prevBoost = boost;

		this.updateBots(f, t, dt);
	}

	private updateBots(f: AudioFrame, t: number, dt: number) {
		const L = f.listener;
		const before = [...this.botKarts];
		assignBots(f, this.botKarts);
		this.bots.forEach((v, i) => {
			const ki = this.botKarts[i] as number;
			const k = ki >= 0 ? f.karts[ki] : undefined;
			if (!k || !L) {
				v.gain.gain.setTargetAtTime(0, t, 0.1);
				return;
			}
			const { pan, dist: d } = placeKart(L, k);
			// Gentle stylized doppler from the closing speed.
			const vr = before[i] === ki ? (d - v.dist) / dt : 0;
			v.dist = d;
			const dop = 1 - Math.max(-0.06, Math.min(0.06, vr / 160));
			const s = k.speed / TOP_SPEED;
			const rpm = gearRpm(s, gearFor(s));
			const detune = 1 + (((k.id * 37) % 11) - 5) * 0.012;
			const f0 = (F_IDLE + rpm * (F_TOP - F_IDLE)) * detune * dop;
			v.osc.frequency.setTargetAtTime(f0, t, 0.06);
			v.filter.frequency.setTargetAtTime(170 + 650 / (1 + d / 14), t, 0.08);
			v.pan.pan.setTargetAtTime(pan, t, 0.05);
			const g = (0.42 / (1 + d / 8) ** 1.4) * (k.speed > 0.5 ? 1 : 0.4);
			v.gain.gain.setTargetAtTime(g, t, 0.08);
		});
	}

	// ---- Boost ---------------------------------------------------------------

	/**
	 * The boost hit, scaled by strength g (0.5 drift1 … 1 drift3): a click and
	 * noise crack, a sub thump, the roar sweeping up, and a short duck of the
	 * engine/world so it punches through. impact() adds sparkle on top.
	 */
	private boostHit(g: number) {
		const ctx = this.ctx;
		if (!ctx) return;
		const t = this.now;
		const calm = this.calm;
		const k = MIX.boost;
		// Duck: fast dip, eased recovery (longer for bigger boosts).
		const depth = 1 - (1 - MIX.duck) * (calm ? 0.5 : 1) * (0.6 + 0.4 * g);
		const dg = this.duck.gain;
		dg.cancelScheduledValues(t);
		dg.setTargetAtTime(depth, t, 0.006);
		dg.setTargetAtTime(1, t + 0.06 + 0.08 * g, 0.12 + 0.1 * g);
		// Transient: click + crack.
		const edge = calm ? 0.35 : 1;
		this.tone(
			3000,
			t,
			0.02,
			calm ? "sine" : "triangle",
			0.12 * g * edge * k,
			900,
			true,
			0.001,
		);
		this.noise(
			t,
			0.07,
			"bandpass",
			calm ? 2600 : 4200,
			1300,
			1.0 * g * edge * k,
			1.1,
			true,
			0.0015,
		);
		// Sub thump that drops, with an upper partial so small speakers hear it.
		this.tone(100 + 20 * g, t, 0.34, "sine", 0.75 * g * k, 36, true, 0.002);
		this.tone(220, t, 0.16, "triangle", 0.16 * g * k, 75, true, 0.002);
		// Whoosh: a bright band sweeping up into the roar.
		this.noise(t, 0.5, "bandpass", 450, 4500, 1.0 * g * k, 1.4, true, 0.03);
		// Roar: sweep up, then settle and sustain until boostEnd().
		const rf = this.roarF.frequency;
		rf.cancelScheduledValues(t);
		rf.setValueAtTime(380, t);
		rf.exponentialRampToValueAtTime(1700 + 900 * g, t + 0.32);
		rf.setTargetAtTime(850 + 450 * g, t + 0.32, 0.45);
		const peak = (calm ? 1.3 : 1.6) * (0.55 + 0.45 * g) * k;
		const rg = this.roarG.gain;
		rg.cancelScheduledValues(t);
		rg.setTargetAtTime(peak, t, 0.02);
		rg.setTargetAtTime(peak * 0.5, t + 0.15, 0.3);
		const ru = this.rumbleG.gain;
		ru.cancelScheduledValues(t);
		ru.setTargetAtTime(2.6 * g * k, t, 0.01);
		ru.setTargetAtTime(1.1 * g * k, t + 0.1, 0.3);
	}

	private boostEnd() {
		const ctx = this.ctx;
		if (!ctx) return;
		const t = ctx.currentTime;
		for (const p of [this.roarG.gain, this.rumbleG.gain]) {
			p.cancelScheduledValues(t);
			p.setTargetAtTime(0, t, 0.16);
		}
		this.roarF.frequency.cancelScheduledValues(t);
		this.roarF.frequency.setTargetAtTime(500, t, 0.3);
	}

	// ---- One-shots ----------------------------------------------------------

	tone(
		freq: number,
		at: number,
		dur: number,
		wave: Wave,
		gain: number,
		endFreq?: number,
		world = false,
		attack = 0.006,
	) {
		const ctx = this.ctx;
		if (!ctx) return;
		const dest = world ? this.worldSfx : this.sfx;
		const o = ctx.createOscillator();
		o.type = wave;
		o.frequency.setValueAtTime(freq, at);
		if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, at + dur);
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, at);
		g.gain.linearRampToValueAtTime(gain, at + attack);
		g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
		o.connect(g).connect(dest);
		o.start(at);
		o.stop(at + dur + 0.02);
	}

	noise(
		at: number,
		dur: number,
		type: NoiseFilter,
		f0: number,
		f1: number,
		gain: number,
		q = 1,
		world = false,
		attack = Math.min(0.05, dur * 0.2),
	) {
		const ctx = this.ctx;
		if (!ctx) return;
		const dest = world ? this.worldSfx : this.sfx;
		const src = ctx.createBufferSource();
		src.buffer = this.noiseBuf;
		const f = ctx.createBiquadFilter();
		f.type = type;
		f.Q.value = q;
		f.frequency.setValueAtTime(f0, at);
		f.frequency.exponentialRampToValueAtTime(f1, at + dur);
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, at);
		g.gain.linearRampToValueAtTime(gain, at + attack);
		g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
		src.connect(f).connect(g).connect(dest);
		src.start(at, Math.random() * 1.5);
		src.stop(at + dur + 0.02);
	}

	get now(): number {
		return this.ctx ? this.ctx.currentTime + 0.005 : 0;
	}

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
		if (!this.ready) return;
		const s = Math.min(1, bump / 12) * (this.calm ? 0.7 : 1);
		const t = this.now;
		this.tone(130, t, 0.2, "sine", 0.18 + s * 0.4, 42, true);
		this.noise(t, 0.12, "lowpass", 900, 200, 0.12 + s * 0.3, 1, true);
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
		const t = this.now;
		const g = kind === "finish" ? 1 : 0.8;
		this.tone(2200, t, 0.025, "triangle", 0.06 * g, 900, true, 0.001);
		this.noise(t, 0.08, "bandpass", 3200, 900, 0.32 * g, 2, true, 0.002);
		this.tone(kind === "bump" ? 150 : 210, t, 0.16, "sine", 0.4 * g, 45, true);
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
}

/** Warm engine timbre: a handful of falling harmonics, no buzzy top end. */
function engineWave(ctx: BaseAudioContext): PeriodicWave {
	const amps = [0, 0.75, 1, 0.8, 0.6, 0.42, 0.3, 0.2, 0.13, 0.09, 0.06, 0.04];
	const real = new Float32Array(amps.length);
	const imag = new Float32Array(amps.length);
	for (let n = 1; n < amps.length; n++)
		imag[n] = (amps[n] as number) * (n % 2 ? 1 : -1);
	return ctx.createPeriodicWave(real, imag);
}

/** tanh soft clip; drive is set by the gain in front of it. */
function softClip(): Float32Array<ArrayBuffer> {
	const n = 1024;
	const c = new Float32Array(n);
	for (let i = 0; i < n; i++) c[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * 3);
	return c;
}
