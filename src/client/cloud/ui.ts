/**
 * Cloud UI, layered onto the Online panel when a cloud is configured:
 * Quick play, Ranked (with the queue status), Browse rooms, a profile chip
 * and a profile view (rating, stats, recent races, passkeys). The private
 * room controls (create / join by code) stay as they are. Styles live in
 * ui/cloud.css.
 */
import type { MatchSummary, Profile, PublicRoom } from "../../net/cloud-api.ts";
import type { NetSession } from "../../net/session.ts";
import {
	type Joined,
	type JoinOptions,
	joinRoom,
	joinWithTicket,
} from "../online.ts";
import { h } from "../ui/dom.ts";
import type { OnlineScreen } from "../ui/online.ts";
import type { TitleScreen } from "../ui/screens.ts";
import { CANCELLED, type Cloud, CloudError } from "./api.ts";
import { passkeysSupported, securePasskey, signInPasskey } from "./passkey.ts";

export interface CloudHooks {
	/** main.ts goOnline: join with a busy message, errors shown on the panel. */
	join(busy: string, fn: (name: string) => Promise<Joined>): Promise<void>;
	/** Join options for `name` (seed, karts, items). */
	opts(name: string): JoinOptions;
	/** Open the Online panel from the title. */
	openOnline(): void;
	/** The local driver name (a generated one if the player has none). */
	driverName(): string;
	/** The account's name changed (e.g. signed in on this device): adopt it. */
	adoptName(name: string): void;
}

function button(label: string, cls = "btn", primary = false) {
	return h(
		"button",
		{ class: cls, type: "button", "data-primary": primary },
		h("span", "btn-label", label),
	);
}

