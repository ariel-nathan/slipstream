/**
 * WebAuthn in the page: turn the server's JSON options into
 * navigator.credentials calls and the credential back into JSON (the shapes
 * @simplewebauthn/server expects). Works on http://localhost.
 */
import type { Cloud } from "./api.ts";

function toBytes(b64url: string): ArrayBuffer {
	const bin = atob(b64url.replace(/-/g, "+").replace(/_/g, "/"));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out.buffer;
}

function toB64url(buf: ArrayBuffer | ArrayBufferView): string {
	const bytes =
		buf instanceof ArrayBuffer
			? new Uint8Array(buf)
			: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function passkeysSupported(): boolean {
	return typeof PublicKeyCredential !== "undefined" && !!navigator.credentials;
}

/** Add a passkey to the signed-in account. */
export async function securePasskey(cloud: Cloud): Promise<void> {
	const { options: o, challenge } = await cloud.passkeyRegisterOptions();
	const cred = (await navigator.credentials.create({
		publicKey: {
			rp: o.rp,
			pubKeyCredParams: o.pubKeyCredParams,
			timeout: o.timeout,
			attestation: o.attestation as AttestationConveyancePreference,
			authenticatorSelection: o.authenticatorSelection,
			challenge: toBytes(o.challenge),
			user: { ...o.user, id: toBytes(o.user.id) },
			excludeCredentials: o.excludeCredentials?.map((c) => ({
				type: "public-key" as const,
				id: toBytes(c.id),
				transports: c.transports as AuthenticatorTransport[] | undefined,
			})),
		},
	})) as PublicKeyCredential | null;
	if (!cred) throw new Error("cancelled");
	const r = cred.response as AuthenticatorAttestationResponse;
	await cloud.passkeyRegister(challenge, {
		id: cred.id,
		rawId: toB64url(cred.rawId),
		type: cred.type,
		clientExtensionResults: cred.getClientExtensionResults(),
		authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
		response: {
			clientDataJSON: toB64url(r.clientDataJSON),
			attestationObject: toB64url(r.attestationObject),
			transports: r.getTransports?.() ?? [],
		},
	});
}

/** Sign this device in with a passkey (e.g. one made on another device). */
export async function signInPasskey(cloud: Cloud): Promise<void> {
	const { options: o, challenge } = await cloud.passkeyLoginOptions();
	const cred = (await navigator.credentials.get({
		publicKey: {
			rpId: o.rpId,
			timeout: o.timeout,
			userVerification: o.userVerification as UserVerificationRequirement,
			challenge: toBytes(o.challenge),
			allowCredentials: o.allowCredentials?.map((c) => ({
				type: "public-key" as const,
				id: toBytes(c.id),
				transports: c.transports as AuthenticatorTransport[] | undefined,
			})),
		},
	})) as PublicKeyCredential | null;
	if (!cred) throw new Error("cancelled");
	const r = cred.response as AuthenticatorAssertionResponse;
	await cloud.passkeyLogin(challenge, {
		id: cred.id,
		rawId: toB64url(cred.rawId),
		type: cred.type,
		clientExtensionResults: cred.getClientExtensionResults(),
		authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
		response: {
			clientDataJSON: toB64url(r.clientDataJSON),
			authenticatorData: toB64url(r.authenticatorData),
			signature: toB64url(r.signature),
			userHandle: r.userHandle ? toB64url(r.userHandle) : undefined,
		},
	});
}
