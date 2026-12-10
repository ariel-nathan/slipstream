/**
 * Self-signed ECDSA P-256 certificate for local WebTransport, built with
 * WebCrypto and a tiny DER writer (no openssl needed). Valid 10 days (browsers
 * accept at most 14 for `serverCertificateHashes`); regenerated when missing
 * or about to expire. Stored in .certs/ (git-ignored).
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface DevCert {
	cert: string;
	key: string;
	/** SHA-256 of the DER certificate, for serverCertificateHashes. */
	hash: Uint8Array;
	notAfter: Date;
}

const VALID_DAYS = 10;
const RENEW_BEFORE_MS = 24 * 3600 * 1000;

export async function ensureDevCert(dir = ".certs"): Promise<DevCert> {
	const certPath = join(dir, "cert.pem");
	const keyPath = join(dir, "key.pem");
	const metaPath = join(dir, "cert.json");
	if (existsSync(certPath) && existsSync(keyPath) && existsSync(metaPath)) {
		const meta = (await Bun.file(metaPath).json()) as { notAfter: string };
		const notAfter = new Date(meta.notAfter);
		if (notAfter.getTime() - Date.now() > RENEW_BEFORE_MS) {
			const cert = await Bun.file(certPath).text();
			return {
				cert,
				key: await Bun.file(keyPath).text(),
				hash: await sha256(pemToDer(cert)),
				notAfter,
			};
		}
	}
	const made = await createSelfSignedCert();
	mkdirSync(dir, { recursive: true });
	await Bun.write(certPath, made.cert);
	await Bun.write(keyPath, made.key);
	await Bun.write(metaPath, JSON.stringify({ notAfter: made.notAfter }));
	return made;
}

/** A fresh self-signed certificate for CN=localhost. */
export async function createSelfSignedCert(): Promise<DevCert> {
	const keys = (await crypto.subtle.generateKey(
		{ name: "ECDSA", namedCurve: "P-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const spki = new Uint8Array(
		await crypto.subtle.exportKey("spki", keys.publicKey),
	);
	const pkcs8 = new Uint8Array(
		await crypto.subtle.exportKey("pkcs8", keys.privateKey),
	);

	const now = Date.now();
	const notBefore = new Date(now - 3600 * 1000);
	const notAfter = new Date(now + VALID_DAYS * 24 * 3600 * 1000);
	const serial = crypto.getRandomValues(new Uint8Array(16));
	serial[0] = (serial[0] ?? 0) & 0x7f; // positive
	const ecdsaWithSha256 = seq(oid([1, 2, 840, 10045, 4, 3, 2]));
	const name = seq(set(seq(oid([2, 5, 4, 3]), tlv(0x0c, utf8("localhost")))));
	const san = seq(
		oid([2, 5, 29, 17]),
		tlv(0x04, seq(tlv(0x82, utf8("localhost")), tlv(0x87, [127, 0, 0, 1]))),
	);
	const tbs = seq(
		tlv(0xa0, int([2])), // v3
		int(serial),
		ecdsaWithSha256,
		name,
		seq(utcTime(notBefore), utcTime(notAfter)),
		name,
		spki,
		tlv(0xa3, seq(san)),
	);
	const sig = new Uint8Array(
		await crypto.subtle.sign(
			{ name: "ECDSA", hash: "SHA-256" },
			keys.privateKey,
			tbs as Uint8Array<ArrayBuffer>,
		),
	);
	// WebCrypto gives r||s; X.509 wants SEQUENCE { INTEGER r, INTEGER s }.
	const derSig = seq(int(sig.subarray(0, 32)), int(sig.subarray(32)));
	const cert = seq(tbs, ecdsaWithSha256, tlv(0x03, concat([[0], derSig])));
	return {
		cert: pem("CERTIFICATE", cert),
		key: pem("PRIVATE KEY", pkcs8),
		hash: await sha256(cert),
		notAfter,
	};
}

// ------------------------------------------------------------ DER helpers

type Bytes = Uint8Array | number[];

function concat(parts: Bytes[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}

function tlv(tag: number, ...content: Bytes[]): Uint8Array {
	const body = concat(content);
	const n = body.length;
	const len: number[] = [];
	if (n < 0x80) len.push(n);
	else {
		const bytes: number[] = [];
		for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
		len.push(0x80 | bytes.length, ...bytes);
	}
	return concat([[tag], len, body]);
}

const seq = (...c: Bytes[]) => tlv(0x30, ...c);
const set = (...c: Bytes[]) => tlv(0x31, ...c);
const utf8 = (s: string) => new TextEncoder().encode(s);

function int(bytes: Bytes): Uint8Array {
	let b = Array.from(bytes);
	while (b.length > 1 && b[0] === 0 && ((b[1] ?? 0) & 0x80) === 0)
		b = b.slice(1);
	if (((b[0] ?? 0) & 0x80) !== 0) b.unshift(0);
	return tlv(0x02, b);
}

function oid(parts: number[]): Uint8Array {
	const [a = 0, b = 0, ...rest] = parts;
	const out = [a * 40 + b];
	for (const p of rest) {
		const enc: number[] = [p & 0x7f];
		for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128))
			enc.unshift((v & 0x7f) | 0x80);
		out.push(...enc);
	}
	return tlv(0x06, out);
}

function utcTime(d: Date): Uint8Array {
	const p = (n: number) => String(n).padStart(2, "0");
	const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
	return tlv(0x17, utf8(s));
}

function pem(label: string, der: Uint8Array): string {
	const b64 = Buffer.from(der).toString("base64");
	const lines = b64.match(/.{1,64}/g) ?? [];
	return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function pemToDer(text: string): Uint8Array {
	return new Uint8Array(
		Buffer.from(text.replace(/-----[^-]+-----|\s/g, ""), "base64"),
	);
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(
		await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>),
	);
}
