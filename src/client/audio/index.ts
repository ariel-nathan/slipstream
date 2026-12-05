/**
 * Fully synthesized Web Audio: no sample files. One shared looping noise
 * buffer feeds every noisy layer; a handful of oscillators make the engines.
 * Created lazily on the first user gesture (autoplay policy).
 */
import type { KartView } from "../../sim/index.ts";

const BOT_VOICES = 3;
const BOT_RANGE = 70;
const DRIFT_PITCH = [1500, 1900, 2450, 3100];

interface BotVoice {
	osc: OscillatorNode;
	filter: BiquadFilterNode;
	gain: GainNode;
	pan: StereoPannerNode;
	kart: number;
}

export interface AudioFrame {
	/** Kart the camera/listener sits on (for panning), or null. */
	listener: KartView | null;
	/** Local player's kart when driving, else null (engine idles out). */
	player: KartView | null;
	/** 0..1 throttle from input. */
	throttle: number;
	karts: readonly KartView[];
	/** Index of `player`/`listener` in karts to skip for bot voices. */
	self: number;
}

export class GameAudio {
	private ctx: AudioContext | null = null;
	private master!: GainNode;
	private engineBus!: GainNode;
	private sfx!: GainNode;
	private noise!: AudioBuffer;
	private volume = 0.7;
	private muted = false;
	private engineMix = 1;

	// Player engine
	private eOscA!: OscillatorNode;
	private eOscB!: OscillatorNode;
	private eLfo!: OscillatorNode;
	private eFilter!: BiquadFilterNode;
	private eGain!: GainNode;
	private eHiss!: GainNode;
	private bOsc!: OscillatorNode;
	private bGain!: GainNode;
	private bNoise!: GainNode;
	// Tyres and air
	private screechF!: BiquadFilterNode;
	private screechG!: GainNode;
	private windG!: GainNode;
	private bots: BotVoice[] = [];

	private prevLevel = 0;
	private prevBoost = false;
	private prevBump = 0;
	private lastBumpAt = 0;
	private engineOn = 0;

	/** Call from a user gesture. Safe to call repeatedly. */
	unlock(): void {
		if (!this.ctx) {
			const Ctor =
				window.AudioContext ??
				(window as unknown as { webkitAudioContext?: typeof AudioContext })
					.webkitAudioContext;
			if (!Ctor) return;
			try {
				this.ctx = new Ctor({ latencyHint: "interactive" });
			} catch {
				return;
			}
			this.build(this.ctx);
		}
		if (this.ctx.state === "suspended") void this.ctx.resume();
	}

	get ready(): boolean {
		return this.ctx !== null && this.ctx.state === "running";
	}

	setVolume(volume: number, muted: boolean): void {
		this.volume = volume;
		this.muted = muted;
		if (this.ctx)
			this.master.gain.setTargetAtTime(
				muted ? 0 : volume * volume,
				this.ctx.currentTime,
				0.03,
			);
	}

	/** Engine/tyre loudness: 1 racing, ~0.3 on the title, 0 when paused. */
	setEngineMix(mix: number): void {
		this.engineMix = mix;
		if (this.ctx)
			this.engineBus.gain.setTargetAtTime(mix, this.ctx.currentTime, 0.12);
	}

