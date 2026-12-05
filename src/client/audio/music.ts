/**
 * The soundtrack player: a small step sequencer on its own Web Audio bus,
 * beside whichever SFX backend runs (the Faust worklet's voice pools stay
 * for SFX). Notes are scheduled ahead on the audio clock (StepClock, a
 * ~0.3 s lookahead) from a light timer and every frame; each note is one or
 * two oscillators (or a shared noise buffer for drums) that stop themselves,
 * so a busy bar costs a few dozen nodes per second.
 *
 * Client-only presentation: nothing here touches the sim.
 *
 * Bus: song player(s) ─► duck ─► tone (lowpass) ─► limiter ─► out ─► destination
 */
import type { Environment } from "../../sim/index.ts";
import {
	compileSong,
	type Drum,
	type InstSpec,
	type Layer,
	type NoteEvent,
	type Section,
	type Song,
	type Voice,
} from "./pattern.ts";
import { STEPS_PER_BAR, StepClock } from "./sequencer.ts";
import { RACE_SONGS, SONGS } from "./songs.ts";

export type MusicCue = "none" | "title" | "lobby" | "race" | "results";

export interface MusicState {
	cue: MusicCue;
	/** Environment of the race piece. */
	env: Environment;
	/** Final lap: lift tempo and key at the next bar line (one way). */
	final: boolean;
	/** Boosting: the boost layer. */
	boost: boolean;
	/** Leading the race: the front layer. */
	front: boolean;
	/** 0..1 level for the screen (pause, replay). */
	level: number;
	/** Muffle (pause menu): low-pass and quieter. */
	muffle: boolean;
}

export const SILENT: MusicState = {
	cue: "none",
	env: "meadow",
	final: false,
	boost: false,
	front: false,
	level: 1,
	muffle: false,
};

/** Seconds of notes scheduled ahead of the audio clock. */
const LOOKAHEAD = 0.3;
/** Scheduler wake-up period (ms); frames also call tick(). */
const TICK_MS = 50;
/**
 * Music level at full Volume and Music. Measured in a race at the default
 * settings: music about 8 dB RMS under the engines and SFX.
 */
const LEVEL = 2.5;
/** Song bus trim into the limiter, so it only catches stray peaks. */
const HEADROOM = 0.4;
/** Menus and results have no engines to sit under: a little louder. */
const MENU_LEVEL = 1.25;
/** Final lap: tempo factor and key change (semitones). */
const LIFT_TEMPO = 1.06;
const LIFT_KEY = 1;
/** Finish sting length before the results loop takes over (s). */
const STING = 2.4;

const songs = new Map<string, Song>();
function song(name: string): Song {
	let s = songs.get(name);
	if (!s) {
		const spec =
			name === "title" || name === "results"
				? SONGS[name]
				: RACE_SONGS[name as Environment];
		s = compileSong(spec);
		songs.set(name, s);
	}
	return s;
}

const mtof = (m: number) => 440 * 2 ** ((m - 69) / 12);

export class Music {
	private out: GainNode;
	private tone: BiquadFilterNode;
	private duckG: GainNode;
	private noise: AudioBuffer;
	private player: Player | null = null;
	private state: MusicState = SILENT;
	private gain = 0;
	private timer = 0;

	constructor(private ctx: BaseAudioContext) {
		this.out = ctx.createGain();
		this.out.gain.value = 0;
		this.out.connect(ctx.destination);
		const limiter = ctx.createDynamicsCompressor();
		limiter.threshold.value = -10;
		limiter.knee.value = 6;
		limiter.ratio.value = 8;
		limiter.attack.value = 0.003;
		limiter.release.value = 0.15;
		limiter.connect(this.out);
		this.tone = ctx.createBiquadFilter();
		this.tone.type = "lowpass";
		this.tone.frequency.value = 16000;
		this.tone.Q.value = 0.5;
		this.tone.connect(limiter);
		this.duckG = ctx.createGain();
		this.duckG.connect(this.tone);
		const len = ctx.sampleRate;
		this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
		const d = this.noise.getChannelData(0);
		let seed = 0x9e3779b9;
		for (let i = 0; i < len; i++) {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			d[i] = seed / 2147483648 - 1;
		}
		if (typeof AudioContext !== "undefined" && ctx instanceof AudioContext)
			this.timer = window.setInterval(() => this.tick(), TICK_MS);
	}

