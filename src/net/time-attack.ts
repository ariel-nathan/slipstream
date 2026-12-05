/**
 * Daily Time Attack: one kart, no bots, no items, three laps on the day's
 * track. Shared by the page and the cloud Worker (cloud/src/time-attack.ts):
 * the board key, the run format, the verifier and the staff medals.
 *
 * A run is the kart's input on every tick from the first countdown tick to
 * the finish (steer and buttons, as the Room applied them). The sim is
 * deterministic, so the Worker replays those inputs in a fresh world and
 * reads the official time off the sim; the client's own clock is never
 * trusted. The same inputs make the ghost: stepping a second world with
 * them shows the run exactly as it was driven.
 *
 * Board key: "<track>/<version>/<rules>", e.g. "s:72056/1.3f9a0c1e/l3.c1.t0.f0".
 *   track    "s:<seed>" (a seeded track). Custom track codes can be added as
 *            another prefix ("c:<code>"): trackKey/parseTrackKey and the
 *            Worker's track lookup are the only places that need it.
 *   version  RUN_FORMAT plus a fingerprint of the sim (simVersion()): any
 *            change to physics, the track generator or the state layout
 *            starts fresh boards, because old inputs no longer replay to
 *            the same time there.
 *   rules    every rule spelled out (rulesKey(): laps, speed class, time of
 *            day, mechanic toggle bits). Time Attack pins its rules
 *            (TIME_ATTACK_RULES: Gale, Day, all toggles off) whatever the
 *            player's race settings are; the Worker refuses any other key.
 */
import {
	Button,
	botInput,
	COUNTDOWN_TICKS,
	cleanRules,
	createWorld,
	DEFAULT_RULES,
	encodeWorld,
	generateTrack,
	type Input,
	LAPS,
	type RaceRules,
	ruleFlags,
	stepWorld,
	TICK_RATE,
	type Track,
	type World,
} from "../sim/index.ts";

/** Bumped when the run encoding or the verifier's rules change. */
export const RUN_FORMAT = 1;
/** Longest run accepted (inputs), 15 minutes. */
export const MAX_RUN_TICKS = 15 * 60 * TICK_RATE;
/** Entries in GET /api/time's top list. */
export const BOARD_TOP = 10;
/** Largest base64 input stream the Worker reads. */
export const MAX_RUN_BASE64 = 96 * 1024;

// ---- rules and keys ---------------------------------------------------------

export interface TimeAttackRules {
	laps: number;
	/** Race rules (speed class, time of day, mechanic toggles). */
	race: RaceRules;
}

/**
 * The pinned Time Attack rules: three laps, Gale, Day, every mechanic toggle
 * off. The player's race-rule settings never apply to a time attack, so every
 * run on a board was driven under exactly these.
 */
export const TIME_ATTACK_RULES: Readonly<TimeAttackRules> = Object.freeze({
	laps: LAPS,
	race: DEFAULT_RULES,
});

/**
 * Canonical key for a rule set, every rule spelled out: "l3.c1.t0.f0" (laps,
 * speed class, time of day, toggle bits). Part of the board key, so runs
 * under different rules never share a board.
 */
export function rulesKey(rules: TimeAttackRules = TIME_ATTACK_RULES): string {
	const r = cleanRules(rules.race);
	return `l${rules.laps}.c${r.speedClass}.t${r.time}.f${ruleFlags(r)}`;
}

/** Rules for a rules key, or null if boards don't take them (only the pinned set). */
export function parseRulesKey(key: string): TimeAttackRules | null {
	return key === rulesKey(TIME_ATTACK_RULES)
		? { laps: TIME_ATTACK_RULES.laps, race: { ...TIME_ATTACK_RULES.race } }
		: null;
}

export function trackKey(seed: number): string {
	return `s:${seed >>> 0}`;
}

/** The seed of a seeded-track key, or null (malformed, or another kind). */
export function parseTrackKey(key: string): { seed: number } | null {
	const m = /^s:(\d{1,10})$/.exec(key);
	if (!m) return null;
	const seed = Number(m[1]);
	return seed <= 0xffffffff ? { seed } : null;
}

export function boardKey(
	track: string,
	version: string,
	rules: string,
): string {
	return `${track}/${version}/${rules}`;
}

// ---- sim fingerprint --------------------------------------------------------

/** Tiny integer hash (scripted inputs for the fingerprint). */
function mix(a: number, b: number): number {
	let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b, 0xc2b2ae35);
	h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
	h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
	return (h ^ (h >>> 15)) >>> 0;
}

