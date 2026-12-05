/**
 * Solo-mode server: runs one authoritative Room inside a Web Worker. The page
 * posts { type: "init", seed, karts, port } and then talks protocol bytes
 * over `port` (a MessageChannel end) via portConnection.
 *
 * The room is driven by a self-scheduling timer that wakes up when the next
 * tick is due, so the worker idles between ticks.
 */
import { portConnection } from "../net/connections.ts";
import { Room } from "./room.ts";

export interface WorkerInit {
	type: "init";
	seed: number;
	karts: number;
	/** Items on (default true). */
	items?: boolean;
	/** Track code to race instead of the seed's track. */
	code?: Uint8Array | null;
	port: MessagePort;
}

let room: Room | null = null;

function loop(): void {
	if (!room) return;
	room.advance(performance.now());
	setTimeout(loop, Math.max(1, room.msUntilNextTick()));
}

globalThis.addEventListener("message", (e: Event) => {
	const msg = (e as MessageEvent).data as WorkerInit | undefined;
	if (msg?.type !== "init" || room) return;
	room = new Room({
		seed: msg.seed,
		code: msg.code ?? null,
		karts: msg.karts,
		items: msg.items,
		restart: "anyone",
		pausable: true,
	});
	room.join(portConnection(msg.port));
	room.advance(performance.now());
	loop();
});