	dispose(): void {
		clearInterval(this.timer);
		this.player?.stop(this.ctx.currentTime, 0.05);
		this.out.disconnect();
	}

	/** Master volume, music volume (both 0..1, squared like the SFX) and mute. */
	setVolume(volume: number, music: number, muted: boolean): void {
		this.gain = muted ? 0 : volume * volume * music * music * LEVEL;
		this.applyLevel(0.05);
	}

	private applyLevel(tc: number) {
		const t = this.ctx.currentTime;
		const s = this.state;
		const menu = s.cue !== "race" ? MENU_LEVEL : 1;
		const level = s.level * menu * (s.muffle ? 0.6 : 1);
		this.out.gain.setTargetAtTime(this.gain * level, t, tc);
		this.tone.frequency.setTargetAtTime(s.muffle ? 900 : 16000, t, 0.15);
	}

	/** Desired music for this frame; idempotent, cheap to call every frame. */
	set(s: MusicState): void {
		const prev = this.state;
		this.state = s;
		if (
			s.level !== prev.level ||
			s.muffle !== prev.muffle ||
			(s.cue === "race") !== (prev.cue === "race")
		)
			this.applyLevel(0.2);
		const want = songFor(s);
		const p = this.player;
		if (want === null) {
			if (p) this.fade();
		} else if (!p || p.name !== want) this.start(want);
		const q = this.player;
		if (!q) return;
		q.mute.lead = s.cue === "lobby";
		q.layers.boost = s.cue === "race" && s.boost;
		q.layers.front = s.cue === "race" && s.front;
		if (s.cue === "race" && s.final) q.lift();
		this.tick();
	}

	private start(name: string, at = this.ctx.currentTime + 0.06) {
		this.fade();
		this.player = new Player(this.ctx, song(name), this.noise, this.duckG, at);
	}

	private fade(tc = 0.25) {
		this.player?.stop(this.ctx.currentTime, tc);
		this.player = null;
	}

	/**
	 * Finish sting: cut the race piece, a hit and a held chord in C under the
	 * finish jingle (bright for a podium, softer below it), then the results
	 * loop a fourth up.
	 */
	sting(place: number): void {
		if (this.player?.name === "results") return;
		const t = this.ctx.currentTime + 0.02;
		this.fade(0.06);
		const v = new Player(this.ctx, song("results"), this.noise, this.duckG, t);
		v.stingHit(t, place <= 3);
		v.restart(t + STING);
		this.player = v;
		this.tick();
	}

	/** Brief dip under a loud event (boost hit, impact, lap fanfare). */
	duck(depth: number, hold: number): void {
		const t = this.ctx.currentTime;
		const g = this.duckG.gain;
		g.cancelScheduledValues(t);
		g.setTargetAtTime(depth, t, 0.01);
		g.setTargetAtTime(1, t + hold, 0.25);
	}

	/** Schedule notes up to the lookahead (timer and frames both call this). */
	tick(): void {
		const ctx = this.ctx;
		if (ctx.state !== "running" || !this.player) return;
		const now = ctx.currentTime;
		this.player.schedule(now, now + LOOKAHEAD, this.gain === 0);
	}
}

function songFor(s: MusicState): string | null {
	switch (s.cue) {
		case "title":
		case "lobby":
			return "title";
		case "race":
			return s.env;
		case "results":
			return "results";
		default:
			return null;
	}
}

interface Bus {
	input: GainNode;
	inst: InstSpec;
}

