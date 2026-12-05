/**
 * Server-side WebTransport (HTTP/3) via @fails-components/webtransport, an
 * optional dependency with a prebuilt libquiche N-API addon that works under
 * Bun (verified on Windows x64). Loaded dynamically: if it is missing or fails
 * to load, the server keeps running WebSocket-only.
 *
 * Sessions open at /wt. The client's first bidirectional stream carries
 * length-prefixed frames, the first being a TransportHello naming the room.
 * Unreliable messages go out as datagrams unless they exceed one datagram.
 */
import { FrameReader, frame, type TransportHello } from "../net/framing.ts";
import type { Connection } from "../net/transport.ts";

/** The subset of the package's API we use (its typings are loose). */
interface WtStream {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
}
interface WtSession {
	ready: Promise<void>;
	closed: Promise<unknown>;
	close(info?: unknown): void;
	datagrams: {
		readable: ReadableStream<Uint8Array>;
		writable: WritableStream<Uint8Array>;
		createWritable?: () => WritableStream<Uint8Array>;
	};
	incomingBidirectionalStreams: ReadableStream<WtStream>;
}
interface Http3ServerLike {
	startServer(): void;
	stopServer(): void;
	ready: Promise<void>;
	sessionStream(path: string): ReadableStream<WtSession>;
}
interface WtModule {
	Http3Server: new (opts: {
		port: number;
		host: string;
		secret: string;
		cert: string;
		privKey: string;
	}) => Http3ServerLike;
	quicheLoaded: Promise<unknown>;
}

const MAX_DATAGRAM = 1100;
export const WEBTRANSPORT_PATH = "/wt";

export interface WebTransportServer {
	stop(): void;
}

export async function startWebTransport(opts: {
	port: number;
	host: string;
	cert: string;
	key: string;
	onSession: (hello: TransportHello, conn: Connection) => void;
}): Promise<WebTransportServer> {
	const specifier = "@fails-components/webtransport";
	const mod = (await import(specifier)) as WtModule;
	await mod.quicheLoaded;
	const server = new mod.Http3Server({
		port: opts.port,
		host: opts.host,
		secret: crypto.randomUUID(),
		cert: opts.cert,
		privKey: opts.key,
	});
	server.startServer();
	await server.ready;
	const sessions = server.sessionStream(WEBTRANSPORT_PATH).getReader();
	(async () => {
		for (;;) {
			const { value: session, done } = await sessions.read();
			if (done) break;
			acceptSession(session, opts.onSession).catch(() => {
				try {
					session.close();
				} catch {}
			});
		}
	})().catch((e) => console.error("webtransport accept loop:", e));
	return {
		stop() {
			try {
				server.stopServer();
			} catch {}
		},
	};
}

async function acceptSession(
	session: WtSession,
	onSession: (hello: TransportHello, conn: Connection) => void,
): Promise<void> {
	await session.ready;
	const streams = session.incomingBidirectionalStreams.getReader();
	const { value: stream } = await streams.read();
	streams.releaseLock();
	if (!stream) throw new Error("no stream");
	const reader = stream.readable.getReader();
	const writer = stream.writable.getWriter();
	const dgramWriter = (
		session.datagrams.createWritable?.() ?? session.datagrams.writable
	).getWriter();
	const frames = new FrameReader(1 << 16);

	let handler: (data: Uint8Array, reliable: boolean) => void = () => {};
	let onClose = () => {};
	let closed = false;
	const fireClose = () => {
		if (closed) return;
		closed = true;
		onClose();
	};
	const ignore = () => {};

	// Wait for the hello before handing the connection to a room.
	let hello: TransportHello | null = null;
	const pending: Uint8Array[] = [];
	while (!hello) {
		const { value, done } = await reader.read();
		if (done) throw new Error("closed before hello");
		for (const f of frames.push(value)) {
			if (!hello) hello = JSON.parse(new TextDecoder().decode(f));
			else pending.push(f);
		}
	}

	const conn: Connection = {
		send(data, reliable) {
			if (closed) return;
			if (reliable || data.length > MAX_DATAGRAM)
				writer.write(frame(data)).catch(ignore);
			else dgramWriter.write(data).catch(ignore);
		},
		onMessage(fn) {
			handler = fn;
		},
		onClose(fn) {
			onClose = fn;
		},
		close() {
			try {
				session.close();
			} catch {}
			fireClose();
		},
	};
	onSession(hello, conn);
	for (const f of pending) handler(f, true);

	(async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			for (const f of frames.push(value)) handler(f, true);
		}
	})()
		.catch(ignore)
		.finally(fireClose);
	(async () => {
		const dr = session.datagrams.readable.getReader();
		for (;;) {
			const { value, done } = await dr.read();
			if (done) break;
			handler(value, false);
		}
	})().catch(ignore);
	session.closed.catch(ignore).finally(fireClose);
}
