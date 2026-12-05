/**
 * Your best Daily Time Attack run per board, on this device (localStorage):
 * works offline and as a guest, and is the "your best" ghost. A few KB per
 * day; only the most recent boards are kept.
 */
const KEY = "slipstream.timeattack.v1";
const KEEP = 8;

export interface LocalBest {
	/** Race time in ticks. */
	ticks: number;
	finishTick: number;
	/** packRun() output, base64. */
	inputs: string;
	/** Unix ms it was set. */
	at: number;
	/** Accounts whose online board took it (empty: offline, or not sent yet). */
	sentBy?: string[];
}

type Store = Record<string, LocalBest>;

function read(): Store {
	try {
		const p: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
		return p && typeof p === "object" ? (p as Store) : {};
	} catch {
		return {};
	}
}

export function loadBest(board: string): LocalBest | null {
	const e = read()[board];
	return e && typeof e.inputs === "string" && typeof e.ticks === "number"
		? e
		: null;
}

export function saveBest(board: string, best: LocalBest): void {
	const store = read();
	store[board] = best;
	const keys = Object.keys(store).sort(
		(a, b) => (store[b]?.at ?? 0) - (store[a]?.at ?? 0),
	);
	for (const k of keys.slice(KEEP)) delete store[k];
	try {
		localStorage.setItem(KEY, JSON.stringify(store));
	} catch {}
}
