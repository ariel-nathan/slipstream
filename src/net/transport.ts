/**
 * Transport-agnostic connection. Implementations: in-tab MessageChannel
 * (solo, server in a Web Worker), WebSocket, WebTransport.
 * `reliable: false` = may drop/reorder (WebTransport datagram); others ordered+reliable.
 */
export interface Connection {
	send(data: Uint8Array, reliable: boolean): void;
	onMessage(handler: (data: Uint8Array, reliable: boolean) => void): void;
	onClose(handler: () => void): void;
	close(): void;
}