	private build(ctx: AudioContext) {
		const comp = ctx.createDynamicsCompressor();
		comp.threshold.value = -14;
		comp.ratio.value = 4;
		comp.attack.value = 0.004;
		comp.release.value = 0.2;
		comp.connect(ctx.destination);
		this.master = ctx.createGain();
		this.master.gain.value = this.muted ? 0 : this.volume * this.volume;
		this.master.connect(comp);
		this.engineBus = ctx.createGain();
		this.engineBus.gain.value = this.engineMix;
		this.engineBus.connect(this.master);
		this.sfx = ctx.createGain();
		this.sfx.gain.value = 0.8;
		this.sfx.connect(this.master);

		const len = ctx.sampleRate * 2;
		this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
		const d = this.noise.getChannelData(0);
		for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
		const noiseSrc = ctx.createBufferSource();
		noiseSrc.buffer = this.noise;
		noiseSrc.loop = true;
		noiseSrc.start();

		// Player engine: buzzy saw + square sub, AM "putter", resonant lowpass.
		this.eFilter = ctx.createBiquadFilter();
		this.eFilter.type = "lowpass";
		this.eFilter.Q.value = 4;
		this.eFilter.frequency.value = 600;
		this.eGain = ctx.createGain();
		this.eGain.gain.value = 0;
		this.eGain.connect(this.engineBus);
		this.eOscA = ctx.createOscillator();
		this.eOscA.type = "sawtooth";
		this.eOscB = ctx.createOscillator();
		this.eOscB.type = "square";
		const bMix = ctx.createGain();
		bMix.gain.value = 0.45;
		this.eOscA.connect(this.eFilter);
		this.eOscB.connect(bMix).connect(this.eFilter);
		const am = ctx.createGain();
		am.gain.value = 0.7;
		this.eLfo = ctx.createOscillator();
		this.eLfo.type = "sine";
		const lfoDepth = ctx.createGain();
		lfoDepth.gain.value = 0.3;
		this.eLfo.connect(lfoDepth).connect(am.gain);
		// Route filter → am → gain for the putter.
		this.eFilter.disconnect();
		this.eFilter.connect(am).connect(this.eGain);
		// Intake hiss.
		const hissF = ctx.createBiquadFilter();
		hissF.type = "bandpass";
		hissF.frequency.value = 1100;
		hissF.Q.value = 0.8;
		this.eHiss = ctx.createGain();
		this.eHiss.gain.value = 0;
		noiseSrc.connect(hissF).connect(this.eHiss).connect(this.engineBus);

		// Boost roar: bright saw an octave up plus airy noise.
		const bF = ctx.createBiquadFilter();
		bF.type = "bandpass";
		bF.frequency.value = 900;
		bF.Q.value = 1.2;
		this.bOsc = ctx.createOscillator();
		this.bOsc.type = "sawtooth";
		this.bGain = ctx.createGain();
		this.bGain.gain.value = 0;
		this.bOsc.connect(bF).connect(this.bGain).connect(this.engineBus);
		const bnF = ctx.createBiquadFilter();
		bnF.type = "highpass";
		bnF.frequency.value = 1800;
		this.bNoise = ctx.createGain();
		this.bNoise.gain.value = 0;
		noiseSrc.connect(bnF).connect(this.bNoise).connect(this.engineBus);

		// Drift screech.
		this.screechF = ctx.createBiquadFilter();
		this.screechF.type = "bandpass";
		this.screechF.Q.value = 9;
		this.screechF.frequency.value = DRIFT_PITCH[0] as number;
		this.screechG = ctx.createGain();
		this.screechG.gain.value = 0;
		noiseSrc
			.connect(this.screechF)
			.connect(this.screechG)
			.connect(this.engineBus);

		// Slipstream wind.
		const wF = ctx.createBiquadFilter();
		wF.type = "bandpass";
		wF.frequency.value = 700;
		wF.Q.value = 0.5;
		this.windG = ctx.createGain();
		this.windG.gain.value = 0;
		noiseSrc.connect(wF).connect(this.windG).connect(this.engineBus);

		for (const o of [this.eOscA, this.eOscB, this.eLfo, this.bOsc]) {
			o.frequency.value = 60;
			o.start();
		}

		for (let i = 0; i < BOT_VOICES; i++) {
			const osc = ctx.createOscillator();
			osc.type = "sawtooth";
			osc.frequency.value = 80;
			const filter = ctx.createBiquadFilter();
			filter.type = "lowpass";
			filter.frequency.value = 700;
			filter.Q.value = 2;
			const gain = ctx.createGain();
			gain.gain.value = 0;
			const pan = ctx.createStereoPanner();
			osc.connect(filter).connect(gain).connect(pan).connect(this.engineBus);
			osc.start();
			this.bots.push({ osc, filter, gain, pan, kart: -1 });
		}
	}

