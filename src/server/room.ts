/**
 * Authoritative race room. Transport-agnostic (talks to `Connection`s) and
 * clock-agnostic: the host calls `advance(nowMs)` and the room steps the sim
 * at exactly TICK_RATE via an accumulator. Runs in the solo Web Worker, on
 * the Bun server and in the Cloudflare RoomDO (cloud/src/room-do.ts) alike.
 *
 * - Up to `karts` (<= MAX_KARTS) seats; bots fill empty seats and take over
 *   for players who disconnect. Finished karts are driven by botInput.
 * - At most MAX_PLAYERS connected players, racing or spectating.
 * - Players joining during the countdown take a free seat at once; joining
 *   later means spectating until the next race.
 * - After phase 'finished' the room waits INTERMISSION_TICKS, then starts a
 *   new race (same seed unless a restart asked for another) and seats every
 *   connected player in join order.
 * - Lobby rooms (`lobby: true`, online) go back to a waiting room after the
 *   results instead; see "Lobby" below.
 * - Every race is recorded as a Replay (all applied inputs, bots included,
 *   plus keyframes) until REPLAY_TAIL_TICKS after it finishes. The room keeps
 *   the current race's and the previous one's and sends them in chunks on
 *   request (Msg.ReplayRequest), so a client can watch while the room moves on.
 *
 * Lobby (online rooms):
 * - phase "lobby": no race. Members are sent a bots-only preview of the next
 *   track (a Race with no seats, at tick 0) that each client simulates and
 *   loops by itself: the room doesn't step or snapshot it, so a lobby costs
 *   the host one cheap tick per refresh, not a 60 Hz sim. Members toggle Ready;
 *   once every member who isn't watching is ready, LOBBY_COUNTDOWN_TICKS
 *   count down and the race starts. An un-ready or a settings change cancels
 *   the count; a newcomer (not ready yet) only holds it: it goes on from
 *   where it was once everyone is ready again (or the newcomer leaves), so a
 *   join/leave loop can't keep a room from starting. A lone member (if the
 *   kind allows: not ranked), or the host if the kind allows, may Start now.
 *   Casual rooms (no host) also start CASUAL_READY_TICKS after the second
 *   member readies, with the ready ones; whoever isn't ready watches.
 * - Settings changes are applied (new preview, maybe a new track) at most
 *   every SETTINGS_MIN_TICKS; Lobby messages go out at most once per tick
 *   (a burst of changes is coalesced into the next tick's).
 * - phase "race": as without a lobby; joiners spectate. When the race has
 *   been finished for INTERMISSION_TICKS (or no member is racing any more,
 *   or the host ends it with Restart) everyone goes back to the lobby and
 *   ready states reset. Rooms with `onResult` never drop a race unreported:
 *   a race ended early is called (reported as it stands, leavers marked
 *   left); if the last racer leaves, after RECLAIM_GRACE_TICKS for them to
 *   come back.
 * - Host: the first member; when the host leaves, the longest present. Only
 *   the host changes settings, and only if roomRules(kind) allows it.
 * - The grid is every racing member plus `settings.bots` bots (at most
 *   MAX_KARTS), so its size can change from race to race.
 *
 * Hosts may attach an opaque identity to a connection (accounts) and get
 * the authoritative result of every race through `onResult`.
 */

import type { Looks } from "../net/looks.ts";
import {
	botName,
	botSkill,
	cleanName,
	cleanSettings,
	decodeClient,
	encodeServer,
	INTERMISSION_TICKS,
	LOBBY_COUNTDOWN_TICKS,
	type LobbyState,
	MAX_INPUT_LEAD,
	Msg,
	PROTOCOL_VERSION,
	type RaceInfo,
	REPLAY_CHUNK_TICKS,
	type RoomKind,
	type RoomSettings,
	roomRules,
	SNAPSHOT_INTERVAL,
	sameCode,
} from "../net/protocol.ts";
import type { Connection } from "../net/transport.ts";
import {
	botInput,
	cleanRules,
	createWorld,
	customSeed,
	encodeWorld,
	type Input,
	LAPS,
	loadTrack,
	MAX_KARTS,
	NEUTRAL_INPUT,
	type RaceRules,
	Replay,
	sameRules,
	stepWorld,
	TICK_RATE,
	type Track,
	validCode,
	type World,
} from "../sim/index.ts";

const TICK_MS = 1000 / TICK_RATE;
/** Longest wall-clock gap one advance() will catch up on. */
const MAX_CATCHUP_MS = 250;
/**
 * The same in the lobby, where a tick costs nothing and hosts sleep until
 * msUntilNextTick() (up to a refresh): the countdown must keep real time.
 */
const LOBBY_CATCHUP_MS = 2000;
/** Lobby: settings changes are applied (new preview) at most this often. */
const SETTINGS_MIN_TICKS = TICK_RATE / 10;
/** A connection that hasn't sent Join by then is closed. */
const JOIN_TIMEOUT_MS = 10_000;
/**
 * Replay bandwidth per player: a burst of REPLAY_BURST_BYTES (several full
 * chunks: a whole race downloads at once), then REPLAY_BYTES_PER_MS. A
 * request over budget is answered once the budget allows, well inside the
 * client's REPLAY_TIMEOUT_MS.
 */
