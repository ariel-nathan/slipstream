/**
 * Wire protocol shared by the Room (server) and NetClient. Every message is a
 * compact binary frame whose first byte is its type. Multi-byte integers are
 * little-endian.
 *
 * Ticks are race-relative (World.tick, reset to 0 by every new race); `raceId`
 * tells races apart so stale packets from a previous race are ignored.
 */
import {
	cleanRules,
	DEFAULT_RULES,
	type Input,
	LAPS,
	MAX_KARTS,
	MAX_LAPS,
	type RaceRules,
	type ReplayChunk,
	ruleFlags,
	rulesFromBytes,
	SPEC_MAX_BYTES,
	sameBytes,
	TICK_RATE,
} from "../sim/index.ts";
import { decodeLooks, encodeLooks, LOOKS_BYTES, type Looks } from "./looks.ts";

/**
 * v5: pre-race lobby (Lobby, Ready, Settings, Start), laps in RaceInfo, RTT in Ping.
 * v6: Join carries the player's Looks; RaceInfo and Lobby carry looks.
 * v7: world encoding v6 (per-kart lapTick and gateTick).
 * v8: world encoding v7 (per-kart slip and trick) and track features (pads, mud,
 *     oil, sweepers, ramps) that change the race, so older peers must not mix in.
 * v8: race rules (speed class, time of day, mechanic toggles) in RoomSettings,
 *     RaceInfo and Restart; world encoding v7.
 * v9: both of the above together (world encoding v8).
 * v10: Looks gain finish, accentFinish, pattern and paint2 (LOOKS_BYTES 11 -> 15).
 * v11: track codes: settings, race info, Restart and replay chunks carry an
 *     optional code (a hand-made track; the seed is then derived from it).
 * v12: skyway and city environments: seeds with bit 29 set build them (older
 *     peers would build other tracks), skyway edges you can fall off, city
 *     bollards (feature kind 6), and track codes using flag bits 1-2 for them.
 * v13: city canals and humpback bridges (new city tracks), the alley (a
 *     second road: kart branch in the world encoding v9) and crossing trams
 *     (feature kind 7).
 * v14: track codes may carry per-corner banking (flag bit 3, the 3D editor).
 *     An older peer can't decode such a code and would race the seed's
 *     generated track instead, so it must not mix in.
 */
export const PROTOCOL_VERSION = 14;

/** Server sends a snapshot every this many ticks (60 Hz / 2 = 30 Hz). */
export const SNAPSHOT_INTERVAL = 2;
/** Client repeats this many of its latest inputs in every Input packet. */
export const INPUT_REDUNDANCY = 8;
/** Pause between phase 'finished' and the next race. */
export const INTERMISSION_TICKS = 6 * TICK_RATE;
/** Input-buffer slack (ticks) the client's clock sync aims for. */
export const TARGET_SLACK = 2;
/** Server accepts inputs at most this far ahead of its own tick. */
export const MAX_INPUT_LEAD = 2 * TICK_RATE;
/** Longest display name, in user-perceived characters (grapheme clusters). */
export const MAX_NAME_LENGTH = 16;
/**
 * ...and in UTF-8 bytes (one cluster can hold any number of code points:
 * emoji sequences, stacked combining marks). Well under the wire's 255.
 */
export const MAX_NAME_BYTES = 192;
/** Most ticks one Replay message carries (60 s: ~130 KB with 12 karts). */
export const REPLAY_CHUNK_TICKS = 60 * TICK_RATE;

export const Msg = {
	// client -> server
	Join: 1,
	Input: 2,
	Ping: 3,
	Restart: 4,
	/** Solo only: freeze/unfreeze the authoritative clock (pause menu). */
	Pause: 5,
	/** Ask for a race's replay from a tick on (answered with Replay). */
	ReplayRequest: 6,
	/** Lobby rooms: ready / watch the next race. */
	Ready: 7,
	/** Lobby rooms: the host changes the room settings. */
	Settings: 8,
	/** Lobby rooms: the host (or a lone player) starts the race now. */
	Start: 9,
	// server -> client
	Welcome: 10,
	Snapshot: 11,
	Race: 12,
	Pong: 13,
	Replay: 14,
	/** Lobby rooms: who's in, who's ready, the settings (sent on change and every second). */
	Lobby: 15,
} as const;

