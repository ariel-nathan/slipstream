/** Length-prefixed (u32 LE) message framing for byte streams (WebTransport). */

export function frame(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(4 + data.length);
	new DataView(out.buffer).setUint32(0, data.length, true);
	out.set(data, 4);
	return out;
}

/** Reassembles frames from arbitrary stream chunks. */
export class FrameReader {
	private buf: Uint8Array = new Uint8Array(0);

	constructor(private readonly maxFrame = 1 << 20) {}

	/** Feed a chunk; returns every frame it completed. Throws on oversized frames. */
	push(chunk: Uint8Array): Uint8Array[] {
		if (this.buf.length === 0) this.buf = chunk;
		else {
			const next = new Uint8Array(this.buf.length + chunk.length);
			next.set(this.buf);
			next.set(chunk, this.buf.length);
			this.buf = next;
		}
		const frames: Uint8Array[] = [];
		while (this.buf.length >= 4) {
			const view = new DataView(
				this.buf.buffer,
				this.buf.byteOffset,
				this.buf.byteLength,
			);
			const len = view.getUint32(0, true);
			if (len > this.maxFrame) throw new Error("frame too large");
			if (this.buf.length < 4 + len) break;
			frames.push(this.buf.slice(4, 4 + len));
			this.buf = this.buf.subarray(4 + len);
		}
		return frames;
	}
}

/** First frame on the reliable stream: which room to join. */
export interface TransportHello {
	room: string;
	seed: number;
	karts?: number;
	/** Items on for a new room (default true). */
	items?: boolean;
	/** Track code (base64url) for a new room, raced instead of the seed if valid. */
	track?: string;
}
