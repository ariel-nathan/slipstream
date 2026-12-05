/**
 * Solo-mode server: runs one authoritative Room inside a Web Worker. The page
 * posts { type: "init", seed, karts, port } and then talks protocol bytes
 * over `port` (a MessageChannel end) via portConnection.
 *
 * The room is driven by a self-scheduling timer that wakes up when the next
 * tick is due, so the worker idles between ticks.
 *
 * The same bundle also answers { type: "medals", seed } (Daily Time Attack
 * staff times: a few headless bot runs) with { type: "medals", seed, medals,
 * version }, so that work stays off the page's thread, and { type:
 * "laptime", code } (the track editor's lap estimate) with { type:
 * "laptime", ticks }: a lone bot's flying lap (-1 if it never got round).
 */
import { portConnection } from "../net/connections.ts";
import { medalTimes, simVersion } from "../net/time-attack.ts";
import { botLapTicks, generateTrack, type RaceRules } from "../sim/index.ts";
import { Room } from "./room.ts";

export interface WorkerInit {
	type: "init";
	seed: number;
	karts: number;
	/** Items on (default true). */
	items?: boolean;
	/** Track code to race instead of the seed's track. */
	code?: Uint8Array | null;
	/** Race rules (default: none). */
	rules?: RaceRules;
	port: MessagePort;
}

export interface MedalsRequest {
	type: "medals";
	seed: number;
}

export interface LapTimeRequest {
	type: "laptime";
	code: Uint8Array;
}

let room: Room | null = null;

function loop(): void {
	if (!room) return;
	room.advance(performance.now());
	setTimeout(loop, Math.max(1, room.msUntilNextTick()));
}

globalThis.addEventListener("message", (e: Event) => {
	const msg = (e as MessageEvent).data as
		| WorkerInit
		| MedalsRequest
		| LapTimeRequest
		| undefined;
	if (msg?.type === "medals") {
		const seed = msg.seed >>> 0;
		postMessage({
			type: "medals",
			seed,
			medals: medalTimes(generateTrack(seed)),
			version: simVersion(),
		});
		return;
	}
	if (msg?.type === "laptime") {
		const reply = { type: "laptime", ticks: botLapTicks(msg.code) };
		(globalThis as unknown as { postMessage(m: unknown): void }).postMessage(
			reply,
		);
		return;
	}
	if (msg?.type !== "init" || room) return;
	room = new Room({
		seed: msg.seed,
		code: msg.code ?? null,
		karts: msg.karts,
		items: msg.items,
		rules: msg.rules,
		restart: "anyone",
		pausable: true,
	});
	room.join(portConnection(msg.port));
	room.advance(performance.now());
	loop();
});