// ---------------------------------------------------------------- lobby

/**
 * What a room is for. "private": made from an invite code, the host picks
 * the settings. "casual" / "ranked" (made by the matchmaker) lock the
 * settings; ranked also races without bots.
 */
/** A room code as both servers accept it (upper-cased), or null. */
export function roomCode(raw: unknown): string | null {
	const code = String(raw ?? "").toUpperCase();
	return /^[A-Z0-9]{1,12}$/.test(code) ? code : null;
}

export const ROOM_KINDS = ["private", "casual", "ranked"] as const;
export type RoomKind = (typeof ROOM_KINDS)[number];

export interface RoomRules {
	/** The host may change settings and start the race early. */
	hostControls: boolean;
	/** Bots may fill empty seats. */
	bots: boolean;
	/**
	 * A member alone in the lobby starts the race at once (Ready or Start).
	 * Ranked: no; a lone member's Start counts as Ready and the usual
	 * countdown runs, so nobody races a match solo before the others join.
	 */
	soloStart: boolean;
}

export function roomRules(kind: RoomKind): RoomRules {
	switch (kind) {
		case "private":
			return { hostControls: true, bots: true, soloStart: true };
		case "casual":
			return { hostControls: false, bots: true, soloStart: true };
		case "ranked":
			return { hostControls: false, bots: false, soloStart: false };
	}
}

/** The next race, as the host set it up. */
export interface RoomSettings {
	seed: number;
	laps: number;
	items: boolean;
	/** Bots to add to the grid (MAX_BOTS = fill every empty seat). */
	bots: number;
	/**
	 * Optional mechanics (v8; absent = defaults). cleanSettings always fills
	 * it in; ranked rooms always race the defaults.
	 */
	rules?: RaceRules;
	/**
	 * v11: a track code (trackcode.ts) to race instead of the seed's track;
	 * the room checks it and sets `seed` to customSeed(code). Private rooms only.
	 */
	code?: Uint8Array | null;
}

export const MAX_BOTS = MAX_KARTS - 1;
/** The lobby counts down this long once everyone is ready. */
export const LOBBY_COUNTDOWN_TICKS = 3 * TICK_RATE;

/**
 * Settings made safe for a room of `kind` (clamped; ranked has no bots and
 * races the default rules, so ratings stay comparable).
 */
export function cleanSettings(s: RoomSettings, kind: RoomKind): RoomSettings {
	return {
		seed: s.seed >>> 0,
		laps: clampInt(s.laps, 1, MAX_LAPS, LAPS),
		items: s.items,
		bots: roomRules(kind).bots ? clampInt(s.bots, 0, MAX_BOTS, 0) : 0,
		rules: kind === "ranked" ? cleanRules(DEFAULT_RULES) : cleanRules(s.rules),
		// Ranked and casual rooms race seeds only.
		code:
			kind === "private" && s.code && s.code.length <= SPEC_MAX_BYTES
				? s.code
				: null,
	};
}

/** Same bytes (null and empty count as the same). */
export function sameCode(
	a: Uint8Array | null | undefined,
	b: Uint8Array | null | undefined,
): boolean {
	return sameBytes(a ?? EMPTY, b ?? EMPTY);
}
const EMPTY = new Uint8Array(0);

/** floor(v) clamped to [min, max]; `fallback` if v isn't a finite number. */
function clampInt(v: number, min: number, max: number, fallback: number) {
	return Number.isFinite(v)
		? Math.max(min, Math.min(max, Math.floor(v)))
		: fallback;
}

