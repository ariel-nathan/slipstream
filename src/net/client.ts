/**
 * Predicting client for a Room ("the server runs the race, every kart is
 * predicted"). Transport-agnostic: give it any Connection.
 *
 * - Runs ahead of the server by ~RTT + TARGET_SLACK ticks so its inputs
 *   arrive just before the server needs them.
 * - Predicts every kart: the local kart from real input, remote players from
 *   their last known input, bots (and finished karts) with botInput, exactly
 *   like the server.
 * - On a snapshot for tick T: if the prediction at T already matches, nothing
 *   happens; otherwise it replaces T and re-simulates T -> now (rollback).
 *   The visual jump is folded into a per-kart render offset that decays in
 *   ~100 ms; the offset is applied to copies, never to sim history.
 * - Lobby rooms: the room sends its bots-only preview of the next track as a
 *   race at tick 0 and never steps it. Every kart is a bot, so prediction
 *   alone runs it exactly; the client loops it after the finish by itself.
 * - Clock sync: nudges the local tick rate by up to ±2% to hold the
 *   server-reported input slack near TARGET_SLACK. When far off it jumps
 *   forward (behind) or drains the excess lead at reduced speed (ahead), so
 *   the karts never stand still while the clock corrects.
 */
import {
	botInput,
	cleanRules,
	cloneWorld,
	createWorld,
	decodeWorld,
	encodeWorld,
	generateTrack,
	type Input,
	NEUTRAL_INPUT,
	type RaceRules,
	type ReplayChunk,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../sim/index.ts";
import type { Looks } from "./looks.ts";
import {
	botSkill,
	cleanName,
	decodeServer,
	encodeClient,
	INPUT_REDUNDANCY,
	INTERMISSION_TICKS,
	type LobbyState,
	MAX_INPUT_LEAD,
	Msg,
	PROTOCOL_VERSION,
	type RaceInfo,
	type RoomSettings,
	type ServerMsg,
	TARGET_SLACK,
} from "./protocol.ts";
import type { Connection } from "./transport.ts";

const TICK_MS = 1000 / TICK_RATE;
/** Ticks of predicted history kept for rollback (power of two). */
const HISTORY = 256;
const MASK = HISTORY - 1;
/** Most ticks one update() will simulate forward. */
const MAX_STEPS_PER_UPDATE = 60;
/** Longest frame gap (ms) treated as real time; longer stalls resync instead. */
const MAX_FRAME_MS = 1000;
/** Render offset time constant: ~95% of a correction is gone after 150 ms. */
const SMOOTH_TAU_MS = 50;
/** A lobby preview nobody finishes (bots stuck) starts over after this. */
const PREVIEW_MAX_TICKS = 5 * 60 * TICK_RATE;
/** Corrections bigger than this snap instead of smoothing (respawns). */
const SNAP_DISTANCE = 8;
/** Slack error (ticks) that triggers a hard clock resync. */
const HARD_RESYNC_TICKS = 8;
/** Smoothed slack error (ticks) that also triggers a resync. */
const SOFT_RESYNC_TICKS = 3;
/**
 * When our clock runs too far ahead it gives the lead back by running at
 * (1 - DRAIN_FRACTION) speed instead of stopping: stepping it back would hold
 * every kart still for the whole error (a visible freeze).
 */
const DRAIN_FRACTION = 0.25;
/** Leads bigger than this (ticks) are cut at once instead of drained. */
const MAX_DRAIN_TICKS = 30;
const PING_INTERVAL_MS = 1000;
/** A replay request with no answer by then resolves null (old server, dropped). */
const REPLAY_TIMEOUT_MS = 5000;

type Snapshot = Extract<ServerMsg, { type: typeof Msg.Snapshot }>;

export interface RosterEntry {
	name: string;
	/** Driven by a bot (empty seat or disconnected player). */
	bot: boolean;
	/** The seat's player's looks; null for a bot seat (derive from the seed). */
	looks: Looks | null;
}

export interface NetClientOptions {
	name?: string;
	/** Cosmetic looks sent with Join, relayed to everyone in the room. */
	looks?: Looks;
	/** Clock for ping timestamps (default performance.now). */
	now?: () => number;
}

/** Frame returned by update(): copies with render offsets applied. */
export interface ClientFrame {
	prev: World;
	curr: World;
	alpha: number;
}

export interface ClientStats {
	snapshots: number;
	/** Snapshots whose tick matched the prediction exactly (no rollback). */
	hits: number;
	rollbacks: number;
	/** Snapshots that had to be adopted wholesale (no usable history). */
	adopts: number;
	resyncs: number;
	/** Magnitude (m) of the local kart's last rollback correction. */
	lastLocalCorrection: number;
	/** Snapshots where our own kart was predicted exactly / not. */
	localExact: number;
	localMiss: number;
}

interface Offset {
	x: number;
	y: number;
	z: number;
	yaw: number;
}

export class NetClient {
	track!: Track;
	raceId = -1;
	playerId = 0;
	seed = 0;
	kartCount = 0;
	/** Own kart index this race, -1 when spectating. */
	racer = -1;
	roster: RosterEntry[] = [];
	/** Players waiting for the next race (joined mid-race), by name. */
	spectators: string[] = [];
	/** Smoothed round-trip time in ms (0 until measured). */
	ping = 0;
	connected = true;
	/** Lobby rooms: the latest lobby state (null: the room has no lobby). */
	lobby: LobbyState | null = null;
	/** this.now() when `lobby` arrived (its countdown counts from then). */
	private lobbyAt = 0;
	readonly stats: ClientStats = {
		snapshots: 0,
		hits: 0,
		rollbacks: 0,
		adopts: 0,
		resyncs: 0,
		lastLocalCorrection: 0,
		localExact: 0,
		localMiss: 0,
	};
	readonly ready: Promise<void>;

	private resolveReady!: () => void;
	private rejectReady!: (e: Error) => void;
	private readonly now: () => number;
	private bots = 0;
	private follow = 0;
	/** The current race's setup, to start the lobby preview over. */
	private raceItems = true;
	private raceLaps = 0;
	private raceRules: RaceRules = cleanRules(null);

	private world!: World;
	/** False until we have a world that matches the server's race (mid-race join). */
	private synced = false;
	private readonly worlds: (World | undefined)[] = new Array(HISTORY);
	private readonly localInputs: Input[] = Array.from(
		{ length: HISTORY },
		() => ({
			...NEUTRAL_INPUT,
		}),
	);
	private remoteInputs: Input[] = [];
	private readonly stepInputs: Input[] = [];
	private input: Input = { ...NEUTRAL_INPUT };
	/** Latest tick of the last Input packet (this race). */
	private lastSentTick = 0;

	private tickF = 0;
	private lastNow = -1;
	private rate = 1;
	/** Ticks of excess lead still to give back (see DRAIN_FRACTION). */
	private drain = 0;
	private slackEma: number | null = null;
	/**
	 * `ping` is still the Join -> Welcome round trip, which also counts the
	 * room's start-up (solo: the worker booting). The first Pong replaces it.
	 */
	private pingFromJoin = true;
	/** Ignore slack reports until this time (ms): they predate the last resync. */
	private holdSlackUntil = 0;
	private lastPing = -Infinity;

	private pending: Snapshot | null = null;
	/** this.now() when `pending` arrived. */
	private pendingAt = 0;
	private lastSnapTick = -1;
	private offsets: Offset[] = [];
	private outPrev: World | null = null;
	private outCurr: World | null = null;
	/** Replay requests waiting for an answer, by "raceId:from". */
	private replayWaits = new Map<string, (c: ReplayChunk | null) => void>();

	constructor(
		private readonly conn: Connection,
		opts: NetClientOptions = {},
	) {
		this.now = opts.now ?? (() => performance.now());
		this.ready = new Promise((res, rej) => {
			this.resolveReady = res;
			this.rejectReady = rej;
		});
		conn.onMessage((data) => this.onMessage(data));
		conn.onClose(() => {
			this.connected = false;
			this.rejectReady(new Error("connection closed"));
			this.dropReplayWaits();
		});
		conn.send(
			encodeClient({
				type: Msg.Join,
				name: cleanName(opts.name),
				time: this.now(),
				looks: opts.looks ?? null,
			}),
			true,
		);
	}

	/** Kart to focus: own kart, or the spectated kart while spectating. */
	get localKart(): number {
		return this.racer >= 0 ? this.racer : this.follow;
	}

	get spectating(): boolean {
		return this.racer < 0;
	}

	/** Seconds until the next race starts (during results), else -1. */
	get nextRaceIn(): number {
		const w = this.world;
		if (w?.phase !== "finished") return -1;
		return Math.max(
			0,
			(INTERMISSION_TICKS - (w.tick - w.phaseTick)) / TICK_RATE,
		);
	}

	/** Seconds until the lobby's countdown starts the race, -1 if none. */
	get lobbyCountdown(): number {
		const l = this.lobby;
		if (!l || l.countdown < 0) return -1;
		return Math.max(
			0,
			l.countdown / TICK_RATE - (this.now() - this.lobbyAt) / 1000,
		);
	}

	/** Lobby: ready (or not) for the next race, or sit it out and watch. */
	setReady(ready: boolean, watch = false): void {
		this.conn.send(encodeClient({ type: Msg.Ready, ready, watch }), true);
	}

	/** Lobby, host only: set up the next race. */
	setRoomSettings(settings: RoomSettings): void {
		this.conn.send(encodeClient({ type: Msg.Settings, settings }), true);
	}

	/** Lobby: start now (the host, or a player alone in the room). */
	startNow(): void {
		this.conn.send(encodeClient({ type: Msg.Start }), true);
	}

	/** Current predicted (un-smoothed) sim tick. */
	get tick(): number {
		return this.world ? this.world.tick : 0;
	}

	setInput(input: Input): void {
		this.input = { steer: input.steer, buttons: input.buttons };
	}

	/**
	 * New race (same or new seed); `items` and `rules` change those from then
	 * on (omit to keep).
	 */
	restart(seed?: number, items?: boolean, rules?: RaceRules): void {
		this.conn.send(
			encodeClient({
				type: Msg.Restart,
				seed: seed ?? null,
				items: items ?? null,
				rules: rules ?? null,
			}),
			true,
		);
	}

	/** Ask the room to freeze/resume its clock (honoured by solo rooms only). */
	setPaused(paused: boolean): void {
		this.conn.send(encodeClient({ type: Msg.Pause, paused }), true);
	}

	/**
	 * Ask the room for race `raceId`'s replay after tick `from`. Resolves
	 * null if the room no longer has it, or no answer comes.
	 */
	fetchReplay(raceId: number, from: number): Promise<ReplayChunk | null> {
		if (!this.connected) return Promise.resolve(null);
		const key = `${raceId}:${from}`;
		this.replayWaits.get(key)?.(null);
		return new Promise((resolve) => {
			const timer = setTimeout(() => done(null), REPLAY_TIMEOUT_MS);
			const done = (c: ReplayChunk | null) => {
				clearTimeout(timer);
				if (this.replayWaits.get(key) === done) this.replayWaits.delete(key);
				resolve(c);
			};
			this.replayWaits.set(key, done);
			this.conn.send(
				encodeClient({ type: Msg.ReplayRequest, raceId, from }),
				true,
			);
		});
	}

	close(): void {
		this.connected = false;
		this.conn.close();
		this.dropReplayWaits();
	}

	private dropReplayWaits(): void {
		for (const done of [...this.replayWaits.values()]) done(null);
	}

	/** Tick of the newest snapshot applied this race (-1 = none). */
	get lastSnapshotTick(): number {
		return this.lastSnapTick;
	}

	/** Predicted world at `tick` from history (tests/debug). */
	historyAt(tick: number): World | undefined {
		const w = this.worlds[tick & MASK];
		return w && w.tick === tick ? w : undefined;
	}

	/** Current render offset magnitude (m) of a kart. */
	correction(kart: number): number {
		const o = this.offsets[kart];
		return o ? Math.hypot(o.x, o.y, o.z) : 0;
	}

	update(nowMs: number): ClientFrame {
		const dtMs =
			this.lastNow < 0
				? 0
				: Math.min(MAX_FRAME_MS, Math.max(0, nowMs - this.lastNow));
		this.lastNow = nowMs;
		if (!this.world) {
			// Not welcomed yet: nothing to show but an empty frame.
			const empty: World = {
				tick: 0,
				phase: "countdown",
				phaseTick: 0,
				laps: 0,
				karts: [],
				items: false,
				pods: [],
				things: [],
				rules: cleanRules(null),
				sparks: [],
			};
			return { prev: empty, curr: empty, alpha: 0 };
		}
		if (nowMs - this.lastPing >= PING_INTERVAL_MS) {
			this.lastPing = nowMs;
			this.sendPing();
		}
		// Advance the clock before applying the snapshot: if that re-places the
		// clock (adopt), the placement already covers the time since the last
		// frame. Adding it on top after a long first frame (renderer start-up)
		// ran us up to a second ahead, then froze the karts to give it back.
		const elapsed = (dtMs / TICK_MS) * this.rate;
		const giveBack = Math.min(this.drain, elapsed * DRAIN_FRACTION);
		this.drain -= giveBack;
		this.tickF += elapsed - giveBack;
		if (this.pending) {
			const s = this.pending;
			this.pending = null;
			this.applySnapshot(s);
		}

		let steps = 0;
		if (this.synced) {
			const target = Math.floor(this.tickF);
			while (this.world.tick < target && steps < MAX_STEPS_PER_UPDATE) {
				this.localInputs[(this.world.tick + 1) & MASK] = { ...this.input };
				this.predictStep();
				steps++;
			}
			if (this.world.tick < target) this.tickF = this.world.tick + 0.999;
			if (steps > 0) this.sendInputs();
			this.loopPreview();
		}

		const decay = Math.exp(-dtMs / SMOOTH_TAU_MS);
		for (const o of this.offsets) {
			o.x *= decay;
			o.y *= decay;
			o.z *= decay;
			o.yaw *= decay;
		}
		this.updateFollow();

		const prevSrc = this.historyAt(this.world.tick - 1) ?? this.world;
		this.outPrev = this.render(prevSrc, this.outPrev);
		this.outCurr = this.render(this.world, this.outCurr);
		const alpha = Math.max(0, Math.min(1, this.tickF - this.world.tick));
		return { prev: this.outPrev, curr: this.outCurr, alpha };
	}

	// ------------------------------------------------------------ messages

	private onMessage(data: Uint8Array): void {
		const m = decodeServer(data);
		if (!m) return;
		switch (m.type) {
			case Msg.Welcome:
				if (m.version !== PROTOCOL_VERSION) {
					// Another build of the game: its races wouldn't decode or match.
					this.rejectReady(
						new Error(
							`protocol version mismatch: server ${m.version}, client ${PROTOCOL_VERSION}`,
						),
					);
					this.close();
					return;
				}
				this.playerId = m.playerId;
				this.ping = Math.max(0, this.now() - m.time);
				this.onRace(m.race, m.serverTick);
				// Measure the real RTT right away: the host may not call update()
				// for a while (renderer start-up) and the next placement needs it.
				this.sendPing();
				this.resolveReady();
				break;
			case Msg.Race:
				this.onRace(m.race, m.serverTick);
				break;
			case Msg.Snapshot:
				if (m.raceId !== this.raceId) return;
				if (!this.pending || m.tick > this.pending.tick) {
					this.pending = m;
					this.pendingAt = this.now();
				}
				break;
			case Msg.Replay:
				this.replayWaits.get(`${m.raceId}:${m.from}`)?.(m.chunk);
				break;
			case Msg.Lobby:
				this.lobby = m.lobby;
				this.lobbyAt = this.now();
				break;
			case Msg.Pong: {
				const rtt = Math.max(0, this.now() - m.time);
				this.ping =
					this.pingFromJoin || this.ping === 0
						? rtt
						: this.ping + (rtt - this.ping) * 0.2;
				this.pingFromJoin = false;
				break;
			}
		}
	}

	private sendPing(): void {
		this.conn.send(
			encodeClient({
				type: Msg.Ping,
				time: this.now(),
				rtt: this.pingFromJoin ? 0 : this.ping,
			}),
			false,
		);
	}

	private onRace(race: RaceInfo, serverTick: number): void {
		this.racer = race.kartIndex;
		this.bots = race.bots;
		this.spectators = race.spectators;
		this.roster = race.names.map((name, i) => ({
			name,
			bot: (race.bots & (1 << i)) !== 0,
			looks: race.looks[i] ?? null,
		}));
		if (race.raceId === this.raceId) return; // roster update only
		this.raceId = race.raceId;
		this.kartCount = race.kartCount;
		this.raceItems = race.items;
		this.raceLaps = race.laps;
		this.raceRules = race.rules;
		if (!this.track || race.seed !== this.seed) {
			this.seed = race.seed;
			this.track = generateTrack(race.seed);
		}
		this.world = createWorld(this.track, race.kartCount, {
			items: race.items,
			laps: race.laps,
			rules: race.rules,
		});
		this.worlds.fill(undefined);
		this.remoteInputs = Array.from({ length: race.kartCount }, () => ({
			...NEUTRAL_INPUT,
		}));
		this.offsets = Array.from({ length: race.kartCount }, () => ({
			x: 0,
			y: 0,
			z: 0,
			yaw: 0,
		}));
		this.pending = null;
		this.lastSnapTick = -1;
		this.lastSentTick = 0;
		this.slackEma = null;
		this.rate = 1;
		this.follow = 0;
		this.outPrev = this.outCurr = null;
		// A fresh race is just createWorld(); mid-race we wait for a snapshot.
		this.synced = serverTick === 0;
		if (this.synced) this.storeHistory(this.world);
		this.resync(serverTick);
	}

	/**
	 * Lobby: the room doesn't run its preview race, so start it over here
	 * once it has been finished for the usual intermission (or runs too long).
	 */
	private loopPreview(): void {
		if (this.racer >= 0 || this.lobby?.phase !== "lobby") return;
		const w = this.world;
		const over =
			w.phase === "finished"
				? w.tick - w.phaseTick >= INTERMISSION_TICKS
				: w.tick >= PREVIEW_MAX_TICKS;
		if (!over) return;
		const frac = Math.max(0, this.tickF - w.tick);
		this.world = createWorld(this.track, this.kartCount, {
			items: this.raceItems,
			laps: this.raceLaps,
			rules: this.raceRules,
		});
		this.worlds.fill(undefined);
		this.storeHistory(this.world);
		for (const o of this.offsets) o.x = o.y = o.z = o.yaw = 0;
		this.tickF = frac;
		this.drain = 0;
		this.follow = 0;
		this.outPrev = this.outCurr = null;
	}

	/**
	 * Place our clock RTT + slack ahead of the server's `serverTick`, as
	 * reported in a message that has waited `ageMs` since it arrived.
	 */
	private resync(serverTick: number, ageMs = 0): void {
		this.tickF =
			serverTick + (this.ping + ageMs) / TICK_MS + TARGET_SLACK + 0.5;
		this.drain = 0;
		// Anchor the clock now: time until the first update() still counts.
		if (this.lastNow < 0) this.lastNow = this.now();
		this.holdSlack();
	}

	/**
	 * Correct the clock by `ticks` after a slack report. Behind: jump forward
	 * now (late inputs cost mispredictions). Ahead: drain the lead smoothly.
	 */
	private shiftClock(ticks: number): void {
		if (ticks >= 0 || -ticks > MAX_DRAIN_TICKS) {
			this.tickF += ticks;
			this.drain = 0;
		} else this.drain = -ticks;
		this.holdSlack();
		this.stats.resyncs++;
	}

	private holdSlack(): void {
		// Slack reports lag the correction by a round trip (and the drain).
		this.holdSlackUntil =
			Math.max(0, this.lastNow) +
			this.ping * 1.5 +
			4 * TICK_MS * 2 +
			50 +
			(this.drain * TICK_MS) / DRAIN_FRACTION;
		this.slackEma = null;
		this.rate = 1;
	}

	private applySnapshot(s: Snapshot): void {
		if (s.raceId !== this.raceId || s.tick <= this.lastSnapTick) return;
		this.lastSnapTick = s.tick;
		this.stats.snapshots++;

		let remoteChanged = s.bots !== this.bots;
		this.bots = s.bots;
		for (let k = 0; k < this.roster.length; k++) {
			const e = this.roster[k];
			if (e) e.bot = (s.bots & (1 << k)) !== 0;
		}
		for (let k = 0; k < this.kartCount; k++) {
			const next = s.inputs[k] ?? NEUTRAL_INPUT;
			const cur = this.remoteInputs[k];
			if (k === this.racer || this.isBot(k) || !cur) continue;
			if (cur.steer !== next.steer || cur.buttons !== next.buttons) {
				remoteChanged = true;
				cur.steer = next.steer;
				cur.buttons = next.buttons;
			}
		}

		this.syncClock(s);

		const now = this.world.tick;
		if (!this.synced || s.tick > now || s.tick <= now - HISTORY + 1) {
			// No usable history (mid-race join, or our clock is far off): take
			// the server's state and re-place our clock.
			const adopted = this.decodeSnapshot(s);
			if (!adopted) return;
			this.world = adopted;
			this.worlds.fill(undefined);
			this.storeHistory(this.world);
			for (const o of this.offsets) o.x = o.y = o.z = o.yaw = 0;
			this.resync(s.tick, Math.max(0, this.now() - this.pendingAt));
			this.synced = true;
			this.stats.adopts++;
			return;
		}

		const predicted = this.historyAt(s.tick);
		if (
			predicted &&
			!remoteChanged &&
			bytesEqual(encodeWorld(predicted), s.world)
		) {
			this.stats.hits++;
			if (this.racer >= 0) this.stats.localExact++;
			return;
		}

		// Rollback: replace T, re-simulate T -> now with stored local inputs.
		const base = this.decodeSnapshot(s);
		if (!base) return;
		this.stats.rollbacks++;
		const before = this.world.karts.map((k) => ({
			x: k.x,
			y: k.y,
			z: k.z,
			yaw: k.yaw,
		}));
		if (this.racer >= 0) {
			const a = predicted?.karts[this.racer];
			const b = base.karts[this.racer];
			if (a && b && sameFields(a, b)) this.stats.localExact++;
			else this.stats.localMiss++;
		}
		this.storeHistory(base);
		this.world = cloneWorld(base);
		while (this.world.tick < now) this.predictStep();

		for (let k = 0; k < this.world.karts.length; k++) {
			const a = before[k];
			const b = this.world.karts[k];
			const o = this.offsets[k];
			if (!a || !b || !o) continue;
			o.x += a.x - b.x;
			o.y += a.y - b.y;
			o.z += a.z - b.z;
			o.yaw += wrapAngle(a.yaw - b.yaw);
			if (Math.hypot(o.x, o.y, o.z) > SNAP_DISTANCE)
				o.x = o.y = o.z = o.yaw = 0;
			if (k === this.racer)
				this.stats.lastLocalCorrection = Math.hypot(
					a.x - b.x,
					a.y - b.y,
					a.z - b.z,
				);
		}
	}

	/** The snapshot's world, or null if it is malformed (dropped, not thrown). */
	private decodeSnapshot(s: Snapshot): World | null {
		try {
			const w = decodeWorld(s.world);
			return w.karts.length === this.kartCount ? w : null;
		} catch {
			return null;
		}
	}

	private syncClock(s: Snapshot): void {
		if (this.racer < 0) return; // spectators send no inputs; keep the initial lead
		if (s.ack < 0 || this.lastNow < this.holdSlackUntil) return;
		const err = s.slack - TARGET_SLACK;
		if (Math.abs(err) > HARD_RESYNC_TICKS) {
			this.shiftClock(-err);
			return;
		}
		// Start from "on target" so one jittery sample cannot trigger a resync.
		const prev = this.slackEma ?? TARGET_SLACK;
		this.slackEma = prev + (s.slack - prev) * 0.15;
		const e = this.slackEma - TARGET_SLACK;
		if (Math.abs(e) > SOFT_RESYNC_TICKS) {
			// Consistently off by several ticks: correct rather than crawl at 2%.
			this.shiftClock(-e);
			return;
		}
		this.rate = 1 - Math.max(-0.02, Math.min(0.02, e * 0.01));
	}

	// ------------------------------------------------------------ simulation

	private isBot(k: number): boolean {
		return (this.bots & (1 << k)) !== 0;
	}

	/** Advance this.world by one tick with predicted inputs and record it. */
	private predictStep(): void {
		const w = this.world;
		const t = w.tick + 1;
		for (let k = 0; k < w.karts.length; k++) {
			const kart = w.karts[k];
			let input: Input;
			if (this.isBot(k) || (kart && kart.finishTick >= 0))
				input = botInput(w, this.track, k, botSkill(k));
			else if (k === this.racer)
				input = this.localInputs[t & MASK] ?? NEUTRAL_INPUT;
			else input = this.remoteInputs[k] ?? NEUTRAL_INPUT;
			this.stepInputs[k] = input;
		}
		this.stepInputs.length = w.karts.length;
		stepWorld(w, this.track, this.stepInputs);
		this.storeHistory(w);
	}

	private storeHistory(w: World): void {
		this.worlds[w.tick & MASK] = cloneWorld(w);
	}

	private sendInputs(): void {
		if (this.racer < 0 || !this.connected) return;
		const latest = this.world.tick;
		// Every tick stepped since the last packet (a hitch can step dozens at
		// once), and at least the usual redundancy; the room takes no more
		// than MAX_INPUT_LEAD ahead of itself (and the count is a u8).
		const n = Math.min(
			latest,
			MAX_INPUT_LEAD,
			Math.max(INPUT_REDUNDANCY, latest - this.lastSentTick),
		);
		this.lastSentTick = latest;
		if (n <= 0) return;
		const inputs: Input[] = [];
		for (let t = latest - n + 1; t <= latest; t++)
			inputs.push(this.localInputs[t & MASK] ?? NEUTRAL_INPUT);
		this.conn.send(
			encodeClient({
				type: Msg.Input,
				raceId: this.raceId,
				latestTick: latest,
				inputs,
			}),
			false,
		);
	}

	private updateFollow(): void {
		if (this.racer >= 0) return;
		const count = this.world.karts.length;
		const followIsHuman = this.follow < count && !this.isBot(this.follow);
		if (followIsHuman) return;
		for (let k = 0; k < count; k++)
			if (!this.isBot(k)) {
				this.follow = k;
				return;
			}
		if (this.follow >= count) this.follow = 0;
	}

	/** Copy `src` into `out` with render offsets applied. */
	private render(src: World, out: World | null): World {
		if (!out || out.karts.length !== src.karts.length) out = cloneWorld(src);
		const karts = out.karts;
		Object.assign(out, src);
		out.karts = karts;
		for (let k = 0; k < src.karts.length; k++) {
			const s = src.karts[k];
			const d = out.karts[k];
			if (!s || !d) continue;
			Object.assign(d, s);
			const o = this.offsets[k];
			if (o) {
				d.x += o.x;
				d.y += o.y;
				d.z += o.z;
				d.yaw += o.yaw;
			}
		}
		return out;
	}
}

function wrapAngle(a: number): number {
	const TAU = Math.PI * 2;
	let d = a % TAU;
	if (d > Math.PI) d -= TAU;
	if (d < -Math.PI) d += TAU;
	return d;
}

function sameFields(a: object, b: object): boolean {
	const x = a as Record<string, unknown>;
	const y = b as Record<string, unknown>;
	for (const key of Object.keys(y)) {
		const u = x[key];
		const v = y[key];
		if (u === v) continue;
		if (typeof u !== "object" || JSON.stringify(u) !== JSON.stringify(v))
			return false;
	}
	return true;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}
