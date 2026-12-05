/**
 * The music's pattern language and its compiler. Songs (songs.ts) are
 * written as short text patterns; compileSong turns them into per-step
 * event lists once at load, so the scheduler only walks arrays. Pure (no Web
 * Audio), so the song data is checked by the tests.
 *
 * Patterns, one bar of 16 steps (16th notes), or 8 / 4 tokens per bar for
 * 8ths / quarters; bars are separated by "|":
 * - lead: semitones above the song root ("12"), "-" holds, "." rests.
 * - bass: chord tones "R" root, "3" third, "5" fifth, "7" seventh, "8"
 *   octave; lowercase is a ghost note. Repeats every bar (or every 2 bars).
 * - arp: indexes into the bar's chord tones, climbing octaves ("0 1 2 3 4").
 * - keys: "x" / "X" is a chord stab.
 * - drums: one character per step, "X" accent, "x" hit, "o" ghost, "." rest;
 *   16, 32 or 64 characters, repeated.
 * Chords: "offset:quality", one per bar ("0:maj7 10:add9 5:maj7 7:sus").
 */

import { STEPS_PER_BAR } from "./sequencer.ts";

export type Voice = "lead" | "bass" | "keys" | "pad" | "arp";
export type Drum =
	| "kick"
	| "snare"
	| "hat"
	| "open"
	| "shaker"
	| "rim"
	| "tom"
	| "crash"
	| "ride";
/** "base" always plays; the others only while their race state is on. */
export type Layer = "base" | "front" | "boost" | "final";

export interface InstSpec {
	wave: OscillatorType;
	/** Peak gain per note at velocity 1. */
	gain: number;
	attack: number;
	/** Time constant of the fall to the sustain level. */
	decay: number;
	/** Sustain level, a fraction of the peak. */
	sustain: number;
	release: number;
	/** Lowpass on the voice's bus. */
	cutoff: number;
	q?: number;
	/** A second, decaying sine partial (bells, marimba): frequency ratio, level, decay. */
	partial?: { ratio: number; gain: number; decay: number };
	/** Echo send, 0..1 (dotted-8th delay). */
	echo?: number;
}

export type DrumSpec = Partial<Record<Drum, string>>;

export interface SectionSpec {
	chords: string;
	lead?: string;
	bass?: string;
	arp?: string;
	keys?: string;
	pad?: boolean;
	drums: DrumSpec;
}

export interface LayerSpec {
	drums?: DrumSpec;
	arp?: string;
}

export interface SongSpec {
	name: string;
	bpm: number;
	/** MIDI note of the tonic for lead offset 0. */
	root: number;
	/** 0..0.5: how late odd 16ths fall, as a fraction of a step. */
	swing: number;
	/** Octave placement of each voice relative to the root (semitones). */
	shift: Record<Exclude<Voice, "lead">, number>;
	inst: Record<Voice, InstSpec>;
	/** Drum kit colour: snare/hat filter tuning. */
	kit: "pop" | "brush" | "latin" | "tom";
	intro: SectionSpec;
	sections: Record<string, SectionSpec>;
	/** Section names, looped after the intro. */
	order: string[];
	layers?: Partial<Record<Exclude<Layer, "base">, LayerSpec>>;
	/** Loudness trim so the pieces match (linear, 1 = as written). */
	level?: number;
}

export interface NoteEvent {
	voice: Voice | Drum;
	/** Semitones from the song root (voice shift applied); unused for drums. */
	note: number;
	/** Length in steps. */
	len: number;
	vel: number;
	layer: Layer;
}

export interface Section {
	name: string;
	bars: number;
	/** Events starting on each step of the section. */
	steps: NoteEvent[][];
}

export interface Song {
	spec: SongSpec;
	intro: Section;
	sections: Section[];
}

const QUALITY: Record<string, number[]> = {
	maj: [0, 4, 7],
	min: [0, 3, 7],
	m: [0, 3, 7],
	"7": [0, 4, 7, 10],
	maj7: [0, 4, 7, 11],
	m7: [0, 3, 7, 10],
	sus: [0, 5, 7],
	add9: [0, 4, 7, 14],
	m9: [0, 3, 7, 10, 14],
	maj9: [0, 4, 7, 11, 14],
	"6": [0, 4, 7, 9],
};

/** Chord tones (semitones from the song root) of "offset:quality". */
export function parseChord(sym: string): number[] {
	const [off, q] = sym.split(":");
	const root = Number(off);
	const iv = QUALITY[q ?? ""];
	if (!iv || !Number.isInteger(root)) throw new Error(`bad chord "${sym}"`);
	return iv.map((i) => i + root);
}

/** Chord tone `i`, climbing octaves past the top. */
export function chordTone(tones: number[], i: number): number {
	const n = tones.length;
	return (tones[i % n] as number) + 12 * Math.floor(i / n);
}

/** Splits a pattern into bars of exactly 16 step tokens ("" for a held step). */
function bars(pat: string, what: string): string[][] {
	return pat.split("|").map((bar, b) => {
		const toks = bar.trim().split(/\s+/);
		const per = STEPS_PER_BAR / toks.length;
		if (!Number.isInteger(per) || per < 1)
			throw new Error(`${what}: bar ${b + 1} has ${toks.length} tokens`);
		const out: string[] = [];
		for (const t of toks) {
			out.push(t);
			for (let i = 1; i < per; i++) out.push("-");
		}
		return out;
	});
}

