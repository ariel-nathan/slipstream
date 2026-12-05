/**
 * Deterministic, original driver names from (seed, kart id).
 * Two short invented words built from syllable tables, e.g. "Tavi Quell".
 */

const ONSET = [
	"b",
	"br",
	"d",
	"f",
	"fl",
	"g",
	"j",
	"k",
	"kr",
	"l",
	"m",
	"n",
	"p",
	"pr",
	"r",
	"s",
	"sk",
	"st",
	"t",
	"tr",
	"v",
	"w",
	"z",
	"zh",
	"",
];
const VOWEL = ["a", "e", "i", "o", "u", "a", "o", "ae", "io", "y"];
const CODA = ["", "", "", "n", "x", "r", "l", "k", "s", "m", "sh", "nd", "tt"];
const FIRST_END = ["", "", "o", "i", "a", "y", "ie", "u"];
const LAST_END = [
	"ell",
	"ar",
	"ix",
	"ova",
	"ane",
	"ito",
	"ek",
	"ora",
	"und",
	"ash",
	"ley",
	"oon",
	"ari",
	"ent",
];

function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function pick<T>(r: () => number, list: readonly T[]): T {
	return list[Math.floor(r() * list.length)] as T;
}

function cap(s: string): string {
	return s.charAt(0).toUpperCase() + s.slice(1);
}

function word(r: () => number, ends: readonly string[], syllables: number) {
	let w = "";
	for (let i = 0; i < syllables; i++) {
		w += pick(r, ONSET) + pick(r, VOWEL);
		if (i === syllables - 1 || r() < 0.3) w += pick(r, CODA);
	}
	w += pick(r, ends);
	// Avoid awkward triple letters and over-long words.
	w = w.replace(/(.)\1\1+/g, "$1$1").replace(/([aeiouy]{2})[aeiouy]+/g, "$1");
	return cap(w.length > 8 ? w.slice(0, 8) : w);
}

export function driverName(seed: number, id: number): string {
	const r = rng(Math.imul(seed ^ 0x9e3779b9, 31) + id * 0x85ebca6b);
	const first = word(r, FIRST_END, r() < 0.6 ? 1 : 2);
	const last = word(r, LAST_END, 1);
	return `${first} ${last}`;
}

/** Names for every kart in a race; duplicates are re-rolled deterministically. */
export function driverNames(
	seed: number,
	count: number,
	localKart: number,
	playerName: string,
): string[] {
	const out: string[] = [];
	const used = new Set<string>([playerName]);
	for (let i = 0; i < count; i++) {
		if (i === localKart) {
			out.push(playerName);
			continue;
		}
		let n = driverName(seed, i);
		for (let k = 1; used.has(n) && k < 8; k++)
			n = driverName(seed + k * 7919, i);
		used.add(n);
		out.push(n);
	}
	return out;
}
