/**
 * Authoritative race room. Transport-agnostic (talks to `Connection`s) and
 * clock-agnostic: the host calls `advance(nowMs)` and the room steps the sim
 * at exactly TICK_RATE via an accumulator. Runs in the solo Web Worker and on
 * the Bun server alike.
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
 *   count down (an un-ready, a newcomer or a settings change cancels) and the
 *   race starts. A lone member, or the host if the kind allows, may Start now.
 * - phase "race": as without a lobby; joiners spectate. When the race has
 *   been finished for INTERMISSION_TICKS (or no member is racing any more,
 *   or the host ends it with Restart) everyone goes back to the lobby and
 *   ready states reset.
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
} from "../net/protocol.ts";
import type { Connection } from "../net/transport.ts";
import {
	botInput,
	createWorld,
	encodeWorld,
	generateTrack,
	type Input,
	LAPS,
	MAX_KARTS,
	NEUTRAL_INPUT,
	Replay,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../sim/index.ts";

const TICK_MS = 1000 / TICK_RATE;
/** Longest wall-clock gap one advance() will catch up on. */
const MAX_CATCHUP_MS = 250;
/** The replay keeps recording this long after the race finishes. */
const REPLAY_TAIL_TICKS = 3 * TICK_RATE;
/** Lobby rooms re-send the lobby (members' pings) this often. */
const LOBBY_REFRESH_TICKS = TICK_RATE;
/** Connected players per room, racing or spectating (one per kart). */
export const MAX_PLAYERS = MAX_KARTS;

export interface RoomOptions {
	seed: number;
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
	/** Pre-race lobby between races (online rooms). Default false: back to back. */
	lobby?: boolean;
	/** What the room is for (lobby rooms; default "private"). See roomRules. */
	kind?: RoomKind;
	/** Called after every authoritative step (tests, replays). */
	onStep?: (world: World) => void;
	/** Called once per real race (not lobby previews), on the tick it finishes. */
	onResult?: (result: RaceResult) => void;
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
}

export class Room {
	private track: Track;
	private world: World;
	private raceId = 0;
	private kartCount: number;
	private seats: (Player | null)[] = [];
	/** Who took each seat this race (kept when they leave), for RaceResult. */
	private starters: (Player | null)[] = [];
	private names: string[] = [];
	/** Looks per seat this race (kept when a bot takes over a seat). */
	private looks: (Looks | null)[] = [];
	private applied: Input[] = [];
	private readonly players: Player[] = [];
	private nextPlayerId = 1;
	private last = -1;
	private acc = 0;
	private closed = false;
	private paused = false;
	private settings: RoomSettings;
	/** Recording of the current race; null for lobby previews. */
	private replay: Replay | null = null;
	private lastReplay: { raceId: number; replay: Replay } | null = null;
	private readonly lobbyOn: boolean;
	private readonly kind: RoomKind;
	private phase: "lobby" | "race";
	/** Lobby countdown ticks left, -1 = not counting down. */
	private countdown = -1;
	/** Ticks spent in the lobby (paces its refreshes; the world stays put). */
	private lobbyTicks = 0;
	private hostId = 0;

	constructor(private readonly opts: RoomOptions) {
		this.lobbyOn = opts.lobby === true;
		this.kind = opts.kind ?? "private";
		this.kartCount = Math.max(1, Math.min(opts.karts ?? MAX_KARTS, MAX_KARTS));
		this.settings = cleanSettings(
			{
				seed: opts.seed,
				laps: opts.laps ?? LAPS,
				items: opts.items ?? true,
				bots: this.kartCount - 1,
			},
			this.kind,
		);
		this.phase = this.lobbyOn ? "lobby" : "race";
		this.track = generateTrack(this.settings.seed);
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
			countdown: this.countdown,
			hostId: this.hostId,
			settings: { ...this.settings },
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
		conn.onMessage((data) => {
			const m = decodeClient(data);
			if (!m) return;
			if (m.type === Msg.Join) {
				if (player) return;
				// Full: the client sees the connection close before Welcome.
				if (this.players.length >= MAX_PLAYERS) conn.close();
				else
					player = this.addPlayer(
						conn,
						identity?.name ?? m.name,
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
						if (this.phase === "race" && (!othersRacing || this.isHost(me)))
							this.toLobby();
					} else if (this.opts.restart === "anyone" || !othersRacing) {
						if (m.seed !== null) this.settings.seed = m.seed >>> 0;
						if (m.items != null) this.settings.items = m.items;
						this.newRace();
					}
					break;
				}
				case Msg.Pause:
					if (this.opts.pausable) this.paused = m.paused;
					break;
				case Msg.ReplayRequest:
					this.sendReplay(conn, m.raceId, m.from);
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
			if (player) this.removePlayer(player);
		});
	}