const REPLAY_BURST_BYTES = 1 << 20;
const REPLAY_BYTES_PER_MS = 256;
/** The replay keeps recording this long after the race finishes. */
const REPLAY_TAIL_TICKS = 3 * TICK_RATE;
/** Lobby rooms re-send the lobby (members' pings) this often. */
const LOBBY_REFRESH_TICKS = TICK_RATE;
/**
 * Casual rooms (no host): once CASUAL_READY_MIN members are ready, the race
 * starts after this long with whoever is ready by then; the rest watch it.
 */
const CASUAL_READY_TICKS = 20 * TICK_RATE;
const CASUAL_READY_MIN = 2;
/**
 * Rooms with onResult: when the last racer drops, the bots drive this long
 * before the race is called, so a reconnect can take its kart back.
 */
const RECLAIM_GRACE_TICKS = 12 * TICK_RATE;
/** Connected players per room, racing or spectating (one per kart). */
export const MAX_PLAYERS = MAX_KARTS;

export interface RoomOptions {
	seed: number;
	/**
	 * A track code (private rooms) raced instead of the seed's track. An
	 * invalid code is refused: the room races the seed.
	 */
	code?: Uint8Array | null;
	/** Karts per race including bots (default MAX_KARTS). Lobby rooms: the initial bot count is karts - 1. */
	karts?: number;
	/**
	 * Who may restart the race via a client Restart message:
	 * "anyone" (solo worker) or "alone" (only when nobody else is racing:
	 * players spectating until the next race don't count, and the restart
	 * seats them at once). Default "alone". Lobby rooms: see Msg.Restart.
	 * "never": nobody may (ranked: a race always runs to its result).
	 */
	restart?: "anyone" | "alone" | "never";
	/**
	 * Honour client Pause messages by freezing the race clock (solo: the pause
	 * menu must stop the authoritative race, not just the local prediction).
	 * Default false; a new race always starts unpaused.
	 */
	pausable?: boolean;
	/** Items on (default true); a client Restart may change it. */
	items?: boolean;
	/** Laps per race (default LAPS). */
	laps?: number;
	/** Race rules (default: none). A client Restart may change them (solo). */
	rules?: Partial<RaceRules> | null;
	/** Pre-race lobby between races (online rooms). Default false: back to back. */
	lobby?: boolean;
	/** What the room is for (lobby rooms; default "private"). See roomRules. */
	kind?: RoomKind;
	/** Called after every authoritative step (tests, replays). */
	onStep?: (world: World) => void;
	/** Called once per real race (not lobby previews), on the tick it finishes. */
	onResult?: (result: RaceResult) => void;
}

/**
 * The solo room (Web Worker, or inline on the page): anyone may restart and
 * the pause menu freezes the race.
 */
export function soloRoom(init: {
	seed: number;
	karts: number;
	items?: boolean;
	code?: Uint8Array | null;
	rules?: RaceRules;
}): Room {
	return new Room({
		seed: init.seed,
		code: init.code ?? null,
		karts: init.karts,
		items: init.items,
		rules: init.rules,
		restart: "anyone",
		pausable: true,
	});
}

/** Who a connection is, as vouched for by the host (e.g. a signed ticket). */
export interface PlayerIdentity {
	/** Opaque id (an account id), reported back in RaceResult. */
	id: string;
	/** Overrides the name the client sends in Join. */
	name?: string;
}

/** One kart of a finished race, straight from the authoritative sim. */
export interface RaceResultEntry {
	kart: number;
	/** Final 1-based place. */
	place: number;
	/** Finish tick, -1 = timed out (did not finish). */
	finishTick: number;
	name: string;
	/** A human started the race in this seat. */
	human: boolean;
	/** Identity of the human who started in this seat (null: bot or anonymous). */
	id: string | null;
	/** That human disconnected before the finish (a bot drove the rest). */
	left: boolean;
	/** Laps covered (fractional; 0 = never crossed the start line). */
	laps: number;
}

export interface RaceResult {
	raceId: number;
	seed: number;
	/** World.tick at the finish. */
	tick: number;
	karts: RaceResultEntry[];
}

interface Player {
	id: number;
	conn: Connection;
	name: string;
	identity: string | null;
	/** Cosmetic looks sent with Join (already cleaned), relayed in RaceInfo. */
	looks: Looks | null;
	/** Seat in the current race, -1 = spectating. */
	kart: number;
	/** Buffered inputs by tick. */
	inputs: Map<number, Input>;
	/** Last applied input (reused when an input arrives late or never). */
	last: Input;
	/** Highest input tick received this race. */
	highest: number;
	/** Worst arrival margin since the last snapshot, null = no packet. */
	slackMin: number | null;
	/** Lobby: ready for the next race. */
	ready: boolean;
	/** Lobby: sits out the next race and watches. */
	watch: boolean;
	/** Round-trip time the client reports (ms). */
	ping: number;
	/** Replay bytes this player may still be sent now (may dip below 0). */
	replayBudget: number;
	/** Room time (ms) replayBudget was last topped up. */
	replayAt: number;
	/** A replay request waiting for budget (the newest replaces it). */
	replayWait: { raceId: number; from: number } | null;
}

