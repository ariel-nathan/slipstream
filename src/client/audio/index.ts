/**
 * Game audio, fully synthesized (no sample files). The main backend runs the
 * whole mix as one Faust DSP compiled to WebAssembly in an AudioWorklet
 * (faust.ts, game.dsp); browsers without AudioWorklet/WebAssembly, or a
 * failed load, get the plain node-graph version (graph.ts). The soundtrack
 * (music.ts) is a step sequencer on its own bus beside either backend. The
 * context is created on the first user gesture (autoplay policy).
 */
import { FaustAudio, faustSupported, loadFaustModule } from "./faust.ts";
import { GraphAudio } from "./graph.ts";
import type { ItemSound } from "./items.ts";
import { Music, type MusicState, SILENT } from "./music.ts";
import type { AudioFrame, Backend, ImpactKind, StartResult } from "./shared.ts";

export type { ItemSound } from "./items.ts";
export type { MusicCue, MusicState } from "./music.ts";
export type { AudioFrame } from "./shared.ts";
export { MIX } from "./shared.ts";

export class GameAudio {
	private ctx: BaseAudioContext | null = null;
	private backend: Backend | null = null;
	/** The soundtrack, on its own bus beside the SFX backend. */
	private music: Music | null = null;
	private musicState: MusicState = SILENT;
	private dsp: Promise<WebAssembly.Module | null>;
	private volume = 0.7;
	private muted = false;
	private musicVolume = 0.6;
	private engineMix = 1;
	private calmOn = false;

	constructor() {
		// Start fetching/compiling the DSP right away; it is small.
		this.dsp = faustSupported()
			? loadFaustModule().catch((e: unknown) => {
					console.warn("audio: worklet DSP unavailable", e);
					return null;
				})
			: Promise.resolve(null);
	}

	/** Call from a user gesture. Safe to call repeatedly. */
	unlock(): void {
		if (!this.ctx) {
			const Ctor =
				window.AudioContext ??
				(window as unknown as { webkitAudioContext?: typeof AudioContext })
					.webkitAudioContext;
			if (!Ctor) return;
			let ctx: AudioContext;
			try {
				ctx = new Ctor({ latencyHint: "interactive" });
			} catch {
				return;
			}
			void this.attach(ctx);
		}
		// iOS also leaves a context "interrupted" (calls, other apps, the
		// lock screen); any gesture brings it back.
		const ctx = this.ctx as BaseAudioContext | null;
		if (
			ctx instanceof AudioContext &&
			ctx.state !== "running" &&
			ctx.state !== "closed"
		)
			void ctx.resume().catch(() => {});
	}

	/** Page shown again: resume a started context (iOS may want a tap). */
	resume(): void {
		if (this.ctx) this.unlock();
	}

	/**
	 * Page hidden: stop the mix (phones keep a background tab's audio
	 * playing). resume() or the next gesture brings it back.
	 */
	suspend(): void {
		const ctx = this.ctx as BaseAudioContext | null;
		if (ctx instanceof AudioContext && ctx.state === "running")
			void ctx.suspend().catch(() => {});
	}

	/** Start a backend on a context (live, or offline for renders/tests). */
	async attach(ctx: BaseAudioContext): Promise<void> {
		this.ctx = ctx;
		this.music?.dispose();
		this.music = new Music(ctx);
		this.music.setVolume(this.volume, this.musicVolume, this.muted);
		this.music.set(this.musicState);
		let backend: Backend | null = null;
		const module = await this.dsp;
		if (module)
			try {
				const faust = await FaustAudio.create(ctx, module);
				// The processor is built on the audio thread: if it fails there
				// (e.g. a browser that can't run the module in a worklet) the
				// node just goes silent, so swap in the node graph then.
				faust.onError = () => {
					if (this.backend !== faust) return;
					console.warn("audio: worklet failed, using the node graph");
					faust.dispose();
					this.use(this.graph(ctx));
				};
				backend = faust;
			} catch (e) {
				console.warn("audio: falling back to the node graph", e);
			}
		this.use(backend ?? this.graph(ctx));
	}

	private graph(ctx: BaseAudioContext): Backend {
		const graph = new GraphAudio();
		graph.attach(ctx);
		return graph;
	}

	private use(backend: Backend) {
		backend.calm = this.calmOn;
		backend.setVolume(this.volume, this.muted);
		backend.setEngineMix(this.engineMix);
		this.backend = backend;
	}

	/** Which backend is running: "faust", "graph", or null before unlock. */
	get kind(): "faust" | "graph" | null {
		if (!this.backend) return null;
		return this.backend instanceof FaustAudio ? "faust" : "graph";
	}

	get ready(): boolean {
		return this.backend?.ready === true;
	}

	get calm(): boolean {
		return this.calmOn;
	}

	/** Calm mode: keep every sound but take the edge off transients and ducking. */
	set calm(on: boolean) {
		this.calmOn = on;
		if (this.backend) this.backend.calm = on;
	}

	setVolume(volume: number, muted: boolean): void {
		this.volume = volume;
		this.muted = muted;
		this.backend?.setVolume(volume, muted);
		this.music?.setVolume(volume, this.musicVolume, muted);
	}

	/** Music level 0..1, under the master volume. */
	setMusicVolume(volume: number): void {
		this.musicVolume = volume;
		this.music?.setVolume(this.volume, volume, this.muted);
	}

	/** What the soundtrack should play now; cheap, call every frame. */
	setMusic(state: MusicState): void {
		this.musicState = state;
		this.music?.set(state);
	}

	/** World loudness (engines, tyres, boosts): 1 racing, ~0.3 on the title, 0 when paused. */
	setEngineMix(mix: number): void {
		this.engineMix = mix;
		this.backend?.setEngineMix(mix);
	}

	/** Per-frame continuous sound update. */
	update(f: AudioFrame): void {
		this.backend?.update(f);
		this.music?.tick();
	}

	countdownBeep(): void {
		this.backend?.countdownBeep();
	}

	goTone(): void {
		this.backend?.goTone();
	}

	chime(level: number): void {
		this.backend?.chime(level);
	}

	thunk(bump: number): void {
		this.backend?.thunk(bump);
	}

	impact(kind: ImpactKind): void {
		this.backend?.impact(kind);
		if (kind !== "finish")
			this.music?.duck(kind === "drift3" ? 0.45 : 0.6, 0.12);
	}

	start(result: StartResult): void {
		this.backend?.start(result);
	}

	lap(final: boolean): void {
		this.backend?.lap(final);
		// Make room for the lap fanfare.
		this.music?.duck(0.35, final ? 0.45 : 0.3);
	}

	/** Finish jingle, with the music's finish sting under it. */
	finish(place: number): void {
		this.backend?.finish(place);
		if (this.ready) this.music?.sting(place);
	}

	click(): void {
		this.backend?.click();
	}

	confirm(): void {
		this.backend?.confirm();
	}

	back(): void {
		this.backend?.back();
	}

	item(kind: ItemSound, gain = 1): void {
		this.backend?.item(kind, gain);
	}
}