let version: string | null = null;

/**
 * RUN_FORMAT plus a fingerprint of the sim: two karts with items on drive a
 * fixed, scripted input pattern (throttle, steering sweeps, drifts, hops,
 * brakes, a reset) for 20 s on a fixed track, and the final state is hashed.
 * Anything that would change a replayed run's time changes this too.
 */
export function simVersion(): string {
	if (version) return version;
	const track = generateTrack(1);
	const w = createWorld(track, 2, { items: true });
	const inputs: Input[] = [
		{ steer: 0, buttons: 0 },
		{ steer: 0, buttons: 0 },
	];
	for (let t = 1; t <= 20 * TICK_RATE; t++) {
		for (let k = 0; k < 2; k++) {
			const r = mix(Math.floor(t / 23), k);
			const i = inputs[k] as Input;
			i.steer = ((r & 0xff) % 255) - 127;
			i.buttons = 1 | ((r >>> 8) & 0b1110) | (t % 600 === 300 ? 16 : 0);
		}
		stepWorld(w, track, inputs);
	}
	let h = 0x811c9dc5;
	const fold = (b: number) => {
		h = Math.imul(h ^ b, 0x01000193);
	};
	for (const b of encodeWorld(w)) fold(b);
	// A bot lapping the Time Attack world for 40 s: track features (pads,
	// surfaces, gates) and the bot's own driving land in the hash too.
	const solo = runWorld(track, TIME_ATTACK_RULES);
	const one: Input[] = [{ steer: 0, buttons: 0 }];
	for (let t = 1; t <= 40 * TICK_RATE; t++) {
		one[0] = botInput(solo, track, 0, 1);
		stepWorld(solo, track, one);
	}
	for (const b of encodeWorld(solo)) fold(b);
	const len = new Float64Array([track.length]);
	for (const b of new Uint8Array(len.buffer)) fold(b);
	version = `${RUN_FORMAT}.${(h >>> 0).toString(16).padStart(8, "0")}`;
	return version;
}

// ---- runs ---------------------------------------------------------------------

/** One kart's input for ticks 1..length (index i is tick i + 1). */
export interface Run {
	steer: Int8Array;
	buttons: Uint8Array;
}

/** Every button bit the game can send (a held Surge with surge off is a no-op). */
const ANY_BUTTON = Object.values(Button).reduce((a, b) => a | b, 0);

const MAGIC = 0x54; // "T"
const RAW_HEADER = 6;

/**
 * Raw run bytes: u8 MAGIC, u8 RUN_FORMAT, u32 ticks, then the steer deltas
 * (i8, wrapping) and the buttons as two planes: long runs of equal bytes,
 * which deflate shrinks a lot.
 */
export function encodeRun(run: Run): Uint8Array {
	const n = run.steer.length;
	const out = new Uint8Array(RAW_HEADER + n * 2);
	const dv = new DataView(out.buffer);
	dv.setUint8(0, MAGIC);
	dv.setUint8(1, RUN_FORMAT);
	dv.setUint32(2, n, true);
	let prev = 0;
	for (let i = 0; i < n; i++) {
		const s = run.steer[i] as number;
		out[RAW_HEADER + i] = (s - prev) & 0xff;
		prev = s;
		out[RAW_HEADER + n + i] = run.buttons[i] as number;
	}
	return out;
}

/** Null if the bytes aren't a run of this format (or too long). */
export function decodeRun(bytes: Uint8Array): Run | null {
	if (bytes.length < RAW_HEADER) return null;
	const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (dv.getUint8(0) !== MAGIC || dv.getUint8(1) !== RUN_FORMAT) return null;
	const n = dv.getUint32(2, true);
	if (n > MAX_RUN_TICKS || bytes.length !== RAW_HEADER + n * 2) return null;
	const steer = new Int8Array(n);
	const buttons = new Uint8Array(n);
	let prev = 0;
	for (let i = 0; i < n; i++) {
		prev = (((prev + (bytes[RAW_HEADER + i] as number)) & 0xff) << 24) >> 24;
		steer[i] = prev;
		buttons[i] = bytes[RAW_HEADER + n + i] as number;
	}
	return { steer, buttons };
}