	/** Step the race up to wall-clock `nowMs`. */
	advance(nowMs: number): void {
		if (this.closed) return;
		// Nobody to show the lobby preview to: idle.
		if (this.phase === "lobby" && this.players.length === 0) {
			this.last = nowMs;
			this.acc = 0;
			return;
		}
		if (this.last < 0) this.last = nowMs;
		const elapsed = this.paused ? 0 : Math.max(0, nowMs - this.last);
		this.acc += Math.min(MAX_CATCHUP_MS, elapsed);
		this.last = nowMs;
		while (this.acc >= TICK_MS) {
			this.acc -= TICK_MS;
			if (this.phase === "lobby") this.lobbyStep();
			else this.step();
		}
	}

	/**
	 * Milliseconds until the room next has work to do (for host scheduling).
	 * In the lobby that is the next refresh or the end of the countdown.
	 */
	msUntilNextTick(): number {
		let ticks = 1;
		if (this.phase === "lobby") {
			ticks = LOBBY_REFRESH_TICKS - (this.lobbyTicks % LOBBY_REFRESH_TICKS);
			if (this.countdown > 0) ticks = Math.min(ticks, this.countdown);
		}
		return Math.max(0, ticks * TICK_MS - this.acc);
	}

	/** Start a new race now (optionally on a new seed). */
	restart(seed?: number): void {
		if (seed !== undefined) this.settings.seed = seed >>> 0;
		if (this.lobbyOn) this.startRace();
		else this.newRace();
	}

	close(): void {
		this.closed = true;
		for (const p of [...this.players]) p.conn.close();
		this.players.length = 0;
	}

	// ------------------------------------------------------------ internals

