/**
 * Daily Time Attack, the page's side: the day's track alone (one kart, no
 * bots, no items), staff medals computed on this device, your best run kept
 * locally (offline and guest friendly), and, with the cloud, a verified
 * leaderboard and a ghost ladder (race the time just ahead of yours).
 *
 * main.ts owns the race session; this owns the data, the screens, the ghost
 * and what happens after the finish: read the run back from the room's
 * replay (the inputs the authoritative sim applied), replay it to check the
 * time, save it, send it. See src/net/time-attack.ts for the format.
 */
import {
	boardKey,
	checkRun,
	fromBase64,
	MEDALS,
	type Medal,
	medalFor,
	packRun,
	type Run,
	rulesKey,
	type TimeBoard,
	type TimeGhost,
	type TimeSubmit,
	type TimeSubmitResponse,
	toBase64,
	trackKey,
	trimRun,
	unpackRun,
} from "../../net/time-attack.ts";
import { type ReplayChunk, TICK_RATE, type Track } from "../../sim/index.ts";
import { type Cloud, CloudError } from "../cloud/api.ts";
import { SOLO } from "../edition.ts";
import { formatTime } from "../ui/dom.ts";
import { RunGhost } from "./ghost.ts";
import { loadMedals, type MedalInfo } from "./medals.ts";
import {
	MEDAL_NAMES,
	TimeAttackResults,
	TimeAttackScreen,
	Toasts,
} from "./screens.ts";
import { type LocalBest, loadBest, saveBest } from "./store.ts";

export interface ReplaySource {
	fetchReplay?(raceId: number, from: number): Promise<ReplayChunk | null>;
}

export type GhostChoice = "best" | "ladder";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The local kart's inputs for ticks 1..finishTick, read back from the room's
 * replay of race `raceId` (one kart). Null if the room no longer has it.
 */
async function fetchRun(
	source: ReplaySource,
	raceId: number,
	seed: number,
	finishTick: number,
): Promise<Run | null> {
	if (!source.fetchReplay) return null;
	const steer = new Int8Array(finishTick);
	const buttons = new Uint8Array(finishTick);
	let from = 0;
	let misses = 0;
	while (from < finishTick) {
		const c = await source.fetchReplay(raceId, from);
		if (!c) {
			// The answer got lost: ask again a few times.
			if (++misses > 3) return null;
			await sleep(300);
			continue;
		}
		if (c.kartCount !== 1 || c.seed !== seed) return null;
		if (c.to <= from) {
			// Not recorded that far yet (the finish was predicted ahead).
			if (++misses > 20) return null;
			await sleep(100);
			continue;
		}
		const n = Math.min(c.to, finishTick) - from;
		steer.set(c.steer.subarray(0, n), from);
		buttons.set(c.buttons.subarray(0, n), from);
		from += n;
	}
	return { steer, buttons };
}

export class TimeAttack {
	readonly hub = new TimeAttackScreen();
	readonly results = new TimeAttackResults();
	readonly toasts = new Toasts();
	seed = 0;
	track: Track | null = null;
	trackName = "";
	info: MedalInfo | null = null;
	board: TimeBoard | null = null;
	best: LocalBest | null = null;
	/** The ghost being raced (null: none). */
	ghost: RunGhost | null = null;
	/** Opened from the results (Back returns there) rather than the title. */
	fromResults = false;
	private ladderGhost: { id: string; run: Run; name: string } | null = null;
	/** Bumped by open() and finish(): late answers for older ones are dropped. */
	private gen = 0;

	constructor(
		private readonly cloud: Cloud | null,
		/** Name shown for your own ghost. */
		private readonly myName: () => string,
	) {}

	/** This board's key (null until the medals worker has the sim version). */
	get key(): string | null {
		return this.info
			? boardKey(trackKey(this.seed), this.info.version, rulesKey())
			: null;
	}