export class Room {
	private track: Track;
	/** The track code `track` was built from (null: the seed's track). */
	private trackCode: Uint8Array | null = null;
	private world: World;
	private raceId = 0;
	private kartCount: number;
	private seats: (Player | null)[] = [];
	/** Who took each seat this race (kept when they leave), for RaceResult. */
	private starters: (Player | null)[] = [];
	private names: string[] = [];
	/** Looks per seat this race (kept when a bot takes over a seat). */
	private looks: (Looks | null)[] = [];
	/** Per seat: its starter left before finishing (for RaceResult). */
	private leftEarly: boolean[] = [];
	/** The current race's result has gone to onResult. */
	private reported = false;
	/** World tick the last racer dropped (RECLAIM_GRACE_TICKS), -1 = racers in. */
	private abandonedAt = -1;
	private applied: Input[] = [];
	private readonly players: Player[] = [];
	/**
	 * Connections that haven't sent Join yet, with the room time the first
	 * advance() saw them (NaN until then: a host may join before it ever
	 * advances, when nowMs means nothing yet).
	 */
	private readonly waiting = new Map<Connection, number>();
	private nextPlayerId = 1;
	private last = -1;
	private acc = 0;
	/** Wall-clock time of the latest advance() (ms). */
	private nowMs = 0;
	/** Ticks run so far, lobby or race (paces Lobby broadcasts). */
	private clock = 0;
	private closed = false;
	private paused = false;
	private settings: RoomSettings;
	/** Lobby: the host's latest settings, not applied yet (SETTINGS_MIN_TICKS). */
	private nextSettings: RoomSettings | null = null;
	/** lobbyTicks when settings were last applied. */
	private settingsAt = -Infinity;
	/** A start that waits for nextSettings to be applied first. */
	private startPending = false;
	/** Lobby state changed since the last Lobby broadcast. */
	private lobbyDirty = false;
	/** `clock` at the last Lobby broadcast. */
	private lobbySentAt = -1;
	/** A countdown held by a newcomer: ticks it had left, -1 = none. */
	private heldCountdown = -1;
	/** Recording of the current race; null for lobby previews. */
	private replay: Replay | null = null;
	private lastReplay: { raceId: number; replay: Replay } | null = null;
	private readonly lobbyOn: boolean;
	private readonly kind: RoomKind;
	private phase: "lobby" | "race";
	/** Lobby countdown ticks left, -1 = not counting down. */
	private countdown = -1;
	/** Casual: ready-deadline ticks left, -1 = none (see CASUAL_READY_TICKS). */
	private readyDeadline = -1;
	/** The next advance() catches up on at most one tick (a count just began). */
	private countFromNow = false;
	/** Ticks spent in the lobby (paces its refreshes; the world stays put). */
	private lobbyTicks = 0;
	private hostId = 0;

	constructor(private readonly opts: RoomOptions) {
		this.lobbyOn = opts.lobby === true;
		this.kind = opts.kind ?? "private";
		const karts = Math.floor(opts.karts ?? MAX_KARTS);
		this.kartCount = Number.isFinite(karts)
			? Math.max(1, Math.min(karts, MAX_KARTS))
			: MAX_KARTS;
		this.settings = withCode(
			cleanSettings(
				{
					seed: opts.seed,
					laps: opts.laps ?? LAPS,
					items: opts.items ?? true,
					bots: this.kartCount - 1,
					rules: cleanRules(opts.rules),
					code: opts.code ?? null,
				},
				this.kind,
			),
		);
		this.phase = this.lobbyOn ? "lobby" : "race";
		this.trackCode = this.settings.code ?? null;
		this.track = loadTrack(this.settings.seed, this.trackCode);
		this.world = this.freshWorld();
		this.raceId = -1;
		this.newRace(); // raceId 0
	}

	/** Connected players (racing or spectating). */
	get playerCount(): number {
		return this.players.length;
	}

	get tick(): number {
		return this.world.tick;
	}

	/** Read-only view of the authoritative world (do not mutate). */
	get state(): Readonly<World> {
		return this.world;
	}

	/** The lobby as members see it (meaningful for lobby rooms). */
	get lobby(): LobbyState {
		return {
			kind: this.kind,
			phase: this.phase,
			countdown: this.startsIn(),
			hostId: this.hostId,
			settings: { ...(this.nextSettings ?? this.settings) },
			members: this.players.map((p) => ({
				id: p.id,
				name: p.name,
				ready: p.ready,
				watch: p.watch,
				kart: p.kart,
				ping: p.ping,
				looks: p.looks,
			})),
			lastRace: this.lastReplay?.raceId ?? -1,
		};
	}