export interface LobbyMember {
	/** Welcome.playerId of this member. */
	id: number;
	name: string;
	/** Ready for the next race (lobby only; resets after every race). */
	ready: boolean;
	/** Sits out the next race and watches instead. */
	watch: boolean;
	/** Seat in the current race, -1 = not racing (lobby, or watching). */
	kart: number;
	/** Round-trip time the member's client reports, ms. */
	ping: number;
	/** The member's kart looks (v6; null = none sent). */
	looks?: Looks | null;
}

export interface LobbyState {
	kind: RoomKind;
	/** "lobby": waiting room (bots race a preview); "race": a race is on. */
	phase: "lobby" | "race";
	/** Ticks until the race starts (everyone ready), -1 = not counting down. */
	countdown: number;
	/** Member who controls the settings: the creator, then the longest present. */
	hostId: number;
	settings: RoomSettings;
	/** Everyone in the room, in join order (seats go in this order). */
	members: LobbyMember[];
	/** raceId of the last finished race whose replay the room keeps, -1 none. */
	lastRace: number;
}

/** Who sits where in the current race. */
export interface RaceInfo {
	raceId: number;
	seed: number;
	kartCount: number;
	/** The receiving client's kart, or -1 if it spectates this race. */
	kartIndex: number;
	/** Display name per kart index. */
	names: string[];
	/** Bit k set = kart k is driven by a bot (empty seat or disconnected player). */
	bots: number;
	/** Items are on this race (World.items). */
	items: boolean;
	/** Names of connected players without a seat (joined mid-race), in join order. */
	spectators: string[];
	/** Laps this race (World.laps). */
	laps: number;
	/** Race rules this race (World.rules; v8). */
	rules: RaceRules;
	/**
	 * Per kart index: the looks of the player who has (or had) the seat this
	 * race, null for a bot seat (clients derive bot looks from the seed).
	 */
	looks: (Looks | null)[];
	/** v11: the race's track code (null: the seed's generated track). */
	code?: Uint8Array | null;
}

export type ClientMsg =
	| {
			type: typeof Msg.Join;
			/** PROTOCOL_VERSION of the client (decoded; encodeClient always sends ours). */
			version?: number;
			name: string;
			time: number;
			/** Cosmetic only; the server cleans it (null = none sent). */
			looks?: Looks | null;
	  }
	| {
			type: typeof Msg.Input;
			raceId: number;
			/** Tick of the last entry in `inputs`; inputs[i] is for latestTick - n + 1 + i. */
			latestTick: number;
			inputs: Input[];
	  }
	| {
			type: typeof Msg.Ping;
			time: number;
			/** The client's smoothed RTT in ms (shown in the lobby). */
			rtt?: number;
	  }
	| {
			type: typeof Msg.Restart;
			seed: number | null;
			/** Turn items on/off from this race on (null = keep). */
			items?: boolean | null;
			/** Race rules from this race on (null = keep; v8). */
			rules?: RaceRules | null;
			/** v11: race this track code instead (the seed is derived from it). */
			code?: Uint8Array | null;
	  }
	| { type: typeof Msg.Pause; paused: boolean }
	| {
			type: typeof Msg.ReplayRequest;
			raceId: number;
			/** Ticks the client already has (0 = from the start). */
			from: number;
	  }
	| { type: typeof Msg.Ready; ready: boolean; watch: boolean }
	| { type: typeof Msg.Settings; settings: RoomSettings }
	| { type: typeof Msg.Start };