	/** Per-frame continuous sound update. Cheap: only AudioParam targets. */
	update(f: AudioFrame): void {
		const ctx = this.ctx;
		if (ctx?.state !== "running") return;
		const t = ctx.currentTime;
		const p = f.player;
		const tc = 0.04;

		// Player engine
		this.engineOn += ((p ? 1 : 0) - this.engineOn) * 0.1;
		const speed = p ? p.speed : 0;
		const thr = p ? f.throttle : 0;
		const boost = p?.boosting === true;
		// Fake gearing: pitch climbs then dips a little at "shift points".
		const sNorm = Math.min(1.4, speed / 28);
		const gear = (sNorm * 3) % 1;
		const base = 62 + sNorm * 150 + gear * 22 + thr * 14 + (boost ? 30 : 0);
		this.eOscA.frequency.setTargetAtTime(base, t, tc);
		this.eOscB.frequency.setTargetAtTime(base * 0.5, t, tc);
		this.eLfo.frequency.setTargetAtTime(base * 0.25, t, tc);
		this.eFilter.frequency.setTargetAtTime(
			500 + thr * 900 + sNorm * 1400 + (boost ? 1200 : 0),
			t,
			tc,
		);
		this.eGain.gain.setTargetAtTime(
			this.engineOn * (0.16 + thr * 0.1 + sNorm * 0.06),
			t,
			tc,
		);
		this.eHiss.gain.setTargetAtTime(
			this.engineOn * (0.01 + thr * 0.025 + sNorm * 0.02),
			t,
			tc,
		);
		this.bOsc.frequency.setTargetAtTime(base * 2, t, tc);
		this.bGain.gain.setTargetAtTime(boost ? 0.07 : 0, t, boost ? 0.03 : 0.15);
		this.bNoise.gain.setTargetAtTime(boost ? 0.06 : 0, t, boost ? 0.03 : 0.2);

		// Tyres
		const drifting = p !== null && p.drift !== 0 && speed > 5 && !p.air;
		const level = p ? Math.max(0, Math.min(3, p.driftLevel)) : 0;
		const pitch =
			(DRIFT_PITCH[level] as number) * (0.97 + Math.random() * 0.06) +
			speed * 8;
		this.screechF.frequency.setTargetAtTime(pitch, t, 0.02);
		this.screechG.gain.setTargetAtTime(
			drifting ? 0.12 : 0,
			t,
			drifting ? 0.03 : 0.06,
		);
		this.windG.gain.setTargetAtTime(
			p ? Math.min(1, p.draft) * 0.16 : 0,
			t,
			0.15,
		);

		// Edge events
		if (p) {
			if (level > this.prevLevel && level > 0) this.chime(level);
			if (boost && !this.prevBoost) this.whoosh();
			const now = performance.now();
			if (p.bump > 0.5 && this.prevBump <= 0.5 && now - this.lastBumpAt > 150) {
				this.lastBumpAt = now;
				this.thunk(p.bump);
			}
			this.prevBump = p.bump;
		}
		this.prevLevel = level;
		this.prevBoost = boost;

		this.updateBots(f, t);
	}

