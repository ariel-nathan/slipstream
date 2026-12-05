/** The player's kart looks, persisted locally (accounts may store them later). */
import {
	cleanLooks,
	DEFAULT_LOOKS,
	LOOKS_KEYS,
	LOOKS_RANGES,
	type Looks,
} from "../net/looks.ts";

const KEY = "slipstream.looks.v1";

export function loadLooks(): Looks {
	try {
		const raw = localStorage.getItem(KEY);
		if (raw) return cleanLooks(JSON.parse(raw)) ?? { ...DEFAULT_LOOKS };
	} catch {}
	return { ...DEFAULT_LOOKS };
}

export function saveLooks(l: Looks): void {
	try {
		localStorage.setItem(KEY, JSON.stringify(l));
	} catch {}
}

/** A random kart (accent always differs from the paint). */
export function randomLooks(): Looks {
	const pick = (n: number) => Math.floor(Math.random() * n);
	const l = { ...DEFAULT_LOOKS };
	for (const k of LOOKS_KEYS) l[k] = pick(LOOKS_RANGES[k]);
	while (l.accent === l.paint) l.accent = pick(LOOKS_RANGES.accent);
	if (Math.random() < 0.5) l.helmetPaint = l.paint;
	l.number = 1 + pick(99);
	return l;
}