export type ServerMsg =
	| {
			type: typeof Msg.Welcome;
			version: number;
			playerId: number;
			/** Echo of Join.time, for a first RTT estimate. */
			time: number;
			serverTick: number;
			race: RaceInfo;
	  }
	| {
			/** New race (new raceId) or a roster update for the current one (same raceId). */
			type: typeof Msg.Race;
			serverTick: number;
			race: RaceInfo;
	  }
	| {
			type: typeof Msg.Snapshot;
			raceId: number;
			/** World.tick of `world`. */
			tick: number;
			/** Highest input tick received from this client (-1 = none). */
			ack: number;
			/** Worst input arrival margin (ticks ahead of the server) since the last snapshot. */
			slack: number;
			bots: number;
			/** Input the server applied to each kart for `tick`. */
			inputs: Input[];
			/** encodeWorld() bytes. */
			world: Uint8Array;
	  }
	| { type: typeof Msg.Pong; time: number; serverTick: number }
	| {
			/** Answer to ReplayRequest; chunk null = the room no longer has that race. */
			type: typeof Msg.Replay;
			raceId: number;
			from: number;
			chunk: ReplayChunk | null;
	  }
	| { type: typeof Msg.Lobby; lobby: LobbyState };

/** Deterministic, varied bot skill per kart slot, in [0.55, 0.95]. */
export function botSkill(slot: number): number {
	return 0.55 + (0.4 * ((slot * 7) % MAX_KARTS)) / (MAX_KARTS - 1);
}

const BOT_NAMES = [
	"Pip",
	"Nova",
	"Bolt",
	"Mika",
	"Juno",
	"Rook",
	"Zuzu",
	"Kit",
	"Orbit",
	"Dash",
	"Fern",
	"Taro",
];

export function botName(slot: number): string {
	return BOT_NAMES[slot % BOT_NAMES.length] ?? "Bot";
}

const graphemes =
	typeof Intl !== "undefined" && "Segmenter" in Intl
		? new Intl.Segmenter(undefined, { granularity: "grapheme" })
		: null;

/** User-perceived characters of `s` (code points where Intl.Segmenter is missing). */
function clusters(s: string): string[] {
	return graphemes
		? Array.from(graphemes.segment(s), (g) => g.segment)
		: Array.from(s);
}

/**
 * A display name: control and format characters (zero-width, bidi
 * overrides) stripped, except a zero-width joiner inside an emoji sequence
 * (woman + ZWJ + laptop, rainbow flag); whitespace collapsed; at most
 * MAX_NAME_LENGTH grapheme clusters and MAX_NAME_BYTES (never half an
 * emoji); "Player" if nothing visible is left.
 */
export function cleanName(name: string | undefined): string {
	const flat = (name ?? "")
		.replace(/[\p{Cc}\p{Cs}\p{Co}]|(?!\u200D)\p{Cf}/gu, "")
		// ZWJ only between two emoji (the first may carry a skin tone / VS16).
		.replace(
			/(?<!\p{Extended_Pictographic}[\p{Emoji_Modifier}\p{M}]*)\u200D|\u200D(?!\p{Extended_Pictographic})/gu,
			"",
		)
		.replace(/\s+/gu, " ")
		.trim();
	const enc = new TextEncoder();
	let n = "";
	let bytes = 0;
	for (const c of clusters(flat).slice(0, MAX_NAME_LENGTH)) {
		bytes += enc.encode(c).length;
		if (bytes > MAX_NAME_BYTES) break;
		n += c;
	}
	n = n.trim();
	return /[^\p{Z}\p{C}\p{M}]/u.test(n) ? n : "Player";
}

// ---------------------------------------------------------------- encoding

