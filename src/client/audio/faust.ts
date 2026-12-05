/**
 * Main backend: the whole mix is one Faust DSP (game.dsp) compiled to
 * WebAssembly and run in a single AudioWorkletNode. Every DSP control is a
 * k-rate AudioParam: continuous ones follow the game each frame, one-shots
 * fire by bumping a counter at a scheduled context time (so offline renders
 * are exact). See game.dsp for what each sound is made of.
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

declare const __SLIPSTREAM_AUDIO__:
	| { worklet: string; wasm: string }
	| undefined;

/**
 * Where the worklet and DSP live. Production (scripts/build.ts) emits them
 * next to the chunks under content hashes; the dev server serves them at
 * fixed paths (see scripts/dev.ts).
 */
export function faustUrls(): { worklet: URL; wasm: URL } {
	if (typeof __SLIPSTREAM_AUDIO__ === "object")
		return {
			worklet: new URL(`./${__SLIPSTREAM_AUDIO__.worklet}`, import.meta.url),
			wasm: new URL(`./${__SLIPSTREAM_AUDIO__.wasm}`, import.meta.url),
		};
	return {
		worklet: new URL("/audio/worklet.js", location.href),
		wasm: new URL("/audio/game.wasm", location.href),
	};
}

/** True when this browser can run the worklet backend. */
export function faustSupported(): boolean {
	return (
		typeof AudioWorkletNode !== "undefined" &&
		typeof WebAssembly === "object" &&
		typeof WebAssembly.compile === "function"
	);
}

/** Fetch and compile the DSP (can start before the first gesture). */
export async function loadFaustModule(): Promise<WebAssembly.Module> {
	const res = await fetch(faustUrls().wasm);
	if (!res.ok) throw new Error(`audio dsp: ${res.status}`);
	return WebAssembly.compile(await res.arrayBuffer());
}

const NOTE_VOICES = 8;
const NOISE_VOICES = 4;
const FILTER_MODE: Record<NoiseFilter, number> = {
	bandpass: 0,
	highpass: 1,
	lowpass: 2,
};

export class FaustAudio implements Backend, Synth {
	private node: AudioWorkletNode;
	private p: Map<string, AudioParam>;
	private counters = new Map<string, number>();
	private calmOn = false;

	private lastT = 0;
	private engineOn = 0;
	private gear = 0;
	private surge = 0;
	private sqJit = 0;
	private shiftAt = -1;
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
	private nextNote = 0;
	private nextNoise = 0;

	static async create(
		ctx: BaseAudioContext,
		module: WebAssembly.Module,
	): Promise<FaustAudio> {
		await ctx.audioWorklet.addModule(faustUrls().worklet);
		const node = new AudioWorkletNode(ctx, "slipstream-faust", {
			numberOfInputs: 0,
			numberOfOutputs: 1,
			outputChannelCount: [2],
			processorOptions: { module },
		});
		node.connect(ctx.destination);
		const audio = new FaustAudio(ctx, node);
		node.addEventListener("processorerror", () => audio.onError());
		return audio;
	}

	/** The processor failed on the audio thread (the node is silent now). */
	onError: () => void = () => {};

	private constructor(
		private ctx: BaseAudioContext,
		node: AudioWorkletNode,
	) {
		this.node = node;
		this.p = node.parameters as unknown as Map<string, AudioParam>;
		for (const name of ["vol", "world", "rpm", "slip", "boost", "nt0", "zt0"])
			if (!this.p.get(name)) throw new Error(`audio dsp: no control ${name}`);
	}

	get calm(): boolean {
		return this.calmOn;
	}

	set calm(on: boolean) {
		this.calmOn = on;
		this.set("calm", on ? 1 : 0, this.ctx.currentTime);
	}

	get ready(): boolean {
		return this.ctx.state === "running";
	}

	get now(): number {
		return this.ctx.currentTime + 0.005;
	}