	private updateBots(f: AudioFrame, t: number) {
		const L = f.listener;
		const chosen: { i: number; d: number }[] = [];
		if (L) {
			for (let i = 0; i < f.karts.length; i++) {
				if (i === f.self) continue;
				const k = f.karts[i] as KartView;
				const d = Math.hypot(k.x - L.x, k.y - L.y, k.z - L.z);
				if (d < BOT_RANGE) chosen.push({ i, d });
			}
			chosen.sort((a, b) => a.d - b.d);
			chosen.length = Math.min(chosen.length, BOT_VOICES);
		}
		const want = new Set(chosen.map((c) => c.i));
		// Free voices whose kart dropped out; keep stable ones.
		for (const v of this.bots) if (!want.has(v.kart)) v.kart = -1;
		for (const c of chosen) {
			if (this.bots.some((v) => v.kart === c.i)) continue;
			const free = this.bots.find((v) => v.kart === -1);
			if (free) free.kart = c.i;
		}
		const rx = L ? -Math.cos(L.yaw) : 1;
		const rz = L ? Math.sin(L.yaw) : 0;
		for (const v of this.bots) {
			const k = v.kart >= 0 ? f.karts[v.kart] : undefined;
			if (!k || !L) {
				v.gain.gain.setTargetAtTime(0, t, 0.08);
				continue;
			}
			const dx = k.x - L.x;
			const dz = k.z - L.z;
			const d = Math.max(1, Math.hypot(dx, dz));
			const pan = Math.max(-1, Math.min(1, ((dx * rx + dz * rz) / d) * 0.9));
			const s = Math.min(1.4, k.speed / 28);
			const detune = 1 + (((k.id * 37) % 11) - 5) * 0.02;
			v.osc.frequency.setTargetAtTime((60 + s * 150) * detune, t, 0.06);
			v.filter.frequency.setTargetAtTime(1600 / (1 + d / 25) + 250, t, 0.08);
			v.pan.pan.setTargetAtTime(pan, t, 0.05);
			const g = (0.11 / (1 + d / 9) ** 1.3) * (k.speed > 0.5 ? 1 : 0.4);
			v.gain.gain.setTargetAtTime(g, t, 0.08);
		}
	}

	// ---- One-shots ----------------------------------------------------------

