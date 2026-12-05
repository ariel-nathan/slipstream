/**
 * The page's side of the cloud (cloud/, a Cloudflare Worker): where it is,
 * the guest-first account and its session, and the API calls.
 *
 * Cloud mode is on when a cloud URL is configured: BUN_PUBLIC_SLIPSTREAM_CLOUD
 * (set by `bun run dev:cloud`; a production build bakes SLIPSTREAM_CLOUD in),
 * or `?cloud=host:port` on a page served from a development host (localhost,
 * 127.0.0.1, [::1], *.localhost) only: on a real site a crafted link must
 * not be able to point the page, and the account it holds, at another
 * server. Without one the page behaves exactly as before: private rooms on
 * the Bun room server, no accounts.
 *
 * The account is created silently on first use. Its id and secret stay in
 * localStorage under the cloud's origin, so credentials made for one server
 * are never sent to another. The secret signs this device in again and is
 * single-use: each sign-in with it returns its replacement (and signs out
 * every other session). `?account=2` uses a second slot, so two tabs can be
 * two players while testing. A device signed in with a passkey only has no
 * secret: when its session ends it is signed out (Cloud.signedOut) until the
 * passkey signs it in again, rather than silently becoming a new guest.
 */
import type {
	GuestResponse,
	PasskeyOptions,
	Profile,
	PublicRoom,
	QueueMessage,
	SessionResponse,
	TicketResponse,
} from "../../net/cloud-api.ts";

/** The page is served from a developer's machine. */
function devHost(): boolean {
	const h = location.hostname.toLowerCase();
	return (
		h === "localhost" ||
		h === "127.0.0.1" ||
		h === "[::1]" ||
		h === "::1" ||
		h.endsWith(".localhost")
	);
}

