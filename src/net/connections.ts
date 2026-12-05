/**
 * Connection implementations that need no server: a MessagePort (solo, the
 * Room runs in a Web Worker), an in-thread pipe (fallback), and a WebSocket
 * client. All of them are ordered and reliable, so `reliable` is ignored.
 */
import type { Connection } from "./transport.ts";

type Handler = (data: Uint8Array, reliable: boolean) => void;

/** Connection over a MessagePort (or a Worker / worker global scope). */
export function portConnection(port: {
	postMessage(data: unknown): void;
	addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
	close?(): void;
	start?(): void;
}): Connection {
	let onMessage: Handler = () => {};
	let onClose = () => {};
	let open = true;
	port.addEventListener("message", (e: MessageEvent) => {
		if (open && e.data instanceof Uint8Array) onMessage(e.data, true);
	});
	port.start?.();
	return {
		send(data) {
			if (open) port.postMessage(data);
		},
		onMessage(fn) {
			onMessage = fn;
		},
		onClose(fn) {
			onClose = fn;
		},
		close() {
			if (!open) return;
			open = false;
			port.close?.();
			onClose();
		},
	};
}

/** Two linked in-memory connections; delivery is async (microtask) and lossless. */
export function createPipe(): [Connection, Connection] {
	const make = () => ({
		handler: (() => {}) as Handler,
		closeHandler: () => {},
		open: true,
	});
	const a = make();
	const b = make();
	const end = (self: typeof a, other: typeof a): Connection => ({
		send(data) {
			if (!self.open || !other.open) return;
			const copy = data.slice();
			queueMicrotask(() => {
				if (other.open) other.handler(copy, true);
			});
		},
		onMessage(fn) {
			self.handler = fn;
		},
		onClose(fn) {
			self.closeHandler = fn;
		},
		close() {
			for (const s of [self, other]) {
				if (!s.open) continue;
				s.open = false;
				s.closeHandler();
			}
		},
	});
	return [end(a, b), end(b, a)];
}

/** Client-side WebSocket connection; sends are queued until the socket opens. */
export function webSocketConnection(url: string): Connection {
	const ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	const queue: Uint8Array[] = [];
	let onMessage: Handler = () => {};
	let onClose = () => {};
	let closed = false;
	ws.addEventListener("open", () => {
		for (const d of queue) ws.send(d as Uint8Array<ArrayBuffer>);
		queue.length = 0;
	});
	ws.addEventListener("message", (e) => {
		if (e.data instanceof ArrayBuffer) onMessage(new Uint8Array(e.data), true);
	});
	const fireClose = () => {
		if (closed) return;
		closed = true;
		onClose();
	};
	ws.addEventListener("close", fireClose);
	ws.addEventListener("error", fireClose);
	return {
		send(data) {
			if (closed) return;
			if (ws.readyState === WebSocket.OPEN)
				ws.send(data as Uint8Array<ArrayBuffer>);
			else if (ws.readyState === WebSocket.CONNECTING) queue.push(data);
		},
		onMessage(fn) {
			onMessage = fn;
		},
		onClose(fn) {
			onClose = fn;
		},
		close() {
			ws.close();
			fireClose();
		},
	};
}
