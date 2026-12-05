// The page's cloud client: a passkey-only device whose session ended stays
// on its account (signed out) instead of silently becoming a new guest.
import { expect, test } from "bun:test";
import { Cloud, CloudError, SIGNED_OUT } from "../src/client/cloud/api.ts";

test("a passkey-only device with an expired session is signed out, not replaced by a guest", async () => {
	const store = new Map<string, string>();
	const g = globalThis as Record<string, unknown>;
	const saved = { location: g.location, localStorage: g.localStorage };
	g.location = { hostname: "localhost", search: "" };
	g.localStorage = {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => store.set(k, v),
		removeItem: (k: string) => store.delete(k),
	};
	const calls: string[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (u: URL | string) => {
		calls.push(new URL(String(u)).pathname);
		return Response.json({ error: "nope" }, { status: 401 });
	}) as unknown as typeof fetch;
	try {
		const base = "http://127.0.0.1:1";
		const key = `slipstream.account@${base}`;
		const exp = Math.floor(Date.now() / 1000) - 60;
		const token = `${btoa(JSON.stringify({ exp }))}.sig`;
		const stored = JSON.stringify({ id: "acct", token });
		store.set(key, stored);
		const cloud = new Cloud(base);
		const err = await cloud.ensure().catch((e: unknown) => e);
		expect(err instanceof CloudError && err.status).toBe(SIGNED_OUT);
		expect(cloud.signedOut).toBe(true);
		expect(calls).not.toContain("/api/guest");
		expect(store.get(key)).toBe(stored);
	} finally {
		globalThis.fetch = realFetch;
		Object.assign(g, saved);
	}
});