class Writer {
	private buf = new Uint8Array(64);
	private view = new DataView(this.buf.buffer);
	len = 0;
	private need(n: number): void {
		if (this.len + n <= this.buf.length) return;
		let size = this.buf.length * 2;
		while (size < this.len + n) size *= 2;
		const next = new Uint8Array(size);
		next.set(this.buf.subarray(0, this.len));
		this.buf = next;
		this.view = new DataView(next.buffer);
	}
	/** Reserve n bytes and write them at their offset (after any regrowth). */
	private put(n: number, set: (view: DataView, at: number) => void): this {
		this.need(n);
		set(this.view, this.len);
		this.len += n;
		return this;
	}
	u8(v: number): this {
		return this.put(1, (d, o) => d.setUint8(o, v));
	}
	i8(v: number): this {
		return this.put(1, (d, o) => d.setInt8(o, v));
	}
	u16(v: number): this {
		return this.put(2, (d, o) => d.setUint16(o, v, true));
	}
	i16(v: number): this {
		const c = Math.max(-32768, Math.min(32767, v));
		return this.put(2, (d, o) => d.setInt16(o, c, true));
	}
	u32(v: number): this {
		return this.put(4, (d, o) => d.setUint32(o, v >>> 0, true));
	}
	i32(v: number): this {
		return this.put(4, (d, o) => d.setInt32(o, v, true));
	}
	f64(v: number): this {
		return this.put(8, (d, o) => d.setFloat64(o, v, true));
	}
	str(s: string): this {
		let bytes = new TextEncoder().encode(s);
		if (bytes.length > 255) bytes = bytes.subarray(0, 255);
		this.u8(bytes.length);
		return this.bytes(bytes);
	}
	bytes(b: Uint8Array): this {
		this.need(b.length);
		this.buf.set(b, this.len);
		this.len += b.length;
		return this;
	}
	input(i: Input): this {
		return this.i8(clampSteer(i.steer)).u8(i.buttons & 0xff);
	}
	/** u8 count, then each input. */
	inputs(list: readonly Input[]): this {
		this.u8(list.length);
		for (const i of list) this.input(i);
		return this;
	}
	done(): Uint8Array {
		return this.buf.slice(0, this.len);
	}
}

class Reader {
	private view: DataView;
	pos = 0;
	constructor(private buf: Uint8Array) {
		this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	}
	u8(): number {
		return this.view.getUint8(this.pos++);
	}
	i8(): number {
		return this.view.getInt8(this.pos++);
	}
	/** Step past n bytes, returning the value read at their start. */
	private skip<T>(n: number, v: T): T {
		this.pos += n;
		return v;
	}
	u16(): number {
		return this.skip(2, this.view.getUint16(this.pos, true));
	}
	i16(): number {
		return this.skip(2, this.view.getInt16(this.pos, true));
	}
	u32(): number {
		return this.skip(4, this.view.getUint32(this.pos, true));
	}
	i32(): number {
		return this.skip(4, this.view.getInt32(this.pos, true));
	}
	f64(): number {
		return this.skip(8, this.view.getFloat64(this.pos, true));
	}
	str(): string {
		const n = this.u8();
		const s = new TextDecoder().decode(
			this.buf.subarray(this.pos, this.pos + n),
		);
		this.pos += n;
		return s;
	}
	more(): boolean {
		return this.pos < this.buf.length;
	}
	/** The next `n` bytes (a view; throws if the message is too short). */
	take(n: number): Uint8Array {
		if (this.pos + n > this.buf.length) throw new Error("short message");
		const b = this.buf.subarray(this.pos, this.pos + n);
		this.pos += n;
		return b;
	}
	rest(): Uint8Array {
		const b = this.buf.slice(this.pos);
		this.pos = this.buf.length;
		return b;
	}
	input(): Input {
		const steer = this.i8();
		return { steer, buttons: this.u8() };
	}
	inputs(): Input[] {
		const out: Input[] = [];
		for (let n = this.u8(); n > 0; n--) out.push(this.input());
		return out;
	}
}

/** Ready/watch flags byte (lobby members and the Ready message). */
const readyByte = (ready: boolean, watch: boolean) =>
	(ready ? 1 : 0) | (watch ? 2 : 0);
const readyFlags = (b: number) => ({
	ready: (b & 1) !== 0,
	watch: (b & 2) !== 0,
});

/** A non-negative integer for a u16 field (ping times). */
const clampU16 = (v: number) =>
	Math.max(0, Math.min(0xffff, Math.round(v) || 0));

function clampSteer(s: number): number {
	return Math.max(-127, Math.min(127, Math.round(s) || 0));
}