	/**
	 * Hand a new connection to the room; it becomes a player on Join.
	 * `identity` (optional) is reported in RaceResult and may fix the name.
	 */
	join(conn: Connection, identity?: PlayerIdentity): void {
		if (this.closed || this.players.length >= MAX_PLAYERS) {
			conn.close();
			return;
		}
		let player: Player | null = null;
		this.waiting.set(conn, Number.NaN);
		conn.onMessage((data) => {
			const m = decodeClient(data);
			if (!m) return;
			if (m.type === Msg.Join) {
				if (player) return;
				this.waiting.delete(conn);
				// Closed, full or another protocol version: the client sees the
				// connection close before Welcome.
				if (
					this.closed ||
					this.players.length >= MAX_PLAYERS ||
					(m.version !== undefined && m.version !== PROTOCOL_VERSION)
				)
					conn.close();
				else
					player = this.addPlayer(
						conn,
						identity?.name !== undefined ? cleanName(identity.name) : m.name,
						m.time,
						identity?.id ?? null,
						m.looks ?? null,
					);
				return;
			}
			if (!player) return;
			switch (m.type) {
				case Msg.Input:
					this.onInput(player, m.raceId, m.latestTick, m.inputs);
					break;
				case Msg.Ping:
					player.ping = m.rtt ?? 0;
					conn.send(
						encodeServer({
							type: Msg.Pong,
							time: m.time,
							serverTick: this.world.tick,
						}),
						false,
					);
					break;
				case Msg.Restart: {
					if (this.opts.restart === "never") break;
					const me = player;
					const othersRacing = this.players.some(
						(o) => o !== me && o.kart >= 0,
					);
					if (this.lobbyOn) {
						// Lobby rooms: end the race and go back to the lobby.
						// The race is called: its result counts (leavers marked left).
						if (this.phase === "race" && (!othersRacing || this.isHost(me)))
							this.endRace();
					} else if (this.opts.restart === "anyone" || !othersRacing) {
						if (m.code) {
							// A track code nobody could race is refused outright.
							if (!checkCode(m.code)) break;
							this.settings.code = m.code;
							this.settings.seed = customSeed(m.code);
						} else if (m.seed !== null) this.setSeed(m.seed);
						if (m.items != null) this.settings.items = m.items;
						if (m.rules)
							this.settings = cleanSettings(
								{ ...this.settings, rules: m.rules },
								this.kind,
							);
						this.newRace();
					}
					break;
				}
				case Msg.Pause:
					if (this.opts.pausable) this.paused = m.paused;
					break;
				case Msg.ReplayRequest:
					this.requestReplay(player, m.raceId, m.from);
					break;
				case Msg.Ready:
					this.onReady(player, m.ready, m.watch);
					break;
				case Msg.Settings:
					this.onSettings(player, m.settings);
					break;
				case Msg.Start:
					this.onStart(player);
					break;
			}
		});
		conn.onClose(() => {
			this.waiting.delete(conn);
			if (player) this.removePlayer(player);
		});
	}

	/** Step the race up to wall-clock `nowMs`. */
	advance(nowMs: number): void {
		if (this.closed) return;
		this.nowMs = nowMs;
		for (const [conn, since] of this.waiting)
			if (Number.isNaN(since)) this.waiting.set(conn, nowMs);
			else if (nowMs - since > JOIN_TIMEOUT_MS) {
				this.waiting.delete(conn);
				conn.close();
			}
		// Nobody to show the lobby preview to: idle.
		if (this.phase === "lobby" && this.players.length === 0) {
			this.last = nowMs;
			this.acc = 0;
			return;
		}
		if (this.last < 0) this.last = nowMs;
		const elapsed = this.paused ? 0 : Math.max(0, nowMs - this.last);
		// A count that began since the last advance() starts from about now: a
		// host asleep until then (see msUntilNextTick) mustn't eat into it.
		const cap = this.countFromNow
			? TICK_MS
			: this.phase === "lobby"
				? LOBBY_CATCHUP_MS
				: MAX_CATCHUP_MS;
		this.countFromNow = false;
		this.acc += Math.min(cap, elapsed);
		this.last = nowMs;
		while (this.acc >= TICK_MS) {
			this.acc -= TICK_MS;
			this.clock++;
			if (this.phase === "lobby") this.lobbyStep();
			else this.step();
		}
		if (this.lobbyDirty && this.lobbySentAt !== this.clock)
			this.broadcastLobby();
		for (const p of this.players) if (p.replayWait) this.serveReplay(p);
	}

	/**
	 * Milliseconds until the room next has work to do (for host scheduling).
	 * In the lobby that is the next refresh or the end of the countdown, or
	 * the next tick while a coalesced change or a replay request waits.
	 */
	msUntilNextTick(): number {
		let ticks = 1;
		const busy = this.lobbyDirty || this.nextSettings || this.startPending;
		if (this.phase === "lobby" && !busy) {
			ticks = LOBBY_REFRESH_TICKS - (this.lobbyTicks % LOBBY_REFRESH_TICKS);
			const startsIn = this.startsIn();
			if (startsIn > 0) ticks = Math.min(ticks, startsIn);
			if (this.players.some((p) => p.replayWait)) ticks = 1;
		}
		return Math.max(0, ticks * TICK_MS - this.acc);
	}