	/** Show the day's track: medals, your best and (online) the board. */
	async open(seed: number, track: Track, name: string, day: string) {
		const gen = ++this.gen;
		if (seed !== this.seed) {
			this.board = null;
			this.ladderGhost = null;
			this.info = null;
			this.best = null;
		}
		this.seed = seed;
		this.track = track;
		this.trackName = name;
		this.hub.setTrack(name, day);
		this.render();
		this.info = await loadMedals(seed);
		if (gen !== this.gen) return;
		const key = this.key;
		this.best = key ? loadBest(key) : null;
		this.render();
		await this.refreshBoard();
	}

	private render(): void {
		this.hub.setMedals(this.info?.medals ?? null, this.best?.ticks ?? null);
		this.hub.board.set(this.board);
		this.hub.setLadder(this.board?.ladder ?? null);
		this.results.setLadder(this.board?.ladder ?? null);
	}

	async refreshBoard(): Promise<void> {
		const cloud = this.cloud;
		const info = this.info;
		if (!cloud) {
			this.hub.board.setStatus(
				SOLO
					? "Global leaderboards are coming soon. Your best and medals are saved on this device."
					: "The leaderboard needs the online service. Medals work offline.",
			);
			return;
		}
		if (!info) return;
		this.hub.board.setStatus(this.board ? "" : "Loading the leaderboard…");
		try {
			const q = new URLSearchParams({
				seed: String(this.seed),
				version: info.version,
				rules: rulesKey(),
			});
			const board = await cloud.request<TimeBoard>("GET", `/api/time?${q}`);
			if (board.seed !== this.seed) return;
			this.board = board;
			this.hub.board.setStatus("");
			this.render();
		} catch (e) {
			this.hub.board.setStatus(
				e instanceof CloudError && e.status === 0
					? "Offline: the leaderboard comes back when you're online."
					: `Leaderboard unavailable (${e instanceof Error ? e.message : e}).`,
			);
		}
	}

	/** Downloads the ladder ghost (cached by id). */
	private async ladderRun(): Promise<{ run: Run; name: string } | null> {
		const ladder = this.board?.ladder;
		if (!ladder || !this.cloud) return null;
		if (this.ladderGhost?.id === ladder.ghost) return this.ladderGhost;
		const g = await this.cloud.request<TimeGhost>(
			"GET",
			`/api/time/ghost/${encodeURIComponent(ladder.ghost)}`,
			undefined,
			false,
		);
		const bytes = fromBase64(g.inputs);
		const run = bytes ? await unpackRun(bytes) : null;
		if (!run) return null;
		this.ladderGhost = { id: ladder.ghost, run, name: g.name };
		return this.ladderGhost;
	}

	/**
	 * The ghost for the next run: your best on this device, or the ladder's
	 * (the time just ahead of yours). Null if there's none (or it can't load).
	 */
	async makeGhost(which: GhostChoice): Promise<RunGhost | null> {
		const track = this.track;
		if (!track) return null;
		let src: { run: Run; name: string } | null = null;
		try {
			if (which === "ladder") src = await this.ladderRun();
			else if (this.best) {
				const bytes = fromBase64(this.best.inputs);
				const run = bytes ? await unpackRun(bytes) : null;
				if (run) src = { run, name: this.myName() };
			}
		} catch (e) {
			console.warn("slipstream: couldn't load the ghost", e);
		}
		this.ghost?.dispose();
		this.ghost = src ? new RunGhost(src.run, track, src.name) : null;
		return this.ghost;
	}

	/** One line for the HUD while racing. */
	statusLine(): string {
		const m = this.info?.medals;
		const best = this.best?.ticks;
		const target = m
			? ([...MEDALS].reverse().find((k) => best === undefined || m[k] < best) ??
				"gold")
			: null;
		const parts = ["Daily time attack"];
		if (m && target) parts.push(`${MEDAL_NAMES[target]} ${fmt(m[target])}`);
		if (this.ghost) parts.push(`vs ${this.ghost.name}`);
		return parts.join(" · ");
	}