	private tone(
		freq: number,
		at: number,
		dur: number,
		type: OscillatorType,
		gain: number,
		endFreq?: number,
	) {
		const ctx = this.ctx;
		if (!ctx) return;
		const o = ctx.createOscillator();
		o.type = type;
		o.frequency.setValueAtTime(freq, at);
		if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, at + dur);
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, at);
		g.gain.linearRampToValueAtTime(gain, at + 0.006);
		g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
		o.connect(g).connect(this.sfx);
		o.start(at);
		o.stop(at + dur + 0.02);
	}

	private noiseBurst(
		at: number,
		dur: number,
		type: BiquadFilterType,
		f0: number,
		f1: number,
		gain: number,
		q = 1,
	) {
		const ctx = this.ctx;
		if (!ctx) return;
		const src = ctx.createBufferSource();
		src.buffer = this.noise;
		const f = ctx.createBiquadFilter();
		f.type = type;
		f.Q.value = q;
		f.frequency.setValueAtTime(f0, at);
		f.frequency.exponentialRampToValueAtTime(f1, at + dur);
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, at);
		g.gain.linearRampToValueAtTime(gain, at + Math.min(0.05, dur * 0.2));
		g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
		src.connect(f).connect(g).connect(this.sfx);
		src.start(at, Math.random() * 1.5);
		src.stop(at + dur + 0.02);
	}

	private get now(): number {
		return this.ctx ? this.ctx.currentTime + 0.005 : 0;
	}

	private arp(
		notes: number[],
		step: number,
		dur: number,
		gain: number,
		type: OscillatorType = "triangle",
	) {
		if (!this.ready) return;
		const t = this.now;
		notes.forEach((n, i) => {
			this.tone(n, t + i * step, dur, type, gain);
			this.tone(n * 2, t + i * step, dur * 0.6, "sine", gain * 0.25);
		});
	}

	countdownBeep(): void {
		if (!this.ready) return;
		this.tone(660, this.now, 0.22, "square", 0.08);
		this.tone(660, this.now, 0.25, "sine", 0.12);
	}

	goTone(): void {
		if (!this.ready) return;
		const t = this.now;
		this.tone(1320, t, 0.7, "square", 0.07);
		this.tone(990, t, 0.7, "sine", 0.1);
		this.tone(660, t, 0.6, "triangle", 0.1);
	}

	chime(level: number): void {
		const sets = [[0], [880, 1320], [988, 1480], [1175, 1568, 2349]];
		this.arp(sets[level] ?? [880], 0.05, 0.28, 0.07, "sine");
	}

	whoosh(): void {
		if (!this.ready) return;
		this.noiseBurst(this.now, 0.7, "bandpass", 300, 2600, 0.35, 1.4);
	}

	thunk(bump: number): void {
		if (!this.ready) return;
		const s = Math.min(1, bump / 12);
		const t = this.now;
		this.tone(130, t, 0.2, "sine", 0.15 + s * 0.35, 42);
		this.noiseBurst(t, 0.12, "lowpass", 900, 200, 0.1 + s * 0.3);
	}

	/**
	 * Punchy transient under an impact frame: a click, a tight noise crack and
	 * a sub "thwack" that drops in pitch. Layers on top of whoosh / thunk.
	 */
	impact(kind: "drift2" | "drift3" | "bump" | "finish" | "start"): void {
		if (!this.ready) return;
		const t = this.now;
		const big = kind === "drift3" || kind === "finish";
		const soft = kind === "drift2" || kind === "start";
		const g = soft ? 0.45 : big ? 1 : 0.8;
		// Transient click.
		this.tone(soft ? 2600 : 2200, t, 0.025, "square", 0.05 * g, 900);
		// Crack: bright band-passed noise snapping shut.
		this.noiseBurst(t, soft ? 0.05 : 0.08, "bandpass", 3200, 900, 0.32 * g, 2);
		// Body: a sub thump that falls fast.
		const f0 = kind === "bump" ? 150 : 210;
		this.tone(f0, t, soft ? 0.09 : 0.16, "sine", 0.32 * g, 45);
		if (big) {
			// Air: a reversed-feeling swell into the hit, then a short ring.
			this.tone(1320, t + 0.01, 0.22, "triangle", 0.035, 1760);
			this.noiseBurst(t, 0.3, "highpass", 5000, 2200, 0.08);
		}
	}

	/** Launch result at GO: a bright rising chime, or an engine cough. */
	start(result: "perfect" | "good" | "stall"): void {
		if (!this.ready) return;
		const t = this.now;
		if (result === "stall") {
			for (let i = 0; i < 3; i++) {
				const at = t + i * 0.11;
				this.tone(70 - i * 8, at, 0.09, "square", 0.12, 40);
				this.noiseBurst(at, 0.09, "lowpass", 700, 150, 0.18);
			}
			return;
		}
		const notes = result === "perfect" ? [1175, 1568, 2349] : [988, 1319];
		this.arp(notes, 0.045, 0.3, 0.07, "sine");
	}

	lap(final: boolean): void {
		if (final) this.arp([784, 988, 1175, 1568], 0.085, 0.4, 0.09);
		else this.arp([784, 988, 1175], 0.08, 0.3, 0.08);
	}

	finish(place: number): void {
		if (!this.ready) return;
		const notes =
			place <= 3
				? [523, 659, 784, 1047, 784, 1047, 1319]
				: [523, 659, 784, 659, 784];
		const t = this.now;
		notes.forEach((n, i) => {
			const last = i === notes.length - 1;
			this.tone(n, t + i * 0.11, last ? 0.9 : 0.22, "triangle", 0.09);
			this.tone(n / 2, t + i * 0.11, last ? 0.9 : 0.2, "square", 0.025);
		});
	}

	click(): void {
		if (!this.ready) return;
		this.tone(1900, this.now, 0.03, "sine", 0.035);
	}

	confirm(): void {
		if (!this.ready) return;
		const t = this.now;
		this.tone(880, t, 0.09, "triangle", 0.07);
		this.tone(1320, t + 0.06, 0.14, "triangle", 0.07);
	}

	back(): void {
		if (!this.ready) return;
		const t = this.now;
		this.tone(990, t, 0.08, "triangle", 0.06);
		this.tone(660, t + 0.05, 0.12, "triangle", 0.06);
	}
}