	/** Start a new race now (optionally on a new seed). */
	restart(seed?: number): void {
		if (seed !== undefined) this.setSeed(seed);
		if (this.lobbyOn) this.startRace();
		else this.newRace();
	}

	close(): void {
		this.closed = true;
		for (const p of [...this.players]) p.conn.close();
		this.players.length = 0;
		// Not joined yet: they must not be welcomed into a dead room later.
		for (const conn of [...this.waiting.keys()]) conn.close();
		this.waiting.clear();
	}

	// ------------------------------------------------------------ internals

	/** Race `seed` from now on (its track code goes unless it is the same track). */
	private setSeed(seed: number): void {
		if (seed >>> 0 === this.settings.seed) return;
		this.settings.seed = seed >>> 0;
		this.settings.code = null;
	}

	private addPlayer(
		conn: Connection,
		name: string,
		time: number,
		identity: string | null,
		looks: Looks | null,
	): Player {
		const p: Player = {
			id: this.allocId(),
			conn,
			name,
			identity,
			looks,
			kart: -1,
			inputs: new Map(),
			last: { ...NEUTRAL_INPUT },
			highest: -1,
			slackMin: null,
			ready: false,
			watch: false,
			ping: 0,
			replayBudget: REPLAY_BURST_BYTES,
			replayAt: this.nowMs,
			replayWait: null,
		};
		this.players.push(p);
		if (this.hostId === 0) this.hostId = p.id;
		// A starter back from a dropped connection takes their kart back from
		// the bot (and is no longer a leaver).
		const back =
			this.phase === "race" && identity !== null
				? this.starters.findIndex(
						(o, k) =>
							o?.identity === identity &&
							this.seats[k] === null &&
							(this.world.karts[k]?.finishTick ?? 0) < 0,
					)
				: -1;
		if (back >= 0) this.seat(p, back);
		else if (this.phase === "race" && this.world.phase === "countdown") {
			// Only a seat nobody started in: a leaver's stays theirs (results,
			// and to reclaim).
			const free = this.seats.findIndex(
				(o, k) => o === null && !this.starters[k],
			);
			if (free >= 0) this.seat(p, free);
		}
		if (this.lobbyOn) {
			// A newcomer isn't ready yet: that holds the countdown.
			this.checkReady();
			// Lobby before Welcome, so the client knows it is in a lobby room as
			// soon as it is welcomed (the others may hear next tick).
			if (!this.markLobby())
				conn.send(encodeServer({ type: Msg.Lobby, lobby: this.lobby }), true);
		}
		conn.send(
			encodeServer({
				type: Msg.Welcome,
				version: PROTOCOL_VERSION,
				playerId: p.id,
				time,
				serverTick: this.world.tick,
				race: this.raceInfo(p),
			}),
			true,
		);
		// Everyone else learns about the new racer or spectator.
		this.broadcastRace(p);
		return p;
	}

	/** Player ids are u16 on the wire: 1..65535, skipping ids in use. */
	private allocId(): number {
		for (;;) {
			const id = this.nextPlayerId;
			this.nextPlayerId = id >= 0xffff ? 1 : id + 1;
			if (!this.players.some((p) => p.id === id)) return id;
		}
	}

	private removePlayer(p: Player): void {
		const i = this.players.indexOf(p);
		if (i < 0) return;
		this.players.splice(i, 1);
		// A bot takes over a seat; it keeps the player's name for the results.
		if (p.kart >= 0 && this.seats[p.kart] === p) {
			this.seats[p.kart] = null;
			if ((this.world.karts[p.kart]?.finishTick ?? -1) < 0)
				this.leftEarly[p.kart] = true;
		}
		if (p.id === this.hostId) this.hostId = this.players[0]?.id ?? 0;
		this.broadcastRace();
		if (!this.lobbyOn) return;
		if (this.phase === "race" && !this.players.some((o) => o.kart >= 0)) {
			// Only bots left racing. A race whose result counts is never
			// dropped: the bots drive for RECLAIM_GRACE_TICKS, so a racer who
			// only dropped can take their kart back, then it is called
			// (leavers marked left). Otherwise nobody to wait for.
			if (this.opts.onResult && !this.reported) {
				if (this.abandonedAt < 0) this.abandonedAt = this.world.tick;
			} else this.endRace();
		} else {
			this.checkReady();
			this.markLobby();
		}
	}

	private seat(p: Player, kart: number): void {
		this.abandonedAt = -1;
		p.kart = kart;
		this.seats[kart] = p;
		this.starters[kart] = p;
		this.leftEarly[kart] = false;
		this.names[kart] = p.name;
		this.looks[kart] = p.looks;
	}

	// ------------------------------------------------------------ lobby

	private isHost(p: Player): boolean {
		return p.id === this.hostId && roomRules(this.kind).hostControls;
	}

	private onReady(p: Player, ready: boolean, watch: boolean): void {
		if (!this.lobbyOn) return;
		const next = this.phase === "lobby" && ready && !watch;
		if (p.ready === next && p.watch === watch) return;
		// Taking a Ready back cancels the count outright (no resuming it).
		const cancel = p.ready && !next && !watch;
		p.watch = watch;
		p.ready = next;
		this.checkReady();
		if (cancel) this.heldCountdown = -1;
		this.markLobby();
	}