	/** Disconnect (used if the backend is swapped out). */
	dispose(): void {
		this.node.disconnect();
	}

	private param(name: string): AudioParam {
		const a = this.p.get(name);
		if (!a) throw new Error(`audio dsp: no control ${name}`);
		return a;
	}

	private set(name: string, v: number, at: number) {
		this.param(name).setValueAtTime(v, at);
	}

	private glide(name: string, v: number, t: number, tc: number) {
		this.param(name).setTargetAtTime(v, t, tc);
	}

	/** Fire a one-shot whose counter is `name` at time `at`. */
	private fire(name: string, at: number) {
		const c = ((this.counters.get(name) ?? 0) + 1) % 1e7;
		this.counters.set(name, c);
		this.set(name, c, at);
	}

	setVolume(volume: number, muted: boolean): void {
		this.glide("vol", muted ? 0 : volume * volume, this.ctx.currentTime, 0.03);
	}

	setEngineMix(mix: number): void {
		this.glide("world", mix, this.ctx.currentTime, 0.12);
	}

	/** Per-frame continuous update: only AudioParam targets. */
	update(f: AudioFrame): void {
		if (!this.ready) return;
		const t = this.ctx.currentTime;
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
		const prevGear = this.gear;
		this.gear = nextGear(s, this.gear);
		if (p && this.gear > prevGear) this.shiftAt = t;
		let rpm = gearRpm(s, this.gear);
		rpm += 0.3 * load * Math.max(0, 1 - s * 6); // blipping on the spot
		const rpmC = Math.min(1, rpm);
		this.surge +=
			((boost ? 1 : 0) - this.surge) *
			(1 - Math.exp(-dt / (boost ? 0.06 : 0.45)));
		// Soft shift: a quick breath out of the engine.
		const shift = 1 - 0.45 * Math.exp(-Math.max(0, t - this.shiftAt) / 0.05);
		this.glide("rpm", rpm, t, tc);
		this.glide("load", load, t, 0.06);
		this.glide("surge", this.surge, t, 0.02);
		this.glide(
			"eng",
			this.engineOn *
				MIX.engine *
				0.8 *
				shift *
				(0.55 + 0.25 * load + 0.2 * rpmC + 0.2 * this.surge),
			t,
			0.04,
		);

		// ---- Tyres
		const drifting = p !== null && p.drift !== 0 && speed > 5 && !p.air;
		const level = p ? Math.max(0, Math.min(3, p.driftLevel | 0)) : 0;
		this.sqJit = (this.sqJit + (Math.random() - 0.5) * 0.012) * 0.9;
		this.glide(
			"sqf",
			(SQUEAL[level] as number) * (1 + this.sqJit) + speed * 3,
			t,
			0.04,
		);
		this.glide("sqlvl", level, t, 0.1);
		this.glide("speed", speed, t, 0.1);
		const amt = drifting ? 0.75 * Math.min(1, 0.45 + speed / 40) : 0;
		this.glide("slip", amt * MIX.drift, t, drifting ? 0.05 : 0.08);

		// ---- Air
		this.glide(
			"air",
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
				else if (this.pendingStart && t - this.pendingStart.at < 0.6)
					g = this.pendingStart.result === "perfect" ? 0.9 : 0.62;
				this.pendingStart = null;
				this.boostHit(g);
			} else if (!boost && this.prevBoost) this.set("boosting", 0, this.now);
			if (p.bump > 0.5 && this.prevBump <= 0.5 && t - this.lastBumpAt > 0.15) {
				this.lastBumpAt = t;
				this.thunk(p.bump);
			}
			this.prevBump = p.bump;
			this.lastLevel = p.drift !== 0 ? level : 0;
			this.prevDrift = p.drift;
		} else if (this.prevBoost) this.set("boosting", 0, this.now);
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
				this.glide(`bg${i}`, 0, t, 0.1);
				continue;
			}
			const { pan, dist: d } = placeKart(L, k);
			const vr = before[i] === ki ? (d - (this.botDist[i] as number)) / dt : 0;
			this.botDist[i] = d;
			const dop = 1 - Math.max(-0.06, Math.min(0.06, vr / 160));
			const s = k.speed / TOP_SPEED;
			const rpm = gearRpm(s, gearFor(s));
			const detune = 1 + (((k.id * 37) % 11) - 5) * 0.012;
			this.glide(
				`bf${i}`,
				(F_IDLE + rpm * (F_TOP - F_IDLE)) * detune * dop,
				t,
				0.06,
			);
			this.glide(`bc${i}`, 170 + 650 / (1 + d / 14), t, 0.08);
			this.glide(`bp${i}`, pan, t, 0.05);
			const g = (0.42 / (1 + d / 8) ** 1.4) * (k.speed > 0.5 ? 1 : 0.4);
			this.glide(`bg${i}`, g * MIX.bots * 3.6, t, 0.08);
		}
	}

	/**
	 * Boost hit, strength g (0.5 drift1 … 1 drift3): transient, sub thump,
	 * whoosh and roar, and the in-DSP duck of everything else.
	 */
	private boostHit(g: number) {
		const at = this.now;
		const depth = (1 - MIX.duck) * (this.calmOn ? 0.5 : 1) * (0.6 + 0.4 * g);
		this.set("boostg", g * MIX.boost, at);
		this.set("bduck", depth, at);
		this.set("boosting", 1, at);
		this.fire("boost", at);
	}

	// ---- Synth (voice pools) ------------------------------------------------

	tone(
		freq: number,
		at: number,
		dur: number,
		wave: Wave,
		gain: number,
		endFreq?: number,
		world = false,
		attack = 0.002,
	): void {
		const v = this.nextNote;
		this.nextNote = (v + 1) % NOTE_VOICES;
		this.set(`nf${v}`, freq, at);
		this.set(`ng${v}`, gain * MIX.sfx, at);
		this.set(`nd${v}`, dur, at);
		this.set(`nw${v}`, wave === "triangle" ? 1 : 0, at);
		this.set(`ne${v}`, endFreq ? endFreq / freq : 1, at);
		this.set(`na${v}`, attack, at);
		this.set(`nb${v}`, world ? 1 : 0, at);
		this.fire(`nt${v}`, at);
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
		const v = this.nextNoise;
		this.nextNoise = (v + 1) % NOISE_VOICES;
		this.set(`zx${v}`, f0, at);
		this.set(`zy${v}`, f1, at);
		this.set(`zd${v}`, dur, at);
		this.set(`zg${v}`, gain * MIX.sfx, at);
		this.set(`zq${v}`, q, at);
		this.set(`zm${v}`, FILTER_MODE[type], at);
		this.set(`za${v}`, attack, at);
		this.set(`zb${v}`, world ? 1 : 0, at);
		this.fire(`zt${v}`, at);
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
		if (!this.ready) return;
		const at = this.now;
		this.set("thunks", Math.min(1, bump / 12) * (this.calmOn ? 0.7 : 1), at);
		this.fire("thunk", at);
	}

	/**
	 * Impact-frame layer (skipped in calm mode by the caller). For boosts the
	 * body comes from the boost hit on the same frame, so this only adds
	 * sparkle; bumps and the finish get the DSP's click / crack / thwack.
	 */
	impact(kind: ImpactKind): void {
		if (!this.ready) return;
		if (kind === "drift2" || kind === "drift3" || kind === "start") {
			score.sparkle(this, kind);
			return;
		}
		const at = this.now;
		this.set("impg", kind === "finish" ? 1 : 0.8, at);
		this.set("impf", kind === "bump" ? 150 : 210, at);
		this.fire("imp", at);
		if (kind === "finish") score.sparkle(this, "finish");
	}

	start(result: StartResult): void {
		if (!this.ready) return;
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