	private addPlayer(
		conn: Connection,
		name: string,
		time: number,
		identity: string | null,
		looks: Looks | null,
	): Player {
		const p: Player = {
			id: this.nextPlayerId++,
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
		};
		this.players.push(p);
		if (this.hostId === 0) this.hostId = p.id;
		if (this.phase === "race" && this.world.phase === "countdown") {
			const free = this.seats.indexOf(null);
			if (free >= 0) this.seat(p, free);
		}
		if (this.lobbyOn) {
			// A newcomer isn't ready yet. Lobby before Welcome, so the client
			// knows it is in a lobby room as soon as it is welcomed.
			if (this.phase === "lobby") this.countdown = -1;
			this.broadcastLobby();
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

	private removePlayer(p: Player): void {
		const i = this.players.indexOf(p);
		if (i < 0) return;
		this.players.splice(i, 1);
		// A bot takes over a seat; it keeps the player's name for the results.
		if (p.kart >= 0 && this.seats[p.kart] === p) this.seats[p.kart] = null;
		if (p.id === this.hostId) this.hostId = this.players[0]?.id ?? 0;
		this.broadcastRace();
		if (!this.lobbyOn) return;
		// Only bots left racing: nobody to wait for.
		if (this.phase === "race" && !this.players.some((o) => o.kart >= 0))
			this.toLobby();
		else if (!this.checkReady()) this.broadcastLobby();
	}

	private seat(p: Player, kart: number): void {
		p.kart = kart;
		this.seats[kart] = p;
		this.starters[kart] = p;
		this.names[kart] = p.name;
		this.looks[kart] = p.looks;
	}

	// ------------------------------------------------------------ lobby

	private isHost(p: Player): boolean {
		return p.id === this.hostId && roomRules(this.kind).hostControls;
	}

	private onReady(p: Player, ready: boolean, watch: boolean): void {
		if (!this.lobbyOn) return;
		p.watch = watch;
		p.ready = this.phase === "lobby" && ready && !watch;
		if (!this.checkReady()) this.broadcastLobby();
	}

	private onSettings(p: Player, next: RoomSettings): void {
		if (!this.lobbyOn || this.phase !== "lobby" || !this.isHost(p)) return;
		const s = cleanSettings(next, this.kind);
		const old = this.settings;
		if (
			s.seed === old.seed &&
			s.laps === old.laps &&
			s.items === old.items &&
			s.bots === old.bots
		)
			return;
		this.settings = s;
		// Nobody races a setup they haven't seen: the others ready up again.
		for (const o of this.players) if (o !== p) o.ready = false;
		if (this.checkReady()) return;
		this.newRace(); // the preview shows the new setup
		this.broadcastLobby();
	}

	private onStart(p: Player): void {
		if (!this.lobbyOn || this.phase !== "lobby") return;
		if (this.isHost(p) || this.players.length === 1) this.startRace();
	}

	/**
	 * Start or cancel the lobby countdown after a change. Returns true if that
	 * already told everyone (the race started).
	 */
	private checkReady(): boolean {
		if (this.phase !== "lobby") return false;
		const racers = this.players.filter((p) => !p.watch);
		const all = racers.length > 0 && racers.every((p) => p.ready);
		if (!all) this.countdown = -1;
		else if (this.players.length === 1) {
			// Alone in the room: nobody to wait for.
			this.startRace();
			return true;
		} else if (this.countdown < 0) this.countdown = LOBBY_COUNTDOWN_TICKS;
		return false;
	}

	/** Lobby -> race: seat every member who isn't watching. */
	private startRace(): void {
		if (!this.players.some((p) => !p.watch)) return;
		this.phase = "race";
		this.countdown = -1;
		for (const p of this.players) p.ready = false;
		this.newRace();
		this.broadcastLobby();
	}

	/** Race -> lobby: the race's replay is kept, ready states reset. */
	private toLobby(): void {
		this.phase = "lobby";
		this.countdown = -1;
		for (const p of this.players) p.ready = false;
		// Say "lobby" before the preview's Race message, so clients don't
		// take the preview for the next race; then again with its details.
		this.broadcastLobby();
		this.newRace();
		this.broadcastLobby();
	}

	private broadcastLobby(): void {
		if (!this.lobbyOn || this.players.length === 0) return;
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
			w.phaseTick === w.tick
		)
			this.reportResult();
		if (w.tick % SNAPSHOT_INTERVAL === 0) this.broadcastSnapshot();
		if (w.phase === "finished" && w.tick - w.phaseTick >= INTERMISSION_TICKS) {
			if (this.lobbyOn) this.toLobby();
			else this.newRace();
		}
	}

	/** One lobby tick: the countdown and the members' refresh, no sim. */
	private lobbyStep(): void {
		this.lobbyTicks++;
		if (this.countdown > 0 && --this.countdown === 0) {
			this.startRace();
			return;
		}
		if (this.lobbyTicks % LOBBY_REFRESH_TICKS === 0) this.broadcastLobby();
	}

	private reportResult(): void {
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
					left: p !== null && this.seats[i] !== p,
				};
			}),
		});
	}

	private sendReplay(conn: Connection, raceId: number, from: number): void {
		const r =
			raceId === this.raceId && this.replay
				? this.replay
				: raceId === this.lastReplay?.raceId
					? this.lastReplay.replay
					: null;
		conn.send(
			encodeServer({
				type: Msg.Replay,
				raceId,
				from,
				chunk: r ? r.chunk(from, REPLAY_CHUNK_TICKS) : null,
			}),
			true,
		);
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
		});
	}

	/**
	 * Start a race on the current settings: a real one (phase "race": recorded,
	 * players seated in join order) or, in the lobby, a bots-only preview that
	 * isn't recorded.
	 */
	private newRace(): void {
		const s = this.settings;
		if (s.seed !== this.track.seed) this.track = generateTrack(s.seed);
		// Keep the race that just ran for replays (previews aren't recorded).
		if (this.replay) {
			this.replay.complete = true;
			this.lastReplay = { raceId: this.raceId, replay: this.replay };
		}
		const racers = this.lobbyOn
			? this.players.filter((p) => !p.watch)
			: this.players;
		if (this.lobbyOn) {
			const bots = roomRules(this.kind).bots ? s.bots : 0;
			this.kartCount = Math.max(1, Math.min(MAX_KARTS, racers.length + bots));
		}
		this.raceId = (this.raceId + 1) & 0xffff;
		this.paused = false;
		this.world = this.freshWorld();
		const live = this.phase === "race";
		this.replay = live ? Replay.start(this.world, s.seed) : null;
		this.seats = new Array(this.kartCount).fill(null);
		this.starters = new Array(this.kartCount).fill(null);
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