	private onSettings(p: Player, next: RoomSettings): void {
		if (!this.lobbyOn || this.phase !== "lobby" || !this.isHost(p)) return;
		const clean = cleanSettings(next, this.kind);
		const s = withCode(clean);
		// A track code that doesn't decode or isn't drivable is refused.
		if (clean.code && !s.code) return;
		if (sameSettings(s, this.nextSettings ?? this.settings)) return;
		// Applied (new preview, maybe a new track) by lobbyStep, rate-limited.
		this.nextSettings = sameSettings(s, this.settings) ? null : s;
		// Nobody races a setup they haven't seen: the others ready up again.
		for (const o of this.players) if (o !== p) o.ready = false;
		this.checkReady();
		this.heldCountdown = -1;
		this.markLobby();
	}

	private onStart(p: Player): void {
		if (!this.lobbyOn || this.phase !== "lobby") return;
		const alone = this.players.length === 1;
		if (this.isHost(p) || (alone && roomRules(this.kind).soloStart))
			this.startRace();
		// Ranked: a lone member's "Start race" is a Ready (the count runs).
		else if (alone) this.onReady(p, true, false);
	}

	/** Start, hold or resume the lobby countdown after a change. */
	private checkReady(): void {
		if (this.phase !== "lobby") return;
		const racers = this.players.filter((p) => !p.watch);
		const ready = racers.filter((p) => p.ready).length;
		const all = racers.length > 0 && ready === racers.length;
		// Casual: enough ready members set a deadline nobody idle can hold
		// (newcomers don't touch it; it goes once fewer are ready again).
		if (this.kind !== "casual" || ready < CASUAL_READY_MIN)
			this.readyDeadline = -1;
		else if (this.readyDeadline < 0) {
			this.readyDeadline = CASUAL_READY_TICKS;
			this.countFromNow = true;
		}
		if (!all) {
			// Held: if everyone is ready again it goes on from here (a newcomer
			// can't restart it); an un-ready or a settings change clears this.
			if (this.countdown > 0) this.heldCountdown = this.countdown;
			this.countdown = -1;
		} else if (this.players.length === 1 && roomRules(this.kind).soloStart) {
			// Alone in the room: nobody to wait for.
			this.startRace();
		} else if (this.countdown < 0) {
			this.countdown =
				this.heldCountdown > 0 ? this.heldCountdown : LOBBY_COUNTDOWN_TICKS;
			this.heldCountdown = -1;
			// Count from about now, without dropping the time that does count
			// (a join/leave loop resumes it every tick: it must still run out).
			this.countFromNow = true;
		}
	}

	/** Lobby ticks until the race starts (countdown or deadline), -1 = none. */
	private startsIn(): number {
		const c = this.countdown;
		const d = this.readyDeadline;
		return c < 0 ? d : d < 0 ? c : Math.min(c, d);
	}

	/**
	 * Lobby -> race: seat every member who isn't watching (`readyOnly`: who
	 * is also ready; the others watch this race).
	 */
	private startRace(readyOnly = false): void {
		if (!this.players.some((p) => !p.watch && (p.ready || !readyOnly))) return;
		// The host's latest settings first (lobbyStep, at most every
		// SETTINGS_MIN_TICKS); the race starts right after.
		if (this.nextSettings) {
			this.startPending = true;
			return;
		}
		this.phase = "race";
		this.startPending = false;
		this.countdown = -1;
		this.heldCountdown = -1;
		this.readyDeadline = -1;
		this.newRace(readyOnly);
		for (const p of this.players) p.ready = false;
		this.broadcastLobby();
	}

	/** Race -> lobby: the race's replay is kept, ready states reset. */
	private toLobby(): void {
		this.phase = "lobby";
		this.countdown = -1;
		this.heldCountdown = -1;
		this.readyDeadline = -1;
		for (const p of this.players) p.ready = false;
		// Say "lobby" before the preview's Race message, so clients don't
		// take the preview for the next race; then again with its details.
		this.broadcastLobby();
		this.newRace();
		this.broadcastLobby();
	}

	/**
	 * The lobby changed: tell everyone now, or with the next tick if they
	 * already heard this tick (a burst of changes costs one broadcast per
	 * tick). Returns true if it went out now.
	 */
	private markLobby(): boolean {
		if (!this.lobbyOn) return false;
		if (this.lobbySentAt !== this.clock) {
			this.broadcastLobby();
			return true;
		}
		this.lobbyDirty = true;
		return false;
	}

	/** Send the lobby to everyone right away. */
	private broadcastLobby(): void {
		this.lobbyDirty = false;
		if (!this.lobbyOn || this.players.length === 0) return;
		this.lobbySentAt = this.clock;
		const data = encodeServer({ type: Msg.Lobby, lobby: this.lobby });
		for (const p of this.players) p.conn.send(data, true);
	}

	// ------------------------------------------------------------ racing