async function pump(
	stream: ReadableStream<Uint8Array>,
	limit: number,
): Promise<Uint8Array | null> {
	const reader = stream.getReader();
	const parts: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > limit) {
			await reader.cancel().catch(() => {});
			return null;
		}
		parts.push(value);
	}
	const out = new Uint8Array(size);
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(c) {
			c.enqueue(bytes);
			c.close();
		},
	});
}

/** DOM and Workers type these streams' chunks differently; both take bytes. */
const codec = (t: CompressionStream | DecompressionStream) =>
	t as unknown as TransformStream<Uint8Array, Uint8Array>;

/** A run, deflated (what is stored and sent: a few KB for three laps). */
export async function packRun(run: Run): Promise<Uint8Array> {
	const raw = encodeRun(run);
	const out = await pump(
		streamOf(raw).pipeThrough(codec(new CompressionStream("deflate-raw"))),
		raw.length + 1024,
	);
	if (!out) throw new Error("run compression failed");
	return out;
}

/** Null if the bytes don't inflate to a valid run (size-capped: no bombs). */
export async function unpackRun(bytes: Uint8Array): Promise<Run | null> {
	try {
		const raw = await pump(
			streamOf(bytes).pipeThrough(
				codec(new DecompressionStream("deflate-raw")),
			),
			RAW_HEADER + MAX_RUN_TICKS * 2,
		);
		return raw ? decodeRun(raw) : null;
	} catch {
		return null;
	}
}

export function toBase64(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i < bytes.length; i += 0x8000)
		s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(s);
}

