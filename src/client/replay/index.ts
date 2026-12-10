/**
 * Watching a replay: loads the race from the room in chunks (it can still be
 * running), keeps the playback clock (play/pause, 1x/2x/4x, seek) and
 * rebuilds each frame with ReplayPlayer for the Director to film.
 */
import {
	emptyKartView,
	interpolateKart,
	type KartState,
	type KartView,
	loadTrack,
	Replay,
	type ReplayChunk,
	ReplayPlayer,
	TICK_RATE,
	type Track,
	type World,
} from "../../sim/index.ts";
import { Director, type DirectorShot } from "./director.ts";

export type { CameraPose, DirectorShot } from "./director.ts";

export const SPEEDS = [1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];
/** Poll this often while the race being replayed is still going. */
const POLL_MS = 1000;

export interface ReplaySource {
	fetchReplay(raceId: number, from: number): Promise<ReplayChunk | null>;
}

/** World Y the camera must stay above at (x, z) on `track`, null if not shown yet. */
export type TrackClearance = (
	track: Track,
	x: number,
	z: number,
) => number | null;

export interface ReplayFrame {
	prev: World;
	curr: World;
	alpha: number;
	views: KartView[];
	shot: DirectorShot | null;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ReplayViewer {
	status: "loading" | "ready" | "missing" = "loading";
	playing = true;
	speed: Speed = 1;
	followMe = false;
	track: Track;
	private replay: Replay | null = null;
	private player: ReplayPlayer | null = null;
	private director: Director | null = null;
	private tickF = 0;
	private closed = false;
	private readonly views: KartView[] = [];

	constructor(
		source: ReplaySource,
		readonly raceId: number,
		track: Track,
		/** Local player's kart in that race, -1 if they only watched it. */
		readonly local: number,
		private readonly clearance: TrackClearance,
	) {
		this.track = track;
		void this.load(source);
	}

	close(): void {
		this.closed = true;
	}

	/** Seconds of race loaded so far. */
	get duration(): number {
		return (this.replay?.end ?? 0) / TICK_RATE;
	}

	get time(): number {
		return this.tickF / TICK_RATE;
	}

	/** The whole race is loaded (the end won't move any more). */
	get complete(): boolean {
		return this.replay?.complete ?? false;
	}

	/** Caught up with a race that is still being recorded. */
	get buffering(): boolean {
		const r = this.replay;
		return !!r && !r.complete && this.playing && this.tickF >= r.end;
	}

	/** Keyframe mismatches seen while playing (debug). */
	get desyncs(): number {
		return this.player?.desyncs ?? 0;
	}

	get bytes(): number {
		return this.replay?.bytes ?? 0;
	}

	togglePlay(): void {
		if (!this.playing && this.complete && this.tickF >= this.endTick())
			this.seek(0);
		this.playing = !this.playing;
	}

	setSpeed(s: Speed): void {
		this.speed = s;
	}

	cycleSpeed(): void {
		const i = SPEEDS.indexOf(this.speed);
		this.speed = SPEEDS[(i + 1) % SPEEDS.length] as Speed;
	}

	setFollow(on: boolean): void {
		if (this.local < 0 || on === this.followMe) return;
		this.followMe = on;
		this.director?.reset();
	}

	skip(seconds: number): void {
		this.seek(this.time + seconds);
	}

	/** Jump to `seconds` into the race; the director cuts to a fresh shot. */
	seek(seconds: number): void {
		const end = this.endTick();
		this.tickF = Math.max(0, Math.min(end, seconds * TICK_RATE));
		this.player?.seek(Math.floor(this.tickF));
		this.director?.reset();
	}

	/** Advance by `dt` wall-clock seconds and rebuild the frame to draw. */
	frame(dt: number): ReplayFrame | null {
		const player = this.player;
		if (!player) return null;
		if (this.playing) this.tickF += dt * TICK_RATE * this.speed;
		const end = this.endTick();
		if (this.tickF >= end) {
			this.tickF = end;
			if (this.complete) this.playing = false;
		}
		const tick = Math.floor(this.tickF);
		player.seek(tick);
		const curr = player.world;
		const prev = player.prev;
		const alpha = this.tickF - tick;
		const n = curr.karts.length;
		for (let i = 0; i < n; i++) {
			const k = curr.karts[i] as KartState;
			this.views[i] = interpolateKart(
				prev.karts[i] ?? k,
				k,
				alpha,
				this.views[i] ?? emptyKartView(),
			);
		}
		this.views.length = n;
		const shot =
			this.director?.update({
				world: curr,
				views: this.views,
				dt,
				speed: this.playing ? this.speed : 0,
				local: this.local,
				followMe: this.followMe,
			}) ?? null;
		return { prev, curr, alpha, views: this.views, shot };
	}

	private endTick(): number {
		return this.replay?.end ?? 0;
	}

	private async load(source: ReplaySource): Promise<void> {
		let fails = 0;
		while (!this.closed) {
			const from = this.replay?.end ?? 0;
			const c = await source.fetchReplay(this.raceId, from);
			if (this.closed) return;
			if (!c) {
				if (!this.replay) {
					this.status = "missing";
					return;
				}
				// The room let go of it (or the link hiccupped): keep what we have.
				if (++fails > 3) return;
				await sleep(POLL_MS);
				continue;
			}
			fails = 0;
			this.replay ??= new Replay(c.seed, c.kartCount, c.code ?? null);
			this.replay.append(c);
			if (!this.player && this.replay.keyframe(0)) {
				if (this.track.seed !== c.seed) this.track = loadTrack(c.seed, c.code);
				const track = this.track;
				this.player = new ReplayPlayer(this.replay, track);
				this.director = new Director(track, (x, z) =>
					this.clearance(track, x, z),
				);
				this.status = "ready";
			}
			if (this.replay.complete) return;
			if (c.to >= c.end) await sleep(POLL_MS);
		}
	}
}