	private onInput(
		p: Player,
		raceId: number,
		latest: number,
		inputs: Input[],
	): void {
		if (raceId !== this.raceId || p.kart < 0) return;
		const now = this.world.tick;
		const first = latest - inputs.length + 1;
		for (let i = 0; i < inputs.length; i++) {
			const t = first + i;
			const input = inputs[i];
			if (input && t > now && t <= now + MAX_INPUT_LEAD) p.inputs.set(t, input);
		}
		if (latest > p.highest) p.highest = latest;
		const margin = latest - now;
		p.slackMin = p.slackMin === null ? margin : Math.min(p.slackMin, margin);
	}

	private step(): void {
		const w = this.world;
		const t = w.tick + 1;
		for (let k = 0; k < this.kartCount; k++) {
			const p = this.seats[k];
			const kart = w.karts[k];
			let input: Input;
			if (p) {
				const buffered = p.inputs.get(t);
				if (buffered) {
					p.inputs.delete(t);
					p.last = buffered;
				}
				input = p.last;
			} else input = NEUTRAL_INPUT;
			if (!p || (kart && kart.finishTick >= 0))
				input = botInput(w, this.track, k, botSkill(k));
			this.applied[k] = input;
		}
		stepWorld(w, this.track, this.applied);
		if (this.replay) {
			this.replay.record(w, this.applied);
			if (w.phase === "finished" && w.tick - w.phaseTick >= REPLAY_TAIL_TICKS)
				this.replay.complete = true;
		}
		for (const p of this.players)
			for (const tick of p.inputs.keys())
				if (tick <= w.tick) p.inputs.delete(tick);
		this.opts.onStep?.(w);
		if (
			this.phase === "race" &&
			w.phase === "finished" &&
			w.phaseTick === w.tick &&
			!this.reported
		)
			this.reportResult();
		if (w.tick % SNAPSHOT_INTERVAL === 0) this.broadcastSnapshot();
		if (w.phase === "finished" && w.tick - w.phaseTick >= INTERMISSION_TICKS) {
			if (this.lobbyOn) this.toLobby();
			else this.newRace();
		} else if (
			this.abandonedAt >= 0 &&
			w.tick - this.abandonedAt >= RECLAIM_GRACE_TICKS
		)
			this.endRace();
	}

	/** Lobby rooms: call the race now (reported once) and go back to the lobby. */
	private endRace(): void {
		if (!this.reported) this.reportResult();
		this.toLobby();
	}

	/**
	 * One lobby tick: the host's latest settings (rate-limited), the
	 * countdown and the members' refresh, no sim.
	 */
	private lobbyStep(): void {
		this.lobbyTicks++;
		const s = this.nextSettings;
		if (s && this.lobbyTicks - this.settingsAt >= SETTINGS_MIN_TICKS) {
			this.settings = s;
			this.nextSettings = null;
			this.settingsAt = this.lobbyTicks;
			if (this.startPending) {
				this.startPending = false;
				this.startRace();
				if (this.phase === "race") return;
			}
			this.newRace(); // the preview shows the new setup
			this.markLobby();
		} else if (this.startPending && !s) {
			// The host put the settings back before they were applied.
			this.startPending = false;
			this.startRace();
			if (this.phase === "race") return;
		}
		const counted = this.countdown > 0 && --this.countdown === 0;
		const due = this.readyDeadline > 0 && --this.readyDeadline === 0;
		if (counted || due) {
			// Who isn't ready by now (only possible past a deadline) watches.
			this.startRace(true);
			return;
		}
		if (this.lobbyTicks % LOBBY_REFRESH_TICKS === 0) this.markLobby();
	}

	private reportResult(): void {
		this.reported = true;
		if (!this.opts.onResult) return;
		const w = this.world;
		this.opts.onResult({
			raceId: this.raceId,
			seed: this.track.seed,
			tick: w.tick,
			karts: w.karts.map((k, i) => {
				const p = this.starters[i] ?? null;
				return {
					kart: i,
					place: k.place,
					finishTick: k.finishTick,
					name: this.names[i] ?? "",
					human: p !== null,
					id: p?.identity ?? null,
					left: p !== null && this.leftEarly[i] === true,
					laps: Math.max(0, k.progress / this.track.length),
				};
			}),
		});
	}

	private requestReplay(p: Player, raceId: number, from: number): void {
		p.replayWait = { raceId, from };
		this.serveReplay(p);
	}

	/** Answer p's waiting replay request if its bandwidth budget allows. */
	private serveReplay(p: Player): void {
		const req = p.replayWait;
		if (!req) return;
		const dt = Math.max(0, this.nowMs - p.replayAt);
		p.replayAt = this.nowMs;
		p.replayBudget = Math.min(
			REPLAY_BURST_BYTES,
			p.replayBudget + dt * REPLAY_BYTES_PER_MS,
		);
		if (p.replayBudget <= 0) return;
		p.replayWait = null;
		const { raceId, from } = req;
		const r =
			raceId === this.raceId && this.replay
				? this.replay
				: raceId === this.lastReplay?.raceId
					? this.lastReplay.replay
					: null;
		const data = encodeServer({
			type: Msg.Replay,
			raceId,
			from,
			chunk: r ? r.chunk(from, REPLAY_CHUNK_TICKS) : null,
		});
		p.replayBudget -= data.length;
		p.conn.send(data, true);
	}

