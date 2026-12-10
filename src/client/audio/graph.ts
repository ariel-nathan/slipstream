/**
 * Fallback backend: the whole mix as a plain Web Audio node graph, used when
 * AudioWorklet or WebAssembly is unavailable (see faust.ts for the main one).
 * One shared looping noise buffer feeds every noisy layer; a few oscillators
 * per engine voice.
 *
 * Graph:
 *   engine, bots, tyres, air ───────► duck ─┐
 *   boost roar, world one-shots ────────────┼─► world (engine mix) ─┐
 *   UI one-shots ───────────────────────────────────────────────────┼─► glue comp ─► limiter ─► volume ─► out
 */

import { BaseAudio, type BotState, type EngineState } from "./backend.ts";
import type { NoiseFilter, Wave } from "./score.ts";
import { BOT_VOICES, F_IDLE, F_TOP, MIX, SQUEAL } from "./shared.ts";

interface BotVoice {
	osc: OscillatorNode;
	filter: BiquadFilterNode;
	gain: GainNode;
	pan: StereoPannerNode;
}

export class GraphAudio extends BaseAudio {
	/** Calm mode: keep every sound but take the edge off transients and ducking. */
	calm = false;

	private out!: GainNode;
	private world!: GainNode;
	private duck!: GainNode;
	private worldSfx!: GainNode;
	private sfx!: GainNode;
	private noiseBuf!: AudioBuffer;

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
	private airG!: GainNode;
	// Boost roar
	private roarF!: BiquadFilterNode;
	private roarG!: GainNode;
	private rumbleG!: GainNode;
	private bots: BotVoice[] = [];
	private jit = 0;

	/** Builds the graph on a context. */
	constructor(ctx: BaseAudioContext) {
		super(ctx);
		this.build(ctx);
	}

	setVolume(volume: number, muted: boolean): void {
		this.out.gain.setTargetAtTime(
			muted ? 0 : volume * volume,
			this.ctx.currentTime,
			0.03,
		);
	}

	setEngineMix(mix: number): void {
		this.world.gain.setTargetAtTime(mix, this.ctx.currentTime, 0.12);
	}

	private build(ctx: BaseAudioContext) {
		// Master: gentle glue compression, then a brickwall-ish limiter so
		// stacked events never clip, then the user volume (the default 0.7,
		// squared, until GameAudio sets the player's).
		this.out = ctx.createGain();
		this.out.gain.value = 0.7 * 0.7;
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
		this.world.gain.value = 1;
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

		// ---- Air: a faint speed rush.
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
			this.bots.push({ osc: o, filter: f, gain: g, pan });
		}
	}

	protected engine(t: number, e: EngineState): void {
		const tc = 0.035;
		this.jit = (this.jit + (Math.random() - 0.5) * 0.003) * 0.92;
		const f0 =
			(F_IDLE + e.rpm * (F_TOP - F_IDLE)) * (1 + 0.07 * e.surge + this.jit);
		this.eMain.frequency.setTargetAtTime(f0, t, tc);
		this.eDet.frequency.setTargetAtTime(f0 * 1.007, t, tc);
		this.eSub.frequency.setTargetAtTime(f0 / 2, t, tc);
		this.eLfo.frequency.setTargetAtTime(f0 / 2, t, tc);
		// Putter: strong at idle and off-throttle, nearly gone at high revs.
		const am = Math.min(
			0.4,
			(0.05 + 0.27 * (1 - e.rpmC)) * (1.4 - 0.4 * e.load),
		);
		this.eAm.gain.setTargetAtTime(1 - am, t, 0.08);
		this.eLfoG.gain.setTargetAtTime(am, t, 0.08);
		this.eSubG.gain.setTargetAtTime(0.35 * (1 - 0.6 * e.rpmC), t, 0.1);
		this.eDrive.gain.setTargetAtTime(
			0.25 + 0.25 * e.load + 0.07 * e.surge,
			t,
			0.06,
		);
		const cut = 230 + e.rpmC * 420 + e.load * 680 + e.surge * 650;
		this.eLP.frequency.setTargetAtTime(cut, t, 0.06);
		this.eLP2.frequency.setTargetAtTime(cut * 1.8, t, 0.06);
		this.eGain.gain.setTargetAtTime(
			e.on *
				MIX.engine *
				0.3 *
				(0.55 + 0.25 * e.load + 0.2 * e.rpmC + 0.2 * e.surge),
			t,
			0.06,
		);
		this.eNoiseF.frequency.setTargetAtTime(f0 * 7, t, tc);
		this.eNoiseG.gain.setTargetAtTime(
			e.on * MIX.engine * 0.05 * e.load,
			t,
			0.08,
		);
		if (e.shifted) {
			// Soft shift: a quick breath out of the engine.
			const g = this.eShift.gain;
			g.cancelScheduledValues(t);
			g.setTargetAtTime(0.55, t, 0.012);
			g.setTargetAtTime(1, t + 0.07, 0.07);
		}
	}

	protected tyres(
		t: number,
		speed: number,
		sq: number,
		level: number,
		amt: number,
		drifting: boolean,
	): void {
		this.sqOsc.frequency.setTargetAtTime(sq, t, 0.04);
		this.sqNF.frequency.setTargetAtTime(sq, t, 0.04);
		this.sqNF.Q.setTargetAtTime(4 + level * 0.4, t, 0.1);
		this.sqLfoG.gain.setTargetAtTime(sq * 0.012, t, 0.1);
		this.sqToneG.gain.setTargetAtTime(0.055 + level * 0.005, t, 0.06);
		this.sqNoiseG.gain.setTargetAtTime(1.1 + level * 0.1, t, 0.06);
		this.scrubF.frequency.setTargetAtTime(260 + speed * 9, t, 0.1);
		this.driftG.gain.setTargetAtTime(
			amt * MIX.drift,
			t,
			drifting ? 0.05 : 0.08,
		);
	}

	protected air(t: number, level: number): void {
		this.airG.gain.setTargetAtTime(level, t, 0.2);
	}

	protected bot(i: number, t: number, b: BotState | null): void {
		const v = this.bots[i] as BotVoice;
		if (!b) {
			v.gain.gain.setTargetAtTime(0, t, 0.1);
			return;
		}
		v.osc.frequency.setTargetAtTime(b.freq, t, 0.06);
		v.filter.frequency.setTargetAtTime(b.cutoff, t, 0.08);
		v.pan.pan.setTargetAtTime(b.pan, t, 0.05);
		v.gain.gain.setTargetAtTime(b.gain, t, 0.08);
	}

	// ---- Boost ---------------------------------------------------------------

	/**
	 * A click and noise crack, a sub thump, the roar sweeping up, and a short
	 * duck. impact() adds sparkle on top.
	 */
	protected boostHit(g: number): void {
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

	protected boostEnd(): void {
		const t = this.ctx.currentTime;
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
	): void {
		const ctx = this.ctx;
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
	): void {
		const ctx = this.ctx;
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

	protected thump(s: number): void {
		const t = this.now;
		this.tone(130, t, 0.2, "sine", 0.18 + s * 0.4, 42, true);
		this.noise(t, 0.12, "lowpass", 900, 200, 0.12 + s * 0.3, 1, true);
	}

	protected impactBody(kind: "bump" | "finish", g: number): void {
		const t = this.now;
		this.tone(2200, t, 0.025, "triangle", 0.06 * g, 900, true, 0.001);
		this.noise(t, 0.08, "bandpass", 3200, 900, 0.32 * g, 2, true, 0.002);
		this.tone(kind === "bump" ? 150 : 210, t, 0.16, "sine", 0.4 * g, 45, true);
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