function writeRace(w: Writer, r: RaceInfo): void {
	w.u16(r.raceId).u32(r.seed).u8(r.kartCount).i8(r.kartIndex).u16(r.bots);
	w.u8(r.items ? 1 : 0);
	for (let i = 0; i < r.kartCount; i++) w.str(r.names[i] ?? "");
	const spectators = r.spectators.slice(0, 255);
	w.u8(spectators.length);
	for (const name of spectators) w.str(name);
	w.u8(r.laps);
	writeLooksList(w, r.looks.slice(0, r.kartCount));
	writeRules(w, r.rules);
	writeCode(w, r.code);
}

/** v8: u8 speed class, u8 time of day, u8 toggle flags. */
function writeRules(w: Writer, r: RaceRules): void {
	w.u8(r.speedClass).u8(r.time).u8(ruleFlags(r));
}

/** Missing (older peer) = the defaults. */
function readRules(r: Reader): RaceRules {
	if (!r.more()) return cleanRules(DEFAULT_RULES);
	const speedClass = r.u8();
	const time = r.u8();
	return rulesFromBytes(speedClass, time, r.u8());
}

/** v11: u8 length (0 = none), then the code's bytes. */
function writeCode(w: Writer, code: Uint8Array | null | undefined): void {
	const c = code && code.length <= SPEC_MAX_BYTES ? code : null;
	w.u8(c?.length ?? 0);
	if (c) w.bytes(c);
}

function readCode(r: Reader): Uint8Array | null {
	const n = r.u8();
	return n > 0 ? r.take(n).slice() : null;
}

/** v6: a looks list: u8 count, then per entry 0 (none) or 1 + LOOKS_BYTES. */
function writeLooksList(w: Writer, list: readonly (Looks | null)[]): void {
	w.u8(list.length);
	for (const l of list) {
		w.u8(l ? 1 : 0);
		if (l) w.bytes(encodeLooks(l));
	}
}

/** Missing (older server) = all null. */
function readLooksList(r: Reader, max: number): (Looks | null)[] {
	const out: (Looks | null)[] = [];
	if (!r.more()) return out;
	for (let n = r.u8(); n > 0; n--) {
		const l = r.u8() ? decodeLooks(r.take(LOOKS_BYTES)) : null;
		if (out.length < max) out.push(l);
	}
	return out;
}

function readRace(r: Reader): RaceInfo {
	const raceId = r.u16();
	const seed = r.u32();
	const kartCount = r.u8();
	const kartIndex = r.i8();
	const bots = r.u16();
	const items = r.u8() !== 0;
	const names: string[] = [];
	for (let i = 0; i < kartCount; i++) names.push(r.str());
	const spectators: string[] = [];
	for (let n = r.u8(); n > 0; n--) spectators.push(r.str());
	const laps = r.more() ? r.u8() : LAPS;
	const looks = readLooksList(r, kartCount);
	const rules = readRules(r);
	const code = r.more() ? readCode(r) : null;
	return {
		raceId,
		seed,
		kartCount,
		kartIndex,
		names,
		bots,
		items,
		spectators,
		laps,
		looks,
		rules,
		code,
	};
}

function writeSettings(w: Writer, s: RoomSettings): void {
	w.u32(s.seed)
		.u8(s.laps)
		.u8(s.items ? 1 : 0)
		.u8(s.bots);
	writeRules(w, s.rules ?? DEFAULT_RULES);
	writeCode(w, s.code);
}

function readSettings(r: Reader): RoomSettings {
	const seed = r.u32();
	const laps = r.u8();
	const items = r.u8() !== 0;
	const bots = r.u8();
	const rules = readRules(r);
	const code = r.more() ? readCode(r) : null;
	return { seed, laps, items, bots, rules, code };
}

function writeLobby(w: Writer, l: LobbyState): void {
	w.u8(Math.max(0, ROOM_KINDS.indexOf(l.kind)))
		.u8(l.phase === "race" ? 1 : 0)
		.i16(l.countdown)
		.u16(l.hostId)
		.i32(l.lastRace);
	writeSettings(w, l.settings);
	const members = l.members.slice(0, 255);
	w.u8(members.length);
	for (const m of members)
		w.u16(m.id)
			.str(m.name)
			.u8(readyByte(m.ready, m.watch))
			.i8(m.kart)
			.u16(clampU16(m.ping));
	writeLooksList(
		w,
		members.map((m) => m.looks ?? null),
	);
}