function normalise(raw: string): string | null {
	if (!raw || raw === "0") return null;
	return (/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`).replace(
		/\/+$/,
		"",
	);
}

/** The cloud URL baked into the bundle, or null. */
function bakedCloud(): string | null {
	try {
		// Inlined at bundle time (bunfig.toml / scripts/build.ts).
		return normalise(process.env.BUN_PUBLIC_SLIPSTREAM_CLOUD ?? "");
	} catch {
		return null;
	}
}

/** The configured cloud base URL (http(s)://host:port), or null. */
export function cloudUrl(): string | null {
	const q = devHost()
		? new URLSearchParams(location.search).get("cloud")?.trim()
		: "";
	return q ? normalise(q) : bakedCloud();
}

interface Stored {
	id: string;
	/** Device secret; absent when signed in with a passkey only. */
	secret?: string;
	token?: string;
}

/** Refresh the session token when less than this is left. */
const REFRESH_MS = 7 * 24 * 3600 * 1000;

/** CloudError.status of a search the player cancelled. */
export const CANCELLED = -1;
/**
 * CloudError.status when this device's account can't sign in by itself any
 * more (passkey-only, its session ended): see Cloud.signedOut.
 */
export const SIGNED_OUT = -2;

export class CloudError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** Ranked search: the ranked room the account is still in. */
		readonly room?: string,
	) {
		super(message);
	}
}

function tokenExpiry(token: string | undefined): number {
	try {
		const payload = token?.split(".")[0] ?? "";
		const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
		return Number((JSON.parse(json) as { exp?: number }).exp) || 0;
	} catch {
		return 0;
	}
}

export class Cloud {
	profile: Profile | null = null;
	/**
	 * The device's account is kept but signed out: it has no device secret
	 * (signed in with a passkey only) and its session expired or was revoked.
	 * Only a passkey sign-in (or newGuest()) gets it going again; ensure()
	 * fails with SIGNED_OUT meanwhile instead of making a new guest.
	 */
	signedOut = false;
	private stored: Stored | null;
	private readonly key: string;
	private ensuring: Promise<Profile> | null = null;
	private listeners = new Set<(p: Profile) => void>();

	constructor(readonly base: string) {
		const slot = new URLSearchParams(location.search)
			.get("account")
			?.replace(/[^a-z0-9]/gi, "")
			.slice(0, 8);
		const suffix = slot ? `.${slot}` : "";
		// Credentials belong to one cloud: keyed by its origin.
		this.key = `slipstream.account${suffix}@${new URL(base).origin}`;
		this.stored = this.load();
		// Older pages kept one account per slot whatever the cloud; adopt it
		// only for the cloud baked into this build (the one it was made on).
		const legacy = `slipstream.account${suffix}`;
		if (base === bakedCloud()) {
			const old = this.stored ? null : this.load(legacy);
			if (old) this.save(old);
			try {
				localStorage.removeItem(legacy);
			} catch {}
		}
	}

	/** Called with every fresh profile (sign-in, edits, after a race). */
	onProfile(fn: (p: Profile) => void): () => void {
		this.listeners.add(fn);
		if (this.profile) fn(this.profile);
		return () => this.listeners.delete(fn);
	}

	/**
	 * Give up on a signed-out account (see signedOut) and play as a new guest.
	 * The old account stays reachable with its passkey.
	 */
	newGuest(name = ""): Promise<Profile> {
		this.stored = null;
		try {
			localStorage.removeItem(this.key);
		} catch {}
		this.signedOut = false;
		return this.ensure(name);
	}

	/** Signed in (creating a guest account the first time). */
	ensure(name = ""): Promise<Profile> {
		this.ensuring ??= this.exclusive(() => this.signIn(name)).finally(() => {
			this.ensuring = null;
		});
		return this.ensuring;
	}

	/**
	 * Run `fn` holding this account slot's lock across tabs (where the browser
	 * has Web Locks), so two tabs never spend the single-use secret at once.
	 */
	private exclusive<T>(fn: () => Promise<T>): Promise<T> {
		const locks = "locks" in navigator ? navigator.locks : undefined;
		return locks ? locks.request(this.key, fn) : fn();
	}

	/**
	 * The profile, fresh from the cloud. Signing in always fetches it (every
	 * path answers with it), so that is all this takes: no second GET.
	 */
	refreshProfile(): Promise<Profile> {
		return this.ensure();
	}

	async rename(name: string): Promise<Profile> {
		await this.ensure();
		return this.setProfile(
			await this.call<Profile>("PATCH", "/api/me", { name }),
		);
	}

	async rooms(): Promise<PublicRoom[]> {
		return (await this.call<{ rooms: PublicRoom[] }>("GET", "/api/rooms"))
			.rooms;
	}

	async quickPlay(): Promise<TicketResponse> {
		await this.ensure();
		return this.call<TicketResponse>("POST", "/api/quickplay");
	}

	async ticket(room: string): Promise<TicketResponse> {
		await this.ensure();
		return this.call<TicketResponse>("POST", "/api/ticket", { room });
	}

	/** WebSocket URL for room traffic with `ticket` (forces WebSocket). */
	roomSocketUrl(ticket: string): string {
		const u = new URL("/ws", this.base);
		u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
		u.searchParams.set("ticket", ticket);
		return u.href;
	}

	/**
	 * Search for a ranked race. `onUpdate` hears queue sizes; the promise
	 * resolves with the match, or rejects if the search fails. Call the
	 * returned cancel() to stop searching.
	 */
	async rankedSearch(
		onUpdate: (size: number, min: number) => void,
	): Promise<{ match: Promise<TicketResponse>; cancel: () => void }> {
		await this.ensure();
		const { ticket } = await this.call<{ ticket: string }>(
			"POST",
			"/api/ranked/ticket",
		);
		const u = new URL("/api/ranked", this.base);
		u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
		u.searchParams.set("ticket", ticket);
		const ws = new WebSocket(u);
		let settle: ((err: CloudError | null, t?: TicketResponse) => void) | null =
			null;
		const match = new Promise<TicketResponse>((resolve, reject) => {
			settle = (err, t) => {
				settle = null;
				if (err) reject(err);
				else if (t) resolve(t);
			};
		});
		ws.addEventListener("message", (e) => {
			let m: QueueMessage;
			try {
				m = JSON.parse(String(e.data)) as QueueMessage;
			} catch {
				return;
			}
			if (m.type === "queue") onUpdate(m.size, m.min);
			else if (m.type === "matched")
				settle?.(null, { code: m.code, ticket: m.ticket });
			else if (m.type === "error")
				settle?.(new CloudError(500, m.message, m.room));
		});
		// Keep-alive: the queue drops searches that stop pinging.
		const ping = setInterval(() => {
			if (ws.readyState === WebSocket.OPEN) ws.send("ping");
		}, 10_000);
		ws.addEventListener("close", () => {
			clearInterval(ping);
			settle?.(new CloudError(0, "The ranked search was interrupted."));
		});
		return {
			match,
			cancel: () => {
				clearInterval(ping);
				settle?.(new CloudError(CANCELLED, "cancelled"));
				ws.close();
			},
		};
	}

	/**
	 * Any other JSON API call (Daily Time Attack: src/client/timeattack/),
	 * signed in first when `auth`.
	 */
	async request<T>(
		method: string,
		path: string,
		body?: unknown,
		auth = true,
	): Promise<T> {
		if (auth) await this.ensure();
		return this.call<T>(method, path, body, auth);
	}

	// ---- passkeys

	async passkeyRegisterOptions(): Promise<
		PasskeyOptions<PublicKeyCredentialCreationOptionsJSON>
	> {
		await this.ensure();
		return this.call("POST", "/api/passkey/register/options");
	}

	async passkeyRegister(
		challenge: string,
		response: unknown,
	): Promise<Profile> {
		return this.setProfile(
			await this.call<Profile>("POST", "/api/passkey/register/verify", {
				challenge,
				response,
			}),
		);
	}

	passkeyLoginOptions(): Promise<
		PasskeyOptions<PublicKeyCredentialRequestOptionsJSON>
	> {
		return this.call("POST", "/api/passkey/login/options", {}, false);
	}

	/** Switch this device to the passkey's account. */
	async passkeyLogin(challenge: string, response: unknown): Promise<Profile> {
		const s = await this.call<SessionResponse>(
			"POST",
			"/api/passkey/login/verify",
			{ challenge, response },
			false,
		);
		// A different account than this device's guest: keep its old secret
		// only if it is the same account.
		const secret = s.id === this.stored?.id ? this.stored.secret : undefined;
		this.save({ id: s.id, secret, token: s.token });
		return this.setProfile(s.profile);
	}

	// ---- internals

	private async signIn(name: string): Promise<Profile> {
		// Another tab may have signed in (and rotated the secret) meanwhile.
		this.stored = this.load() ?? this.stored;
		const st = this.stored;
		if (st?.token && tokenExpiry(st.token) - Date.now() > REFRESH_MS) {
			try {
				return this.setProfile(await this.call<Profile>("GET", "/api/me"));
			} catch (e) {
				if (!(e instanceof CloudError) || e.status !== 401) throw e;
			}
		}
		if (st?.token && tokenExpiry(st.token) > Date.now()) {
			try {
				const s = await this.call<SessionResponse>(
					"POST",
					"/api/session/refresh",
				);
				this.save({ ...st, token: s.token });
				return this.setProfile(s.profile);
			} catch (e) {
				if (!(e instanceof CloudError) || e.status !== 401) throw e;
			}
		}
		// The secret is single-use: keep the replacement the reply carries. If
		// it was refused, a tab without Web Locks may have just rotated it:
		// retry once with what storage holds now.
		let secret = st?.secret;
		for (let tries = 0; st && secret && tries < 2; tries++) {
			try {
				const s = await this.call<SessionResponse>(
					"POST",
					"/api/session",
					{ id: st.id, secret },
					false,
				);
				this.save({ id: st.id, secret: s.secret ?? secret, token: s.token });
				return this.setProfile(s.profile);
			} catch (e) {
				if (!(e instanceof CloudError) || e.status !== 401) throw e;
				const now = this.load();
				if (now?.id !== st.id || now.secret === secret) break;
				if (now.token && tokenExpiry(now.token) > Date.now()) {
					this.stored = now;
					return this.setProfile(await this.call<Profile>("GET", "/api/me"));
				}
				secret = now.secret;
			}
		}
		// A tab without Web Locks may have signed in (or made the guest) since.
		const adopted = await this.adoptStored(st);
		if (adopted) return adopted;
		// Passkey-only: no secret to sign in with, but the account is still
		// this device's. Keep it and ask for the passkey; a new guest here
		// would silently replace it.
		if (st && !st.secret) {
			this.signedOut = true;
			throw new CloudError(
				SIGNED_OUT,
				"Signed out. Sign in with your passkey (Profile).",
			);
		}
		const g = await this.call<GuestResponse>(
			"POST",
			"/api/guest",
			{ name },
			false,
		);
		// Another tab made one meanwhile: stay on that one (ours goes unused).
		const raced = await this.adoptStored(st);
		if (raced) return raced;
		this.save({ id: g.id, secret: g.secret, token: g.token });
		return this.setProfile(g.profile);
	}

	/**
	 * Use what storage holds now if another tab put a live session there
	 * since `was` was read; null if not (or it doesn't work).
	 */
	private async adoptStored(was: Stored | null): Promise<Profile | null> {
		const now = this.load();
		if (!now?.token || now.token === was?.token) return null;
		if (tokenExpiry(now.token) <= Date.now()) return null;
		this.stored = now;
		try {
			return this.setProfile(await this.call<Profile>("GET", "/api/me"));
		} catch (e) {
			if (!(e instanceof CloudError) || e.status !== 401) throw e;
			this.stored = was;
			return null;
		}
	}

	private setProfile(p: Profile): Profile {
		this.signedOut = false;
		this.profile = p;
		for (const fn of this.listeners) fn(p);
		return p;
	}

	private async call<T>(
		method: string,
		path: string,
		body?: unknown,
		auth = true,
	): Promise<T> {
		const headers: Record<string, string> = {};
		if (body !== undefined) headers["content-type"] = "application/json";
		if (auth && this.stored?.token)
			headers.authorization = `Bearer ${this.stored.token}`;
		let res: Response;
		try {
			res = await fetch(new URL(path, this.base), {
				method,
				headers,
				body: body === undefined ? undefined : JSON.stringify(body),
				cache: "no-store",
				signal: AbortSignal.timeout(8000),
			});
		} catch {
			throw new CloudError(0, "Can't reach the online service.");
		}
		const data = (await res.json().catch(() => ({}))) as T & {
			error?: string;
		};
		if (!res.ok)
			throw new CloudError(res.status, data.error ?? `HTTP ${res.status}`);
		return data;
	}

	private load(key = this.key): Stored | null {
		try {
			const s = JSON.parse(localStorage.getItem(key) ?? "null") as Stored;
			return s && typeof s.id === "string" ? s : null;
		} catch {
			return null;
		}
	}

	private save(s: Stored): void {
		this.stored = s;
		try {
			localStorage.setItem(this.key, JSON.stringify(s));
		} catch {}
	}
}

let instance: Cloud | null | undefined;

/** The cloud client, or null when no cloud is configured. */
export function cloud(): Cloud | null {
	if (instance === undefined) {
		const base = cloudUrl();
		instance = base ? new Cloud(base) : null;
	}
	return instance;
}