/** Null if it isn't base64. */
export function fromBase64(text: string): Uint8Array | null {
	try {
		const s = atob(text);
		const out = new Uint8Array(s.length);
		for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

// ---- verifying ----------------------------------------------------------------

/** The world a run starts from: the track, one kart, no items. */
export function runWorld(track: Track, rules: TimeAttackRules): World {
	return createWorld(track, 1, {
		items: false,
		laps: rules.laps,
		rules: cleanRules(rules.race),
	});
}

export type RunCheck =
	| {
			ok: true;
			/** Tick the kart crossed the line for the last time. */
			finishTick: number;
			/** Official race time in ticks (from GO to the finish). */
			ticks: number;
	  }
	| { ok: false; reason: "invalid" | "unfinished" };

/**
 * Replay `run` in a fresh world on `track` and read the time off the sim.
 * Inputs after the finish are ignored; a run that ends before the finish,
 * or holds values the game can't produce, is refused.
 */
export function checkRun(
	track: Track,
	run: Run,
	rules: TimeAttackRules = TIME_ATTACK_RULES,
): RunCheck {
	const n = run.steer.length;
	if (n !== run.buttons.length || n > MAX_RUN_TICKS)
		return { ok: false, reason: "invalid" };
	const w = runWorld(track, rules);
	const kart = w.karts[0];
	if (!kart) return { ok: false, reason: "invalid" };
	const input: Input = { steer: 0, buttons: 0 };
	const inputs = [input];
	for (let i = 0; i < n; i++) {
		const s = run.steer[i] as number;
		const b = run.buttons[i] as number;
		if (s < -127 || (b & ~ANY_BUTTON) !== 0)
			return { ok: false, reason: "invalid" };
		input.steer = s;
		input.buttons = b;
		stepWorld(w, track, inputs);
		if (kart.finishTick >= 0)
			return {
				ok: true,
				finishTick: kart.finishTick,
				ticks: kart.finishTick - COUNTDOWN_TICKS,
			};
	}
	return { ok: false, reason: "unfinished" };
}

/** Run on a seeded track (generates the track). */
export function checkSeededRun(
	seed: number,
	run: Run,
	rules: TimeAttackRules = TIME_ATTACK_RULES,
): RunCheck {
	return checkRun(generateTrack(seed), run, rules);
}

/** The first `ticks` inputs of `run` (drops what came after the finish). */
export function trimRun(run: Run, ticks: number): Run {
	return {
		steer: run.steer.slice(0, ticks),
		buttons: run.buttons.slice(0, ticks),
	};
}

// ---- staff medals ---------------------------------------------------------------

/** A bot driving the run world alone, recorded; null if it never finishes. */
export function botRun(
	track: Track,
	skill: number,
	rules: TimeAttackRules = TIME_ATTACK_RULES,
): { run: Run; finishTick: number } | null {
	const w = runWorld(track, rules);
	const kart = w.karts[0];
	if (!kart) return null;
	const steer: number[] = [];
	const buttons: number[] = [];
	const inputs: Input[] = [{ steer: 0, buttons: 0 }];
	while (kart.finishTick < 0 && w.tick < MAX_RUN_TICKS) {
		const i = botInput(w, track, 0, skill);
		inputs[0] = i;
		steer.push(i.steer);
		buttons.push(i.buttons);
		stepWorld(w, track, inputs);
	}
	if (kart.finishTick < 0) return null;
	return {
		run: { steer: Int8Array.from(steer), buttons: Uint8Array.from(buttons) },
		finishTick: kart.finishTick,
	};
}

export type Medal = "gold" | "silver" | "bronze";
export const MEDALS: readonly Medal[] = ["gold", "silver", "bronze"];

/** Race times in ticks to beat (equal counts) for each medal. */
export interface MedalTimes {
	gold: number;
	silver: number;
	bronze: number;
}

/** Bot skills tried for the staff run; the fastest finish sets gold. */
const STAFF_SKILLS = [1, 0.95, 0.9] as const;
/** Silver and bronze: this much slower than gold. */
const SILVER = 1.05;
const BRONZE = 1.12;

/**
 * Staff times for a track, from the best of a few headless bot runs on it
 * (no randomness: bots are a function of world, track and skill). Gold is
 * the best bot run, silver 5 % slower, bronze 12 %. ~30 ms.
 */
export function medalTimes(
	track: Track,
	rules: TimeAttackRules = TIME_ATTACK_RULES,
): MedalTimes {
	let best = Infinity;
	for (const skill of STAFF_SKILLS) {
		const r = botRun(track, skill, rules);
		if (r) best = Math.min(best, r.finishTick - COUNTDOWN_TICKS);
	}
	// A track no bot can finish (shouldn't happen): generous fixed targets.
	if (!Number.isFinite(best)) best = 3 * 60 * TICK_RATE;
	return {
		gold: best,
		silver: Math.round(best * SILVER),
		bronze: Math.round(best * BRONZE),
	};
}

/** The best medal a race time (ticks) earns, or null. */
export function medalFor(ticks: number, m: MedalTimes): Medal | null {
	if (ticks <= m.gold) return "gold";
	if (ticks <= m.silver) return "silver";
	if (ticks <= m.bronze) return "bronze";
	return null;
}

// ---- API shapes ------------------------------------------------------------------

/** POST /api/time body. */
export interface TimeSubmit {
	seed: number;
	/** simVersion() of the client; must match the Worker's. */
	version: string;
	/** rulesKey(); the pinned Time Attack rules if omitted. */
	rules?: string;
	/** packRun() output, base64. */
	inputs: string;
	/** The client's own replay of the run (finishTick); a mismatch is logged and refused. */
	finishTick: number;
}

export interface TimeEntry {
	/** 1-based. Ties keep the earlier time ahead. */
	rank: number;
	name: string;
	/** Race time in ticks. */
	ticks: number;
	/** Ghost id for GET /api/time/ghost/:id. */
	ghost: string;
	/** This is the signed-in account's entry. */
	you: boolean;
}

/** GET /api/time?seed=&version=[&rules=]. */
export interface TimeBoard {
	board: string;
	seed: number;
	version: string;
	rules: string;
	/** Accounts with a time on this board. */
	total: number;
	top: TimeEntry[];
	/** Your entry (signed in, with a time), else null. */
	you: TimeEntry | null;
	/** rank / total (0..1]: 0.04 = top 4 %. Null without a time. */
	percentile: number | null;
	/** You made the top 10 % (the leader always does). */
	top10: boolean;
	/**
	 * The ghost to race next: the time just ahead of yours, or the slowest
	 * time on the board if you have none yet. Null if you lead (or it's empty).
	 */
	ladder: TimeEntry | null;
}

/** POST /api/time reply. */
export interface TimeSubmitResponse {
	/** Official race time in ticks, as the Worker's replay measured it. */
	ticks: number;
	/** It beat your previous best on this board (or was your first). */
	improved: boolean;
	board: TimeBoard;
}

/** GET /api/time/ghost/:id. */
export interface TimeGhost {
	id: string;
	name: string;
	seed: number;
	version: string;
	rules: string;
	ticks: number;
	/** packRun() output, base64. */
	inputs: string;
}

/** Top 10 % rule shared by the board and the toast. */
export function inTop10(rank: number, total: number): boolean {
	return rank >= 1 && rank <= Math.max(1, Math.ceil(total * 0.1));
}
