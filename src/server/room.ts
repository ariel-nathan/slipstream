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
 * - Every race is recorded as a Replay (all applied inputs, bots included,
 *   plus keyframes) until REPLAY_TAIL_TICKS after it finishes. The room keeps
 *   the current race's and the previous one's and sends them in chunks on
 *   request (Msg.ReplayRequest), so a client can watch while the room moves on.
 * - Hosts may attach an opaque identity to a connection (accounts) and get
 *   the authoritative result of every race through `onResult`.
 */

import {
	botName,
	botSkill,
	decodeClient,
	encodeServer,
	INTERMISSION_TICKS,
	MAX_INPUT_LEAD,
	Msg,
	PROTOCOL_VERSION,
	type RaceInfo,
	REPLAY_CHUNK_TICKS,
	SNAPSHOT_INTERVAL,
} from "../net/protocol.ts";
import type { Connection } from "../net/transport.ts";
import {
	botInput,
	createWorld,
	encodeWorld,
	generateTrack,
	type Input,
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
/** Connected players per room, racing or spectating (one per kart). */
export const MAX_PLAYERS = MAX_KARTS;

export interface RoomOptions {
	seed: number;
	/** Karts per race including bots (default MAX_KARTS). */
	karts?: number;
	/**
	 * Who may restart the race via a client Restart message:
	 * "anyone" (solo worker) or "alone" (only when nobody else is racing:
	 * players spectating until the next race don't count, and the restart
	 * seats them at once), or "never" (ranked: settings are locked).
	 * Default "alone".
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
	/** Called after every authoritative step (tests, replays). */
	onStep?: (world: World) => void;
	/** Called once per race, on the tick it finishes (phase 'finished'). */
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
}

export class Room {
	private track: Track;
	private seed: number;
	private world: World;
	private raceId = 0;
	private readonly kartCount: number;
	private readonly seats: (Player | null)[];
	/** Who took each seat this race (kept when they leave), for RaceResult. */
	private readonly starters: (Player | null)[];
	private readonly names: string[];
	private readonly applied: Input[];
	private readonly players: Player[] = [];
	private nextPlayerId = 1;
	private last = -1;
	private acc = 0;
	private closed = false;
	private paused = false;
	private items: boolean;
	private replay: Replay;
	private lastReplay: { raceId: number; replay: Replay } | null = null;

	constructor(private readonly opts: RoomOptions) {
		this.items = opts.items ?? true;
		this.kartCount = Math.max(1, Math.min(opts.karts ?? MAX_KARTS, MAX_KARTS));
		this.seed = opts.seed >>> 0;
		this.track = generateTrack(this.seed);
		this.world = createWorld(this.track, this.kartCount, {
			items: this.items,
		});
		this.replay = Replay.start(this.world, this.seed);
		this.seats = new Array(this.kartCount).fill(null);
		this.starters = new Array(this.kartCount).fill(null);
		this.names = Array.from({ length: this.kartCount }, (_, i) => botName(i));
		this.applied = Array.from({ length: this.kartCount }, () => ({
			...NEUTRAL_INPUT,
		}));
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
					);
				return;
			}
			if (!player) return;
			switch (m.type) {
				case Msg.Input:
					this.onInput(player, m.raceId, m.latestTick, m.inputs);
					break;
				case Msg.Ping:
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
					const me = player;
					const othersRacing = this.players.some(
						(o) => o !== me && o.kart >= 0,
					);
					if (this.opts.restart === "never") break;
					if (this.opts.restart === "anyone" || !othersRacing)
						this.newRace(m.seed ?? undefined, m.items ?? undefined);
					break;
				}
				case Msg.Pause:
					if (this.opts.pausable) this.paused = m.paused;
					break;
				case Msg.ReplayRequest:
					this.sendReplay(conn, m.raceId, m.from);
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
		if (this.last < 0) this.last = nowMs;
		const elapsed = this.paused ? 0 : Math.max(0, nowMs - this.last);
		this.acc += Math.min(MAX_CATCHUP_MS, elapsed);
		this.last = nowMs;
		while (this.acc >= TICK_MS) {
			this.acc -= TICK_MS;
			this.step();
		}
	}

	/** Milliseconds until the next tick is due (for host scheduling). */
	msUntilNextTick(): number {
		return Math.max(0, TICK_MS - this.acc);
	}

	/** Start a new race now (optionally on a new seed). */
	restart(seed?: number): void {
		this.newRace(seed);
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
	): Player {
		const p: Player = {
			id: this.nextPlayerId++,
			conn,
			name,
			identity,
			kart: -1,
			inputs: new Map(),
			last: { ...NEUTRAL_INPUT },
			highest: -1,
			slackMin: null,
		};
		this.players.push(p);
		if (this.world.phase === "countdown") {
			const free = this.seats.indexOf(null);
			if (free >= 0) this.seat(p, free);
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
		this.broadcastRace();
	}

	private seat(p: Player, kart: number): void {
		p.kart = kart;
		this.seats[kart] = p;
		this.starters[kart] = p;
		this.names[kart] = p.name;
	}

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
		this.replay.record(w, this.applied);
		if (w.phase === "finished" && w.tick - w.phaseTick >= REPLAY_TAIL_TICKS)
			this.replay.complete = true;
		for (const p of this.players)
			for (const tick of p.inputs.keys())
				if (tick <= w.tick) p.inputs.delete(tick);
		this.opts.onStep?.(w);
		if (w.phase === "finished" && w.phaseTick === w.tick) this.reportResult();
		if (w.tick % SNAPSHOT_INTERVAL === 0) this.broadcastSnapshot();
		if (w.phase === "finished" && w.tick - w.phaseTick >= INTERMISSION_TICKS)
			this.newRace();
	}

	private reportResult(): void {
		if (!this.opts.onResult) return;
		const w = this.world;
		this.opts.onResult({
			raceId: this.raceId,
			seed: this.seed,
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
			raceId === this.raceId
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
			seed: this.seed,
			kartCount: this.kartCount,
			kartIndex: p.kart,
			names: [...this.names],
			bots: this.botMask(),
			items: this.world.items,
			spectators: this.players.filter((o) => o.kart < 0).map((o) => o.name),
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

	private newRace(seed?: number, items?: boolean): void {
		if (items !== undefined) this.items = items;
		if (seed !== undefined && seed >>> 0 !== this.seed) {
			this.seed = seed >>> 0;
			this.track = generateTrack(this.seed);
		}
		this.replay.complete = true;
		this.lastReplay = { raceId: this.raceId, replay: this.replay };
		this.raceId = (this.raceId + 1) & 0xffff;
		this.paused = false;
		this.world = createWorld(this.track, this.kartCount, {
			items: this.items,
		});
		this.replay = Replay.start(this.world, this.seed);
		this.seats.fill(null);
		this.starters.fill(null);
		for (let k = 0; k < this.kartCount; k++) {
			this.names[k] = botName(k);
			this.applied[k] = { ...NEUTRAL_INPUT };
		}
		for (const p of this.players) {
			p.kart = -1;
			p.inputs.clear();
			p.last = { ...NEUTRAL_INPUT };
			p.highest = -1;
			p.slackMin = null;
		}
		// Players are kept in join order, so earlier joiners get front seats.
		for (const p of this.players) {
			const free = this.seats.indexOf(null);
			if (free < 0) break;
			this.seat(p, free);
		}
		this.acc = Math.min(this.acc, TICK_MS);
		this.broadcastRace();
	}
}
