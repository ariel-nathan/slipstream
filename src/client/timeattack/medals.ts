/**
 * Staff medal times for a track, computed on this device (no server): the
 * solo worker bundle runs the bots headless (src/server/worker.ts, message
 * "medals"); if no worker can start, the page does it on its own thread
 * (~50 ms). Also yields simVersion(), which takes as long the first time.
 */
import {
	type MedalTimes,
	medalTimes,
	simVersion,
} from "../../net/time-attack.ts";
import { generateTrack } from "../../sim/index.ts";

export interface MedalInfo {
	seed: number;
	medals: MedalTimes;
	/** simVersion() (the board key's version part). */
	version: string;
}

const cache = new Map<number, Promise<MedalInfo>>();
const TIMEOUT_MS = 8000;

function inPage(seed: number): MedalInfo {
	return {
		seed,
		medals: medalTimes(generateTrack(seed)),
		version: simVersion(),
	};
}

async function inWorker(seed: number): Promise<MedalInfo> {
	const { workerUrl } = await import("../../net/session.ts");
	const worker = new Worker(workerUrl(), { type: "module", name: "medals" });
	try {
		return await new Promise<MedalInfo>((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error("timed out")),
				TIMEOUT_MS,
			);
			worker.addEventListener("message", (e: MessageEvent) => {
				const m = e.data as Partial<MedalInfo> & { type?: string };
				if (m?.type !== "medals" || m.seed !== seed || !m.medals || !m.version)
					return;
				clearTimeout(timer);
				resolve({ seed, medals: m.medals, version: m.version });
			});
			worker.addEventListener("error", (e) => {
				e.preventDefault();
				clearTimeout(timer);
				reject(new Error(e.message || "worker failed"));
			});
			worker.postMessage({ type: "medals", seed });
		});
	} finally {
		worker.terminate();
	}
}

/** Medal times and sim version for `seed` (cached for the page's life). */
export function loadMedals(seed: number): Promise<MedalInfo> {
	let p = cache.get(seed);
	if (!p) {
		p =
			typeof Worker === "undefined"
				? Promise.resolve(inPage(seed))
				: inWorker(seed).catch((e) => {
						console.warn("slipstream: medal worker unavailable", e);
						return inPage(seed);
					});
		cache.set(seed, p);
	}
	return p;
}