/** One song playing: its clock, voice buses and position. */
class Player {
	readonly name: string;
	readonly mute: Partial<Record<Voice, boolean>> = {};
	readonly layers: Record<Exclude<Layer, "base" | "final">, boolean> = {
		front: false,
		boost: false,
	};
	private bus: GainNode;
	private voices: Record<Voice, Bus>;
	private drumBus: Record<"snare" | "hat" | "shaker" | "dry", GainNode>;
	private delay: DelayNode;
	private clock: StepClock;
	/** First step of the lifted (final lap) tempo and key, or -1. */
	private liftStep = -1;
	private rng = 0x2545f491;
	private introSteps: number;
	private loopSteps: number;

	constructor(
		private ctx: BaseAudioContext,
		private song: Song,
		private noise: AudioBuffer,
		dest: AudioNode,
		at: number,
	) {
		this.name = song.spec.name;
		this.clock = new StepClock(song.spec.bpm, at);
		this.introSteps = song.intro.bars * STEPS_PER_BAR;
		this.loopSteps = song.sections.reduce(
			(n, s) => n + s.bars * STEPS_PER_BAR,
			0,
		);
		this.bus = ctx.createGain();
		this.bus.gain.value = (song.spec.level ?? 1) * HEADROOM;
		this.bus.connect(dest);

		// Echo: dotted-eighth feedback delay with a darkening filter.
		this.delay = ctx.createDelay(1);
		this.delay.delayTime.value = this.clock.step * 3;
		const fb = ctx.createGain();
		fb.gain.value = 0.32;
		const dark = ctx.createBiquadFilter();
		dark.type = "lowpass";
		dark.frequency.value = 2400;
		this.delay.connect(dark).connect(fb).connect(this.delay);
		const wet = ctx.createGain();
		wet.gain.value = 0.5;
		dark.connect(wet).connect(this.bus);

		const spec = song.spec;
		const mk = (v: Voice): Bus => {
			const inst = spec.inst[v];
			const input = ctx.createGain();
			const f = ctx.createBiquadFilter();
			f.type = "lowpass";
			f.frequency.value = inst.cutoff;
			f.Q.value = inst.q ?? 0.7;
			input.connect(f).connect(this.bus);
			if (inst.echo) {
				const send = ctx.createGain();
				send.gain.value = inst.echo;
				f.connect(send).connect(this.delay);
			}
			return { input, inst };
		};
		this.voices = {
			lead: mk("lead"),
			bass: mk("bass"),
			keys: mk("keys"),
			pad: mk("pad"),
			arp: mk("arp"),
		};
		const filt = (type: BiquadFilterType, f: number, q: number) => {
			const g = ctx.createGain();
			const b = ctx.createBiquadFilter();
			b.type = type;
			b.frequency.value = f;
			b.Q.value = q;
			g.connect(b).connect(this.bus);
			return g;
		};
		const brush = spec.kit === "brush";
		const dry = ctx.createGain();
		dry.connect(this.bus);
		this.drumBus = {
			snare: filt("bandpass", brush ? 2600 : 1800, brush ? 0.5 : 0.8),
			hat: filt("highpass", brush ? 8000 : 7000, 0.7),
			shaker: filt("bandpass", 6000, 1.2),
			dry,
		};
	}

	/** Start over from the top of the intro at `at`. */
	restart(at: number) {
		this.clock = new StepClock(this.song.spec.bpm, at);
	}

	stop(t: number, tc: number) {
		this.bus.gain.cancelScheduledValues(t);
		this.bus.gain.setTargetAtTime(0, t, tc);
		const bus = this.bus;
		setTimeout(() => bus.disconnect(), (tc * 8 + 2) * 1000);
	}

	/** Final lap: tempo and key up from a bar line at least a beat away, after a fill. */
	lift() {
		if (this.liftStep >= 0) return;
		const next = this.clock.next;
		let at = Math.ceil(next / STEPS_PER_BAR) * STEPS_PER_BAR;
		if (at - next < 4) at += STEPS_PER_BAR;
		this.liftStep = at;
		this.clock.setTempoAt(at, this.song.spec.bpm * LIFT_TEMPO);
	}

