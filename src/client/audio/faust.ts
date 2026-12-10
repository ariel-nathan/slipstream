/**
 * Main backend: the whole mix is one Faust DSP (game.dsp) compiled to
 * WebAssembly and run in a single AudioWorkletNode. Every DSP control is a
 * k-rate AudioParam: continuous ones follow the game each frame, one-shots
 * fire by bumping a counter at a scheduled context time (so offline renders
 * are exact). See game.dsp for what each sound is made of.
 */

import { BaseAudio, type BotState, type EngineState } from "./backend.ts";
import type { NoiseFilter, Wave } from "./score.ts";
import { MIX } from "./shared.ts";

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

export class FaustAudio extends BaseAudio {
	private node: AudioWorkletNode;
	private p: Map<string, AudioParam>;
	private counters = new Map<string, number>();
	private calmOn = false;
	private shiftAt = -1;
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

	private constructor(ctx: BaseAudioContext, node: AudioWorkletNode) {
		super(ctx);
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

	protected engine(t: number, e: EngineState): void {
		if (e.shifted) this.shiftAt = t;
		// Soft shift: a quick breath out of the engine.
		const shift = 1 - 0.45 * Math.exp(-Math.max(0, t - this.shiftAt) / 0.05);
		this.glide("rpm", e.rpm, t, 0.035);
		this.glide("load", e.load, t, 0.06);
		this.glide("surge", e.surge, t, 0.02);
		this.glide(
			"eng",
			e.on *
				MIX.engine *
				0.8 *
				shift *
				(0.55 + 0.25 * e.load + 0.2 * e.rpmC + 0.2 * e.surge),
			t,
			0.04,
		);
	}

	protected tyres(
		t: number,
		speed: number,
		sq: number,
		level: number,
		amt: number,
		drifting: boolean,
	): void {
		this.glide("sqf", sq, t, 0.04);
		this.glide("sqlvl", level, t, 0.1);
		this.glide("speed", speed, t, 0.1);
		this.glide("slip", amt * MIX.drift, t, drifting ? 0.05 : 0.08);
	}

	protected air(t: number, level: number): void {
		this.glide("air", level, t, 0.2);
	}

	protected bot(i: number, t: number, b: BotState | null): void {
		if (!b) {
			this.glide(`bg${i}`, 0, t, 0.1);
			return;
		}
		this.glide(`bf${i}`, b.freq, t, 0.06);
		this.glide(`bc${i}`, b.cutoff, t, 0.08);
		this.glide(`bp${i}`, b.pan, t, 0.05);
		this.glide(`bg${i}`, b.gain * MIX.bots * 3.6, t, 0.08);
	}

	/** Transient, sub thump, whoosh and roar, and the in-DSP duck. */
	protected boostHit(g: number): void {
		const at = this.now;
		const depth = (1 - MIX.duck) * (this.calmOn ? 0.5 : 1) * (0.6 + 0.4 * g);
		this.set("boostg", g * MIX.boost, at);
		this.set("bduck", depth, at);
		this.set("boosting", 1, at);
		this.fire("boost", at);
	}

	protected boostEnd(): void {
		this.set("boosting", 0, this.now);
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

	protected thump(s: number): void {
		const at = this.now;
		this.set("thunks", s, at);
		this.fire("thunk", at);
	}

	/** The DSP's click / crack / thwack. */
	protected impactBody(kind: "bump" | "finish", g: number): void {
		const at = this.now;
		this.set("impg", g, at);
		this.set("impf", kind === "bump" ? 150 : 210, at);
		this.fire("imp", at);
	}
}