function readLobby(r: Reader): LobbyState {
	const kind = ROOM_KINDS[r.u8()] ?? "private";
	const phase = r.u8() === 1 ? "race" : "lobby";
	const countdown = r.i16();
	const hostId = r.u16();
	const lastRace = r.i32();
	const settings = readSettings(r);
	const members: LobbyMember[] = [];
	for (let n = r.u8(); n > 0; n--) {
		const id = r.u16();
		const name = r.str();
		const flags = r.u8();
		const kart = r.i8();
		members.push({ id, name, ...readyFlags(flags), kart, ping: r.u16() });
	}
	const looks = readLooksList(r, members.length);
	members.forEach((m, i) => {
		m.looks = looks[i] ?? null;
	});
	return { kind, phase, countdown, hostId, settings, members, lastRace };
}

/** u8 status (0 none, 1 more to come, 2 complete), then the chunk. */
function writeReplay(w: Writer, c: ReplayChunk | null): void {
	if (!c) {
		w.u8(0);
		return;
	}
	w.u8(c.complete ? 2 : 1)
		.u32(c.seed)
		.u8(c.kartCount);
	writeCode(w, c.code);
	w.u32(c.from).u32(c.to).u32(c.end);
	const n = (c.to - c.from) * c.kartCount;
	w.bytes(new Uint8Array(c.steer.buffer, c.steer.byteOffset, n));
	w.bytes(c.buttons.subarray(0, n));
	w.u8(c.keyframes.length);
	for (const k of c.keyframes) w.u32(k.tick).u32(k.world.length).bytes(k.world);
}

function readReplay(r: Reader): ReplayChunk | null {
	const status = r.u8();
	if (status === 0) return null;
	const seed = r.u32();
	const kartCount = r.u8();
	const code = readCode(r);
	const from = r.u32();
	const to = r.u32();
	const end = r.u32();
	const n = Math.max(0, to - from) * kartCount;
	const steer = new Int8Array(r.take(n).slice().buffer);
	const buttons = r.take(n).slice();
	const keyframes: ReplayChunk["keyframes"] = [];
	for (let i = r.u8(); i > 0; i--) {
		const tick = r.u32();
		keyframes.push({ tick, world: r.take(r.u32()).slice() });
	}
	return {
		seed,
		code,
		kartCount,
		from,
		to,
		end,
		complete: status === 2,
		steer,
		buttons,
		keyframes,
	};
}

export function encodeClient(m: ClientMsg): Uint8Array {
	const w = new Writer().u8(m.type);
	switch (m.type) {
		case Msg.Join:
			w.u8(PROTOCOL_VERSION).f64(m.time).str(cleanName(m.name));
			if (m.looks) w.bytes(encodeLooks(m.looks));
			break;
		case Msg.Input:
			w.u16(m.raceId).u32(m.latestTick).inputs(m.inputs);
			break;
		case Msg.Ping:
			w.f64(m.time).u16(clampU16(m.rtt ?? 0));
			break;
		case Msg.Ready:
			w.u8(readyByte(m.ready, m.watch));
			break;
		case Msg.Settings:
			writeSettings(w, m.settings);
			break;
		case Msg.Start:
			break;
		case Msg.Restart:
			w.u8(m.seed === null ? 0 : 1)
				.u32(m.seed ?? 0)
				.u8(m.items == null ? 0 : m.items ? 2 : 1);
			w.u8(m.rules ? 1 : 0);
			if (m.rules) writeRules(w, m.rules);
			writeCode(w, m.code);
			break;
		case Msg.Pause:
			w.u8(m.paused ? 1 : 0);
			break;
		case Msg.ReplayRequest:
			w.u16(m.raceId).u32(m.from);
			break;
	}
	return w.done();
}