	schedule(now: number, until: number, silent: boolean) {
		this.clock.take(now, until, (step, t) => {
			if (step === this.liftStep)
				this.delay.delayTime.setValueAtTime(this.clock.step * 3, t);
			if (!silent) this.play(step, t);
		});
	}

	private where(step: number): { sec: Section; at: number } {
		if (step < this.introSteps) return { sec: this.song.intro, at: step };
		let s = (step - this.introSteps) % this.loopSteps;
		for (const sec of this.song.sections) {
			const n = sec.bars * STEPS_PER_BAR;
			if (s < n) return { sec, at: s };
			s -= n;
		}
		return { sec: this.song.intro, at: 0 };
	}

	private rand(): number {
		this.rng = (Math.imul(this.rng, 1664525) + 1013904223) >>> 0;
		return this.rng / 4294967296;
	}

	private play(step: number, t0: number) {
		const dt = this.clock.step;
		const swing = step % 2 === 1 ? this.song.spec.swing * dt : 0;
		const t = t0 + swing;
		const lifted = this.liftStep >= 0 && step >= this.liftStep;
		const key = lifted ? LIFT_KEY : 0;
		const root = this.song.spec.root + key;
		// The bar before the lift: a snare fill into a crash.
		if (this.liftStep >= 0 && step >= this.liftStep - 4 && step < this.liftStep)
			this.drum("snare", t, 0.45 + 0.15 * (step - this.liftStep + 4));
		if (step === this.liftStep) this.drum("crash", t, 1);
		const { sec, at } = this.where(step);
		for (const e of sec.steps[at] ?? []) {
			if (!this.on(e.layer, lifted)) continue;
			const vel = e.vel * (0.94 + 0.12 * this.rand());
			if (isDrum(e.voice)) this.drum(e.voice, t, vel, step);
			else if (!this.mute[e.voice])
				this.note(e, root + e.note, t, e.len * dt, vel);
		}
	}

	private on(layer: Layer, lifted: boolean): boolean {
		if (layer === "base") return true;
		if (layer === "final") return lifted;
		return this.layers[layer];
	}

	private note(
		e: NoteEvent,
		midi: number,
		t: number,
		dur: number,
		vel: number,
	) {
		const v = this.voices[e.voice as Voice];
		this.osc(v.inst, v.input, midi, t, dur, vel);
	}

	private osc(
		inst: InstSpec,
		dest: AudioNode,
		midi: number,
		t: number,
		dur: number,
		vel: number,
	) {
		const ctx = this.ctx;
		const f = mtof(midi);
		const o = ctx.createOscillator();
		o.type = inst.wave;
		o.frequency.value = f;
		const g = ctx.createGain();
		const peak = inst.gain * vel;
		const a = inst.attack;
		g.gain.setValueAtTime(0, t);
		g.gain.linearRampToValueAtTime(peak, t + a);
		g.gain.setTargetAtTime(peak * inst.sustain, t + a, inst.decay);
		const off = t + Math.max(dur * 0.92, a);
		g.gain.setTargetAtTime(0, off, inst.release / 3);
		const end = off + inst.release * 1.6 + 0.02;
		o.connect(g).connect(dest);
		o.start(t);
		o.stop(end);
		o.onended = () => g.disconnect();
		const p = inst.partial;
		if (p) {
			const o2 = ctx.createOscillator();
			o2.frequency.value = f * p.ratio;
			const g2 = ctx.createGain();
			g2.gain.setValueAtTime(0, t);
			g2.gain.linearRampToValueAtTime(peak * p.gain, t + 0.002);
			g2.gain.setTargetAtTime(0, t + 0.002, p.decay / 3);
			o2.connect(g2).connect(dest);
			o2.start(t);
			o2.stop(Math.min(end, t + p.decay * 2 + 0.02));
			o2.onended = () => g2.disconnect();
		}
	}