	private botMask(): number {
		let mask = 0;
		for (let k = 0; k < this.kartCount; k++) if (!this.seats[k]) mask |= 1 << k;
		return mask;
	}

	private raceInfo(p: Player): RaceInfo {
		return {
			raceId: this.raceId,
			seed: this.track.seed,
			kartCount: this.kartCount,
			kartIndex: p.kart,
			names: [...this.names],
			bots: this.botMask(),
			items: this.world.items,
			spectators: this.players.filter((o) => o.kart < 0).map((o) => o.name),
			laps: this.world.laps,
			looks: [...this.looks],
			code: this.trackCode,
			rules: { ...this.world.rules },
		};
	}

	private broadcastRace(except?: Player): void {
		for (const p of this.players) {
			if (p === except) continue;
			p.conn.send(
				encodeServer({
					type: Msg.Race,
					serverTick: this.world.tick,
					race: this.raceInfo(p),
				}),
				true,
			);
		}
	}

	private broadcastSnapshot(): void {
		if (this.players.length === 0) return;
		const world = encodeWorld(this.world);
		const bots = this.botMask();
		for (const p of this.players) {
			const slack =
				p.slackMin ?? (p.highest >= 0 ? p.highest - this.world.tick : 0);
			p.slackMin = null;
			p.conn.send(
				encodeServer({
					type: Msg.Snapshot,
					raceId: this.raceId,
					tick: this.world.tick,
					ack: p.highest,
					slack,
					bots,
					inputs: this.applied,
					world,
				}),
				false,
			);
		}
	}

	private freshWorld(): World {
		return createWorld(this.track, this.kartCount, {
			items: this.settings.items,
			laps: this.settings.laps,
			rules: this.settings.rules,
		});
	}

	/**
	 * Start a race on the current settings: a real one (phase "race": recorded,
	 * players seated in join order) or, in the lobby, a bots-only preview that
	 * isn't recorded.
	 */
	private newRace(readyOnly = false): void {
		const s = this.settings;
		if (s.seed !== this.track.seed) {
			this.trackCode = s.code ?? null;
			this.track = loadTrack(s.seed, this.trackCode);
		}
		// Keep the race that just ran for replays (previews aren't recorded).
		if (this.replay) {
			this.replay.complete = true;
			this.lastReplay = { raceId: this.raceId, replay: this.replay };
		}
		const racers = this.lobbyOn
			? this.players.filter((p) => !p.watch && (p.ready || !readyOnly))
			: this.players;
		if (this.lobbyOn) {
			const bots = roomRules(this.kind).bots ? s.bots : 0;
			this.kartCount = Math.max(1, Math.min(MAX_KARTS, racers.length + bots));
		}
		this.raceId = (this.raceId + 1) & 0xffff;
		this.paused = false;
		this.world = this.freshWorld();
		const live = this.phase === "race";
		this.replay = live
			? Replay.start(this.world, this.track.seed, this.trackCode)
			: null;
		this.seats = new Array(this.kartCount).fill(null);
		this.starters = new Array(this.kartCount).fill(null);
		this.leftEarly = new Array(this.kartCount).fill(false);
		this.reported = false;
		this.abandonedAt = -1;
		this.names = Array.from({ length: this.kartCount }, (_, k) => botName(k));
		this.looks = new Array(this.kartCount).fill(null);
		this.applied = Array.from({ length: this.kartCount }, () => ({
			...NEUTRAL_INPUT,
		}));
		for (const p of this.players) {
			p.kart = -1;
			p.inputs.clear();
			p.last = { ...NEUTRAL_INPUT };
			p.highest = -1;
			p.slackMin = null;
		}
		// Players are kept in join order, so earlier joiners get front seats.
		if (live)
			for (const p of racers) {
				const free = this.seats.indexOf(null);
				if (free < 0) break;
				this.seat(p, free);
			}
		this.acc = Math.min(this.acc, TICK_MS);
		this.broadcastRace();
	}
}

function sameSettings(a: RoomSettings, b: RoomSettings): boolean {
	return (
		a.seed === b.seed &&
		a.laps === b.laps &&
		a.items === b.items &&
		a.bots === b.bots &&
		sameRules(cleanRules(a.rules), cleanRules(b.rules)) &&
		sameCode(a.code, b.code)
	);
}

/** Recent track code checks (a check builds the track: a few ms). */
const codeChecks = new Map<string, boolean>();

/** The code decodes and its track passes every check (trackspec.ts). */
function checkCode(code: Uint8Array): boolean {
	const key = code.join(",");
	let ok = codeChecks.get(key);
	if (ok === undefined) {
		ok = validCode(code);
		if (codeChecks.size >= 32) codeChecks.clear();
		codeChecks.set(key, ok);
	}
	return ok;
}

/** Settings with a valid code race it (seed derived from it); an invalid code is dropped. */
function withCode(s: RoomSettings): RoomSettings {
	if (!s.code) return { ...s, code: null };
	return checkCode(s.code)
		? { ...s, seed: customSeed(s.code) }
		: { ...s, code: null };
}