/** Turns token bars into notes: `pick` maps a token to (note, vel) or null. */
function notes(
	tokBars: string[][],
	nBars: number,
	repeat: boolean,
	what: string,
	pick: (tok: string, bar: number) => { note: number; vel: number }[] | null,
	push: (step: number, e: { note: number; vel: number; len: number }) => void,
) {
	if (!repeat && tokBars.length !== nBars)
		throw new Error(`${what}: ${tokBars.length} bars, chords have ${nBars}`);
	const total = nBars * STEPS_PER_BAR;
	const flat: string[] = [];
	for (let b = 0; b < nBars; b++)
		flat.push(...(tokBars[b % tokBars.length] as string[]));
	for (let s = 0; s < total; s++) {
		const tok = flat[s] as string;
		if (tok === "-" || tok === ".") continue;
		const bar = Math.floor(s / STEPS_PER_BAR);
		const got = pick(tok, bar);
		if (!got) throw new Error(`${what}: bad token "${tok}"`);
		let len = 1;
		while (s + len < total && flat[s + len] === "-") len++;
		for (const n of got) push(s, { ...n, len });
	}
}

const DRUM_VEL: Record<string, number> = { X: 1, x: 0.75, o: 0.4 };

function drums(
	spec: DrumSpec,
	nBars: number,
	layer: Layer,
	push: (step: number, e: NoteEvent) => void,
) {
	for (const [voice, pat] of Object.entries(spec) as [Drum, string][]) {
		if (pat.length % STEPS_PER_BAR !== 0)
			throw new Error(`${voice}: ${pat.length} steps`);
		for (let s = 0; s < nBars * STEPS_PER_BAR; s++) {
			const c = pat[s % pat.length] as string;
			if (c === ".") continue;
			const vel = DRUM_VEL[c];
			if (vel === undefined) throw new Error(`${voice}: bad step "${c}"`);
			push(s, { voice, note: 0, len: 1, vel, layer });
		}
	}
}

/** Bass tokens: interval above the chord root (lowercase "r" is a ghost root). */
const BASS: Record<string, (t: number[]) => number> = {
	r: () => 0,
	"3": (t) => (t[1] as number) - (t[0] as number),
	"5": (t) => (t[2] as number) - (t[0] as number),
	"7": (t) => (t[3] ?? (t[0] as number) + 10) - (t[0] as number),
	"8": () => 12,
};

function compileSection(
	name: string,
	sec: SectionSpec,
	song: SongSpec,
): Section {
	const chords = sec.chords.trim().split(/\s+/).map(parseChord);
	const nBars = chords.length;
	const steps: NoteEvent[][] = Array.from(
		{ length: nBars * STEPS_PER_BAR },
		() => [],
	);
	const add = (s: number, e: NoteEvent) => steps[s]?.push(e);
	const tones = (bar: number) => chords[bar] as number[];
	const sh = song.shift;

	if (sec.lead)
		notes(
			bars(sec.lead, `${name} lead`),
			nBars,
			false,
			`${name} lead`,
			(tok) => {
				const n = Number(tok);
				return Number.isInteger(n) ? [{ note: n, vel: 1 }] : null;
			},
			(s, e) => add(s, { voice: "lead", layer: "base", ...e }),
		);
	if (sec.bass)
		notes(
			bars(sec.bass, `${name} bass`),
			nBars,
			true,
			`${name} bass`,
			(tok, bar) => {
				const f = BASS[tok.toLowerCase()];
				if (!f) return null;
				const t = tones(bar);
				// Chord roots fold into -5..6 around the key so the bass stays low.
				const pc = (((t[0] as number) % 12) + 12) % 12;
				const root = pc > 6 ? pc - 12 : pc;
				return [{ note: root + f(t) + sh.bass, vel: tok === "r" ? 0.55 : 1 }];
			},
			(s, e) => add(s, { voice: "bass", layer: "base", ...e }),
		);
	const arp = (pat: string, layer: Layer, what: string) =>
		notes(
			bars(pat, what),
			nBars,
			true,
			what,
			(tok, bar) => {
				const i = Number(tok);
				if (!Number.isInteger(i) || i < 0) return null;
				return [{ note: chordTone(tones(bar), i) + sh.arp, vel: 1 }];
			},
			(s, e) => add(s, { voice: "arp", layer, ...e }),
		);
	if (sec.arp) arp(sec.arp, "base", `${name} arp`);
	if (sec.keys)
		notes(
			bars(sec.keys, `${name} keys`),
			nBars,
			true,
			`${name} keys`,
			(tok, bar) => {
				if (tok !== "x" && tok !== "X") return null;
				const vel = tok === "X" ? 1 : 0.7;
				return tones(bar).map((n) => ({ note: n + sh.keys, vel }));
			},
			(s, e) => add(s, { voice: "keys", layer: "base", ...e }),
		);
	if (sec.pad)
		for (let b = 0; b < nBars; b++)
			for (const n of tones(b))
				add(b * STEPS_PER_BAR, {
					voice: "pad",
					note: n + sh.pad,
					len: STEPS_PER_BAR,
					vel: 1,
					layer: "base",
				});
	drums(sec.drums, nBars, "base", add);
	for (const [layer, l] of Object.entries(song.layers ?? {}) as [
		Exclude<Layer, "base">,
		LayerSpec,
	][]) {
		if (l.drums) drums(l.drums, nBars, layer, add);
		if (l.arp) arp(l.arp, layer, `${name} ${layer} arp`);
	}
	return { name, bars: nBars, steps };
}

/** Compiles a song's patterns into step event lists; throws on a bad pattern. */
export function compileSong(spec: SongSpec): Song {
	for (const n of spec.order)
		if (!spec.sections[n]) throw new Error(`${spec.name}: no section ${n}`);
	return {
		spec,
		intro: compileSection("intro", spec.intro, spec),
		sections: spec.order.map((n) =>
			compileSection(n, spec.sections[n] as SectionSpec, spec),
		),
	};
}
