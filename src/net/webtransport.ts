/**
 * Client-side WebTransport Connection: unreliable messages go out as
 * datagrams (falling back to the stream when larger than a datagram), reliable
 * ones as length-prefixed frames on one bidirectional stream. The first frame
 * is a TransportHello naming the room.
 */
import { FrameReader, frame, type TransportHello } from "./framing.ts";
import type { Connection } from "./transport.ts";

type Handler = (data: Uint8Array, reliable: boolean) => void;

export function webTransportSupported(): boolean {
	return typeof WebTransport !== "undefined";
}

export async function webTransportConnection(
	url: string,
	hello: TransportHello,
	certHash: Uint8Array | null,
	timeoutMs = 3000,
): Promise<Connection> {
	const wt = new WebTransport(
		url,
		certHash
			? {
					serverCertificateHashes: [
						{
							algorithm: "sha-256",
							value: certHash as Uint8Array<ArrayBuffer>,
						},
					],
				}
			: undefined,
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			wt.ready,
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("WebTransport timed out")),
					timeoutMs,
				);
			}),
		]);
	} catch (e) {
		wt.close();
		throw e;
	} finally {
		clearTimeout(timer);
	}

	const stream = await wt.createBidirectionalStream();
	const streamWriter = stream.writable.getWriter();
	const dgrams = wt.datagrams as WebTransportDatagramDuplexStream & {
		createWritable?: () => WritableStream<Uint8Array>;
	};
	const dgramWriter = (
		dgrams.createWritable?.() ?? dgrams.writable
	).getWriter() as WritableStreamDefaultWriter<Uint8Array>;
	const maxDatagram = Math.min(dgrams.maxDatagramSize || 1100, 1100);

	let handler: Handler | null = null;
	const early: [Uint8Array, boolean][] = [];
	const deliver = (data: Uint8Array, reliable: boolean) => {
		if (handler) handler(data, reliable);
		else early.push([data, reliable]);
	};
	let onClose = () => {};
	let closed = false;
	const fireClose = () => {
		if (closed) return;
		closed = true;
		onClose();
	};
	const ignore = () => {};

	streamWriter
		.write(frame(new TextEncoder().encode(JSON.stringify(hello))))
		.catch(ignore);

	(async () => {
		const reader = stream.readable.getReader();
		const frames = new FrameReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			for (const f of frames.push(value)) deliver(f, true);
		}
	})()
		.catch(ignore)
		.finally(fireClose);
	(async () => {
		const reader = wt.datagrams.readable.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			deliver(value as Uint8Array, false);
		}
	})().catch(ignore);
	wt.closed.catch(ignore).finally(fireClose);

	return {
		send(data, reliable) {
			if (closed) return;
			if (reliable || data.length > maxDatagram)
				streamWriter.write(frame(data)).catch(ignore);
			else dgramWriter.write(data).catch(ignore);
		},
		onMessage(fn) {
			handler = fn;
			for (const [d, r] of early.splice(0)) fn(d, r);
		},
		onClose(fn) {
			onClose = fn;
		},
		close() {
			try {
				wt.close();
			} catch {}
			fireClose();
		},
	};
}
