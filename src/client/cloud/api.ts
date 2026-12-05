/**
 * The page's side of the cloud (cloud/, a Cloudflare Worker): where it is,
 * the guest-first account and its session, and the API calls.
 *
 * Cloud mode is on when a cloud URL is configured: `?cloud=host:port`, or
 * BUN_PUBLIC_SLIPSTREAM_CLOUD (set by `bun run dev:cloud`; a production
 * build bakes SLIPSTREAM_CLOUD in). Without one the page behaves exactly as
 * before: private rooms on the Bun room server, no accounts.
 *
 * The account is created silently on first use. Its id and secret stay in
 * localStorage (the secret signs this device in again); `?account=2` uses a
 * second slot, so two tabs can be two players while testing.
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

/** The configured cloud base URL (http(s)://host:port), or null. */
export function cloudUrl(): string | null {
	const q = new URLSearchParams(location.search).get("cloud")?.trim();
	let raw = q || "";
	if (!raw) {
		try {
			// Inlined at bundle time (bunfig.toml / scripts/build.ts).
			raw = process.env.BUN_PUBLIC_SLIPSTREAM_CLOUD ?? "";
		} catch {
			raw = "";
		}
	}
	if (!raw || raw === "0") return null;
	return (/^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`).replace(
		/\/+$/,
		"",
	);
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

export class CloudError extends Error {
	constructor(
		readonly status: number,
		message: string,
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
	private stored: Stored | null;
	private readonly key: string;
	private ensuring: Promise<Profile> | null = null;
	private listeners = new Set<(p: Profile) => void>();

	constructor(readonly base: string) {
		const slot = new URLSearchParams(location.search)
			.get("account")
			?.replace(/[^a-z0-9]/gi, "")
			.slice(0, 8);
		this.key = `slipstream.account${slot ? `.${slot}` : ""}`;
		this.stored = this.load();
	}

	/** Called with every fresh profile (sign-in, edits, after a race). */
	onProfile(fn: (p: Profile) => void): () => void {
		this.listeners.add(fn);
		if (this.profile) fn(this.profile);
		return () => this.listeners.delete(fn);
	}

	/** Signed in (creating a guest account the first time). */
	ensure(name = ""): Promise<Profile> {
		this.ensuring ??= this.signIn(name).finally(() => {
			this.ensuring = null;
		});
		return this.ensuring;
	}

	async refreshProfile(): Promise<Profile> {
		await this.ensure();
		return this.setProfile(await this.call<Profile>("GET", "/api/me"));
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
			else if (m.type === "error") settle?.(new CloudError(500, m.message));
		});
		ws.addEventListener("close", () =>
			settle?.(new CloudError(0, "The ranked search was interrupted.")),
		);
		return {
			match,
			cancel: () => {
				settle?.(new CloudError(CANCELLED, "cancelled"));
				ws.close();
			},
		};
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
		if (st?.secret) {
			try {
				const s = await this.call<SessionResponse>(
					"POST",
					"/api/session",
					{ id: st.id, secret: st.secret },
					false,
				);
				this.save({ ...st, token: s.token });
				return this.setProfile(s.profile);
			} catch (e) {
				if (!(e instanceof CloudError) || e.status !== 401) throw e;
			}
		}
		const g = await this.call<GuestResponse>(
			"POST",
			"/api/guest",
			{ name },
			false,
		);
		this.save({ id: g.id, secret: g.secret, token: g.token });
		return this.setProfile(g.profile);
	}

	private setProfile(p: Profile): Profile {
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

	private load(): Stored | null {
		try {
			const s = JSON.parse(localStorage.getItem(this.key) ?? "null") as Stored;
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