	/**
	 * The run ended (the local kart crossed the line at `finishTick`, as the
	 * page saw it): read it back from the room, verify, save and send it.
	 */
	async finish(
		source: ReplaySource,
		raceId: number,
		finishTick: number,
	): Promise<void> {
		const gen = ++this.gen;
		const r = this.results;
		r.begin(this.trackName);
		const track = this.track;
		if (!track) return;
		const info = this.info ?? (await loadMedals(this.seed));
		this.info = info;
		const raw = await fetchRun(source, raceId, this.seed, finishTick);
		if (gen !== this.gen) return;
		if (!raw) {
			r.setStatus("Couldn't read this run back from the race.");
			return;
		}
		const check = checkRun(track, raw);
		if (!check.ok) {
			console.warn("slipstream: time attack run didn't verify", check);
			r.setStatus("This run couldn't be verified, so it wasn't saved.");
			return;
		}
		if (check.finishTick !== finishTick)
			console.info(
				`slipstream: time attack finish ${finishTick} predicted, ${check.finishTick} replayed`,
			);
		const run = trimRun(raw, check.finishTick);
		const ticks = check.ticks;
		const medals = info.medals;
		const medal = medalFor(ticks, medals);
		const up = medal ? MEDALS.indexOf(medal) - 1 : MEDALS.length - 1;
		const nextMedal: Medal | undefined = MEDALS[up];
		const key = this.key as string;
		const prior = this.best;
		const improved = !prior || ticks < prior.ticks;
		const inputs = toBase64(await packRun(run));
		if (improved) {
			this.best = {
				ticks,
				finishTick: check.finishTick,
				inputs,
				at: Date.now(),
				sentBy: [],
			};
			saveBest(key, this.best);
		}
		r.setRun({
			ticks,
			medal,
			improved,
			next:
				up >= 0 && nextMedal
					? { medal: nextMedal, gap: ticks - medals[nextMedal] }
					: null,
		});
		this.render();
		await this.send(gen);
	}

	/** Sends your best on this device if the board doesn't have it yet. */
	private async send(gen: number): Promise<void> {
		const r = this.results;
		const cloud = this.cloud;
		const best = this.best;
		const info = this.info;
		if (!cloud) {
			r.setStatus(
				SOLO
					? "Saved on this device. Global leaderboards are coming soon."
					: "Saved on this device. The leaderboard needs the online service.",
			);
			return;
		}
		if (!best || !info) return;
		// The device's best may have been set (and sent) by another account.
		const account = cloud.profile?.id ?? "";
		const mine = this.board?.you?.ticks;
		const sent = account !== "" && best.sentBy?.includes(account) === true;
		if (sent || (mine !== undefined && mine <= best.ticks)) {
			r.setBoard(this.board);
			r.setStatus(
				mine !== undefined && mine < best.ticks
					? "Your online best is faster."
					: "",
			);
			return;
		}
		r.setStatus("Sending your time…");
		const body: TimeSubmit = {
			seed: this.seed,
			version: info.version,
			rules: rulesKey(),
			inputs: best.inputs,
			finishTick: best.finishTick,
		};
		try {
			const res = await cloud.request<TimeSubmitResponse>(
				"POST",
				"/api/time",
				body,
			);
			if (gen !== this.gen) return;
			const id = cloud.profile?.id;
			if (id && !best.sentBy?.includes(id))
				best.sentBy = [...(best.sentBy ?? []), id];
			const key = this.key;
			if (key) saveBest(key, best);
			this.board = res.board;
			this.render();
			r.setBoard(res.board);
			r.setStatus(res.improved ? "On the board." : "");
			const you = res.board.you;
			// Only the top 10 % hear about it (the leader always does).
			if (res.improved && res.board.top10 && you)
				this.toasts.show(
					`Top 10% today · rank ${you.rank} of ${res.board.total}`,
					"ta-toast",
				);
		} catch (e) {
			if (gen !== this.gen) return;
			r.setStatus(
				e instanceof CloudError && e.status === 0
					? "Offline: saved on this device, sent next time."
					: `Not sent: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
}

const fmt = (ticks: number) => formatTime(ticks / TICK_RATE);