/** Returns null for malformed or unknown messages (never throws). */
export function decodeClient(data: Uint8Array): ClientMsg | null {
	try {
		const r = new Reader(data);
		const type = r.u8();
		switch (type) {
			case Msg.Join: {
				const version = r.u8();
				const time = r.f64();
				const name = cleanName(r.str());
				// Older clients send no looks; decodeLooks clamps every byte.
				const looks = r.more() ? decodeLooks(r.rest()) : null;
				return { type, version, time, name, looks };
			}
			case Msg.Input: {
				const raceId = r.u16();
				const latestTick = r.u32();
				return { type, raceId, latestTick, inputs: r.inputs() };
			}
			case Msg.Ping: {
				const time = r.f64();
				return { type, time, rtt: r.more() ? r.u16() : 0 };
			}
			case Msg.Ready:
				return { type, ...readyFlags(r.u8()) };
			case Msg.Settings:
				return { type, settings: readSettings(r) };
			case Msg.Start:
				return { type };
			case Msg.Restart: {
				const has = r.u8();
				const seed = r.u32();
				const items = r.more() ? r.u8() : 0;
				const rules = r.more() && r.u8() ? readRules(r) : null;
				const code = r.more() ? readCode(r) : null;
				return {
					type,
					seed: has ? seed : null,
					items: items === 0 ? null : items === 2,
					rules,
					code,
				};
			}
			case Msg.Pause:
				return { type, paused: r.u8() !== 0 };
			case Msg.ReplayRequest: {
				const raceId = r.u16();
				return { type, raceId, from: r.u32() };
			}
		}
	} catch {}
	return null;
}

export function encodeServer(m: ServerMsg): Uint8Array {
	const w = new Writer().u8(m.type);
	switch (m.type) {
		case Msg.Welcome:
			w.u8(m.version).u16(m.playerId).f64(m.time).u32(m.serverTick);
			writeRace(w, m.race);
			break;
		case Msg.Race:
			w.u32(m.serverTick);
			writeRace(w, m.race);
			break;
		case Msg.Snapshot:
			w.u16(m.raceId)
				.u32(m.tick)
				.i32(m.ack)
				.i16(m.slack)
				.u16(m.bots)
				.inputs(m.inputs)
				.bytes(m.world);
			break;
		case Msg.Pong:
			w.f64(m.time).u32(m.serverTick);
			break;
		case Msg.Replay:
			w.u16(m.raceId).u32(m.from);
			writeReplay(w, m.chunk);
			break;
		case Msg.Lobby:
			writeLobby(w, m.lobby);
			break;
	}
	return w.done();
}

export function decodeServer(data: Uint8Array): ServerMsg | null {
	try {
		const r = new Reader(data);
		const type = r.u8();
		switch (type) {
			case Msg.Welcome: {
				const version = r.u8();
				const playerId = r.u16();
				const time = r.f64();
				const serverTick = r.u32();
				return { type, version, playerId, time, serverTick, race: readRace(r) };
			}
			case Msg.Race: {
				const serverTick = r.u32();
				return { type, serverTick, race: readRace(r) };
			}
			case Msg.Snapshot: {
				const raceId = r.u16();
				const tick = r.u32();
				const ack = r.i32();
				const slack = r.i16();
				const bots = r.u16();
				const inputs = r.inputs();
				return {
					type,
					raceId,
					tick,
					ack,
					slack,
					bots,
					inputs,
					world: r.rest(),
				};
			}
			case Msg.Pong: {
				const time = r.f64();
				return { type, time, serverTick: r.u32() };
			}
			case Msg.Replay: {
				const raceId = r.u16();
				const from = r.u32();
				return { type, raceId, from, chunk: readReplay(r) };
			}
			case Msg.Lobby:
				return { type, lobby: readLobby(r) };
		}
	} catch {}
	return null;
}