function ordinalPlace(n: number): string {
	const s = ["th", "st", "nd", "rd"];
	const v = n % 100;
	return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

function ago(ms: number): string {
	const s = Math.max(0, (Date.now() - ms) / 1000);
	if (s < 60) return "just now";
	if (s < 3600) return `${Math.floor(s / 60)} min ago`;
	if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
	return `${Math.floor(s / 86400)} d ago`;
}

function ratingLine(p: Profile): string {
	return p.tier === "Placement"
		? `Placement ${p.ranked.races}/5`
		: `${p.rating} · ${p.tier}`;
}

/** Name and rating; a button that opens the profile. */
function chip(cls: string) {
	const name = h("span", "cloud-chip-name", "…");
	const rating = h("span", "cloud-chip-rating", "");
	const el = h(
		"button",
		{ class: `cloud-chip ${cls}`, type: "button", "aria-label": "Profile" },
		h("i", "cloud-chip-dot"),
		name,
		rating,
	);
	return {
		el,
		set(p: Profile) {
			name.textContent = p.name;
			rating.textContent = ratingLine(p);
			el.classList.toggle("secured", p.secured);
		},
	};
}

export class CloudUi {
	private readonly panel: HTMLElement;
	private readonly sub = h("div", "panel glass cloud-sub");
	private readonly status = h("div", {
		class: "online-status",
		role: "status",
	});
	private readonly quick = button("Quick play", "btn btn-primary", true);
	private readonly ranked = button("Ranked", "btn");
	private readonly browse = button("Browse rooms", "btn");
	private readonly onlineChip = chip("cloud-chip-online");
	private readonly titleChip = chip("cloud-chip-title");
	private search: { cancel: () => void } | null = null;
	/** Bumped by every cancel: a search that sees it changed stops. */
	private searchGen = 0;

	constructor(
		private readonly cloud: Cloud,
		private readonly online: OnlineScreen,
		title: TitleScreen,
		private readonly hooks: CloudHooks,
	) {
		this.panel = online.el.querySelector(".panel") as HTMLElement;
		this.panel.classList.add("cloud-on");
		// Quick play leads; the private room controls follow under a divider.
		const lede = this.panel.querySelector(".online-lede");
		if (lede)
			lede.textContent =
				"Quick play drops you into a public race. Ranked matches you with drivers near your level.";
		lede?.after(this.onlineChip.el);
		const field = this.panel.querySelector(".online-field");
		field?.after(
			this.quick,
			h(
				"div",
				{ class: "cloud-row", "data-row": "" },
				this.ranked,
				this.browse,
			),
			this.status,
		);
		online.create.classList.remove("btn-primary");
		online.create.removeAttribute("data-primary");
		online.create.before(
			h("div", "online-or", h("span", "", "or a private room")),
		);
		online.el.append(this.sub);
		this.sub.hidden = true;
		title.el.append(this.titleChip.el);

		this.quick.addEventListener("click", () => void this.quickPlay());
		this.ranked.addEventListener("click", () => void this.rankedSearch());
		this.browse.addEventListener("click", () => void this.showRooms());
		this.onlineChip.el.addEventListener("click", () => void this.showProfile());
		this.titleChip.el.addEventListener("click", () => {
			this.hooks.openOnline();
			void this.showProfile();
		});
		online.nameInput.addEventListener("change", () => {
			const n = online.driverName;
			if (n && n !== cloud.profile?.name) void cloud.rename(n).catch(() => {});
		});
		cloud.onProfile((p) => {
			this.onlineChip.set(p);
			this.titleChip.set(p);
			hooks.adoptName(p.name);
			if (document.activeElement !== online.nameInput) online.setName(p.name);
		});
		this.titleChip.el.hidden = true;
		// Guest-first: sign in (or make the account) quietly in the background.
		void cloud
			.ensure(hooks.driverName())
			.then(() => {
				this.titleChip.el.hidden = false;
			})
			.catch((e) => console.warn("slipstream: cloud sign-in failed", e));
	}

	/**
	 * Back to the main Online view, any ranked search cancelled (call when
	 * the panel opens or closes, and on entering a room).
	 */
	reset(): void {
		this.cancelSearch();
		this.sub.hidden = true;
		this.panel.hidden = false;
		this.setStatus("");
		this.lock(false);
	}

	/** Esc: from the profile or the room list back to the Online view. */
	back(): boolean {
		if (this.sub.hidden) return false;
		this.closeSub();
		return true;
	}

	/**
	 * A ranked room closes itself after its one race: true when the dropped
	 * connection is that (the race had finished), not a lost server. The
	 * room's own lobby says it is ranked, however we got in (a link too).
	 */
	rankedOver(s: NetSession): boolean {
		const l = s.lobby;
		return l?.kind === "ranked" && l.phase !== "lobby" && s.nextRaceIn >= 0;
	}

	/** After a ranked race: open the profile to show the new rating. */
	afterRanked(): void {
		this.hooks.openOnline();
		void this.showProfile();
	}

	// ---------------------------------------------------------------- joining

	private async run(
		busy: string,
		fn: (name: string) => Promise<Joined>,
	): Promise<void> {
		this.lock(true);
		this.setStatus("");
		try {
			await this.hooks.join(busy, fn);
		} finally {
			this.lock(false);
		}
	}

	private async quickPlay(): Promise<void> {
		await this.run("Finding a race…", async (name) => {
			await this.syncName(name);
			const t = await this.cloud.quickPlay();
			return joinWithTicket(t.code, t.ticket, this.hooks.opts(name));
		});
	}

	private async joinPublic(code: string): Promise<void> {
		this.sub.hidden = true;
		this.panel.hidden = false;
		await this.run(`Joining ${code}…`, async (name) => {
			await this.syncName(name);
			const t = await this.cloud.ticket(code);
			return joinWithTicket(t.code, t.ticket, this.hooks.opts(name));
		});
	}

	private async rankedSearch(): Promise<void> {
		if (this.search) return;
		const gen = ++this.searchGen;
		const live = () => gen === this.searchGen;
		// While searching, no other room: it would strand the match.
		this.online.clear();
		this.lock(true);
		this.online.hold(true);
		const started = Date.now();
		let size = 1;
		let min = 2;
		const show = () => {
			if (!live()) return;
			const t = Math.floor((Date.now() - started) / 1000);
			this.setStatus(
				`Searching · ${size} of ${min} drivers · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`,
				"busy",
				"Cancel",
				() => this.cancelSearch(),
			);
		};
		show();
		const tick = setInterval(show, 1000);
		try {
			await this.syncName(this.online.driverName);
			if (!live()) return;
			const s = await this.cloud.rankedSearch((n, m) => {
				size = n;
				min = m;
				show();
			});
			// Cancelled (or the panel closed) while the search was opening.
			if (!live()) {
				s.cancel();
				return;
			}
			this.search = s;
			show();
			const match = await s.match;
			if (!live()) return;
			this.search = null;
			clearInterval(tick);
			this.online.hold(false);
			this.setStatus("");
			await this.run("Joining your ranked race…", (name) =>
				joinWithTicket(match.code, match.ticket, this.hooks.opts(name)),
			);
		} catch (e) {
			if (!live() || (e instanceof CloudError && e.status === CANCELLED))
				return;
			const room = e instanceof CloudError ? e.room : undefined;
			this.setStatus(
				e instanceof Error ? e.message : "Ranked search failed.",
				"error",
				room ? "Rejoin" : undefined,
				room ? () => void this.rejoin(room) : undefined,
			);
		} finally {
			clearInterval(tick);
			if (live()) {
				this.search = null;
				this.lock(false);
				this.online.hold(false);
			}
		}
	}

	private cancelSearch(): void {
		this.searchGen++;
		this.search?.cancel();
		this.search = null;
		this.setStatus("");
		this.lock(false);
		this.online.hold(false);
	}

	/** Back into the ranked race the cloud says we are still in. */
	private async rejoin(code: string): Promise<void> {
		await this.run(`Rejoining ${code}…`, (name) =>
			joinRoom(code, this.hooks.opts(name), false),
		);
	}

	private async syncName(name: string): Promise<void> {
		const p = await this.cloud.ensure(name);
		if (name && p.name !== name) await this.cloud.rename(name);
	}

	// ---------------------------------------------------------------- views

	private closeSub(): void {
		this.sub.hidden = true;
		this.panel.hidden = false;
		this.online.focusPrimary();
	}

	private openSub(title: string, ...body: Node[]): void {
		const back = button("Back", "btn btn-ghost");
		back.addEventListener("click", () => this.closeSub());
		this.sub.replaceChildren(
			h("h2", "panel-title", title),
			...body,
			h("div", "panel-foot", back),
		);
		this.panel.hidden = true;
		this.sub.hidden = false;
		back.focus({ preventScroll: true });
	}

	private async showRooms(): Promise<void> {
		const list = h("div", "cloud-rooms", h("p", "cloud-empty", "Loading…"));
		const refresh = h(
			"button",
			{ class: "chip-btn", type: "button" },
			"Refresh",
		);
		const load = async () => {
			try {
				this.renderRooms(list, await this.cloud.rooms());
			} catch (e) {
				list.replaceChildren(
					h(
						"p",
						"cloud-empty",
						e instanceof Error ? e.message : "Couldn't load rooms.",
					),
				);
			}
		};
		refresh.addEventListener("click", () => void load());
		this.openSub(
			"Public rooms",
			h(
				"p",
				"online-lede",
				"Casual races anyone can join. Bots fill the empty seats.",
			),
			h("div", "cloud-rooms-head", refresh),
			list,
		);
		await load();
	}

	private renderRooms(list: HTMLElement, rooms: PublicRoom[]): void {
		if (!rooms.length) {
			list.replaceChildren(
				h(
					"p",
					"cloud-empty",
					"No public rooms right now. Quick play starts one.",
				),
			);
			return;
		}
		list.replaceChildren(
			...rooms.map((r) => {
				const join = h(
					"button",
					{ class: "chip-btn", type: "button" },
					r.players >= r.capacity ? "Full" : "Join",
				);
				join.disabled = r.players >= r.capacity;
				join.addEventListener("click", () => void this.joinPublic(r.code));
				const phase =
					r.phase === "finished"
						? "Results"
						: r.phase === "countdown"
							? "Starting"
							: r.phase === "lobby"
								? "Lobby"
								: "Racing";
				return h(
					"div",
					"cloud-room",
					h("span", "cloud-room-code", r.code),
					h("span", "cloud-room-meta", `Track #${r.seed} · ${phase}`),
					h("span", "cloud-room-count", `${r.players}/${r.capacity}`),
					join,
				);
			}),
		);
	}

	async showProfile(): Promise<void> {
		const body = h("div", "cloud-profile", h("p", "cloud-empty", "Loading…"));
		this.openSub("Profile", body);
		try {
			this.renderProfile(body, await this.cloud.refreshProfile());
		} catch (e) {
			body.replaceChildren(
				h(
					"p",
					"cloud-empty",
					e instanceof Error ? e.message : "Couldn't load the profile.",
				),
			);
			if (this.cloud.signedOut) this.renderSignedOut(body);
		}
	}

	/** Passkey-only account signed out: its passkey, or a fresh guest. */
	private renderSignedOut(body: HTMLElement): void {
		const note = h("p", "cloud-note", "");
		const actions = h("div", "stack cloud-actions");
		// Disabled together while one of them waits.
		const keys: HTMLButtonElement[] = [];
		if (passkeysSupported()) {
			const signIn = button("Sign in with a passkey", "btn");
			keys.push(signIn);
			signIn.addEventListener("click", () =>
				this.passkey(note, keys, async () => {
					await signInPasskey(this.cloud);
					return "Signed in.";
				}),
			);
			actions.append(signIn);
		}
		const guest = button("Play as a new guest", "btn btn-ghost");
		keys.push(guest);
		guest.addEventListener("click", () =>
			this.passkey(note, keys, async () => {
				await this.cloud.newGuest(this.hooks.driverName());
				return "New guest account made.";
			}),
		);
		actions.append(guest);
		body.append(actions, note);
	}

	private renderProfile(body: HTMLElement, p: Profile): void {
		const stat = (label: string, value: string) =>
			h(
				"div",
				"cloud-stat",
				h("span", "cloud-stat-value", value),
				h("span", "cloud-stat-label", label),
			);
		const note = h("p", "cloud-note", "");
		const actions = h("div", "stack cloud-actions");
		if (passkeysSupported()) {
			const keys: HTMLButtonElement[] = [];
			if (!p.secured) {
				const secure = button("Secure with a passkey", "btn");
				secure.addEventListener("click", () =>
					this.passkey(note, keys, async () => {
						await securePasskey(this.cloud);
						return "Passkey saved. Use it to sign in on your other devices.";
					}),
				);
				keys.push(secure);
			}
			const signIn = button("Sign in with a passkey", "btn btn-ghost");
			signIn.addEventListener("click", () =>
				this.passkey(note, keys, async () => {
					await signInPasskey(this.cloud);
					return "Signed in.";
				}),
			);
			keys.push(signIn);
			actions.append(...keys);
		}
		const placement = p.tier === "Placement";
		body.replaceChildren(
			h(
				"div",
				"cloud-id",
				h("span", "cloud-id-name", p.name),
				h(
					"span",
					"cloud-id-tag",
					p.secured ? "Secured with a passkey" : "Guest on this device",
				),
			),
			h(
				"div",
				"cloud-rating",
				h("span", "cloud-rating-value", placement ? "—" : String(p.rating)),
				h("span", "cloud-rating-tier", ratingLine(p)),
			),
			h(
				"div",
				"cloud-stats",
				stat("Ranked", String(p.ranked.races)),
				stat("Ranked wins", String(p.ranked.wins)),
				stat("Races", String(p.stats.races)),
				stat("Wins", String(p.stats.wins)),
				stat("Podiums", String(p.stats.podiums)),
			),
			h("div", "online-label cloud-recent-label", "Recent races"),
			p.recent.length
				? h(
						"div",
						"cloud-recent",
						...p.recent.map((m) => this.matchRow(m, placement)),
					)
				: h("p", "cloud-empty", "No races yet."),
			actions,
			note,
		);
	}

	/** `placement`: no rating shown yet (as in the headline), so none here. */
	private matchRow(m: MatchSummary, placement: boolean) {
		const kind = m.kind[0]?.toUpperCase() + m.kind.slice(1);
		const place = m.left ? "Left" : `${ordinalPlace(m.place)} of ${m.karts}`;
		let delta = "";
		if (!placement && m.ratingBefore !== null && m.ratingAfter !== null) {
			const d = m.ratingAfter - m.ratingBefore;
			delta = `${m.ratingAfter} (${d >= 0 ? "+" : ""}${d})`;
		}
		return h(
			"div",
			{ class: `cloud-match ${m.kind}` },
			h("span", "cloud-match-kind", kind),
			h("span", "cloud-match-place", place),
			h("span", "cloud-match-delta", delta),
			h("span", "cloud-match-when", ago(m.at)),
		);
	}

	private async passkey(
		note: HTMLElement,
		keys: HTMLButtonElement[],
		fn: () => Promise<string>,
	): Promise<void> {
		note.textContent = "Waiting for your passkey…";
		for (const b of keys) b.disabled = true;
		try {
			note.textContent = await fn();
			// Show the updated profile, unless the player has moved on.
			setTimeout(() => {
				if (note.isConnected && !this.sub.hidden && this.online.visible)
					void this.showProfile();
			}, 900);
		} catch (e) {
			for (const b of keys) b.disabled = false;
			note.textContent =
				e instanceof CloudError
					? e.message
					: e instanceof DOMException && e.name === "NotAllowedError"
						? "Cancelled."
						: "That didn't work. Try again.";
		}
	}

	// ---------------------------------------------------------------- bits

	private lock(on: boolean): void {
		this.quick.disabled = on;
		this.ranked.disabled = on;
		this.browse.disabled = on;
	}

	private setStatus(
		text: string,
		kind: "busy" | "error" | "" = "",
		action?: string,
		onAction?: () => void,
	): void {
		if (!text) {
			this.status.className = "online-status";
			this.status.replaceChildren();
			return;
		}
		this.status.className = `online-status on ${kind}`;
		const parts: Node[] = [];
		if (kind === "busy") parts.push(h("i", "spinner"));
		parts.push(h("span", "", text));
		if (action && onAction) {
			const b = h("button", { class: "chip-btn", type: "button" }, action);
			b.addEventListener("click", onAction);
			parts.push(b);
		}
		this.status.replaceChildren(...parts);
	}
}
