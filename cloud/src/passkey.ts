/**
 * Passkeys (WebAuthn) via @simplewebauthn/server: secure a guest account
 * with a discoverable credential, then sign in with it on another device.
 *
 * Challenges are stateless: each one rides in a short-lived signed token the
 * client hands back with its response. The relying party is the page's own
 * host (localhost works), taken from an allowed Origin header.
 */

import type {
	AuthenticationResponseJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { Env } from "./env.ts";
import { b64url, CHALLENGE_TTL_MS, sign, unb64url, verify } from "./tokens.ts";

const RP_NAME = "slipstream";

function challengeToken(
	env: Env,
	challenge: string,
	account: string | null,
): Promise<string> {
	return sign(env, {
		k: "c",
		c: challenge,
		a: account,
		exp: Date.now() + CHALLENGE_TTL_MS,
	});
}

export async function registrationOptions(
	env: Env,
	origin: string,
	account: { id: string; name: string },
) {
	const existing = await env.DB.prepare(
		"SELECT id, transports FROM passkeys WHERE account_id = ?",
	)
		.bind(account.id)
		.all<{ id: string; transports: string | null }>();
	const options = await generateRegistrationOptions({
		rpName: RP_NAME,
		rpID: new URL(origin).hostname,
		userName: account.name,
		userDisplayName: account.name,
		userID: new TextEncoder().encode(account.id) as Uint8Array<ArrayBuffer>,
		attestationType: "none",
		excludeCredentials: existing.results.map((c) => ({
			id: c.id,
			transports: c.transports ? JSON.parse(c.transports) : undefined,
		})),
		authenticatorSelection: {
			residentKey: "required",
			userVerification: "preferred",
		},
	});
	return {
		options,
		challenge: await challengeToken(env, options.challenge, account.id),
	};
}

export async function verifyRegistration(
	env: Env,
	origin: string,
	account: string,
	challenge: string,
	response: RegistrationResponseJSON,
): Promise<boolean> {
	const c = await verify(env, challenge, "c");
	if (!c || c.a !== account) return false;
	const result = await verifyRegistrationResponse({
		response,
		expectedChallenge: c.c,
		expectedOrigin: origin,
		expectedRPID: new URL(origin).hostname,
		requireUserVerification: false,
	});
	if (!result.verified) return false;
	const cred = result.registrationInfo.credential;
	await env.DB.prepare(
		"INSERT INTO passkeys (id, account_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)",
	)
		.bind(
			cred.id,
			account,
			b64url(cred.publicKey),
			cred.counter,
			cred.transports ? JSON.stringify(cred.transports) : null,
			Date.now(),
		)
		.run();
	return true;
}

export async function authenticationOptions(env: Env, origin: string) {
	const options = await generateAuthenticationOptions({
		rpID: new URL(origin).hostname,
		userVerification: "preferred",
	});
	return {
		options,
		challenge: await challengeToken(env, options.challenge, null),
	};
}

/** The account the passkey belongs to, or null. */
export async function verifyAuthentication(
	env: Env,
	origin: string,
	challenge: string,
	response: AuthenticationResponseJSON,
): Promise<string | null> {
	const c = await verify(env, challenge, "c");
	if (!c || typeof response?.id !== "string") return null;
	const row = await env.DB.prepare(
		"SELECT account_id, public_key, counter, transports FROM passkeys WHERE id = ?",
	)
		.bind(response.id)
		.first<{
			account_id: string;
			public_key: string;
			counter: number;
			transports: string | null;
		}>();
	if (!row) return null;
	const result = await verifyAuthenticationResponse({
		response,
		expectedChallenge: c.c,
		expectedOrigin: origin,
		expectedRPID: new URL(origin).hostname,
		credential: {
			id: response.id,
			publicKey: unb64url(row.public_key) as Uint8Array<ArrayBuffer>,
			counter: row.counter,
			transports: row.transports ? JSON.parse(row.transports) : undefined,
		},
		requireUserVerification: false,
	});
	if (!result.verified) return null;
	await env.DB.prepare("UPDATE passkeys SET counter = ? WHERE id = ?")
		.bind(result.authenticationInfo.newCounter, response.id)
		.run();
	return row.account_id;
}
