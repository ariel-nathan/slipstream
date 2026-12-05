/**
 * Best-lap ghosts per track seed, in localStorage. A few hundred KB at most:
 * the least recently raced seeds are dropped first.
 */
import { decodeGhost, encodeGhost, type GhostLap } from "./codec.ts";

const KEY = "slipstream.ghosts.v1";
/** Total base64 characters kept across seeds (~20 tracks). */
const BUDGET = 256 * 1024;

interface Entry {
	/** Last raced (ms since epoch). */
	used: number;
	data: string;
}
type Store = Record<string, Entry>;

function read(): Store {
	try {
		const raw = localStorage.getItem(KEY);
		const p: unknown = raw ? JSON.parse(raw) : null;
		return p && typeof p === "object" ? (p as Store) : {};
	} catch {
		return {};
	}
}

/** Writes the store, dropping least recently used seeds (never `keep`) to fit. */
function write(store: Store, keep: string): void {
	const keys = Object.keys(store).sort(
		(a, b) => (store[a]?.used ?? 0) - (store[b]?.used ?? 0),
	);
	let size = 0;
	for (const k of keys) size += store[k]?.data.length ?? 0;
	for (;;) {
		while (size > BUDGET) {
			const k = keys.find((x) => x !== keep && store[x]);
			if (!k) break;
			size -= store[k]?.data.length ?? 0;
			delete store[k];
		}
		try {
			localStorage.setItem(KEY, JSON.stringify(store));
			return;
		} catch {
			// Quota: drop the oldest other seed and retry; give up when none left.
			const k = keys.find((x) => x !== keep && store[x]);
			if (!k) return;
			size -= store[k]?.data.length ?? 0;
			delete store[k];
		}
	}
}

/** The saved ghost for `seed`, if it was driven on a track of this length. */
export function loadGhost(seed: number, length: number): GhostLap | null {
	const store = read();
	const k = String(seed);
	const e = store[k];
	if (!e || typeof e.data !== "string") return null;
	const lap = decodeGhost(e.data);
	if (!lap || Math.abs(lap.length - length) > 0.05) return null;
	e.used = Date.now();
	write(store, k);
	return lap;
}

export function saveGhost(seed: number, lap: GhostLap): void {
	const store = read();
	const k = String(seed);
	store[k] = { used: Date.now(), data: encodeGhost(lap) };
	write(store, k);
}