	private hit(
		dest: AudioNode,
		t: number,
		dur: number,
		gain: number,
		attack = 0.001,
	) {
		const ctx = this.ctx;
		const src = ctx.createBufferSource();
		src.buffer = this.noise;
		src.loop = true;
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, t);
		g.gain.linearRampToValueAtTime(gain, t + attack);
		g.gain.setTargetAtTime(0, t + attack, dur / 4);
		src.connect(g).connect(dest);
		src.start(t, this.rand() * 0.8);
		src.stop(t + dur + 0.02);
		src.onended = () => g.disconnect();
	}

	private sweep(
		wave: OscillatorType,
		f0: number,
		f1: number,
		t: number,
		dur: number,
		gain: number,
	) {
		const ctx = this.ctx;
		const o = ctx.createOscillator();
		o.type = wave;
		o.frequency.setValueAtTime(f0, t);
		o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.4);
		const g = ctx.createGain();
		g.gain.setValueAtTime(0, t);
		g.gain.linearRampToValueAtTime(gain, t + 0.002);
		g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
		o.connect(g).connect(this.drumBus.dry);
		o.start(t);
		o.stop(t + dur + 0.01);
		o.onended = () => g.disconnect();
	}

	private drum(d: Drum, t: number, vel: number, step = 0) {
		const b = this.drumBus;
		const kit = this.song.spec.kit;
		switch (d) {
			case "kick":
				this.sweep("sine", 150, 46, t, 0.32, 0.55 * vel);
				return;
			case "snare":
				if (kit === "brush") this.hit(b.snare, t, 0.2, 0.16 * vel, 0.006);
				else {
					this.hit(b.snare, t, 0.15, 0.22 * vel);
					this.sweep("triangle", 210, 150, t, 0.08, 0.12 * vel);
				}
				return;
			case "hat":
				this.hit(b.hat, t, 0.035, 0.09 * vel);
				return;
			case "open":
				this.hit(b.hat, t, 0.22, 0.07 * vel);
				return;
			case "ride":
				this.hit(b.hat, t, 0.35, 0.035 * vel);
				return;
			case "crash":
				this.hit(b.hat, t, 1.4, 0.12 * vel);
				return;
			case "shaker":
				this.hit(b.shaker, t, 0.05, 0.07 * vel, 0.012);
				return;
			case "rim":
				if (kit === "latin")
					this.sweep("sine", 1250, 1150, t, 0.05, 0.08 * vel);
				else this.sweep("triangle", 1700, 1500, t, 0.03, 0.06 * vel);
				return;
			case "tom": {
				const f = [165, 135, 115][(step >> 1) % 3] as number;
				this.sweep("sine", f, f * 0.6, t, 0.26, 0.32 * vel);
				return;
			}
		}
	}

	/** The finish hit: kick and crash, a low C, and a held chord. */
	stingHit(t: number, podium: boolean) {
		const g = podium ? 1 : 0.7;
		this.drum("kick", t, g);
		this.drum("crash", t, g);
		const pad = this.song.spec.inst.pad;
		const sting: InstSpec = { ...pad, attack: 0.02, gain: pad.gain * 1.6 };
		// C major add 9 for a podium; F major 7 resolving to C below it.
		const chord = podium ? [48, 55, 60, 62, 64, 67] : [53, 57, 60, 64];
		for (const m of chord) this.osc(sting, this.voices.pad.input, m, t, 1.8, g);
		this.osc(this.song.spec.inst.bass, this.voices.bass.input, 36, t, 1.2, g);
		if (!podium)
			for (const m of [48, 55, 60, 64])
				this.osc(sting, this.voices.pad.input, m, t + 1.2, 1.0, 0.6);
	}
}

function isDrum(v: Voice | Drum): v is Drum {
	return (
		v !== "lead" && v !== "bass" && v !== "keys" && v !== "pad" && v !== "arp"
	);
}
